import * as core from "@actions/core";
import * as github from "@actions/github";
import {
  handleLabeled,
  handleReviewSubmitted,
  handleOpened,
  handleDependabotPush,
  handleReadyForReview,
  handleClosed,
  handleComment,
  isFirstCommentOfReview,
  handleReviewRequested,
  handleDescriptionMentions,
  handleReviewedPush,
  handleAssigned,
  handleDequeued,
  syncReviewCheck,
  classifyLabel,
  shouldSkipDuplicateRouting,
} from "./router";
import { isRouterComment } from "./comment";
import { notifiesAnyone } from "./mentions";
import { reportUnmapped } from "./unmapped";
import { handleApprovedNudges } from "./approved";
import { handleSchedule } from "./reminders";
import { reconcileOpenPulls } from "./reconcile";
import { detectCapabilities } from "./auth";
import { quotaLow, readQuota } from "./rate-limit";
import { readRepoReminders } from "./schedule";
import { loadTeamsConfigForOrg } from "./config";
import { ActionInputs } from "./types";
import { runAiReviewSafely } from "./ai-review";
import { isAiReviewCommand } from "./ai-review/trigger";
import { DEPENDABOT_LOGIN } from "./gate/decide";
import { GateEvent, runGate, SweptDecision } from "./gate/run";

