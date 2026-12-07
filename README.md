# Review Router

A GitHub Action that automates code review routing based on CODEOWNERS.

The action runs with a GitHub App that you create for your organization. See [Basic setup](docs/setup/basic.md).

When the **"Ready for Review"** label is added to a PR, this action:

1. Reads `.github/CODEOWNERS` from the base branch
2. Maps changed files to owning teams
3. Applies "Needs Review: {team}" labels
4. Requests reviews from the owning teams
5. Posts a summary comment listing file ownership
6. Sends Slack notifications to team channels
7. Auto-removes labels when a team member approves

## Setup

Add a single workflow to your repo at `.github/workflows/review-router.yml`:

```yaml
---
name: Review Router

# SECURITY: This workflow intentionally uses pull_request_target (not
# pull_request) because review-router never checks out or executes PR code.
# Do NOT add actions/checkout or shell run: blocks here.
#
# If you need to build or test PR code, use a separate workflow with the
# pull_request trigger instead.
#
# See: https://github.com/datarobot-oss/review-router/blob/main/docs/security/pull-request-target.md

on:
  pull_request_target:
    types:
      [labeled, opened, closed, ready_for_review, review_requested, assigned, synchronize, reopened]
  pull_request_review:
    types: [submitted]
  pull_request_review_comment:
    types: [created]
  issue_comment:
    types: [created]
  schedule:
    - cron: "0 3,9,15,21 * * 1-5"

permissions:
  contents: read
  pull-requests: write

jobs:
  route:
    runs-on: ubuntu-latest
    steps:
      - name: Generate GitHub App token
        id: app-token
        uses: actions/create-github-app-token@v1
        with:
          app-id: ${{ secrets.REVIEW_ROUTER_APP_ID }}
          private-key: ${{ secrets.REVIEW_ROUTER_APP_PRIVATE_KEY }}

      - name: Run Review Router
        uses: datarobot-oss/review-router@v1
        with:
          github-token: ${{ steps.app-token.outputs.token }}
          slack-token: ${{ secrets.SLACK_BOT_TOKEN }}
```

The action handles these event types:

- **`pull_request_target: labeled`** -- routes review when "Ready for Review" is added; when a person adds a "Needs Review: {team}" label, notifies only that team
- **`pull_request_target: opened`** -- triggers dependabot auto-labeling when enabled in config; sends a Slack DM to each person named with `@login` in the description
- **`pull_request_target: ready_for_review`** -- adds the "Ready for Review" label when a draft is marked ready, which triggers routing; a fork PR gets it only when `external_contributors.auto_label` is on and its author has no write access, and a Dependabot PR is left to the gate. Needs the `ready_for_review` trigger type
- **`pull_request_target: review_requested`** -- sends a Slack DM to a person asked by name to review; team requests and requests made by bots are ignored
- **`pull_request_target: assigned`** -- sends a Slack DM to the person who was assigned; self assignments and assignments made by bots are ignored
- **`pull_request_target: dequeued`** -- sends the author a Slack DM when the merge queue removes the PR before it merges; removals after a merge are ignored
- **`pull_request_target: synchronize`, `reopened`** -- refreshes the Review Router check on the new head commit; on `synchronize`, also sends a Slack DM to each reviewer whose request for changes is still open on the previous commit
- **`pull_request_target: closed`** -- cleans up review labels and adds Slack reactions on merge/close
- **`pull_request_review: submitted`** -- removes team labels on approval
- **`pull_request_review_comment: created`** -- notifies PR author in Slack thread on inline review comments
- **`issue_comment: created`** -- when a contributor comments `/review` on a PR, adds the "Ready for Review" label (with a rocket reaction) which triggers routing; also notifies PR author in Slack thread on general PR comments
- **`workflow_run`** (from the separate replay workflow) -- replays the DMs, labels and reaction that a fork PR's review run missed. See [Slack notifications](docs/setup/notifications.md#fork-prs)
- **`schedule`** -- reconciles open fork PRs (label removal on approval, the `approved` reaction, the Review Router check, and Slack DMs for new approvals and comments), refreshes the Review Router check on the latest commit of every open PR, then sends stale PR reminders when enabled

