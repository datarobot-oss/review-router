import * as core from "@actions/core";
import { WebClient } from "@slack/web-api";
import { fetchCodeownersContent, parseCodeowners, mapFilesToTeams } from "./codeowners";
import { ensureLabel, applyLabels, removeLabel } from "./labels";
import {
  buildOwnershipComment,
  upsertComment,
  COMMENT_MARKER,
  embedDmCursor,
  embedNudgeMarker,
  embedReminderMarker,
  embedSlackRefs,
  embedSlackRefsInDescription,
  extractDmCursor,
  extractNudgeMarker,
  extractReminderMarker,
  extractSlackRefsFromDescription,
  mergeSlackRefs,
  findExistingComment,
  extractSlackRefs,
  postExternalComment,
  postGateReason,
} from "./comment";
import { postJiraComment } from "./jira";
import { extractMentions } from "./mentions";
import { resolveAiReviewSettings } from "./ai-review/settings";
import {
  sendSlackNotification,
  addSlackReactions,
  isSlackMessageMuted,
  postSlackThreadReply,
  sendSlackDm,
  DEFAULT_ICONS,
  FileStats,
  SlackMessageRef,
} from "./slack";
import { getLabelForTeam, getSlackChannel, isDmEnabled } from "./config";
import { upsertReviewCheck } from "./checks";
import { isRepoMaintainer } from "./auth";
import { GateDecision } from "./gate/decide";
import {
  ActionInputs,
  Capabilities,
  NotificationIcons,
  ReactionsConfig,
  OrgConfig,
  OwnershipMap,
  AssignedContext,
  CommentContext,
  DequeuedContext,
  DescriptionContext,
  ReviewRequestContext,
  ReviewedPushContext,
  Octokit,
} from "./types";
import { noteUnmapped } from "./unmapped";

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 3, delayMs = 1000): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (attempt === maxAttempts || (status !== undefined && status < 500)) throw error;
      await new Promise((r) => setTimeout(r, delayMs * attempt));
      core.debug(`Retrying after transient error (attempt ${attempt + 1}/${maxAttempts})`);
    }
  }
  throw new Error("unreachable");
}

export function isReadyLabel(name: string, readyLabel: string, aliases: string[] = []): boolean {
  return name === readyLabel || aliases.includes(name);
}

export function isHumanTeamLabel(
  labelName: string,
  senderType: string | undefined,
  prefix: string
): boolean {
  return senderType === "User" && labelName.startsWith(`${prefix}: `);
}

export type LabelRoute =
  { kind: "ready" } | { kind: "team"; teamLabel: string } | { kind: "ignore" };

export function classifyLabel(
  labelName: string | undefined,
  senderType: string | undefined,
  readyLabel: string,
  aliases: string[] | undefined,
  prefix: string
): LabelRoute {
  if (!labelName) return { kind: "ignore" };
  if (isReadyLabel(labelName, readyLabel, aliases)) return { kind: "ready" };
  if (isHumanTeamLabel(labelName, senderType, prefix))
    return { kind: "team", teamLabel: labelName };
  return { kind: "ignore" };
}

function restrictToLabeledTeam(ownership: OwnershipMap, ctx: LabeledContext): OwnershipMap | null {
  const teamSlug = [...ownership.teamFiles.keys()].find(
    (team) => getLabelForTeam(ctx.teamsConfig, team, ctx.inputs.needsReviewPrefix) === ctx.teamLabel
  );
  if (!teamSlug) return null;
  return {
    teamFiles: new Map([[teamSlug, ownership.teamFiles.get(teamSlug)!]]),
    unownedFiles: [],
    defaultedFiles: ownership.defaultedFiles,
  };
}

export function shouldSkipDuplicateRouting(
  triggeringLabel: string,
  allLabels: string[],
  readyLabel: string,
  aliases: string[] = []
): string | null {
  const otherReady = allLabels.filter(
    (l) => l !== triggeringLabel && isReadyLabel(l, readyLabel, aliases)
  );
  if (otherReady.length === 0) return null;

  const allReady = [triggeringLabel, ...otherReady].sort((a, b) => {
    if (a === readyLabel) return -1;
    if (b === readyLabel) return 1;
    return a.localeCompare(b);
  });
  return allReady[0] !== triggeringLabel ? allReady[0] : null;
}

export interface LabeledContext {
  owner: string;
  repo: string;
  prNumber: number;
  baseBranch: string;
  prUrl: string;
  prTitle: string;
  author: string;
  additions: number;
  deletions: number;
  commits: number;
  labels: string[];
  teamLabel?: string;
  inputs: ActionInputs;
  capabilities: Capabilities;
  teamsConfig: OrgConfig;
  headSha?: string;
}

export interface ReviewContext {
  owner: string;
  repo: string;
  prNumber: number;
  prBody: string;
  prUrl: string;
  author: string;
  reviewer: string;
  inputs: ActionInputs;
  capabilities: Capabilities;
  teamsConfig: OrgConfig;
  headSha?: string;
}

