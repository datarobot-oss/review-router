import * as core from "@actions/core";
import { Octokit } from "../types";
import { ACTIONS_ECOSYSTEM, refSwaps, WorkflowChange } from "./actions";
import { DependencyFacts, VersionRelease } from "./dependabot";
import { API_TIMEOUT_MS } from "./package-diff/format";

const MAX_ACTIONS = 10;
const GHSA_ID = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;
// The CWE of embedded malicious code. GitHub has no malware advisories for Actions, and files a
// compromised action under this CWE.
const MALICIOUS_CODE = "CWE-506";
const FULL_SHA = /^[0-9a-f]{40}$/;
// Compare statuses that put the commit in the history of the base.
const IN_HISTORY = new Set(["behind", "identical"]);

const request = () => ({ request: { signal: AbortSignal.timeout(API_TIMEOUT_MS) } });

/** The data of a GitHub call, or undefined when it fails. Logs every failure but a 404. */
async function read<T>(what: string, call: () => Promise<{ data: T }>): Promise<T | undefined> {
  try {
    return (await call()).data;
  } catch (error) {
    if ((error as { status?: number }).status !== 404) {
      core.info(`No action facts for ${what}: ${error instanceof Error ? error.message : error}`);
    }
    return undefined;
  }
}

interface Verification {
  verified: boolean;
  verified_at?: string | null;
}

interface Repository {
  owner: string;
  repo: string;
}

/** The commit a tag names, following an annotated tag to its commit. */
async function tagCommit(
  octokit: Octokit,
  at: Repository,
  tag: string
): Promise<string | undefined> {
  const ref = await read(`${at.owner}/${at.repo} tag ${tag}`, () =>
    octokit.rest.git.getRef({ ...at, ref: `tags/${tag}`, ...request() })
  );
  if (!ref) return undefined;
  if (ref.object.type !== "tag") return ref.object.sha;
  const annotated = await read(`${at.owner}/${at.repo} tag ${tag}`, () =>
    octokit.rest.git.getTag({ ...at, tag_sha: ref.object.sha, ...request() })
  );
  return annotated?.object.sha;
}

/** The tag of a version, `v1.2.3` or `1.2.3`, with the commit it names. */
async function versionTag(
  octokit: Octokit,
  at: Repository,
  version: string
): Promise<{ tag: string; sha: string } | undefined> {
  const tags = version.startsWith("v") ? [version] : [`v${version}`, version];
  for (const tag of tags) {
    const sha = await tagCommit(octokit, at, tag);
    if (sha) return { tag, sha };
  }
  return undefined;
}

/**
 * What GitHub says about the commit that `ref` pins for `version`, or undefined when the commit
 * can't be read. A signed commit counts from the later of its signature and its release, an
 * unsigned one from its immutable release. Any other commit has no publish time, since the
 * committer sets the commit dates and a mutable release can have its tag moved.
 */
async function describeVersion(
  octokit: Octokit,
  at: Repository,
  defaultBranch: string,
  version: string,
  ref: string
): Promise<VersionRelease | undefined> {
  const tagged = await versionTag(octokit, at, version);
  const sha = FULL_SHA.test(ref) ? ref : await tagCommit(octokit, at, ref);
  if (!sha) return undefined;
  const commit = await read(`${at.owner}/${at.repo}@${sha}`, () =>
    octokit.rest.repos.getCommit({ ...at, ref: sha, ...request() })
  );
  if (!commit) return undefined;

  const matchesTag = tagged ? tagged.sha === sha : undefined;
  const release =
    tagged && matchesTag
      ? await read(`${at.owner}/${at.repo} release ${tagged.tag}`, () =>
          octokit.rest.repos.getReleaseByTag({ ...at, tag: tagged.tag, ...request() })
        )
      : undefined;
  const compare = await read(`${at.owner}/${at.repo} ${defaultBranch}...${sha}`, () =>
    octokit.rest.repos.compareCommitsWithBasehead({
      ...at,
      basehead: `${defaultBranch}...${sha}`,
      per_page: 1,
      ...request(),
    })
  );

  // The REST types predate `verified_at` and the `immutable` release field.
  const verification = commit.commit.verification as Verification | undefined;
  const signed = verification?.verified === true;
  const signedAt = signed && verification?.verified_at ? Date.parse(verification.verified_at) : NaN;
  const immutable = (release as { immutable?: boolean } | undefined)?.immutable === true;
  const releasedAt = release?.published_at ? Date.parse(release.published_at) : NaN;
  let publishedAt: number | undefined;
  if (!Number.isNaN(signedAt)) {
    publishedAt = Number.isNaN(releasedAt) ? signedAt : Math.max(signedAt, releasedAt);
  } else if (immutable && !Number.isNaN(releasedAt)) {
    publishedAt = releasedAt;
  }

  return {
    ...(publishedAt === undefined ? {} : { publishedAt }),
    provenance: false,
    action: {
      signed,
      immutable,
      onDefaultBranch: compare !== undefined && IN_HISTORY.has(compare.status),
      ...(matchesTag === undefined ? {} : { matchesTag }),
    },
  };
}