Uses `pull_request_target` so fork PRs work -- the workflow always runs from the base
branch, so external contributors cannot modify it or access secrets.

Routing runs once when the "Ready for Review" label is added. The label stays
on the PR after routing. To re-route (e.g. after the file list changes
significantly), remove the label and re-add it, or have a contributor comment
`/review` again after a maintainer removes the label.

## Inputs

| Input                      | Required    | Default               | Description                                                                                                                                                                                                                                    |
| -------------------------- | ----------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-token`             | Yes         | `${{ github.token }}` | GitHub token for API calls. Use a GitHub App installation token for full functionality.                                                                                                                                                        |
| `slack-token`              | No          | —                     | Slack Bot token for sending notifications.                                                                                                                                                                                                     |
| `jira-token`               | No          | —                     | Jira scoped API token for fetching ticket titles. Pass the raw token value (Bearer auth via the `api.atlassian.com` gateway; cloud ID resolved from `base_url`). Without it, Jira comments show the ticket ID only.                            |
| `config-repo`              | No          | —                     | Fetch teams config from a GitHub repo (e.g. `acme-inc/.review-router`). Reads `config.yml` from the repo root.                                                                                                                                 |
| `config-token`             | No          | —                     | GitHub token for reading the config repo. Use when the config repo is in a different org. Falls back to `github-token`.                                                                                                                        |
| `config-path`              | No          | `config.yml`          | Filename to look for in the config repo. Use if your config file has a different name.                                                                                                                                                         |
| `config-s3`                | No          | —                     | Fetch teams config from S3 (e.g. `s3://bucket/path/config.yml`). Requires AWS credentials in the environment.                                                                                                                                  |
| `mode`                     | No          | `router`              | What the run does. `router` routes reviews and never posts `Bouncer`. `gate` runs only the gate and posts the `Bouncer` check with the token in `github-token`.                                                                                |
| `gate-app-id`              | Mode `gate` | —                     | The numeric ID of the GitHub App that posts `Bouncer`. The gate then treats only that App's earlier results as its own. Set the same App as the source of the required `Bouncer` check in the ruleset, or another App's result can satisfy it. |
| `ready-label`              | No          | `Ready for Review`    | Label name that triggers review routing.                                                                                                                                                                                                       |
| `needs-review-prefix`      | No          | `Needs Review`        | Prefix for per-team review labels (e.g. "Needs Review: Platform").                                                                                                                                                                             |
| `needs-review-label-color` | No          | `fbca04`              | Hex color for auto-created "Needs Review" labels.                                                                                                                                                                                              |

Config priority: `config-repo` > `config-s3` > bundled `config/config.yml`.

## Feature Flags

Optional features can be enabled per-org in `config.yml`:

```yaml
orgs:
  my-org:
    reminders:
      enabled: true
      stale_hours: 24 # optional, default 24
      interval_hours: 6 # optional, unset sends a reminder on every scheduled run
    notifications:
      dm:
        enabled: true # optional, default true
    dependabot:
      auto_label: true
    jira:
      enabled: true
      base_url: "https://acme.atlassian.net"
    teams:
      # ...
```

### Dependabot Auto-Label

When `dependabot.auto_label` is `true`, PRs opened by `dependabot[bot]` automatically
get the "Ready for Review" label, triggering the normal routing flow.

In a repository the [gate](docs/setup/gate.md) covers, the label goes on only when a person has to act. A PR the gate passes gets no label, ownership comment, Slack message or reminder. When a push, such as a person committing to the branch, or the scheduled run finds that the gate no longer passes it, the PR gets the label then.

Add `opened` to the trigger types in your workflow:

```yaml
on:
  pull_request_target:
    types: [labeled, opened, closed]
```

Repos that don't want dependabot auto-labeling can simply omit `opened` from
their trigger types. The org-level config flag is a second layer of control.

### External Contributors

