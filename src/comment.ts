import * as core from "@actions/core";
import { OwnershipMap, Octokit } from "./types";
import { humanizeSlug } from "./config";
import { SlackMessageRef } from "./slack";
import type { GateDecision } from "./gate/decide";
import {
  EXTERNAL_COMMENT_MARKER,
  JIRA_COMMENT_MARKER,
  upsertWelcomeSection,
  WELCOME_MARKER,
} from "./welcome";

export const COMMENT_MARKER = "<!-- review-router-ownership -->";
export { EXTERNAL_COMMENT_MARKER };
const SLACK_REF_PATTERN = /<!-- rr:slack:([^:]+):([^ ]+) -->/;
// Matches the Slack message's file list cutoff.
const COLLAPSE_AFTER_FILES = 10;

/** True for a comment the Router wrote: the ownership, welcome, or a legacy Jira or external comment. */
export function isRouterComment(body: string | null | undefined): boolean {
  return (
    !!body &&
    [COMMENT_MARKER, WELCOME_MARKER, JIRA_COMMENT_MARKER, EXTERNAL_COMMENT_MARKER].some((marker) =>
      body.includes(marker)
    )
  );
}

export function buildOwnershipComment(ownership: OwnershipMap, hasOrgAccess: boolean): string {
  const lines: string[] = [COMMENT_MARKER, "## Code Ownership", ""];

  for (const [team, files] of ownership.teamFiles) {
    const collapsed = files.length > COLLAPSE_AFTER_FILES;
    if (collapsed) {
      lines.push(
        `<details><summary><b>${humanizeSlug(team)}</b> · ${files.length} files</summary>`,
        ""
      );
    } else {
      lines.push(`**${humanizeSlug(team)}**`);
    }
    for (const file of files) {
      const originalOwners = ownership.defaultedFiles.get(file);
      if (originalOwners) {
        lines.push(`- \`${file}\` _(default — owned by ${originalOwners.join(", ")})_`);
      } else {
        lines.push(`- \`${file}\``);
      }
    }
    lines.push("");
    if (collapsed) lines.push("</details>", "");
  }

  if (ownership.unownedFiles.length > 0) {
    lines.push("<details><summary>Unowned files (no CODEOWNERS match)</summary>");
    lines.push("");
    for (const file of ownership.unownedFiles) {
      lines.push(`- \`${file}\``);
    }
    lines.push("");
    lines.push("</details>");
    lines.push("");
  }

  if (hasOrgAccess) {
    lines.push(
      "_Review requested from the teams above. Labels will be removed automatically upon approval._"
    );
  } else {
    lines.push("_Review requested from the teams above._");
  }
  return lines.join("\n");
}

export function embedSlackRefs(body: string, refs: SlackMessageRef[]): string {
  if (refs.length === 0) return body;
  const tags = refs.map((r) => `<!-- rr:slack:${r.channel}:${r.ts} -->`).join("\n");
  return `${body}\n${tags}`;
}

export function mergeSlackRefs(
  oldRefs: SlackMessageRef[],
  newRefs: SlackMessageRef[]
): SlackMessageRef[] {
  const byChannel = new Map<string, SlackMessageRef>();
  for (const ref of oldRefs) byChannel.set(ref.channel, ref);
  for (const ref of newRefs) byChannel.set(ref.channel, ref);
  return [...byChannel.values()];
}

export function extractSlackRefs(body: string): SlackMessageRef[] {
  return [...body.matchAll(new RegExp(SLACK_REF_PATTERN, "g"))].map((m) => ({
    channel: m[1],
    ts: m[2],
  }));
}

const SLACK_DESC_START = "<!-- rr:slack:start -->";
const SLACK_DESC_END = "<!-- rr:slack:end -->";
const CURSOR_SUMMARY = "<!-- CURSOR_SUMMARY -->";
const SLACK_DESC_BLOCK_PATTERN = new RegExp(
  `\\n?${SLACK_DESC_START}[\\s\\S]*?${SLACK_DESC_END}`,
  ""
);

export function embedSlackRefsInDescription(body: string, refs: SlackMessageRef[]): string {
  if (refs.length === 0) return body;

  const tags = refs.map((r) => `<!-- rr:slack:${r.channel}:${r.ts} -->`);
  const block = `\n${SLACK_DESC_START}\n${tags.join("\n")}\n${SLACK_DESC_END}`;

  // Replace existing block if both markers present
  if (body.includes(SLACK_DESC_START) && body.includes(SLACK_DESC_END)) {
    return body.replace(SLACK_DESC_BLOCK_PATTERN, block);
  }

  // Insert before Cursor summary if present
  const cursorIdx = body.indexOf(CURSOR_SUMMARY);
  if (cursorIdx !== -1) {
    const prefix = body.slice(0, cursorIdx).replace(/\n$/, "");
    return prefix + block + "\n" + body.slice(cursorIdx);
  }

  return body + block;
}

