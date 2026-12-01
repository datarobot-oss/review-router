import * as core from "@actions/core";
import { embedReminderMarker, extractReminderMarker, findExistingComment } from "./comment";
import { getSlackChannel, humanizeSlug } from "./config";
import { resolveTeamSlugFromLabel, isReadyLabel, standingReviews } from "./router";
import { reminderNumber, resolveReminders } from "./schedule";
import { sendSlackReminder } from "./slack";
import { ActionInputs, OrgConfig, Octokit, RemindersConfig } from "./types";

export interface ReminderContext {
  owner: string;
  repo: string;
  inputs: ActionInputs;
  teamsConfig: OrgConfig;
  /** The reminders block of the repo's policy file. It overrides the org settings key by key. */
  repoReminders?: Partial<RemindersConfig>;
}

export async function handleSchedule(octokit: Octokit, ctx: ReminderContext): Promise<void> {
  const settings = resolveReminders(ctx.teamsConfig.reminders, ctx.repoReminders);
  if (!settings.enabled) {
    core.info("Reminders are disabled or not configured, skipping");
    return;
  }

  if (!ctx.inputs.slackToken) {
    core.warning(
      "Reminders are enabled but no Slack token is configured -- no reminders will be sent"
    );
    return;
  }

  const staleMs = settings.staleHours * 60 * 60 * 1000;
  const staleThreshold = new Date(Date.now() - staleMs);

  let openIssues;
  try {
    openIssues = await octokit.paginate(octokit.rest.issues.listForRepo, {
      owner: ctx.owner,
      repo: ctx.repo,
      state: "open",
      per_page: 100,
    });
  } catch (error) {
    core.warning(
      `Failed to list open issues for reminders: ${error instanceof Error ? error.message : String(error)}`
    );
    return;
  }

  let remindedCount = 0;

  for (const issue of openIssues) {
    if (!issue.pull_request) continue;

    const issueLabels = (issue.labels ?? []).filter(
      (l): l is { name: string } => typeof l === "object" && l !== null && "name" in l
    );

    const hasReadyLabel = issueLabels.some((l) =>
      isReadyLabel(l.name, ctx.inputs.readyLabel, ctx.teamsConfig.ready_label_aliases)
    );
    if (!hasReadyLabel) continue;

    const needsReviewLabels = issueLabels.filter((l) =>
      l.name.startsWith(ctx.inputs.needsReviewPrefix + ":")
    );
    if (needsReviewLabels.length === 0) continue;

    if (issue.draft) {
      core.debug(`PR #${issue.number}: Draft, skipping reminder`);
      continue;
    }

    const readyAt = await getReadyForReviewTime(octokit, ctx.owner, ctx.repo, issue.number, [
      ctx.inputs.readyLabel,
      ...(ctx.teamsConfig.ready_label_aliases ?? []),
    ]);

    if (readyAt === null) {
      core.info(`PR #${issue.number}: Could not determine review request time, skipping reminder`);
      continue;
    }

    if (readyAt > staleThreshold) {
      core.debug(
        `PR #${issue.number}: Review requested recently (${readyAt.toISOString()}), skipping`
      );
      continue;
    }

    if (await hasStandingChangesRequest(octokit, ctx.owner, ctx.repo, issue.number)) {
      core.debug(`PR #${issue.number}: Changes requested, waiting on the author, skipping`);
      continue;
    }

    const ageMs = Date.now() - readyAt.getTime();
    const number = reminderNumber(ageMs - staleMs, settings.intervalHours);
    if (
      number !== undefined &&
      !(await claimReminder(octokit, ctx, issue.number, readyAt, number))
    ) {
      continue;
    }
    const ageDays = Math.floor(ageMs / (1000 * 60 * 60 * 24));
    const ageHours = Math.floor((ageMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    const ageDisplay =
      ageDays > 0
        ? `${ageDays} day${ageDays === 1 ? "" : "s"}`
        : `${ageHours} hour${ageHours === 1 ? "" : "s"}`;

    const notifiedChannels = new Set<string>();
    for (const label of needsReviewLabels) {
      const teamSlug = resolveTeamSlugFromLabel(
        label.name,
        ctx.teamsConfig,
        ctx.inputs.needsReviewPrefix
      );
      if (!teamSlug) continue;

      const slackChannel = getSlackChannel(ctx.teamsConfig, teamSlug);
      if (slackChannel && ctx.inputs.slackToken && !notifiedChannels.has(slackChannel)) {
        notifiedChannels.add(slackChannel);
        await sendSlackReminder(ctx.inputs.slackToken, slackChannel, {
          prUrl: issue.html_url ?? "",
          prTitle: issue.title ?? "",
          prNumber: issue.number,
          orgName: ctx.owner,
          repoName: ctx.repo,
          teamName: humanizeSlug(teamSlug),
          ageDisplay,
          icons: ctx.teamsConfig.reactions?.icons,
        });
        remindedCount++;
      }
    }
  }

  core.info(`Sent ${remindedCount} reminder(s) for stale PRs`);
}

/**
 * Records the reminder number in the ownership comment of the PR and returns true when that
 * reminder is due. The number is written before the Slack message goes out: a failed write
 * skips the reminder, where the other order would repeat it on every run.
 */
async function claimReminder(
  octokit: Octokit,
  ctx: ReminderContext,
  prNumber: number,
  readyAt: Date,
  number: number
): Promise<boolean> {
  try {
    const comment = await findExistingComment(octokit, ctx.owner, ctx.repo, prNumber);
    if (!comment) {
      core.info(`PR #${prNumber}: No ownership comment to record the reminder in, skipping`);
      return false;
    }
    const readyAtIso = readyAt.toISOString();
    const recorded = extractReminderMarker(comment.body);
    if (recorded?.readyAt === readyAtIso && recorded.number >= number) {
      core.debug(`PR #${prNumber}: Reminder ${number} already sent, skipping`);
      return false;
    }
    await octokit.rest.issues.updateComment({
      owner: ctx.owner,
      repo: ctx.repo,
      comment_id: comment.id,
      body: embedReminderMarker(comment.body, readyAtIso, number),
    });
    return true;
  } catch (error) {
    core.warning(
      `Failed to record the reminder for PR #${prNumber}: ${error instanceof Error ? error.message : String(error)}`
    );
    return false;
  }
}

/**
 * True when a reviewer's latest standing review requests changes, so the PR waits on its author.
 * A failed read counts as false: a reminder that may be redundant beats a silent PR.
 */
async function hasStandingChangesRequest(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number
): Promise<boolean> {
  try {
    const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
      owner,
      repo,
      pull_number: prNumber,
      per_page: 100,
    });
    return [...standingReviews(reviews).values()].some((r) => r.state === "CHANGES_REQUESTED");
  } catch (error) {
    core.warning(
      `Failed to read the reviews of PR #${prNumber}: ${error instanceof Error ? error.message : String(error)}`
    );
    return false;
  }
}

async function getReadyForReviewTime(
  octokit: Octokit,
  owner: string,
  repo: string,
  issueNumber: number,
  readyLabels: string[]
): Promise<Date | null> {
  try {
    const events = await octokit.paginate(octokit.rest.issues.listEvents, {
      owner,
      repo,
      issue_number: issueNumber,
      per_page: 100,
    });

    let latest: Date | null = null;
    for (const event of events) {
      const label = "label" in event ? event.label : undefined;
      if (event.event === "labeled" && label && readyLabels.includes(label.name)) {
        const eventDate = new Date(event.created_at);
        if (!latest || eventDate > latest) {
          latest = eventDate;
        }
      }
    }
    return latest;
  } catch (error) {
    core.warning(
      `Failed to fetch label events for PR #${issueNumber}: ${error instanceof Error ? error.message : String(error)}`
    );
    return null;
  }
}
