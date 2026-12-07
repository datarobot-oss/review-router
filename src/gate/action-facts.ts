import * as core from "@actions/core";
import { Octokit } from "../types";
import { ACTIONS_ECOSYSTEM, isUpdated, refSwaps, WorkflowChange } from "./actions";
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
// A GitHub owner or repository name, and never a path segment that moves up.
const REPOSITORY_PART = /^(?!\.\.?$)[\w.-]+$/;

const request = () => ({ request: { signal: AbortSignal.timeout(API_TIMEOUT_MS) } });

/** The data of a GitHub call, or undefined when GitHub answers 404. Throws any other failure. */
async function found<T>(call: () => Promise<{ data: T }>): Promise<T | undefined> {
  try {
    return (await call()).data;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw error;
  }
}

/** The result of `call`, or undefined when it throws, which it logs. */
async function read<T>(what: string, call: () => Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await call();
  } catch (error) {
    core.info(`No action facts for ${what}: ${error instanceof Error ? error.message : error}`);
    return undefined;
  }
}

/** The repository of an action, `owner/repo/path` read as `owner/repo`, if the name is valid. */
export function repositoryOf(name: string): Repository | undefined {
  const [owner, repo] = name.split("/");
  return owner && repo && REPOSITORY_PART.test(owner) && REPOSITORY_PART.test(repo)
    ? { owner, repo }
    : undefined;
}

interface Verification {
  verified: boolean;
  verified_at?: string | null;
}

export interface Repository {
  owner: string;
  repo: string;
}

/** The commit a tag names, following an annotated tag to its commit. */
async function tagCommit(
  octokit: Octokit,
  at: Repository,
  tag: string
): Promise<string | undefined> {
  const ref = await found(() =>
    octokit.rest.git.getRef({ ...at, ref: `tags/${tag}`, ...request() })
  );
  if (!ref) return undefined;
  if (ref.object.type !== "tag") return ref.object.sha;
  const annotated = await found(() =>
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
 * doesn't exist. Throws when a GitHub call fails. A signed commit counts from the later of its signature and its release, an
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
  const commit = await found(() => octokit.rest.repos.getCommit({ ...at, ref: sha, ...request() }));
  if (!commit) return undefined;

  const matchesTag = tagged ? tagged.sha === sha : undefined;
  const release =
    tagged && matchesTag
      ? await found(() =>
          octokit.rest.repos.getReleaseByTag({ ...at, tag: tagged.tag, ...request() })
        )
      : undefined;
  const compare = await found(() =>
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

/**
 * The one ref the patches move `dep` from and to, of the swaps of `actions`, with the names in
 * the swaps, or undefined when the refs disagree. A name can be in a subdirectory of `dep`.
 */
export function onlyRefs(
  changes: WorkflowChange[],
  actions: string[],
  dep: DependencyFacts
): { before: string; after: string; names: string[] } | undefined {
  const swaps = changes
    .flatMap((change) => (change.patch ? (refSwaps(change.patch, actions) ?? []) : []))
    .filter((swap) => isUpdated(swap.name, [dep.name]));
  const befores = new Set(swaps.map((swap) => swap.before));
  const afters = new Set(swaps.map((swap) => swap.after));
  if (befores.size !== 1 || afters.size !== 1) return undefined;
  const names = [...new Set(swaps.map((swap) => swap.name))];
  return { before: [...befores][0], after: [...afters][0], names };
}

/**
 * Returns copies of `dependencies` with release facts for the first MAX_ACTIONS GitHub Actions:
 * the commit each pins, read from the ref swaps in `changes`, for the new and the previous
 * version. A version whose swaps disagree, whose commit doesn't exist or whose lookup fails keeps
 * its facts unset. Doesn't modify `dependencies` and never throws.
 */
export async function addActionFacts(
  octokit: Octokit,
  dependencies: DependencyFacts[],
  changes: WorkflowChange[]
): Promise<DependencyFacts[]> {
  const result = dependencies.map((dep) => ({ ...dep }));
  const updated = result.filter((dep) => dep.ecosystem === ACTIONS_ECOSYSTEM);
  const names = updated.map((dep) => dep.name);
  const branches = new Map<string, Promise<string | undefined>>();

  await Promise.all(
    updated
      .filter((dep) => dep.version)
      .slice(0, MAX_ACTIONS)
      .map(async (dep) => {
        const refs = onlyRefs(changes, names, dep);
        const at = repositoryOf(dep.name);
        if (!refs || !at) return;
        const key = `${at.owner}/${at.repo}`.toLowerCase();
        if (!branches.has(key)) {
          branches.set(
            key,
            read(key, () => found(() => octokit.rest.repos.get({ ...at, ...request() }))).then(
              (data) => data?.default_branch
            )
          );
        }
        const defaultBranch = await branches.get(key);
        if (!defaultBranch) return;
        const describe = (version: string, ref: string) =>
          read(`${key}@${version}`, () =>
            describeVersion(octokit, at, defaultBranch, version, ref)
          );
        const [released, previousRelease] = await Promise.all([
          describe(dep.version as string, refs.after),
          dep.previous ? describe(dep.previous, refs.before) : undefined,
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
      const at = repositoryOf(dep.name);
      if (!at) return;
      const affects = `${at.owner}/${at.repo}@${dep.version}`;
      const listed = await read(`the advisories of ${affects}`, () =>
        found(() =>
          octokit.rest.securityAdvisories.listGlobalAdvisories({
            ecosystem: "actions",
            affects,
            per_page: 100,
            ...request(),
          })
        )
      );
      if (!listed) return;
      const valid = (listed as GlobalAdvisory[]).filter((advisory) =>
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
