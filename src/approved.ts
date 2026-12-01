import * as core from "@actions/core";
import { WebClient } from "@slack/web-api";
import { isRepoMaintainer } from "./auth";
import { embedNudgeMarker, extractNudgeMarker, findExistingComment } from "./comment";
import type { ReminderContext } from "./reminders";
import { formatGitHubUser, getSlackRefsWithFallback } from "./router";
import { reminderNumber, resolveReminders } from "./schedule";
import { isSlackMessageMuted, postSlackThreadReply } from "./slack";
import { Octokit } from "./types";

const HOUR_MS = 60 * 60 * 1000;

export interface PullSnapshot {
  number: number;
  body: string;
  isDraft: boolean;
  mergeStateStatus: string;
  author: string;
  authorIsBot: boolean;
  inMergeQueue: boolean;
  autoMergeEnabled: boolean;
  labels: string[];
  /** The latest approving or change-requesting review of each reviewer with write access. */
  reviews: { login: string; state: string; submittedAt: string }[];
}

// A page of 100 with these fields returned an HTML error from the API.
const OPEN_PULLS_QUERY = `
  query ($owner: String!, $repo: String!, $after: String) {
    repository(owner: $owner, name: $repo) {
      pullRequests(states: OPEN, first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          number
          body
          isDraft
          mergeStateStatus
          author { login __typename }
          isInMergeQueue
          autoMergeRequest { enabledAt }
          labels(first: 30) { nodes { name } }
          latestOpinionatedReviews(first: 20, writersOnly: true) {
            nodes { state submittedAt author { login } }
          }
        }
      }
    }
  }
`;

interface PullNode {
  number: number;
  body: string;
  isDraft: boolean;
  mergeStateStatus: string;
  author: { login: string; __typename: string } | null;
  isInMergeQueue: boolean;
  autoMergeRequest: { enabledAt: string } | null;
  labels: { nodes: { name: string }[] };
  latestOpinionatedReviews: {
    nodes: { state: string; submittedAt: string; author: { login: string } | null }[];
  };
}

interface OpenPullsPage {
  repository: {
    pullRequests: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: PullNode[];
    };
  };
}

function toSnapshot(node: PullNode): PullSnapshot {
  return {
    number: node.number,
    body: node.body,
    isDraft: node.isDraft,
    mergeStateStatus: node.mergeStateStatus,
    // GitHub shows a deleted account as ghost.
    author: node.author?.login ?? "ghost",
    authorIsBot: node.author?.__typename === "Bot",
    inMergeQueue: node.isInMergeQueue,
    autoMergeEnabled: node.autoMergeRequest !== null,
    labels: node.labels.nodes.map((l) => l.name),
    reviews: node.latestOpinionatedReviews.nodes.flatMap((r) =>
      r.author ? [{ login: r.author.login, state: r.state, submittedAt: r.submittedAt }] : []
    ),
  };
}

/** Reads every open PR of the repo. Errors propagate. */
export async function fetchOpenPulls(
  octokit: Octokit,
  owner: string,
  repo: string
): Promise<PullSnapshot[]> {
  const pulls: PullSnapshot[] = [];
  let after: string | null = null;
  do {
    const data: OpenPullsPage = await octokit.graphql<OpenPullsPage>(OPEN_PULLS_QUERY, {
      owner,
      repo,
      after,
    });
    const { nodes, pageInfo } = data.repository.pullRequests;
    pulls.push(...nodes.map(toSnapshot));
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after !== null);
  return pulls;
}

/**
 * The approval that makes a PR wait for a merge, or null when the PR is not in that state. A draft,
 * a bot's PR, a PR in the merge queue or with auto-merge on that is not behind or in conflict (it
 * merges without anyone), a PR some team still has to review (its `Needs Review:` label is there)
 * and a PR with a standing request for changes are not. `approvedAt` is the latest approval, which
 * starts a new cycle when someone approves again.
 */
export function approvalOf(
  pull: PullSnapshot,
  needsReviewPrefix: string
): { approvedAt: string; approvers: string[] } | null {
  // Auto-merge neither updates a stale branch nor resolves conflicts, so those PRs still wait for a person.
  const mergesAlone =
    pull.inMergeQueue ||
    (pull.autoMergeEnabled &&
      pull.mergeStateStatus !== "BEHIND" &&
      pull.mergeStateStatus !== "DIRTY");
  if (pull.isDraft || pull.authorIsBot || mergesAlone) return null;
  if (pull.labels.some((l) => l.startsWith(`${needsReviewPrefix}:`))) return null;
  if (pull.reviews.some((r) => r.state === "CHANGES_REQUESTED")) return null;
  const approvals = pull.reviews.filter((r) => r.state === "APPROVED");
  if (approvals.length === 0) return null;
  // GitHub timestamps share one fixed format, so the later one sorts last as text.
  const approvedAt = approvals.map((r) => r.submittedAt).reduce((a, b) => (a > b ? a : b));
  return { approvedAt, approvers: approvals.map((r) => r.login) };
}

const MAX_NUDGES = 3;