async function run(): Promise<void> {
  const githubToken = core.getInput("github-token");
  if (!githubToken) {
    core.notice(
      "No github-token provided — skipping. This is expected for fork PR events where secrets are unavailable."
    );
    return;
  }

  const mode = core.getInput("mode") || "router";
  if (mode !== "router" && mode !== "gate") {
    core.setFailed(`Unknown mode "${mode}". Use "router" or "gate".`);
    return;
  }
  // Under its own App the gate must read only that App's earlier results, so the ID is required.
  const gateAppId = mode === "gate" ? Number(core.getInput("gate-app-id")) : undefined;
  if (mode === "gate" && !(Number.isInteger(gateAppId) && (gateAppId ?? 0) > 0)) {
    core.setFailed(
      'Mode "gate" needs gate-app-id, the numeric ID of the App that posts the result.'
    );
    return;
  }

  const inputs: ActionInputs = {
    githubToken,
    slackToken: core.getInput("slack-token"),
    configRepo: core.getInput("config-repo"),
    configToken: core.getInput("config-token"),
    configPath: core.getInput("config-path"),
    configS3: core.getInput("config-s3"),
    readyLabel: core.getInput("ready-label"),
    needsReviewPrefix: core.getInput("needs-review-prefix"),
    needsReviewLabelColor: core.getInput("needs-review-label-color"),
    jiraToken: core.getInput("jira-token"),
    aiToken: core.getInput("ai-token"),
  };

  const context = github.context;
  const { owner, repo } = context.repo;
  const runUrl = `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`;
  const octokit = github.getOctokit(inputs.githubToken);

  const eventName = context.eventName;
  const action = context.payload.action;

  // A scheduled or replay run touches many open PRs, so it stops before it starves the events of the org.
  const replaysPulls =
    eventName === "schedule" || (eventName === "workflow_run" && mode === "router");
  const quota = replaysPulls ? await readQuota(octokit) : undefined;
  if (quota && quotaLow(quota)) {
    core.warning(
      `Skipping the ${eventName} run: ${quota.remaining} of ${quota.limit} calls of the API budget remain.`
    );
    return;
  }

  // First and on its own: the gate must not wait for, or fail with, the team config.
  const swept: SweptDecision[] = [];
  const gateDecision = await runGate(
    octokit,
    { eventName, action, payload: context.payload as GateEvent["payload"] },
    {
      owner,
      repo,
      runUrl,
      appId: gateAppId,
      // The Router routes a Dependabot PR by the gate's decision, which the Gate App job posts.
      dryRun: mode === "router" ? { onlyAuthor: DEPENDABOT_LOGIN } : undefined,
    },
    (decided) => swept.push(decided)
  );
  if (mode === "gate" || eventName === "merge_group") return;

  if (eventName === "issue_comment" && action === "created") {
    const comment = context.payload.comment;
    const issue = context.payload.issue;
    if (!comment || !issue || !issue.pull_request) {
      core.info("Ignoring non-PR comment");
      return;
    }

    if (context.payload.sender?.type === "Bot") {
      core.info("Ignoring bot comment");
      return;
    }

    if (isAiReviewCommand(comment.body)) {
      const orgConfig = await loadTeamsConfigForOrg(
        owner,
        octokit,
        inputs.configRepo,
        inputs.configToken,
        inputs.configPath,
        inputs.configS3
      );
      await runAiReviewSafely(octokit, {
        owner,
        repo,
        prNumber: issue.number,
        kind: "comment",
        commentId: comment.id,
        commenterAssociation: comment.author_association,
        orgConfig,
        aiToken: inputs.aiToken,
        runUrl,
      });
      return;
    }

    // /review command — handle and return (no thread notification)
    if ((comment.body ?? "").trim() === "/review") {
      await octokit.rest.issues.addLabels({
        owner,
        repo,
        issue_number: issue.number,
        labels: [inputs.readyLabel],
      });
      await octokit.rest.reactions.createForIssueComment({
        owner,
        repo,
        comment_id: comment.id,
        content: "rocket",
      });
      core.info(`Added "${inputs.readyLabel}" label to PR #${issue.number} via /review comment`);
      return;
    }

    // Thread notification for general comments
    if (isRouterComment(comment.body)) {
      core.info("Ignoring review-router's own comment");
      return;
    }

    if (!inputs.slackToken) {
      core.debug("No Slack token provided, skipping thread notification for comment");
      return;
    }

    const prAuthor = issue.user?.login ?? "";
    const commenterLogin = comment.user?.login ?? "";
    if (
      !notifiesAnyone({
        commenter: commenterLogin,
        author: prAuthor,
        body: comment.body,
        isBot: false,
      })
    ) {
      core.info("Ignoring comment from PR author that mentions nobody");
      return;
    }

    const teamsConfig = await loadTeamsConfigForOrg(
      owner,
      octokit,
      inputs.configRepo,
      inputs.configToken,
      inputs.configPath,
      inputs.configS3
    );

    // issue_comment payload doesn't include PR body — fetch it
    const { data: pr } = await octokit.rest.pulls.get({
      owner,
      repo,
      pull_number: issue.number,
    });

    await handleComment(octokit, {
      owner,
      repo,
      prNumber: issue.number,
      prBody: pr.body ?? "",
      prUrl: pr.html_url ?? "",
      prTitle: pr.title ?? "",
      author: prAuthor,
      commenter: commenterLogin,
      commentUrl: comment.html_url ?? "",
      body: comment.body,
      assignees: (pr.assignees ?? []).map((a: { login: string }) => a.login),
      kind: "comment",
      inputs,
      teamsConfig,
    });
    return;
  }

  const teamsConfig = await loadTeamsConfigForOrg(
    owner,
    octokit,
    inputs.configRepo,
    inputs.configToken,
    inputs.configPath,
    inputs.configS3
  );

  const capabilities = await detectCapabilities(octokit, owner);

  if (eventName === "schedule") {
    await reconcileOpenPulls(octokit, { owner, repo, inputs, capabilities, teamsConfig });
    // The gate can stop passing a Dependabot pull request without a push, so no event routes it.
    for (const { number, author, labels, decision } of swept) {
      try {
        await handleDependabotPush(octokit, {
          owner,
          repo,
          prNumber: number,
          author,
          labels,
          gateDecision: decision,
          unroutedOnly: true,
          inputs,
          teamsConfig,
        });
      } catch (error) {
        core.warning(
          `Failed to route Dependabot PR #${number}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    const defaultBranch = context.payload.repository?.default_branch;
    const repoReminders = defaultBranch
      ? await readRepoReminders(octokit, owner, repo, defaultBranch)
      : undefined;
    await handleSchedule(octokit, {
      owner,
      repo,
      inputs,
      teamsConfig,
      repoReminders,
    });
    await handleApprovedNudges(octokit, { owner, repo, inputs, teamsConfig, repoReminders });
    const after = quota && (await readQuota(octokit));
    if (quota && after) {
      core.info(`The scheduled run used about ${quota.remaining - after.remaining} API calls.`);
    }
    return;
  }

  if (eventName === "workflow_run" && action === "completed") {
    // A fork's review run has no secrets and skips, so this run, which has them, delivers what it missed.
    await reconcileOpenPulls(
      octokit,
      { owner, repo, inputs, capabilities, teamsConfig },
      { forksOnly: true }
    );
    return;
  }

  if (
    (eventName === "pull_request" || eventName === "pull_request_target") &&
    action === "opened"
  ) {
    const pr = context.payload.pull_request;
    if (!pr) {
      core.setFailed("No pull_request in payload");
      return;
    }

    await handleOpened(octokit, {
      owner,
      repo,
      prNumber: pr.number,
      prTitle: pr.title ?? "",
      author: pr.user?.login ?? "",
      isFork: pr.head?.repo?.full_name !== pr.base?.repo?.full_name,
      isDraft: pr.draft === true,
      gateDecision,
      inputs,
      teamsConfig,
    });

    // The description is read once, when the PR opens, so an edit never tells anyone twice.
    if (context.payload.sender?.type !== "Bot") {
      await handleDescriptionMentions(octokit, {
        owner,
        repo,
        prNumber: pr.number,
        prBody: pr.body ?? "",
        prUrl: pr.html_url ?? "",
        prTitle: pr.title ?? "",
        author: pr.user?.login ?? "",
        inputs,
        teamsConfig,
      });
    }
    return;
  }

  if (
    (eventName === "pull_request" || eventName === "pull_request_target") &&
    action === "ready_for_review"
  ) {
    const pr = context.payload.pull_request;
    if (!pr) {
      core.setFailed("No pull_request in payload");
      return;
    }

    await handleReadyForReview(octokit, {
      owner,
      repo,
      prNumber: pr.number,
      author: pr.user?.login ?? "",
      isFork: pr.head?.repo?.full_name !== pr.base?.repo?.full_name,
      labels: (pr.labels ?? []).map((label: { name: string }) => label.name),
      inputs,
      teamsConfig,
    });
    return;
  }

  if (
    (eventName === "pull_request" || eventName === "pull_request_target") &&
    action === "review_requested"
  ) {
    const pr = context.payload.pull_request;
    if (!pr) {
      core.setFailed("No pull_request in payload");
      return;
    }

    // A team request is not a person's to hear about: the Router's own requests and the channel post cover it.
    const reviewer = context.payload.requested_reviewer?.login;
    const requester = context.payload.sender?.login;
    if (!reviewer || !requester || context.payload.sender?.type === "Bot") return;

    await handleReviewRequested(octokit, {
      owner,
      repo,
      prNumber: pr.number,
      prBody: pr.body ?? "",
      prUrl: pr.html_url ?? "",
      prTitle: pr.title ?? "",
      requester,
      reviewer,
      inputs,
      teamsConfig,
    });
    return;
  }

  if (
    (eventName === "pull_request" || eventName === "pull_request_target") &&
    action === "assigned"
  ) {
    const pr = context.payload.pull_request;
    if (!pr) {
      core.setFailed("No pull_request in payload");
      return;
    }

    const assignee = context.payload.assignee?.login;
    const assigner = context.payload.sender?.login;
    if (!assignee || !assigner || context.payload.sender?.type === "Bot") return;

    await handleAssigned(octokit, {
      owner,
      repo,
      prNumber: pr.number,
      prBody: pr.body ?? "",
      prUrl: pr.html_url ?? "",
      prTitle: pr.title ?? "",
      assigner,
      assignee,
      inputs,
      teamsConfig,
    });
    return;
  }

  if (
    (eventName === "pull_request" || eventName === "pull_request_target") &&
    action === "dequeued"
  ) {
    const pr = context.payload.pull_request;
    if (!pr) {
      core.setFailed("No pull_request in payload");
      return;
    }

    await handleDequeued(octokit, {
      owner,
      repo,
      prNumber: pr.number,
      prBody: pr.body ?? "",
      prUrl: pr.html_url ?? "",
      prTitle: pr.title ?? "",
      author: pr.user?.login ?? "",
      remover: context.payload.sender?.login ?? "",
      reason: context.payload.reason ?? "UNKNOWN_REMOVAL_REASON",
      inputs,
      teamsConfig,
    });
    return;
  }

  if (
    (eventName === "pull_request" || eventName === "pull_request_target") &&
    (action === "synchronize" || action === "reopened")
  ) {
    const pr = context.payload.pull_request;
    if (!pr) {
      core.setFailed("No pull_request in payload");
      return;
    }

    await handleDependabotPush(octokit, {
      owner,
      repo,
      prNumber: pr.number,
      author: pr.user?.login ?? "",
      labels: (pr.labels ?? []).map((label: { name: string }) => label.name),
      gateDecision,
      inputs,
      teamsConfig,
    });

    // Checks belong to a commit, so a push leaves the new head without the Review Router check.
    await syncReviewCheck(octokit, {
      owner,
      repo,
      prNumber: pr.number,
      headSha: pr.head.sha,
      inputs,
      teamsConfig,
    });

    const pusher = context.payload.sender?.login;
    const before = context.payload.before;
    if (action === "synchronize" && pusher && before && context.payload.sender?.type !== "Bot") {
      await handleReviewedPush(octokit, {
        owner,
        repo,
        prNumber: pr.number,
        prBody: pr.body ?? "",
        prUrl: pr.html_url ?? "",
        prTitle: pr.title ?? "",
        author: pr.user?.login ?? "",
        pusher,
        before,
        inputs,
        teamsConfig,
      });
    }
    return;
  }

  if (
    (eventName === "pull_request" || eventName === "pull_request_target") &&
    action === "closed"
  ) {
    const pr = context.payload.pull_request;
    if (!pr) {
      core.setFailed("No pull_request in payload");
      return;
    }

    await handleClosed(octokit, {
      owner,
      repo,
      prNumber: pr.number,
      prBody: pr.body ?? "",
      merged: pr.merged ?? false,
      inputs,
      teamsConfig,
      headSha: pr.head?.sha,
    });
    return;
  }

  if (
    (eventName === "pull_request" || eventName === "pull_request_target") &&
    action === "labeled"
  ) {
    const pr = context.payload.pull_request;
    if (!pr) {
      core.setFailed("No pull_request in payload");
      return;
    }

    const labelName = context.payload.label?.name;
    // The router adds team labels itself, and with an app token those labels fire this
    // event too, so only a person's label may route a single team.
    const route = classifyLabel(
      labelName,
      context.payload.sender?.type,
      inputs.readyLabel,
      teamsConfig.ready_label_aliases,
      inputs.needsReviewPrefix
    );
    if (route.kind === "ignore" || !labelName) {
      core.info(`Ignoring label "${labelName}" (not a ready-for-review label)`);
      return;
    }

    const defersTo =
      route.kind === "ready"
        ? shouldSkipDuplicateRouting(
            labelName,
            (pr.labels ?? []).map((l: { name: string }) => l.name),
            inputs.readyLabel,
            teamsConfig.ready_label_aliases
          )
        : null;
    if (defersTo) {
      core.info(`Skipping duplicate routing: "${labelName}" defers to "${defersTo}"`);
      return;
    }

    const teamLabel = route.kind === "team" ? route.teamLabel : undefined;

    await handleLabeled(octokit, {
      owner,
      repo,
      prNumber: pr.number,
      baseBranch: pr.base.ref,
      prUrl: pr.html_url ?? "",
      prTitle: pr.title ?? "",
      author: pr.user?.login ?? "",
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      commits: pr.commits ?? 0,
      labels: (pr.labels ?? []).map((l: { name: string }) => l.name),
      teamLabel,
      headSha: pr.head?.sha,
      inputs,
      capabilities,
      teamsConfig,
    });

    // A team label routes one team early. The AI review waits for the ready label.
    if (teamLabel) return;

    // After routing, so the review's minutes never delay labels, team requests, or Slack.
    await runAiReviewSafely(octokit, {
      owner,
      repo,
      prNumber: pr.number,
      kind: "label",
      orgConfig: teamsConfig,
      aiToken: inputs.aiToken,
      runUrl,
    });
  } else if (eventName === "pull_request_review" && action === "submitted") {
    const pr = context.payload.pull_request;
    const review = context.payload.review;
    if (!pr || !review) {
      core.setFailed("Missing pull_request or review in payload");
      return;
    }

    if (review.state === "approved") {
      await handleReviewSubmitted(octokit, {
        owner,
        repo,
        prNumber: pr.number,
        prBody: pr.body ?? "",
        prUrl: pr.html_url ?? "",
        author: pr.user?.login ?? "",
        reviewer: review.user.login,
        inputs,
        capabilities,
        teamsConfig,
        headSha: pr.head?.sha,
      });

      // Thread notification for approval
      const prAuthor = pr.user?.login ?? "";
      const reviewer = review.user?.login ?? "";
      if (reviewer !== prAuthor && context.payload.sender?.type !== "Bot") {
        await handleComment(octokit, {
          owner,
          repo,
          prNumber: pr.number,
          prBody: pr.body ?? "",
          prUrl: pr.html_url ?? "",
          prTitle: pr.title ?? "",
          author: prAuthor,
          commenter: reviewer,
          commentUrl: "",
          body: review.body,
          assignees: [],
          kind: "review",
          inputs,
          teamsConfig,
        });
      }
    } else if (review.state === "commented" || review.state === "changes_requested") {
      const prAuthor = pr.user?.login ?? "";
      const reviewer = review.user?.login ?? "";

      if (
        notifiesAnyone({
          commenter: reviewer,
          author: prAuthor,
          body: review.body,
          isBot: context.payload.sender?.type === "Bot",
        }) &&
        !isRouterComment(review.body) &&
        (review.state === "changes_requested" || (review.body ?? "").trim().length > 0)
      ) {
        await handleComment(octokit, {
          owner,
          repo,
          prNumber: pr.number,
          prBody: pr.body ?? "",
          prUrl: pr.html_url ?? "",
          prTitle: pr.title ?? "",
          author: prAuthor,
          commenter: reviewer,
          commentUrl: review.html_url ?? "",
          body: review.body,
          assignees: (pr.assignees ?? []).map((a: { login: string }) => a.login),
          kind: review.state === "changes_requested" ? "changes_requested" : "review",
          inputs,
          teamsConfig,
        });
      }
    } else {
      core.info(`Ignoring review with state "${review.state}"`);
    }
  } else if (eventName === "pull_request_review_comment" && action === "created") {
    const pr = context.payload.pull_request;
    const reviewComment = context.payload.comment;
    if (!pr || !reviewComment) {
      core.setFailed("Missing pull_request or comment in payload");
      return;
    }

    const prAuthor = pr.user?.login ?? "";
    const commenter = reviewComment.user?.login ?? "";

    if (
      !notifiesAnyone({
        commenter,
        author: prAuthor,
        body: reviewComment.body,
        isBot: context.payload.sender?.type === "Bot",
      })
    ) {
      core.info("Ignoring bot comment or self review comment that mentions nobody");
      return;
    }

    const first = await isFirstCommentOfReview(octokit, {
      owner,
      repo,
      prNumber: pr.number,
      reviewId: reviewComment.pull_request_review_id,
      commentId: reviewComment.id,
    });

    await handleComment(octokit, {
      owner,
      repo,
      prNumber: pr.number,
      prBody: pr.body ?? "",
      prUrl: pr.html_url ?? "",
      prTitle: pr.title ?? "",
      author: prAuthor,
      commenter,
      commentUrl: reviewComment.html_url ?? "",
      body: reviewComment.body,
      mentionsOnly: !first,
      assignees: (pr.assignees ?? []).map((a: { login: string }) => a.login),
      kind: "review_comment",
      inputs,
      teamsConfig,
    });
  } else {
    core.info(`Ignoring event: ${eventName}/${action}`);
  }
}

run()
  .catch((error) => {
    core.setFailed(error instanceof Error ? error.message : String(error));
  })
  .finally(reportUnmapped);