/** The one ref the patches move an action from and to, or undefined when they disagree. */
function onlyRefs(
  changes: WorkflowChange[],
  dep: DependencyFacts
): { before: string; after: string } | undefined {
  const swaps = changes.flatMap((change) =>
    change.patch ? (refSwaps(change.patch, [dep.name]) ?? []) : []
  );
  const befores = new Set(swaps.map((swap) => swap.before));
  const afters = new Set(swaps.map((swap) => swap.after));
  if (befores.size !== 1 || afters.size !== 1) return undefined;
  return { before: [...befores][0], after: [...afters][0] };
}

/**
 * Returns copies of `dependencies` with release facts for the first MAX_ACTIONS GitHub Actions:
 * the commit each pins, read from the ref swaps in `changes`, for the new and the previous
 * version. An action whose swaps disagree, or whose commit can't be read, keeps its facts unset.
 * Doesn't modify `dependencies` and never throws.
 */
export async function addActionFacts(
  octokit: Octokit,
  dependencies: DependencyFacts[],
  changes: WorkflowChange[]
): Promise<DependencyFacts[]> {
  const result = dependencies.map((dep) => ({ ...dep }));
  const actions = result
    .filter((dep) => dep.ecosystem === ACTIONS_ECOSYSTEM && dep.version)
    .slice(0, MAX_ACTIONS);
  const branches = new Map<string, Promise<string | undefined>>();

  await Promise.all(
    actions.map(async (dep) => {
      const refs = onlyRefs(changes, dep);
      if (!refs) return;
      const [owner, repo] = dep.name.split("/");
      const at = { owner, repo };
      const key = `${owner}/${repo}`.toLowerCase();
      if (!branches.has(key)) {
        branches.set(
          key,
          read(key, () => octokit.rest.repos.get({ ...at, ...request() })).then(
            (data) => data?.default_branch
          )
        );
      }
      const defaultBranch = await branches.get(key);
      if (!defaultBranch) return;
      const [released, previousRelease] = await Promise.all([
        describeVersion(octokit, at, defaultBranch, dep.version as string, refs.after),
        dep.previous
          ? describeVersion(octokit, at, defaultBranch, dep.previous, refs.before)
          : undefined,
      ]);
      if (released) dep.released = released;
      if (previousRelease) dep.previousRelease = previousRelease;
    })
  );
  return result;
}

interface GlobalAdvisory {
  ghsa_id: string;
  cwes?: { cwe_id: string }[] | null;
}

/**
 * Returns copies of `dependencies` with the GitHub advisories of the new version of the first
 * MAX_ACTIONS GitHub Actions in `advisories`, and those that mark embedded malicious code in
 * `malicious`. An action whose lookup fails keeps both unset. Doesn't modify `dependencies` and
 * never throws.
 */
export async function addActionAdvisories(
  octokit: Octokit,
  dependencies: DependencyFacts[]
): Promise<DependencyFacts[]> {
  const result = dependencies.map((dep) => ({ ...dep }));
  const actions = result
    .filter((dep) => dep.ecosystem === ACTIONS_ECOSYSTEM && dep.version)
    .slice(0, MAX_ACTIONS);
  await Promise.all(
    actions.map(async (dep) => {
      const repository = dep.name.split("/").slice(0, 2).join("/");
      const affects = `${repository}@${dep.version}`;
      const found = await read(`the advisories of ${affects}`, () =>
        octokit.rest.securityAdvisories.listGlobalAdvisories({
          ecosystem: "actions",
          affects,
          per_page: 100,
          ...request(),
        })
      );
      if (!found) return;
      const valid = (found as GlobalAdvisory[]).filter((advisory) =>
        GHSA_ID.test(advisory.ghsa_id)
      );
      dep.advisories = valid.map((advisory) => advisory.ghsa_id);
      dep.malicious = valid
        .filter((advisory) => advisory.cwes?.some((cwe) => cwe.cwe_id === MALICIOUS_CODE))
        .map((advisory) => advisory.ghsa_id);
    })
  );
  return result;
}
