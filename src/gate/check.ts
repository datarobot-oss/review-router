import * as core from "@actions/core";
import { withRunLink } from "../checks";
import { Octokit } from "../types";
import { GateDecision } from "./decide";
import { GateAppMismatchError } from "./errors";

export const GATE_CHECK_NAME = "Bouncer";
/** Where a person lands from the check row, to learn why the check is there. */
export const GATE_DOCS_URL =
  "https://github.com/datarobot-oss/review-router/blob/main/docs/setup/gate.md#how-the-gate-decides";
const EXTERNAL_ID_PREFIX = "rr-gate:";
/**
 * The gate's own App marks its runs differently. A Router that posts the same check without
 * naming an App then never takes the gate App's latest run for its own, which would skip a post
 * the pinned ruleset still waits for.
 */
const APP_EXTERNAL_ID_PREFIX = "rr-gate-app:";
/** GitHub rejects a check run whose details text is longer. */
const MAX_TEXT_LENGTH = 65_535;
const CUT_NOTE = "\n\nThe details were cut to fit the check run.";

/** The decision as the check run records it. The external id carries the reason for dedupe. */
function stateOf(
  decision: GateDecision,
  appId?: number
): {
  status: "in_progress" | "completed";
  conclusion?: string;
  externalId: string;
} {
  const prefix = appId === undefined ? EXTERNAL_ID_PREFIX : APP_EXTERNAL_ID_PREFIX;
  const externalId = `${prefix}${decision.reason}`;
  return decision.pending
    ? { status: "in_progress", externalId }
    : { status: "completed", conclusion: decision.conclusion, externalId };
}

/**
 * Posts the decision as a new check run on a commit, unless the latest run of that name already
 * shows the same state. A pending decision is an in_progress run, any other a completed one. A
 * new run per change keeps the history readable, and a required check follows the latest run.
 * With an appId, only the runs of that App count as the latest, so another App's result can't
 * stand in for this one's. Throws a GateAppMismatchError when the new run was created by another
 * App than the one named, since the dedupe would then never see the gate's own runs. After a
 * post, adds the markdown from `details` to the run, so slow details never hold the result back.
 * When the latest run already shows the same state but has no details, for example because adding
 * them failed before, adds them to that run. A failure there only logs a warning. Returns whether
 * a run was posted.
 */
export async function postGateCheck(
  octokit: Octokit,
  owner: string,
  repo: string,
  headSha: string,
  decision: GateDecision,
  runUrl?: string,
  appId?: number,
  details?: () => Promise<string | undefined>
): Promise<boolean> {
  const { status, conclusion, externalId } = stateOf(decision, appId);
  const { data } = await octokit.rest.checks.listForRef({
    owner,
    repo,
    ref: headSha,
    check_name: GATE_CHECK_NAME,
    filter: "latest",
    ...(appId === undefined ? {} : { app_id: appId }),
  });
  const output = {
    title: decision.title,
    summary: `${withRunLink(decision.summary, runUrl)}\n\n[How the Bouncer works](${GATE_DOCS_URL})`,
  };
  const [latest] = data.check_runs;
  if (latest?.status === status && latest.conclusion === (conclusion ?? null)) {
    if (latest.external_id === externalId) {
      if (details && !latest.output?.text) {
        // Keep the posted title and summary: the summary links to the run that decided.
        const posted = {
          title: latest.output?.title ?? output.title,
          summary: latest.output?.summary ?? output.summary,
        };
        await addDetails(octokit, owner, repo, latest.id, posted, details);
      }
      return false;
    }
  }

  const created = await octokit.rest.checks.create({
    owner,
    repo,
    name: GATE_CHECK_NAME,
    head_sha: headSha,
    status,
    ...(conclusion ? { conclusion: conclusion as "success" | "action_required" } : {}),
    external_id: externalId,
    details_url: GATE_DOCS_URL,
    output,
  });
  if (appId !== undefined && created.data?.app?.id !== appId) {
    throw new GateAppMismatchError(appId, created.data?.app?.id);
  }
  if (details) await addDetails(octokit, owner, repo, created.data.id, output, details);
  return true;
}

/** Adds the markdown from `details` to a run, cut to fit. A failure only logs a warning. */
async function addDetails(
  octokit: Octokit,
  owner: string,
  repo: string,
  checkRunId: number,
  output: { title: string; summary: string },
  details: () => Promise<string | undefined>
): Promise<void> {
  try {
    const full = await details();
    const text =
      full && full.length > MAX_TEXT_LENGTH
        ? full.slice(0, MAX_TEXT_LENGTH - CUT_NOTE.length) + CUT_NOTE
        : full;
    if (text) {
      await octokit.rest.checks.update({
        owner,
        repo,
        check_run_id: checkRunId,
        output: { ...output, text },
      });
    }
  } catch (error) {
    core.warning(
      `Could not add the details to the Bouncer result: ${error instanceof Error ? error.message : error}`
    );
  }
}

/**
 * True when the commit already has a gate result, which a failure must then replace. With an
 * appId, only a result of that App counts.
 */
export async function hasGateCheck(
  octokit: Octokit,
  owner: string,
  repo: string,
  headSha: string,
  appId?: number
): Promise<boolean> {
  const { data } = await octokit.rest.checks.listForRef({
    owner,
    repo,
    ref: headSha,
    check_name: GATE_CHECK_NAME,
    filter: "latest",
    ...(appId === undefined ? {} : { app_id: appId }),
  });
  return data.check_runs.length > 0;
}
