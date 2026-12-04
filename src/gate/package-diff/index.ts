import { Octokit } from "../../types";
import { DependencyFacts } from "../dependabot";
import { changedPackages, LockChange, mergeChanges } from "./lockfile";
import { describeNpmDiffs } from "./npm-report";
import { describePackageDiffs, DescribeOptions } from "./report";

const NPM_ECOSYSTEM = "npm_and_yarn";
const LOCKFILE = /(^|\/)package-lock\.json$/;

/** The pull request a diff covers: both commits of its range and the files it changes. */
export interface PullRange {
  baseSha: string;
  headSha: string;
  files: string[];
}

function isNotFound(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 404;
}

async function readLockfile(
  octokit: Octokit,
  owner: string,
  repo: string,
  path: string,
  ref: string
): Promise<string> {
  const { data } = await octokit.rest.repos.getContent({
    owner,
    repo,
    path,
    ref,
    mediaType: { format: "raw" },
  });
  return data as unknown as string;
}

/**
 * The changes of one lockfile between the base and the head of the pull request, or undefined
 * when they can't be told: the head can't be read, either side isn't valid JSON, the lockfile has
 * no `packages` map, or the base can't be read for another reason than 404. A lockfile that is
 * missing at base is new, so every package in it counts as new.
 */
async function lockfileChanges(
  octokit: Octokit,
  owner: string,
  repo: string,
  pull: PullRange,
  path: string
): Promise<LockChange[] | undefined> {
  try {
    const [base, head] = await Promise.all([
      readLockfile(octokit, owner, repo, path, pull.baseSha).catch((error) => {
        if (isNotFound(error)) return undefined;
        throw error;
      }),
      readLockfile(octokit, owner, repo, path, pull.headSha),
    ]);
    return changedPackages(base, head);
  } catch {
    return undefined;
  }
}

/** The bumps Dependabot names, as lockfile changes. Without a lockfile, the registry is unknown. */
function namedBumps(dependencies: DependencyFacts[]): LockChange[] {
  return dependencies
    .filter((dep) => dep.ecosystem === NPM_ECOSYSTEM && dep.previous && dep.version)
    .filter((dep) => dep.previous !== dep.version)
    .map((dep) => ({
      name: dep.name,
      previous: dep.previous,
      version: dep.version as string,
      fromPublicRegistry: true,
    }));
}

async function npmChanges(
  octokit: Octokit,
  owner: string,
  repo: string,
  pull: PullRange,
  dependencies: DependencyFacts[]
): Promise<LockChange[]> {
  const lockfiles = [...new Set(pull.files.filter((file) => LOCKFILE.test(file)))];
  const lists = await Promise.all(
    lockfiles.map((path) => lockfileChanges(octokit, owner, repo, pull, path))
  );
  const known = lists.filter((list): list is LockChange[] => list !== undefined);
  const unknown = known.length < lists.length || lockfiles.length === 0;
  return mergeChanges(unknown ? [...known, namedBumps(dependencies)] : known);
}

/**
 * Describes what changed inside the packages that a Dependabot pull request bumps: the pip and
 * uv packages Dependabot names, and every npm package that the changed `package-lock.json` files
 * add or move to another version. Falls back to the npm bumps Dependabot names for a lockfile that
 * can't be read or has no `packages` map, and when no lockfile changed. Returns the Python and
 * npm sections as markdown joined by a blank line, or undefined when neither has one. Never
 * throws.
 */
export async function describeDependencyDiffs(
  octokit: Octokit,
  owner: string,
  repo: string,
  pull: PullRange,
  dependencies: DependencyFacts[],
  options?: DescribeOptions
): Promise<string | undefined> {
  const python = await describePackageDiffs(dependencies, options);
  const npm = dependencies.some((dep) => dep.ecosystem === NPM_ECOSYSTEM)
    ? await describeNpmDiffs(await npmChanges(octokit, owner, repo, pull, dependencies), options)
    : undefined;
  const sections = [python, npm].filter((section) => section !== undefined);
  return sections.length > 0 ? sections.join("\n\n") : undefined;
}
