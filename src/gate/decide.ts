import { ACTIONS_ECOSYSTEM, swapsOnlyRefs, WorkflowChange } from "./actions";
import { DependencyFacts, evaluateDependencies, utcMinute } from "./dependabot";
import { DependabotPolicy, GatePolicy, matchesAny } from "./policy";

export const DEPENDABOT_LOGIN = "dependabot[bot]";
const GITHUB_WEB_COMMITTER = "web-flow";
const DEPENDABOT_BRANCH_PREFIX = "dependabot/";
export const WORKFLOW_DIRECTORY = ".github/";
const POLICY_FILE = ".github/review-router.yml";
const APPROVAL_COUNTS =
  "Your approval counts if you have write access and didn't author or commit the change.";
const TO_PASS = `To pass the gate, approve this pull request. ${APPROVAL_COUNTS} A new commit needs a new approval.`;

export interface CommitFacts {
  authorLogin: string | null;
  committerLogin: string | null;
  verified: boolean;
  message: string;
}

/** The latest review of one reviewer, with the review's state resolved. */
export interface ReviewFacts {
  user: string;
  userType: string;
  state: "APPROVED" | "CHANGES_REQUESTED";
  commitId: string;
  canWrite: boolean;
}

export interface GateFacts {
  author: string;
  authorType: string;
  isFork: boolean;
  headRef: string;
  headSha: string;
  /** Changed paths. A renamed file appears under both its new and its previous name. */
  files: string[];
  /** Number of changed files as GitHub counts them, so a rename counts once. */
  changedFileCount: number;
  /** The changed files under `.github/`, with their patches. */
  workflowChanges?: WorkflowChange[];
  /** Everyone who pushed to the head branch, from the repository's push history. */
  pushers: string[];
  commits: CommitFacts[];
  /** The dependencies Dependabot lists, with their OSV advisories and, when the policy needs them, scores. Empty for other authors. */
  dependencies: DependencyFacts[];
  reviews: ReviewFacts[];
}

export type GateReason =
  "approved" | "dependabot" | "changes-requested" | "needs-approval" | "cooling-down" | "error";

export interface GateDecision {
  conclusion: "success" | "action_required";
  reason: GateReason;
  title: string;
  summary: string;
  /**
   * Set by the caller for a pull request that only waits for a person. The check is then posted
   * as a pending run, which blocks the merge like a failing one without the red cross.
   */
  pending?: true;
}

type FamilyResult = { ok: true; summary: string } | { ok: false; why: string; waitUntil?: number };

function commitUsers(facts: GateFacts): Set<string> {
  const users = new Set<string>();
  for (const commit of facts.commits) {
    if (commit.authorLogin) users.add(commit.authorLogin);
    if (commit.committerLogin) users.add(commit.committerLogin);
  }
  // Commit emails can name anyone or nobody, so the push history is what proves who pushed.
  facts.pushers.forEach((pusher) => users.add(pusher));
  return users;
}

/** A person other than the author or a committer, with write access, approved the current head. */
function findApprover(facts: GateFacts): string | undefined {
  const involved = commitUsers(facts);
  return facts.reviews.find(
    (review) =>
      review.state === "APPROVED" &&
      review.userType === "User" &&
      review.canWrite &&
      review.commitId === facts.headSha &&
      review.user !== facts.author &&
      !involved.has(review.user)
  )?.user;
}

function findChangeRequest(facts: GateFacts): string | undefined {
  return facts.reviews.find(
    (review) =>
      review.state === "CHANGES_REQUESTED" && review.userType === "User" && review.canWrite
  )?.user;
}

/**
 * A warning for each npm dependency whose new version another npm user published than the
 * previous one, or undefined when there is none.
 */
function publisherWarning(dependencies: DependencyFacts[]): string | undefined {
  const changes = dependencies.filter(
    (dep) =>
      dep.released?.publisher !== undefined &&
      dep.previousRelease?.publisher !== undefined &&
      dep.released.publisher !== dep.previousRelease.publisher
  );
  if (changes.length === 0) return undefined;
  const listed = changes
    .map(
      (dep) =>
        `\`${dep.name}\`: \`${dep.released?.publisher}\`, the previous version \`${dep.previousRelease?.publisher}\``
    )
    .join("; ");
  return (
    `**Warning:** another npm user published the new version of ${listed}. A package with ` +
    "several maintainers does this, and so does a stolen token. Check the release before you approve."
  );
}