export function extractSlackRefsFromDescription(body: string): SlackMessageRef[] {
  if (!body) return [];
  const startIdx = body.indexOf(SLACK_DESC_START);
  const endIdx = body.indexOf(SLACK_DESC_END, startIdx);
  if (startIdx === -1 || endIdx === -1) return [];
  const block = body.slice(startIdx + SLACK_DESC_START.length, endIdx);
  return [...block.matchAll(new RegExp(SLACK_REF_PATTERN, "g"))].map((m) => ({
    channel: m[1],
    ts: m[2],
  }));
}

const DM_CURSOR_PATTERN = /<!-- rr:dm-cursor:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) -->/;

export function extractDmCursor(body: string): string | null {
  return body.match(DM_CURSOR_PATTERN)?.[1] ?? null;
}

export function embedDmCursor(body: string, iso: string): string {
  const marker = `<!-- rr:dm-cursor:${iso} -->`;
  if (DM_CURSOR_PATTERN.test(body)) return body.replace(DM_CURSOR_PATTERN, marker);

  const cursorIdx = body.indexOf(CURSOR_SUMMARY);
  if (cursorIdx !== -1) {
    const prefix = body.slice(0, cursorIdx).replace(/\n$/, "");
    return `${prefix}\n${marker}\n${body.slice(cursorIdx)}`;
  }
  return `${body}\n${marker}`;
}

/** Drops the cursor from a body, such as one an older version wrote into a description. */
export function removeDmCursor(body: string): string {
  return body.replace(new RegExp(`\\n?${DM_CURSOR_PATTERN.source}`), "");
}

const REMINDER_PATTERN =
  /<!-- rr:reminder:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z):(\d+) -->/;

export interface ReminderMarker {
  /** When the PR was marked ready, which tells one review cycle from the next. */
  readyAt: string;
  /** The number of the last reminder sent in that cycle. */
  number: number;
}

export function extractReminderMarker(body: string): ReminderMarker | null {
  const match = body.match(REMINDER_PATTERN);
  return match ? { readyAt: match[1], number: Number(match[2]) } : null;
}

export function embedReminderMarker(body: string, readyAt: string, number: number): string {
  const marker = `<!-- rr:reminder:${readyAt}:${number} -->`;
  if (REMINDER_PATTERN.test(body)) return body.replace(REMINDER_PATTERN, marker);
  return `${body}\n${marker}`;
}

const NUDGE_PATTERN =
  /<!-- rr:merge-nudge:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z):(\d+) -->/;

export interface NudgeMarker {
  /** When the PR was last approved, which tells one approval from the next. */
  approvedAt: string;
  /** The number of the last merge nudge sent for that approval. */
  number: number;
}

export function extractNudgeMarker(body: string): NudgeMarker | null {
  const match = body.match(NUDGE_PATTERN);
  return match ? { approvedAt: match[1], number: Number(match[2]) } : null;
}

export function embedNudgeMarker(body: string, approvedAt: string, number: number): string {
  const marker = `<!-- rr:merge-nudge:${approvedAt}:${number} -->`;
  if (NUDGE_PATTERN.test(body)) return body.replace(NUDGE_PATTERN, marker);
  return `${body}\n${marker}`;
}

export async function findExistingComment(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number
): Promise<{ id: number; body: string } | null> {
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner,
    repo,
    issue_number: prNumber,
    per_page: 100,
  });
  const existing = comments.find((c) => c.body && c.body.includes(COMMENT_MARKER));
  return existing ? { id: existing.id, body: existing.body ?? "" } : null;
}

export async function upsertComment(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
  existingComment?: { id: number; body: string } | null
): Promise<void> {
  const existing =
    existingComment !== undefined
      ? existingComment
      : await findExistingComment(octokit, owner, repo, prNumber);

  if (existing) {
    await octokit.rest.issues.updateComment({
      owner,
      repo,
      comment_id: existing.id,
      body,
    });
    core.info(`Updated ownership comment on PR #${prNumber}`);
  } else {
    await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: prNumber,
      body,
    });
    core.info(`Posted ownership comment on PR #${prNumber}`);
  }
}

/** Adds the org's message for external contributors to the welcome comment, once. */
export async function postExternalComment(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  message: string
): Promise<void> {
  await upsertWelcomeSection(octokit, owner, repo, prNumber, "external", message);
}

/**
 * The welcome comment section that says why the gate asks for a review of a Dependabot update,
 * that the update waits for its new versions to age, or that the gate passed it.
 */
export function buildGateReason(decision: GateDecision): string {
  let heading = "**This Dependabot update needs your review**";
  if (decision.conclusion === "success") heading = "**The gate passed this Dependabot update**";
  else if (decision.reason === "cooling-down") {
    heading = "**This Dependabot update waits for its new versions to age**";
  }
  return [
    heading,
    decision.summary,
    "For the known advisories and the package diff, see the details of the `Bouncer` check.",
  ].join("\n\n");
}

/**
 * Writes the gate's reason into the welcome comment, or updates it. With `onlyIfPresent`, only
 * rewrites a reason the comment already holds. Never throws.
 */
export async function postGateReason(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  decision: GateDecision,
  options: { onlyIfPresent?: boolean } = {}
): Promise<void> {
  await upsertWelcomeSection(
    octokit,
    owner,
    repo,
    prNumber,
    "gate",
    buildGateReason(decision),
    options
  );
}
