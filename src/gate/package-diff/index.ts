import * as core from "@actions/core";
import { Octokit } from "../../types";
import { DependencyFacts } from "../dependabot";
import {
  changedPackages,
  LockChange,
  mergeChanges,
  packageScope,
  resolvedElsewhere,
} from "./lockfile";
import { describeNpmDiffs } from "./npm-report";
import { describePackageDiffs, DescribeOptions } from "./report";

const NPM_ECOSYSTEM = "npm_and_yarn";
const LOCKFILE = /(^|\/)package-lock\.json$/;
// Lockfiles that the diff doesn't read. A changed one can hold bumps that package-lock.json lacks.
const OTHER_LOCKFILE = /(^|\/)(yarn\.lock|pnpm-lock\.yaml|npm-shrinkwrap\.json|bun\.lockb?)$/;
// One lockfile costs two API calls, and a pull request that changes more is not a normal bump.
const MAX_LOCKFILES = 10;

/** The pull request a diff covers: both commits of its range and the files it changes. */
export interface PullRange {
  baseSha: string;
  headSha: string;
  files: string[];
}

function isNotFound(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 404;
}

async function readContent(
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
 * The changes of one lockfile and the names it resolves from another registry, or why the
 * changes can't be told.
 */
type LockfileRead = { changes: LockChange[]; elsewhere: Set<string> } | { unused: string };

/**
 * Reads the changes of one lockfile between the base and the head of the pull request. A
 * lockfile that is missing at base is new, so every package in it counts as new. The lockfile is
 * unused when either side can't be read, other than a base that is missing, when it isn't valid
 * JSON, or when the head has no `packages` map. The reason never holds lockfile content or an
 * error message.
 */
async function readLockfile(
  octokit: Octokit,
  owner: string,
  repo: string,
  pull: PullRange,
  path: string
): Promise<LockfileRead> {
  let base: string | undefined;
  let head: string;
  try {
    [base, head] = await Promise.all([
      readContent(octokit, owner, repo, path, pull.baseSha).catch((error) => {
        if (isNotFound(error)) return undefined;
        throw error;
      }),
      readContent(octokit, owner, repo, path, pull.headSha),
    ]);
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    return { unused: typeof status === "number" ? `unreadable (HTTP ${status})` : "unreadable" };
  }
  try {
    const changes = changedPackages(base, head);
    return changes
      ? { changes, elsewhere: resolvedElsewhere(head) }
      : { unused: "no packages map" };
  } catch {
    return { unused: "invalid JSON" };
  }
}

/**
 * The bumps Dependabot names, as lockfile changes. A bump whose name or `@scope/` is in
 * `elsewhere` isn't from the public registry. Without a lockfile that says otherwise, the
 * registry is unknown, so a bump counts as public.
 */
function namedBumps(dependencies: DependencyFacts[], elsewhere: Set<string>): LockChange[] {
  return dependencies
    .filter((dep) => dep.ecosystem === NPM_ECOSYSTEM && dep.previous && dep.version)
    .filter((dep) => dep.previous !== dep.version)
    .map((dep) => {
      const scope = packageScope(dep.name);
      return {
        name: dep.name,
        previous: dep.previous,
        version: dep.version as string,
        fromPublicRegistry: !elsewhere.has(dep.name) && !(scope && elsewhere.has(scope)),
      };
    });
}

function logUnused(path: string, reason: string): void {
  // JSON.stringify keeps a crafted path on one line.
  core.info(
    `Package diff: ${JSON.stringify(path)} not used (${reason}). ` +
      "Using the npm bumps Dependabot names instead."
  );
}

async function npmChanges(
  octokit: Octokit,
  owner: string,
  repo: string,
  pull: PullRange,
  dependencies: DependencyFacts[]
): Promise<LockChange[]> {
  const lockfiles = [...new Set(pull.files.filter((file) => LOCKFILE.test(file)))].sort();
  const reads = await Promise.all(
    lockfiles.slice(0, MAX_LOCKFILES).map((path) => readLockfile(octokit, owner, repo, pull, path))
  );
  const others = [...new Set(pull.files.filter((file) => OTHER_LOCKFILE.test(file)))].sort();
  const changes: LockChange[][] = [];
  const elsewhere = new Set<string>();
  let unused = lockfiles.length === 0 || others.length > 0;
  reads.forEach((read, index) => {
    if ("changes" in read) {
      changes.push(read.changes);
      read.elsewhere.forEach((name) => elsewhere.add(name));
    } else {
      unused = true;
      logUnused(lockfiles[index], read.unused);
    }
  });
  for (const path of lockfiles.slice(MAX_LOCKFILES)) {
    unused = true;
    logUnused(path, `over the limit of ${MAX_LOCKFILES} lockfiles`);
  }
  for (const path of others) logUnused(path, "not a package-lock.json");
  return mergeChanges(unused ? [...changes, namedBumps(dependencies, elsewhere)] : changes);
}

/**
 * Describes what changed inside the packages that a Dependabot pull request bumps: the pip and
 * uv packages Dependabot names, and every npm package that the changed `package-lock.json` files
 * add or move to another version. Reads at most MAX_LOCKFILES lockfiles, in path order. Also
 * checks the npm bumps Dependabot names for a lockfile that can't be read or has no `packages`
 * map, for a lockfile over the cap, when no `package-lock.json` changed, and when the pull
 * request changes a `yarn.lock`, `pnpm-lock.yaml`, `npm-shrinkwrap.json`, `bun.lock` or
 * `bun.lockb`. Skips a named bump whose name or `@scope/` a lockfile that it read resolves from
 * another registry. Logs each lockfile it doesn't use with the reason. Returns the Python and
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