function evaluateDependabot(
  facts: GateFacts,
  policy: DependabotPolicy | undefined,
  now: number
): FamilyResult {
  if (facts.author !== DEPENDABOT_LOGIN || facts.authorType !== "Bot") {
    return { ok: false, why: "The author is not Dependabot." };
  }
  if (!policy) {
    return { ok: false, why: "The repository does not enable the Dependabot family." };
  }
  if (facts.isFork || !facts.headRef.startsWith(DEPENDABOT_BRANCH_PREFIX)) {
    return { ok: false, why: "The branch is not a Dependabot branch of this repository." };
  }
  if (facts.commits.length === 0) {
    return { ok: false, why: "The pull request has no commits." };
  }
  // The commit fields below can be set by any token that may write to the branch.
  if (facts.pushers.length === 0 || facts.pushers.some((pusher) => pusher !== DEPENDABOT_LOGIN)) {
    return { ok: false, why: "An account other than Dependabot pushed to the branch." };
  }
  for (const commit of facts.commits) {
    if (
      commit.authorLogin !== DEPENDABOT_LOGIN ||
      commit.committerLogin !== GITHUB_WEB_COMMITTER ||
      !commit.verified
    ) {
      return {
        ok: false,
        why: "A commit is not a verified Dependabot commit (author, committer and signature).",
      };
    }
  }

  if (facts.files.length === 0) {
    return { ok: false, why: "The pull request changes no file." };
  }
  if (facts.changedFileCount > policy.maxChangedFiles) {
    return { ok: false, why: `It changes more than ${policy.maxChangedFiles} files.` };
  }
  const actions = updatedActions(facts);
  const workflow = facts.files.find(
    (file) => file.startsWith(WORKFLOW_DIRECTORY) && !movesOnlyRefs(facts, file, actions)
  );
  if (workflow) {
    const beyond = actions.length > 0 ? " beyond the refs of the updated actions" : "";
    return { ok: false, why: `It changes \`${workflow}\`${beyond}.` };
  }
  const outside = facts.files.find((file) => !matchesAny(file, policy.allowedPaths));
  if (outside) {
    return {
      ok: false,
      why:
        `\`${outside}\` isn't in \`allowed_paths\` in \`${POLICY_FILE}\`, so the gate can't ` +
        "pass the update on its own.",
    };
  }

  const dependencies = evaluateDependencies(facts.dependencies, policy, now);
  if (!dependencies.ok) return dependencies;
  return { ok: true, summary: dependencies.summary };
}

/** The names of the updated actions when every dependency of the update is a GitHub Action. */
function updatedActions(facts: GateFacts): string[] {
  const { dependencies } = facts;
  if (dependencies.length === 0) return [];
  if (dependencies.some((dep) => dep.ecosystem !== ACTIONS_ECOSYSTEM)) return [];
  return dependencies.map((dep) => dep.name);
}

/** True when a modified file only moves the refs of `actions`, by its patch. */
function movesOnlyRefs(facts: GateFacts, file: string, actions: string[]): boolean {
  if (actions.length === 0) return false;
  const change = facts.workflowChanges?.find((candidate) => candidate.path === file);
  return (
    change?.status === "modified" &&
    change.patch !== undefined &&
    swapsOnlyRefs(change.patch, actions)
  );
}

/**
 * Decides the "Bouncer" state of one pull request from plain facts.
 * Order: a writer's change request blocks, a person's approval passes, a policy family
 * passes, a Dependabot update whose only problem is a version younger than its minimum age waits
 * for time to pass ("cooling-down"), everything else waits for a person. Adds a warning to the
 * summary of a Dependabot pull request when another npm user published a new version than the
 * previous one. `now` is the time the release ages count to.
 */
export function decideGate(
  facts: GateFacts,
  policy: GatePolicy,
  now: number = Date.now()
): GateDecision {
  const changeRequester = findChangeRequest(facts);
  if (changeRequester) {
    return {
      conclusion: "action_required",
      reason: "changes-requested",
      title: "Changes requested",
      summary: `@${changeRequester} requested changes. The pull request needs a new review from them or a dismissal.`,
    };
  }

  const approver = findApprover(facts);
  if (approver) {
    return {
      conclusion: "success",
      reason: "approved",
      title: "Approved",
      summary: `@${approver} approved the current commit.`,
    };
  }

  const family = evaluateDependabot(facts, policy.dependabot, now);
  const warning =
    facts.author === DEPENDABOT_LOGIN ? publisherWarning(facts.dependencies) : undefined;
  // The reasons come first, then what the reader can do.
  const paragraphs = (...parts: (string | undefined)[]) =>
    parts.filter((part) => part !== undefined).join("\n\n");
  if (family.ok) {
    return {
      conclusion: "success",
      reason: "dependabot",
      title: "Dependabot update",
      summary: paragraphs(family.summary, warning),
    };
  }
  if (family.waitUntil !== undefined) {
    // A warning asks for a look at the release, so the summary doesn't say that none is needed.
    const noReview = warning ? "" : " You don't need to review it.";
    return {
      conclusion: "action_required",
      reason: "cooling-down",
      title: "Waiting for new versions to age",
      summary: paragraphs(
        family.why,
        warning,
        `The gate passes this pull request on its first scheduled run after ` +
          `${utcMinute(family.waitUntil)}, if nothing else changes.${noReview} ` +
          `To pass the gate sooner, approve it. ${APPROVAL_COUNTS}`
      ),
    };
  }

  return {
    conclusion: "action_required",
    reason: "needs-approval",
    title: "Waiting for an approval",
    summary: paragraphs(
      facts.author === DEPENDABOT_LOGIN ? family.why : undefined,
      warning,
      TO_PASS
    ),
  };
}