const STATUS_BY_MERGE_STATE: Record<string, string> = {
  CLEAN: "It is ready to merge.",
  UNSTABLE: "It is ready to merge.",
  HAS_HOOKS: "It is ready to merge.",
  BEHIND: "It is behind its base branch.",
  DIRTY: "It has conflicts with its base branch.",
  BLOCKED: "Branch rules still block the merge, such as a required review or check.",
};

/**
 * The thread reply for an approved PR, or null while GitHub still computes the merge state.
 * `who` is the author when they can merge, and the approvers otherwise.
 */
export function nudgeText(mergeState: string, who: string, authorCanMerge: boolean): string | null {
  const status = STATUS_BY_MERGE_STATE[mergeState];
  if (!status) return null;
  const lead = authorCanMerge
    ? `${who}, this PR is approved.`
    : `${who}, you approved this PR, and its author can't merge it.`;
  return `${lead} ${status}`;
}

/**
 * Replies in the Slack threads of approved PRs that wait for a merge. The nudge is due
 * `stale_hours` after the latest approval. With `interval_hours` it repeats at that pace, up to
 * 3 times per approval, and without it one nudge goes out per approval. An approval that is already
 * past the third interval when the first nudge runs still gets that one. A PR with no Slack
 * thread gets none. Never throws.
 */
export async function handleApprovedNudges(octokit: Octokit, ctx: ReminderContext): Promise<void> {
  const settings = resolveReminders(ctx.teamsConfig.reminders, ctx.repoReminders);
  if (!settings.enabled || !ctx.inputs.slackToken) return;

  let pulls: PullSnapshot[];
  try {
    pulls = await fetchOpenPulls(octokit, ctx.owner, ctx.repo);
  } catch (error) {
    core.warning(
      `Failed to list open PRs for merge nudges: ${error instanceof Error ? error.message : String(error)}`
    );
    return;
  }

  const client = new WebClient(ctx.inputs.slackToken);
  const staleMs = settings.staleHours * HOUR_MS;
  for (const pull of pulls) {
    const approval = approvalOf(pull, ctx.inputs.needsReviewPrefix);
    if (!approval) continue;

    const sinceDue = Date.now() - new Date(approval.approvedAt).getTime() - staleMs;
    if (sinceDue < 0) continue;
    const number = reminderNumber(sinceDue, settings.intervalHours) ?? 0;

    try {
      await nudge(octokit, client, ctx, pull, approval, number);
    } catch (error) {
      core.warning(
        `Failed to nudge PR #${pull.number}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}

async function nudge(
  octokit: Octokit,
  client: WebClient,
  ctx: ReminderContext,
  pull: PullSnapshot,
  approval: { approvedAt: string; approvers: string[] },
  number: number
): Promise<void> {
  const refs = await getSlackRefsWithFallback(octokit, ctx.owner, ctx.repo, pull.number, pull.body);
  if (refs.length === 0) return;

  const authorCanMerge = await isRepoMaintainer(octokit, ctx.owner, ctx.repo, pull.author);
  const users = ctx.teamsConfig.users;
  const who = authorCanMerge
    ? formatGitHubUser(pull.author, users)
    : new Intl.ListFormat("en", { type: "conjunction" }).format(
        approval.approvers.map((login) => formatGitHubUser(login, users))
      );
  const text = nudgeText(pull.mergeStateStatus, who, authorCanMerge);
  if (text === null) return;

  if (!(await claimNudge(octokit, ctx, pull.number, approval.approvedAt, number))) return;

  for (const ref of refs) {
    try {
      if (await isSlackMessageMuted(client, ref.channel, ref.ts)) continue;
      await postSlackThreadReply(client, ref.channel, ref.ts, text);
    } catch (error) {
      core.warning(
        `Failed to post the merge nudge for PR #${pull.number} in ${ref.channel}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}

/**
 * Records the nudge number in the ownership comment of the PR and returns true when that nudge is
 * due: the first one for an approval always is, and a later one is while the recorded number is
 * below its own. Its own number counts up to the third nudge at most, so a run after missed runs
 * still sends the nudges that went out too few. The number is written before the Slack message goes
 * out: a failed write skips the nudge, where the other order would repeat it on every run.
 */
async function claimNudge(
  octokit: Octokit,
  ctx: ReminderContext,
  prNumber: number,
  approvedAt: string,
  number: number
): Promise<boolean> {
  try {
    const comment = await findExistingComment(octokit, ctx.owner, ctx.repo, prNumber);
    if (!comment) {
      core.info(`PR #${prNumber}: No ownership comment to record the merge nudge in, skipping`);
      return false;
    }
    const recorded = extractNudgeMarker(comment.body);
    if (
      recorded?.approvedAt === approvedAt &&
      recorded.number >= Math.min(number, MAX_NUDGES - 1)
    ) {
      core.debug(`PR #${prNumber}: Merge nudge ${number} already sent, skipping`);
      return false;
    }
    await octokit.rest.issues.updateComment({
      owner: ctx.owner,
      repo: ctx.repo,
      comment_id: comment.id,
      body: embedNudgeMarker(comment.body, approvedAt, number),
    });
    return true;
  } catch (error) {
    core.warning(
      `Failed to record the merge nudge for PR #${prNumber}: ${error instanceof Error ? error.message : String(error)}`
    );
    return false;
  }
}