export async function getSlackRefsWithFallback(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  prBody: string
): Promise<SlackMessageRef[]> {
  const refs = extractSlackRefsFromDescription(prBody);
  if (refs.length > 0) return refs;

  // Self-healing: check bot comment for legacy refs
  const existing = await findExistingComment(octokit, owner, repo, prNumber);
  if (!existing) return [];

  const legacyRefs = extractSlackRefs(existing.body);
  if (legacyRefs.length > 0) {
    try {
      const { data: freshPr } = await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: prNumber,
      });
      const updatedBody = embedSlackRefsInDescription(freshPr.body ?? "", legacyRefs);
      await octokit.rest.pulls.update({
        owner,
        repo,
        pull_number: prNumber,
        body: updatedBody,
      });
      core.info("Self-healed: migrated Slack refs from comment to PR description");
    } catch (error) {
      core.warning(
        `Failed to self-heal Slack refs: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  return legacyRefs;
}

/**
 * Keeps the markers that the reminders, the merge nudges and the DM replay store in the ownership
 * comment when the router writes a new body for it.
 */
function keepStoredMarkers(body: string, existing: { body: string } | null): string {
  if (!existing) return body;
  const reminder = extractReminderMarker(existing.body);
  const withReminder = reminder
    ? embedReminderMarker(body, reminder.readyAt, reminder.number)
    : body;
  const nudge = extractNudgeMarker(existing.body);
  const withNudge = nudge
    ? embedNudgeMarker(withReminder, nudge.approvedAt, nudge.number)
    : withReminder;
  const dmCursor = extractDmCursor(existing.body);
  return dmCursor ? embedDmCursor(withNudge, dmCursor) : withNudge;
}

export async function handleLabeled(octokit: Octokit, ctx: LabeledContext): Promise<void> {
  const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
    owner: ctx.owner,
    repo: ctx.repo,
    pull_number: ctx.prNumber,
  });
  const filenames = files.map((f: { filename: string }) => f.filename);
  const fileStatsMap = new Map<string, FileStats>();
  for (const f of files as Array<{ filename: string; additions: number; deletions: number }>) {
    fileStatsMap.set(f.filename, {
      filename: f.filename,
      additions: f.additions,
      deletions: f.deletions,
    });
  }
  core.info(`PR #${ctx.prNumber} has ${filenames.length} changed files`);

  const codeownersContent = await fetchCodeownersContent(
    octokit,
    ctx.owner,
    ctx.repo,
    ctx.baseBranch
  );

  if (codeownersContent === null) {
    const existingComment = await findExistingComment(octokit, ctx.owner, ctx.repo, ctx.prNumber);
    const warningBody = keepStoredMarkers(
      `${COMMENT_MARKER}\n⚠️ No \`.github/CODEOWNERS\` file found on the \`${ctx.baseBranch}\` branch. Review routing skipped.\n\nPlease add a CODEOWNERS file to enable automatic review routing.`,
      existingComment
    );
    await upsertComment(octokit, ctx.owner, ctx.repo, ctx.prNumber, warningBody, existingComment);
    core.warning("No CODEOWNERS file found, skipping review routing");
    return;
  }

  const entries = parseCodeowners(codeownersContent);
  const fullOwnership = mapFilesToTeams(filenames, entries);
  const ownership = ctx.teamLabel ? restrictToLabeledTeam(fullOwnership, ctx) : fullOwnership;
  if (!ownership) {
    core.info(`"${ctx.teamLabel}" matches no team that owns a file in PR #${ctx.prNumber}`);
    return;
  }

  const allFileStats = filenames
    .map((f) => fileStatsMap.get(f))
    .filter((s): s is FileStats => s !== undefined);

  core.info(
    `Found ${ownership.teamFiles.size} team(s), ${ownership.unownedFiles.length} unowned file(s)`
  );

  const channelIndividualOwners = new Map<string, Set<string>>();
  for (const [teamSlug, teamFileList] of ownership.teamFiles) {
    const slackChannel = getSlackChannel(ctx.teamsConfig, teamSlug);
    if (!slackChannel) continue;
    const teamFiles = new Set(teamFileList);
    const owners = [...ownership.defaultedFiles.entries()]
      .filter(([file]) => teamFiles.has(file))
      .flatMap(([, o]) => o);
    if (!channelIndividualOwners.has(slackChannel)) {
      channelIndividualOwners.set(slackChannel, new Set());
    }
    for (const owner of owners) {
      channelIndividualOwners.get(slackChannel)!.add(owner);
    }
  }

  const allLabelNames: string[] = [];
  const allTeamSlugs: string[] = [];
  const slackChannelsToNotify: Array<{ channel: string; individualOwners: string[] }> = [];

  for (const [teamSlug] of ownership.teamFiles) {
    const labelName = getLabelForTeam(ctx.teamsConfig, teamSlug, ctx.inputs.needsReviewPrefix);

    await ensureLabel(octokit, ctx.owner, ctx.repo, labelName, ctx.inputs.needsReviewLabelColor);
    allLabelNames.push(labelName);

    if (ctx.capabilities.hasOrgAccess) {
      allTeamSlugs.push(teamSlug);
    } else {
      core.info(`Skipping team review request for ${teamSlug} (no org access)`);
    }

    const slackChannel = getSlackChannel(ctx.teamsConfig, teamSlug);
    if (
      slackChannel &&
      ctx.inputs.slackToken &&
      !slackChannelsToNotify.some((c) => c.channel === slackChannel)
    ) {
      const individualOwners = [...(channelIndividualOwners.get(slackChannel) ?? [])];
      slackChannelsToNotify.push({ channel: slackChannel, individualOwners });
    }
  }

  try {
    await applyLabels(octokit, ctx.owner, ctx.repo, ctx.prNumber, allLabelNames);
  } catch (error) {
    core.warning(
      `Failed to apply labels: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (ctx.headSha) {
    // Pending teams are every Needs Review label on the PR, not only the ones this pass applied.
    const existingTeamLabels = ctx.labels.filter((l) =>
      l.startsWith(ctx.inputs.needsReviewPrefix + ":")
    );
    const pendingSlugs = [...new Set([...existingTeamLabels, ...allLabelNames])]
      .map((name) => resolveTeamSlugFromLabel(name, ctx.teamsConfig, ctx.inputs.needsReviewPrefix))
      .filter((slug): slug is string => slug !== undefined);
    if (pendingSlugs.length > 0) {
      await upsertReviewCheck(
        octokit,
        ctx.owner,
        ctx.repo,
        ctx.prNumber,
        ctx.headSha,
        pendingSlugs,
        false,
        reviewCheckEnabled(ctx.teamsConfig, ctx.repo)
      );
    }
  }

  if (allTeamSlugs.length > 0) {
    try {
      await octokit.rest.pulls.requestReviewers({
        owner: ctx.owner,
        repo: ctx.repo,
        pull_number: ctx.prNumber,
        team_reviewers: allTeamSlugs,
      });
      core.info(`Requested review from ${allTeamSlugs.length} team(s)`);
    } catch {
      core.warning("Batched requestReviewers failed, falling back to per-team calls");
      for (const slug of allTeamSlugs) {
        try {
          await octokit.rest.pulls.requestReviewers({
            owner: ctx.owner,
            repo: ctx.repo,
            pull_number: ctx.prNumber,
            team_reviewers: [slug],
          });
        } catch (error) {
          core.warning(
            `Failed to request review from team ${slug}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    }
  }

  const slackRefs: SlackMessageRef[] = [];
  const displayLabels = ctx.labels.filter(
    (l) =>
      !l.startsWith(ctx.inputs.needsReviewPrefix) &&
      !isReadyLabel(l, ctx.inputs.readyLabel, ctx.teamsConfig.ready_label_aliases)
  );

  for (const { channel, individualOwners } of slackChannelsToNotify) {
    const ref = await sendSlackNotification(ctx.inputs.slackToken, channel, {
      prUrl: ctx.prUrl,
      prTitle: ctx.prTitle,
      prNumber: ctx.prNumber,
      orgName: ctx.owner,
      repoName: ctx.repo,
      baseBranch: ctx.baseBranch,
      author: ctx.author,
      additions: ctx.additions,
      deletions: ctx.deletions,
      commits: ctx.commits,
      labels: displayLabels,
      allFiles: allFileStats,
      individualOwners,
      users: ctx.teamsConfig.users,
      icons: ctx.teamsConfig.reactions?.icons,
    });
    if (ref) {
      slackRefs.push(ref);
      const fnames = allFileStats.map((f) => f.filename);
      const emojis = getFileTypeEmojis(fnames, ctx.teamsConfig.reactions);
      await addSlackReactions(ctx.inputs.slackToken, ref, emojis);
    }
  }

  const existing = await findExistingComment(octokit, ctx.owner, ctx.repo, ctx.prNumber);
  const commentRefs = existing ? extractSlackRefs(existing.body) : [];
  const { data: currentPr } = await octokit.rest.pulls.get({
    owner: ctx.owner,
    repo: ctx.repo,
    pull_number: ctx.prNumber,
  });
  const descriptionRefs = extractSlackRefsFromDescription(currentPr.body ?? "");
  const mergedRefs = mergeSlackRefs(mergeSlackRefs(descriptionRefs, commentRefs), slackRefs);

  let commentBody = buildOwnershipComment(ownership, ctx.capabilities.hasOrgAccess);
  commentBody = embedSlackRefs(commentBody, mergedRefs);
  commentBody = keepStoredMarkers(commentBody, existing);
  await withRetry(() =>
    upsertComment(octokit, ctx.owner, ctx.repo, ctx.prNumber, commentBody, existing)
  );

  if (mergedRefs.length > 0) {
    try {
      const updatedBody = embedSlackRefsInDescription(currentPr.body ?? "", mergedRefs);
      await withRetry(() =>
        octokit.rest.pulls.update({
          owner: ctx.owner,
          repo: ctx.repo,
          pull_number: ctx.prNumber,
          body: updatedBody,
        })
      );
    } catch (error) {
      core.warning(
        `Failed to update PR description with Slack refs: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}

export async function handleReviewSubmitted(octokit: Octokit, ctx: ReviewContext): Promise<void> {
  if (!ctx.capabilities.hasOrgAccess) {
    core.info("Skipping label removal on approval (no org access)");
    return;
  }

  const { data: prLabels } = await octokit.rest.issues.listLabelsOnIssue({
    owner: ctx.owner,
    repo: ctx.repo,
    issue_number: ctx.prNumber,
  });

  const needsReviewLabels = prLabels.filter((l: { name: string }) =>
    l.name.startsWith(ctx.inputs.needsReviewPrefix + ":")
  );

  if (needsReviewLabels.length === 0) {
    core.info("No 'Needs Review' labels found on PR, nothing to remove");
    if (ctx.headSha) {
      await upsertReviewCheck(
        octokit,
        ctx.owner,
        ctx.repo,
        ctx.prNumber,
        ctx.headSha,
        [],
        false,
        reviewCheckEnabled(ctx.teamsConfig, ctx.repo)
      );
    }
    return;
  }

  const approvedChannels = new Set<string>();
  const removedLabelNames = new Set<string>();
  for (const label of needsReviewLabels) {
    const teamSlug = resolveTeamSlugFromLabel(
      label.name,
      ctx.teamsConfig,
      ctx.inputs.needsReviewPrefix
    );
    if (!teamSlug) continue;

    try {
      await octokit.rest.teams.getMembershipForUserInOrg({
        org: ctx.owner,
        team_slug: teamSlug,
        username: ctx.reviewer,
      });
      await removeLabel(octokit, ctx.owner, ctx.repo, ctx.prNumber, label.name);
      removedLabelNames.add(label.name);
      core.info(`Removed "${label.name}" — reviewer ${ctx.reviewer} is a member of ${teamSlug}`);
      const channel = getSlackChannel(ctx.teamsConfig, teamSlug);
      if (channel) approvedChannels.add(channel);
    } catch (error: unknown) {
      const httpError = error as { status?: number };
      if (httpError.status === 404) {
        core.debug(`Reviewer ${ctx.reviewer} is not a member of team ${teamSlug}`);
      } else {
        core.warning(
          `Error checking team membership for ${ctx.reviewer} in ${teamSlug}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  if (ctx.headSha) {
    const pendingSlugs = needsReviewLabels
      .filter((l: { name: string }) => !removedLabelNames.has(l.name))
      .map((l: { name: string }) =>
        resolveTeamSlugFromLabel(l.name, ctx.teamsConfig, ctx.inputs.needsReviewPrefix)
      )
      .filter((slug): slug is string => slug !== undefined);
    await upsertReviewCheck(
      octokit,
      ctx.owner,
      ctx.repo,
      ctx.prNumber,
      ctx.headSha,
      pendingSlugs,
      false,
      reviewCheckEnabled(ctx.teamsConfig, ctx.repo)
    );
  }

  if (approvedChannels.size > 0 && ctx.inputs.slackToken) {
    try {
      const refs = await getSlackRefsWithFallback(
        octokit,
        ctx.owner,
        ctx.repo,
        ctx.prNumber,
        ctx.prBody
      );
      if (refs.length === 0) {
        core.warning(
          "No Slack refs found for this PR — approval reaction skipped. This can happen if the initial routing run failed before persisting the Slack message reference."
        );
      }
      const emoji = getStatusEmoji("approved", ctx.teamsConfig.reactions);
      if (emoji) {
        for (const ref of refs) {
          if (approvedChannels.has(ref.channel)) {
            await addSlackReactions(ctx.inputs.slackToken, ref, [emoji]);
          }
        }
      }
    } catch (error) {
      core.warning(
        `Failed to add approval reaction: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}

/** Repos that subscribe to the AI review get new checks. Other repos only settle ones that exist. */
function reviewCheckEnabled(teamsConfig: OrgConfig, repo: string): boolean {
  return resolveAiReviewSettings(teamsConfig, repo) !== null;
}

export interface CheckSyncContext {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  inputs: ActionInputs;
  teamsConfig: OrgConfig;
}

/**
 * Rewrites the "Review Router" check on the current head from the PR's Needs Review labels.
 * Checks belong to a commit, so a push leaves the new head without one until this runs, and
 * labels removed by hand leave a queued check behind.
 */
export async function syncReviewCheck(octokit: Octokit, ctx: CheckSyncContext): Promise<void> {
  const { data: prLabels } = await octokit.rest.issues.listLabelsOnIssue({
    owner: ctx.owner,
    repo: ctx.repo,
    issue_number: ctx.prNumber,
  });
  const pendingSlugs = prLabels
    .filter((l: { name: string }) => l.name.startsWith(ctx.inputs.needsReviewPrefix + ":"))
    .map((l: { name: string }) =>
      resolveTeamSlugFromLabel(l.name, ctx.teamsConfig, ctx.inputs.needsReviewPrefix)
    )
    .filter((slug): slug is string => slug !== undefined);
  await upsertReviewCheck(
    octokit,
    ctx.owner,
    ctx.repo,
    ctx.prNumber,
    ctx.headSha,
    pendingSlugs,
    false,
    reviewCheckEnabled(ctx.teamsConfig, ctx.repo)
  );
}

export function resolveTeamSlugFromLabel(
  labelName: string,
  teamsConfig: OrgConfig,
  prefix: string
): string | undefined {
  for (const [slug, cfg] of Object.entries(teamsConfig.teams)) {
    if (cfg.label === labelName) {
      return slug;
    }
  }
  const suffix = labelName.replace(`${prefix}: `, "");
  if (!suffix) return undefined;
  return suffix.toLowerCase().replace(/\s+/g, "-");
}

export interface OpenedContext {
  owner: string;
  repo: string;
  prNumber: number;
  prTitle: string;
  author: string;
  isFork: boolean;
  isDraft: boolean;
  /** The gate's decision for this pull request, or null when the repository has no gate. */
  gateDecision?: GateDecision | null;
  inputs: ActionInputs;
  teamsConfig: OrgConfig;
}

export const EXTERNAL_CONTRIBUTION_LABEL = "external-contribution";

const DEPENDABOT_LOGIN = "dependabot[bot]";

/** A pull request that the gate passes has no one to wait for, so nobody has to review it. */
function gatePasses(decision: GateDecision | null | undefined): boolean {
  return decision?.conclusion === "success";
}

/** A pull request whose new versions only have to age passes on a later sweep without anyone. */
function gateCoolsDown(decision: GateDecision | null | undefined): boolean {
  return decision?.reason === "cooling-down";
}

async function addDependabotReadyLabel(
  octokit: Octokit,
  ctx: { owner: string; repo: string; prNumber: number; inputs: ActionInputs }
): Promise<void> {
  core.info(
    `Dependabot PR #${ctx.prNumber} needs a person, adding "${ctx.inputs.readyLabel}" label`
  );
  try {
    await octokit.rest.issues.addLabels({
      owner: ctx.owner,
      repo: ctx.repo,
      issue_number: ctx.prNumber,
      labels: [ctx.inputs.readyLabel],
    });
  } catch (error) {
    core.warning(
      `Failed to add label to dependabot PR #${ctx.prNumber}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export interface DependabotPushContext {
  owner: string;
  repo: string;
  prNumber: number;
  author: string;
  /** The names of the labels on the pull request. */
  labels: string[];
  gateDecision: GateDecision | null;
  /**
   * Route only a pull request that was never routed: no review label and no ownership comment.
   * The sweep sets it so that a label a person removed on purpose stays removed.
   */
  unroutedOnly?: boolean;
  inputs: ActionInputs;
  teamsConfig: OrgConfig;
}

/**
 * Routes a Dependabot pull request for review once the gate stops passing it, for example after a
 * person pushes to its branch or the scheduled sweep finds it blocked. At open, a pull request
 * that the gate passes is left unrouted. A pull request that only waits for its new versions to age
 * is never routed. A push writes the gate's current reason into the welcome comment of a routed
 * pull request or one that waits for age, and rewrites a reason the comment holds once the gate
 * passes it. The sweep writes a reason only as it routes.
 */
export async function handleDependabotPush(
  octokit: Octokit,
  ctx: DependabotPushContext
): Promise<void> {
  if (!ctx.teamsConfig.dependabot?.auto_label || ctx.author !== DEPENDABOT_LOGIN) return;
  if (!ctx.gateDecision) return;
  const alreadyRouted = ctx.labels.some((name) =>
    isReadyLabel(name, ctx.inputs.readyLabel, ctx.teamsConfig.ready_label_aliases)
  );
  if (gatePasses(ctx.gateDecision)) {
    // A reader may still see why the update waited, so say that the wait ended.
    if (!ctx.unroutedOnly) {
      await postGateReason(octokit, ctx.owner, ctx.repo, ctx.prNumber, ctx.gateDecision, {
        onlyIfPresent: true,
      });
    }
    return;
  }
  if (gateCoolsDown(ctx.gateDecision)) {
    // The sweep leaves the comment as it is: the age in the reason changes every hour.
    if (!ctx.unroutedOnly) {
      await postGateReason(octokit, ctx.owner, ctx.repo, ctx.prNumber, ctx.gateDecision);
    }
    return;
  }
  if (alreadyRouted) {
    // A push can change the reason, so the comment follows it. The sweep writes only as it routes.
    if (!ctx.unroutedOnly) {
      await postGateReason(octokit, ctx.owner, ctx.repo, ctx.prNumber, ctx.gateDecision);
    }
    return;
  }
  if (ctx.unroutedOnly) {
    const inReview = ctx.labels.some((name) => name.startsWith(`${ctx.inputs.needsReviewPrefix}:`));
    if (inReview) return;
    if (await findExistingComment(octokit, ctx.owner, ctx.repo, ctx.prNumber)) return;
  }
  await addDependabotReadyLabel(octokit, ctx);
  await postGateReason(octokit, ctx.owner, ctx.repo, ctx.prNumber, ctx.gateDecision);
}

export async function handleOpened(octokit: Octokit, ctx: OpenedContext): Promise<void> {
  await postJiraComment(
    octokit,
    ctx.owner,
    ctx.repo,
    ctx.prNumber,
    ctx.prTitle,
    ctx.teamsConfig.jira,
    ctx.inputs.jiraToken
  );

  if (ctx.teamsConfig.dependabot?.auto_label && ctx.author === DEPENDABOT_LOGIN) {
    if (gatePasses(ctx.gateDecision)) {
      core.info(`Dependabot PR #${ctx.prNumber} passes the gate, so it is not routed for review`);
      return;
    }
    if (ctx.gateDecision && gateCoolsDown(ctx.gateDecision)) {
      core.info(
        `Dependabot PR #${ctx.prNumber} waits for its new versions to age, so it is not routed yet`
      );
      await postGateReason(octokit, ctx.owner, ctx.repo, ctx.prNumber, ctx.gateDecision);
      return;
    }
    await addDependabotReadyLabel(octokit, ctx);
    if (ctx.gateDecision) {
      await postGateReason(octokit, ctx.owner, ctx.repo, ctx.prNumber, ctx.gateDecision);
    }
    return;
  }

  if (!ctx.teamsConfig.external_contributors?.auto_label) {
    core.info("External contributor auto-label is disabled or not configured");
    return;
  }

  if (!ctx.isFork) {
    core.info("PR is not from a fork, skipping external contributor auto-label");
    return;
  }

  const isMaintainer = await isRepoMaintainer(octokit, ctx.owner, ctx.repo, ctx.author);
  if (isMaintainer) {
    core.info(
      `Fork PR #${ctx.prNumber} opened by maintainer @${ctx.author}, skipping external-contribution label`
    );
    return;
  }

  const labels = ctx.isDraft
    ? [EXTERNAL_CONTRIBUTION_LABEL]
    : [EXTERNAL_CONTRIBUTION_LABEL, ctx.inputs.readyLabel];

  core.info(
    `Fork PR #${ctx.prNumber} detected (draft=${ctx.isDraft}), adding labels: ${labels.join(", ")}`
  );
  try {
    await octokit.rest.issues.addLabels({
      owner: ctx.owner,
      repo: ctx.repo,
      issue_number: ctx.prNumber,
      labels,
    });
  } catch (error) {
    core.warning(
      `Failed to add labels to fork PR #${ctx.prNumber}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const message = ctx.teamsConfig.external_contributors?.message;
  if (message) {
    await postExternalComment(octokit, ctx.owner, ctx.repo, ctx.prNumber, message);
  }
}

export interface ReadyForReviewContext {
  owner: string;
  repo: string;
  prNumber: number;
  author: string;
  isFork: boolean;
  /** The names of the labels on the pull request. */
  labels: string[];
  inputs: ActionInputs;
  teamsConfig: OrgConfig;
}

/**
 * Adds the ready label when a draft is marked ready, which routes the PR. A PR from a fork gets
 * it only when `external_contributors.auto_label` is on and its author has no write access.
 */
export async function handleReadyForReview(
  octokit: Octokit,
  ctx: ReadyForReviewContext
): Promise<void> {
  // The gate decides whether a person has to review a Dependabot PR, so a draft toggle must not route it.
  if (ctx.author === DEPENDABOT_LOGIN) {
    core.info(`PR #${ctx.prNumber} is from Dependabot, leaving its routing to the gate`);
    return;
  }

  const alreadyRouted = ctx.labels.some((name) =>
    isReadyLabel(name, ctx.inputs.readyLabel, ctx.teamsConfig.ready_label_aliases)
  );
  if (alreadyRouted) {
    core.info(`PR #${ctx.prNumber} already has a ready label`);
    return;
  }

  if (ctx.isFork) {
    if (!ctx.teamsConfig.external_contributors?.auto_label) {
      core.info("External contributor auto-label is disabled or not configured");
      return;
    }

    const isMaintainer = await isRepoMaintainer(octokit, ctx.owner, ctx.repo, ctx.author);
    if (isMaintainer) {
      core.info(
        `Fork PR #${ctx.prNumber} opened by maintainer @${ctx.author}, skipping external-contribution ready label`
      );
      return;
    }
  }

  core.info(`PR #${ctx.prNumber} marked ready, adding "${ctx.inputs.readyLabel}" label`);
  try {
    await octokit.rest.issues.addLabels({
      owner: ctx.owner,
      repo: ctx.repo,
      issue_number: ctx.prNumber,
      labels: [ctx.inputs.readyLabel],
    });
  } catch (error) {
    core.warning(
      `Failed to add label to PR #${ctx.prNumber}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export interface ClosedContext {
  owner: string;
  repo: string;
  prNumber: number;
  prBody: string;
  merged: boolean;
  inputs: ActionInputs;
  teamsConfig: OrgConfig;
  headSha?: string;
}

export async function handleClosed(octokit: Octokit, ctx: ClosedContext): Promise<void> {
  if (ctx.headSha) {
    await upsertReviewCheck(
      octokit,
      ctx.owner,
      ctx.repo,
      ctx.prNumber,
      ctx.headSha,
      [],
      true,
      reviewCheckEnabled(ctx.teamsConfig, ctx.repo)
    );
  }

  if (!ctx.merged) {
    core.info("PR was closed without merging, skipping label cleanup");
    if (ctx.inputs.slackToken) {
      try {
        const refs = await getSlackRefsWithFallback(
          octokit,
          ctx.owner,
          ctx.repo,
          ctx.prNumber,
          ctx.prBody
        );
        const emoji = getStatusEmoji("closed", ctx.teamsConfig.reactions);
        if (emoji) {
          for (const ref of refs) {
            await addSlackReactions(ctx.inputs.slackToken, ref, [emoji]);
          }
        }
      } catch (error) {
        core.warning(
          `Failed to add closed reaction: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    return;
  }

  const { data: labels } = await octokit.rest.issues.listLabelsOnIssue({
    owner: ctx.owner,
    repo: ctx.repo,
    issue_number: ctx.prNumber,
  });

  const configuredLabels = new Set(Object.values(ctx.teamsConfig.teams).map((t) => t.label));
  const labelsToRemove = labels
    .filter(
      (l) =>
        isReadyLabel(l.name, ctx.inputs.readyLabel, ctx.teamsConfig.ready_label_aliases) ||
        l.name.startsWith(ctx.inputs.needsReviewPrefix + ":") ||
        configuredLabels.has(l.name)
    )
    .map((l) => l.name);

  for (const labelName of labelsToRemove) {
    try {
      await removeLabel(octokit, ctx.owner, ctx.repo, ctx.prNumber, labelName);
    } catch (error: unknown) {
      const httpError = error as { status?: number };
      if (httpError.status === 404) {
        core.debug(`Label "${labelName}" already removed`);
      } else {
        core.warning(
          `Failed to remove label "${labelName}": ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  if (labelsToRemove.length > 0) {
    core.info(`Cleaned up ${labelsToRemove.length} label(s) from merged PR #${ctx.prNumber}`);
  }

  if (ctx.inputs.slackToken) {
    try {
      const refs = await getSlackRefsWithFallback(
        octokit,
        ctx.owner,
        ctx.repo,
        ctx.prNumber,
        ctx.prBody
      );
      const emoji = getStatusEmoji("merged", ctx.teamsConfig.reactions);
      if (emoji) {
        for (const ref of refs) {
          await addSlackReactions(ctx.inputs.slackToken, ref, [emoji]);
        }
      }
    } catch (error) {
      core.warning(
        `Failed to add merged reaction: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}

/**
 * Formats a GitHub login for Slack: a mention when the login has a Slack user, otherwise a link
 * to its GitHub page. Bot logins link to the app page, because github.com/<name>[bot] does not resolve.
 */
export function formatGitHubUser(login: string, users: Record<string, string> | undefined): string {
  const slackId = findSlackId(users, login);
  if (slackId) return `<@${slackId}>`;
  const botSuffix = "[bot]";
  const page = login.endsWith(botSuffix) ? `apps/${login.slice(0, -botSuffix.length)}` : login;
  return `<https://github.com/${page}|${login}>`;
}

/** Looks up a Slack user by GitHub login, ignoring case as GitHub does. */
function findSlackId(users: Record<string, string> | undefined, login: string): string | undefined {
  const key = Object.keys(users ?? {}).find((k) => k.toLowerCase() === login.toLowerCase());
  return key === undefined ? undefined : users?.[key];
}

/**
 * Looks up the Slack user of a person who works on the PR: a reviewer, an assignee, or an author
 * the merge queue took in. A login with no Slack user is noted, so the run can report the
 * notifications it skipped. Authors of comments and the targets of mentions are not looked up
 * here, because they can be bots or contributors from outside the org.
 */
function findTeamMemberSlackId(
  users: Record<string, string> | undefined,
  login: string
): string | undefined {
  const slackId = findSlackId(users, login);
  if (slackId === undefined) noteUnmapped(login);
  return slackId;
}

/** The emoji name of a DM type: the team config override, else the standard emoji. */
function iconOf(teamsConfig: OrgConfig, name: keyof NotificationIcons): string {
  return teamsConfig.reactions?.icons?.[name] ?? DEFAULT_ICONS[name];
}

interface CommentRecipient {
  login: string;
  slackId: string;
  /** The first line of the DM. */
  headline: string;
  /** Linked as the call to action in place of the pull request. */
  commentUrl?: string;
  commentLabel?: string;
  threadText: string;
}

/**
 * Whether a review comment has the lowest id among the comments of its review. A review with many
 * inline comments starts one run per comment, and only the first one tells the author and the
 * assignees. A comment outside a review, or a failed read, counts as first, so a DM is never lost.
 */
export async function isFirstCommentOfReview(
  octokit: Octokit,
  params: {
    owner: string;
    repo: string;
    prNumber: number;
    reviewId: number | null | undefined;
    commentId: number;
  }
): Promise<boolean> {
  if (!params.reviewId) return true;
  try {
    const comments = await octokit.paginate(octokit.rest.pulls.listCommentsForReview, {
      owner: params.owner,
      repo: params.repo,
      pull_number: params.prNumber,
      review_id: params.reviewId,
      per_page: 100,
    });
    return comments.every((c) => c.id >= params.commentId);
  } catch (error) {
    core.warning(
      `Failed to read the comments of review ${params.reviewId}: ${error instanceof Error ? error.message : String(error)}`
    );
    return true;
  }
}

export async function handleComment(octokit: Octokit, ctx: CommentContext): Promise<void> {
  if (!ctx.inputs.slackToken) {
    core.debug("No Slack token provided, skipping thread notification");
    return;
  }

  const person = formatGitHubUser(ctx.commenter, ctx.teamsConfig.users);
  const readLink = ctx.commentUrl ? ` <${ctx.commentUrl}|View comment>.` : "";
  const commentUrl = ctx.commentUrl || undefined;

  const recipients: CommentRecipient[] = [];

  // The author's own comment tells the author and the assignees nothing, but it can mention others.
  // A requested-changes summary tells the author the verdict, because the inline comments of the
  // review say "comment". The assignees and everyone else hear of it only by a mention.
  const ownComment = ctx.commenter === ctx.author;
  const mentionsOnly = ownComment || ctx.kind === "changes_requested" || ctx.mentionsOnly === true;

  const authorSlackId = findSlackId(ctx.teamsConfig.users, ctx.author);
  if (authorSlackId && ctx.kind === "changes_requested" && !ownComment && !ctx.mentionsOnly) {
    const icon = iconOf(ctx.teamsConfig, "changes_requested");
    recipients.push({
      login: ctx.author,
      slackId: authorSlackId,
      headline: `:${icon}: *Changes requested* by ${person}`,
      commentUrl,
      commentLabel: "View review",
      threadText: `:${icon}: <@${authorSlackId}>, ${person} requested changes.${
        ctx.commentUrl ? ` <${ctx.commentUrl}|View review>.` : ""
      }`,
    });
  }
  if (authorSlackId && !mentionsOnly) {
    const approved = ctx.kind === "review" && ctx.commentUrl === "";
    const icon = iconOf(ctx.teamsConfig, approved ? "approved" : "comment");
    recipients.push({
      login: ctx.author,
      slackId: authorSlackId,
      headline: approved
        ? `:${icon}: *Approved* by ${person}`
        : `:${icon}: *Comment* from ${person}`,
      commentUrl,
      threadText: approved
        ? `:${icon}: <@${authorSlackId}>, ${person} approved your pull request.`
        : `:${icon}: <@${authorSlackId}>, ${person} commented on your pull request.${readLink}`,
    });
  }

  if (ctx.kind !== "review" && !mentionsOnly) {
    const icon = iconOf(ctx.teamsConfig, "assigned");
    for (const assignee of ctx.assignees) {
      if (assignee === ctx.commenter || assignee === ctx.author) continue;
      const slackId = findTeamMemberSlackId(ctx.teamsConfig.users, assignee);
      if (!slackId || recipients.some((r) => r.slackId === slackId)) continue;
      recipients.push({
        login: assignee,
        slackId,
        headline: `:${icon}: *Comment* from ${person} on a pull request assigned to you`,
        commentUrl,
        threadText: `:${icon}: <@${slackId}>, ${person} commented on your assigned pull request.${readLink}`,
      });
    }
  }

  const mentionIcon = iconOf(ctx.teamsConfig, "mention");
  for (const login of extractMentions(ctx.body)) {
    if (login.toLowerCase() === ctx.commenter.toLowerCase()) continue;
    const slackId = findSlackId(ctx.teamsConfig.users, login);
    if (!slackId || recipients.some((r) => r.slackId === slackId)) continue;
    recipients.push({
      login,
      slackId,
      headline: `:${mentionIcon}: *Mention* from ${person}`,
      commentUrl,
      threadText: `:${mentionIcon}: <@${slackId}>, ${person} mentioned you.${readLink}`,
    });
  }

  await notifyRecipients(octokit, ctx, recipients);
}

/** Tells a person that someone asked them, by name, to review the PR. Teams are not handled here. */
export async function handleReviewRequested(
  octokit: Octokit,
  ctx: ReviewRequestContext
): Promise<void> {
  if (!ctx.inputs.slackToken) {
    core.debug("No Slack token provided, skipping review request notification");
    return;
  }
  if (ctx.reviewer.toLowerCase() === ctx.requester.toLowerCase()) return;

  const slackId = findTeamMemberSlackId(ctx.teamsConfig.users, ctx.reviewer);
  if (!slackId) {
    core.debug(`No Slack user for ${ctx.reviewer}, skipping review request notification`);
    return;
  }

  const person = formatGitHubUser(ctx.requester, ctx.teamsConfig.users);
  const icon = iconOf(ctx.teamsConfig, "review_requested");
  await notifyRecipients(octokit, ctx, [
    {
      login: ctx.reviewer,
      slackId,
      headline: `:${icon}: *Review requested* by ${person}`,
      threadText: `:${icon}: <@${slackId}>, ${person} requested your review.`,
    },
  ]);
}

/** Tells the people named with @login in the description of a PR that was just opened. */
export async function handleDescriptionMentions(
  octokit: Octokit,
  ctx: DescriptionContext
): Promise<void> {
  if (!ctx.inputs.slackToken) {
    core.debug("No Slack token provided, skipping description mention notifications");
    return;
  }

  const person = formatGitHubUser(ctx.author, ctx.teamsConfig.users);
  const icon = iconOf(ctx.teamsConfig, "description_mention");
  const recipients: CommentRecipient[] = [];
  for (const login of extractMentions(ctx.prBody)) {
    if (login.toLowerCase() === ctx.author.toLowerCase()) continue;
    const slackId = findSlackId(ctx.teamsConfig.users, login);
    if (!slackId || recipients.some((r) => r.slackId === slackId)) continue;
    recipients.push({
      login,
      slackId,
      headline: `:${icon}: *Mention* from ${person}`,
      threadText: `:${icon}: <@${slackId}>, ${person} mentioned you.`,
    });
  }
  await notifyRecipients(octokit, ctx, recipients);
}

/** Tells a person that someone assigned the PR to them. */
export async function handleAssigned(octokit: Octokit, ctx: AssignedContext): Promise<void> {
  if (!ctx.inputs.slackToken) {
    core.debug("No Slack token provided, skipping assignment notification");
    return;
  }
  if (ctx.assignee.toLowerCase() === ctx.assigner.toLowerCase()) return;

  const slackId = findTeamMemberSlackId(ctx.teamsConfig.users, ctx.assignee);
  if (!slackId) return;

  const person = formatGitHubUser(ctx.assigner, ctx.teamsConfig.users);
  const icon = iconOf(ctx.teamsConfig, "assigned");
  await notifyRecipients(octokit, ctx, [
    {
      login: ctx.assignee,
      slackId,
      headline: `:${icon}: *Assigned* to you by ${person}`,
      threadText: `:${icon}: <@${slackId}>, ${person} assigned you.`,
    },
  ]);
}

/** The review states that decide where a reviewer stands. A plain comment review changes nothing. */
const STANDING_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

export interface StandingReview {
  login: string;
  state: string;
  commitId: string;
}

/**
 * Where each reviewer stands, keyed by lowercase login. The API lists reviews oldest first, so
 * the last standing review of a person wins.
 */
export function standingReviews(
  reviews: Awaited<ReturnType<Octokit["rest"]["pulls"]["listReviews"]>>["data"]
): Map<string, StandingReview> {
  const standing = new Map<string, StandingReview>();
  for (const review of reviews) {
    const login = review.user?.login;
    if (!login || !STANDING_STATES.has(review.state)) continue;
    standing.set(login.toLowerCase(), {
      login,
      state: review.state,
      commitId: review.commit_id ?? "",
    });
  }
  return standing;
}

interface PullCommit {
  sha: string;
  author?: { login?: string; type?: string } | null;
}

function isBotCommit(commit: PullCommit): boolean {
  return commit.author?.type === "Bot" || commit.author?.login?.endsWith("[bot]") === true;
}

/**
 * True when every commit after the reviewed one, up to and including the previous head, came from
 * a bot. A bot's push sends no DM, so the first push of a person after it is still the first one
 * the reviewer hears about. A reviewed commit that left the PR, as after a force push, can't be
 * placed, so it counts as not.
 */
function onlyBotCommitsBetween(commits: PullCommit[], reviewed: string, before: string): boolean {
  const from = commits.findIndex((c) => c.sha === reviewed);
  const to = commits.findIndex((c) => c.sha === before);
  if (from < 0 || to <= from) return false;
  return commits.slice(from + 1, to + 1).every(isBotCommit);
}

/**
 * Tells each reviewer whose request for changes is still standing on the commit before this push
 * that new commits arrived. A later push finds a newer head, so one review gets one DM per
 * reviewer however often the author pushes. Commits that bots pushed in between don't count.
 */
export async function handleReviewedPush(
  octokit: Octokit,
  ctx: ReviewedPushContext
): Promise<void> {
  if (!ctx.inputs.slackToken) {
    core.debug("No Slack token provided, skipping push notification");
    return;
  }

  let reviews;
  try {
    reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
      owner: ctx.owner,
      repo: ctx.repo,
      pull_number: ctx.prNumber,
      per_page: 100,
    });
  } catch (error) {
    core.warning(
      `Failed to read the reviews of PR #${ctx.prNumber}: ${error instanceof Error ? error.message : String(error)}`
    );
    return;
  }

  const standing = standingReviews(reviews);

  const person = formatGitHubUser(ctx.pusher, ctx.teamsConfig.users);
  const icon = iconOf(ctx.teamsConfig, "new_commits");
  const recipients: CommentRecipient[] = [];
  // Read once, and only when a review is not on the previous head. A failed read leaves it empty.
  let commits: PullCommit[] | undefined;
  for (const { login, state, commitId } of standing.values()) {
    if (state !== "CHANGES_REQUESTED") continue;
    if (login.toLowerCase() === ctx.pusher.toLowerCase()) continue;
    if (login.toLowerCase() === ctx.author.toLowerCase()) continue;
    if (commitId !== ctx.before) {
      if (commits === undefined) {
        try {
          commits = await octokit.paginate(octokit.rest.pulls.listCommits, {
            owner: ctx.owner,
            repo: ctx.repo,
            pull_number: ctx.prNumber,
            per_page: 100,
          });
        } catch (error) {
          core.warning(
            `Failed to read the commits of PR #${ctx.prNumber}: ${error instanceof Error ? error.message : String(error)}`
          );
          commits = [];
        }
      }
      if (!onlyBotCommitsBetween(commits, commitId, ctx.before)) continue;
    }
    const slackId = findTeamMemberSlackId(ctx.teamsConfig.users, login);
    if (!slackId) continue;
    recipients.push({
      login,
      slackId,
      headline: `:${icon}: *New commits* from ${person}, where you requested changes`,
      threadText: `:${icon}: <@${slackId}>, ${person} pushed new commits, where you requested changes.`,
    });
  }
  await notifyRecipients(octokit, ctx, recipients);
}

/** Removals that follow a merge are not news, because the PR is done. */
const MERGED_REASONS = new Set(["MERGE", "ALREADY_MERGED"]);

const DEQUEUE_REASONS: Record<string, string> = {
  CI_FAILURE: "the queue checks failed",
  CI_TIMEOUT: "the queue checks timed out",
  MERGE_CONFLICT: "of a merge conflict",
  BRANCH_PROTECTIONS: "it no longer meets the branch rules",
  QUEUE_CLEARED: "the queue was cleared",
  ROLL_BACK: "the queue rolled back",
  GIT_TREE_INVALID: "the merge commit could not be built",
  INVALID_MERGE_COMMIT: "the merge commit could not be built",
};

/** Tells the author that the merge queue took the PR out before it merged. */
export async function handleDequeued(octokit: Octokit, ctx: DequeuedContext): Promise<void> {
  if (!ctx.inputs.slackToken) {
    core.debug("No Slack token provided, skipping merge queue removal notification");
    return;
  }
  if (MERGED_REASONS.has(ctx.reason)) return;
  const byAuthor = ctx.remover.toLowerCase() === ctx.author.toLowerCase();
  if (ctx.reason === "MANUAL" && byAuthor) return;

  const slackId = findTeamMemberSlackId(ctx.teamsConfig.users, ctx.author);
  if (!slackId) return;

  const why =
    ctx.reason === "MANUAL"
      ? `${formatGitHubUser(ctx.remover, ctx.teamsConfig.users)} removed it`
      : (DEQUEUE_REASONS[ctx.reason] ?? "the reason is unknown");
  const icon = iconOf(ctx.teamsConfig, "dequeued");
  await notifyRecipients(octokit, ctx, [
    {
      login: ctx.author,
      slackId,
      headline: `:${icon}: *Left the merge queue*: ${why}`,
      threadText: `:${icon}: <@${slackId}>, your pull request left the merge queue: ${why}.`,
    },
  ]);
}

/** Sends each recipient a DM, and a reply in the PR's Slack thread when DMs are off or the DM fails. */
async function notifyRecipients(
  octokit: Octokit,
  ctx: Pick<
    ReviewRequestContext,
    "owner" | "repo" | "prNumber" | "prBody" | "prUrl" | "prTitle" | "inputs" | "teamsConfig"
  >,
  recipients: CommentRecipient[]
): Promise<void> {
  if (recipients.length === 0) {
    core.debug("No recipients with Slack IDs found, skipping notifications");
    return;
  }

  const client = new WebClient(ctx.inputs.slackToken);
  const needsThreadReply: CommentRecipient[] = [];
  for (const recipient of recipients) {
    const dmSent =
      isDmEnabled(ctx.teamsConfig) &&
      (await sendSlackDm(client, recipient.slackId, {
        headline: recipient.headline,
        commentUrl: recipient.commentUrl,
        commentLabel: recipient.commentLabel,
        prUrl: ctx.prUrl,
        prTitle: ctx.prTitle,
        prNumber: ctx.prNumber,
        orgName: ctx.owner,
        repoName: ctx.repo,
        icons: ctx.teamsConfig.reactions?.icons,
      }));
    if (dmSent) {
      core.info(`Sent Slack DM to ${recipient.login} for PR #${ctx.prNumber}`);
    } else {
      needsThreadReply.push(recipient);
    }
  }
  if (needsThreadReply.length === 0) return;

  const refs = await getSlackRefsWithFallback(
    octokit,
    ctx.owner,
    ctx.repo,
    ctx.prNumber,
    ctx.prBody
  );
  if (refs.length === 0) {
    core.debug("No Slack refs found, skipping thread notification");
    return;
  }

  for (const ref of refs) {
    try {
      const muted = await isSlackMessageMuted(client, ref.channel, ref.ts);
      if (muted) {
        core.debug(`Slack message in ${ref.channel} is muted, skipping thread reply`);
        continue;
      }
      for (const { threadText } of needsThreadReply) {
        await postSlackThreadReply(client, ref.channel, ref.ts, threadText);
      }
      core.info(
        `Posted ${needsThreadReply.length} thread reply(s) in ${ref.channel} for PR #${ctx.prNumber}`
      );
    } catch (error) {
      core.warning(
        `Failed to post thread reply in ${ref.channel}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}

export function getFileTypeEmojis(filenames: string[], config?: ReactionsConfig): string[] {
  if (!config?.enabled || !config.file_types) return [];

  const fileTypeMap = config.file_types;
  const emojis = new Set<string>();
  for (const filename of filenames) {
    const lower = filename.toLowerCase();
    if (lower.includes(".github/workflows/")) {
      const emoji = fileTypeMap["github-actions"];
      if (emoji) emojis.add(emoji);
      continue;
    }
    if (lower.endsWith("dockerfile") || lower.endsWith(".dockerignore")) {
      const emoji = fileTypeMap["dockerfile"];
      if (emoji) emojis.add(emoji);
      continue;
    }
    if (lower.endsWith("makefile")) {
      const emoji = fileTypeMap["makefile"];
      if (emoji) emojis.add(emoji);
      continue;
    }
    const ext = lower.split(".").pop() ?? "";
    const emoji = fileTypeMap[ext];
    if (emoji) emojis.add(emoji);
  }
  return [...emojis];
}

export function getStatusEmoji(
  name: "approved" | "merged" | "closed",
  config?: ReactionsConfig
): string | null {
  if (!config?.enabled) return null;
  const defaults: Record<string, string> = {
    approved: "white_check_mark",
    merged: "heavy_check_mark",
    closed: "no_entry_sign",
  };
  return config[name] ?? defaults[name];
}