When `external_contributors.auto_label` is `true`, PRs from forks by people without write access get the `external-contribution` label. Non-draft PRs also get the "Ready for Review" label right away. Draft PRs get it when the author marks them ready, which needs the `ready_for_review` trigger type:

```yaml
on:
  pull_request_target:
    types: [labeled, opened, closed, ready_for_review]
```

Set `external_contributors.message` to show a message for those PRs in the welcome comment.

### Welcome comment

When a PR opens, review-router posts one welcome comment that holds the sections
that apply to the PR: the Jira ticket links, the reason the gate asks for a review
of a Dependabot PR or waits for its new versions to age, and the external contributor message. A PR with nothing to show gets no comment. The comment ends with a link
to how review-router works. It never lists changed files, because that list
changes on every push. The code ownership comment is separate.

### Jira Ticket Links

When `jira.enabled` is `true` and a PR title contains a bracketed ticket ID
(e.g. `[PROJ-6000] Add proxy route`), the welcome comment links to
`{base_url}/browse/{TICKET-ID}`. Multiple bracketed IDs in one title each get
their own line.

Set the `jira-token` input to also show ticket titles instead of bare IDs.
Use a scoped API token created at id.atlassian.com with a read scope
(`read:jira-work`), and pass the raw token value (e.g. `ATSTT3xFfGF0...`).
review-router sends it as a Bearer token against the `api.atlassian.com`
gateway and resolves the cloud ID automatically from `base_url`. Classic
`email:api_token` tokens are not supported. Without a token, links still work,
just without the title.

### Stale PR Reminders

When `reminders.enabled` is `true`, a scheduled run scans open PRs that still
have the "Ready for Review" label and any "Needs Review" team labels, then
re-sends Slack notifications. Only PRs where the "Ready for Review" label was
added at least `stale_hours` (default 24) ago are reminded. A draft PR and a PR
with a standing request for changes get no reminder, because the PR waits on its
author. Fork PRs labeled `external-contribution` get reminders like any other PR.

Add a `schedule` trigger to your workflow:

```yaml
on:
  schedule:
    - cron: "17 * * * *" # hourly
  pull_request_target:
    types: [labeled, closed]
  # ...
```

A scheduled run also reconciles fork PRs and, in a repository that uses the gate, re-evaluates every open PR, so an hourly schedule is a good fit. Reminders repeat at their own pace. With `interval_hours` set, a PR is reminded when it turns stale and again every `interval_hours` after that. Without it, every scheduled run sends a reminder. The Router records the number of the last reminder in its code ownership comment, so a delayed or skipped run sends a reminder later and never twice.

A repository can override `enabled`, `stale_hours` and `interval_hours` for itself in a `reminders` block of `.github/review-router.yml`, read from the default branch. Each key set there replaces the org value. An invalid block is ignored and logged.

A scheduled run costs about 10 API calls plus 10 per open PR. It stops when less than 20% of the hourly API budget remains, and logs the calls it used.

### Approved PR nudges

When `reminders.enabled` is `true`, a scheduled run also looks for open PRs that are approved and not yet merged. A PR qualifies when it is not a draft, it is not in the merge queue, it has no auto-merge unless it is behind its base branch or has conflicts, a person with write access approved it, no reviewer with write access has requested changes, and no `Needs Review` label is left. `stale_hours` after the latest approval, the Router replies in the Slack thread of the PR. The reply mentions the author when the author can merge, and the approvers otherwise, and says whether the PR is ready, behind its base branch, has conflicts, or branch rules still block the merge, such as a required review or check.

The nudge follows `interval_hours` like a reminder, at most 3 times per approval, and a new approval starts over. Without `interval_hours`, one nudge goes out per approval. A PR with no Slack thread, and a thread muted with `:mute:` or `:no_bell:`, gets no nudge. The read costs one GraphQL query per 50 open PRs, plus about 2 REST calls on each run for every approved PR that is past `stale_hours` and has a Slack thread, and a few more when a nudge goes out.

### Slack DMs

The bot sends Slack direct messages to PR authors, assignees, reviewers asked by name, and mentioned people. DMs are on by default. Set `notifications.dm.enabled: false` to turn them off for an org. See [Slack notifications](docs/setup/notifications.md) for who gets which message and for setup.

### Review Router check

For the repos listed in `ai_review.repos`, the action reports pending team approvals as a check named "Review Router" on the PR head commit. The check shows as queued while teams still need to approve and completes when the last team label is removed. Other repos get no new check, and one that already exists still completes. The check is informational. A push creates a commit without the check until the next review-router run. To refresh it on every push, add `synchronize` and `reopened` to the `pull_request_target` types of your workflow. Each push then runs the workflow once, and a PR with no pending teams still gets no check.

The check needs the GitHub App permission **Checks**: Read and write. Without it, the action skips the check.

### Thread Notifications

When a DM is off or fails, the person receives an @-mention in the Slack thread of the original notification instead. See [Slack notifications](docs/setup/notifications.md#thread-replies).

**Fork PRs are reconciled by a replay workflow and on a schedule.** GitHub withholds secrets from
`pull_request_review`, `pull_request_review_comment`, and `issue_comment`
runs whenever they're tied to a PR from a fork, regardless of the author's
org membership, so review-router can't react to those events in real time.
Instead, a replay workflow starts when the skipped run completes, and each
`schedule` run is the backstop. Both scan open fork PRs. It removes team labels for
current approvals, adds the `approved` reaction, updates the Review Router
check, and sends DMs for approvals and comments that arrived since the
previous run. Fork PRs in a repo with neither trigger get none of
this. For every open PR, the run also rewrites the check on the latest commit, because a
push leaves the new commit without one and a removed label leaves a queued one. Routing, labels and the file-type/merged/closed
reactions run on `pull_request_target` and work in real time. See
[troubleshooting.md](docs/setup/troubleshooting.md#fork-prs-get-mergedfile-type-reactions-but-never-an-approval-reaction-or-thread-reply)
for details.

Add these trigger types to your workflow:

```yaml
on:
  pull_request_target:
    types: [labeled, opened, closed]
  pull_request_review:
    types: [submitted]
  pull_request_review_comment:
    types: [created]
  issue_comment:
    types: [created]
```

Thread notifications are filtered automatically:

- Bot comments are ignored
- The PR author's own comments don't trigger notifications
- Review-router's own comments are skipped

**Muting:** Add a `:mute:` or `:no_bell:` reaction to the Slack message to
suppress thread notifications for that PR. DMs ignore this reaction. Mute the
bot's conversation in Slack to stop DMs.

**Note:** The PR author must be a member of the Slack channel to receive
@-mention notifications. This is a Slack limitation for private channels.

## CODEOWNERS

Add a `.github/CODEOWNERS` file to your repo:

```
# Default
* @acme-copr/core-team

# Infrastructure
infra/ @acme-corp/infra-team
```

## Guides

- [Basic setup](docs/setup/basic.md): single-repo setup with step-by-step instructions
- [External config](docs/setup/external-config.md): store team config in a GitHub repo or S3
- [Reusable workflows](docs/setup/reusable-workflows.md): centralize the setup for an entire org
- [Dependabot auto-merge](docs/setup/auto-merge.md): automatically merge approved dependabot PRs
- [Set up a repository for the merge flow](docs/setup/repository-setup.md): the ordered steps for the gate, the merge queue, and Dependabot, with a verification checklist
- [Review Router gate](docs/setup/gate.md): a required check that replaces required approvals and passes trusted automation
- [Merge queue App](docs/setup/merge-queue.md): add ready pull requests to the merge queue without a click
- [Slack notifications](docs/setup/notifications.md): every Slack message the Router sends, who gets it, and how to fix a missing DM
- [Troubleshooting](docs/setup/troubleshooting.md): common issues and fixes

## Adding a new team

1. Create the GitHub team in your GitHub organization
2. Add the team to repos' `.github/CODEOWNERS` files
3. Add an entry to `config/config.yml` (bundled or external)
4. Invite the Slack bot to the team's channel

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## License

Apache 2.0 — see [LICENSE](LICENSE) for details.
