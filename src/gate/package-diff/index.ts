import * as core from "@actions/core";
import { Octokit } from "../../types";
import { WorkflowChange } from "../actions";
import { DependencyFacts } from "../dependabot";
import { describeActionDiffs } from "./action-report";
import { API_TIMEOUT_MS, startTimer, TIME_LIMIT_REASON } from "./format";
import { describeGoDiffs } from "./go-report";
import { markPublicModules } from "./go-visibility";
import { changedModules, GoModuleChange, mergeModuleChanges } from "./gosum";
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
const GO_ECOSYSTEM = "go_modules";
const LOCKFILE = /(^|\/)package-lock\.json$/;
// Lockfiles that the diff doesn't read. A changed one can hold bumps that package-lock.json lacks.
const OTHER_LOCKFILE = /(^|\/)(yarn\.lock|pnpm-lock\.yaml|npm-shrinkwrap\.json|bun\.lockb?)$/;
// One lockfile costs two API calls, and a pull request that changes more is not a normal bump.
const MAX_LOCKFILES = 10;
const GO_SUM = /(^|\/)go\.sum$/;
// One go.sum costs two API calls too.
const MAX_GO_SUMS = 10;
const MIB = 1024 * 1024;
// A single-line file of 50 MB took 1.1 GB to parse. A real lockfile is far smaller than its cap.
const MAX_LOCKFILE_MIB = 32;
const MAX_GO_SUM_MIB = 8;

/**
 * The pull request a diff covers: both commits of its range, the files it changes and the
 * changes to files under `.github/`.
 */
export interface PullRange {
  baseSha: string;
  headSha: string;
  files: string[];
  workflowChanges?: WorkflowChange[];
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
    request: { signal: AbortSignal.timeout(API_TIMEOUT_MS) },
  });
  return data as unknown as string;
}

/** A file at the base and at the head of the pull request, or why it can't be read. */
type FilePair = { base: string | undefined; head: string } | { unused: string };

/** The size in bytes of a file read as text, or 0 for a directory or a submodule. */
function byteLength(content: unknown): number {
  return typeof content === "string" ? Buffer.byteLength(content) : 0;
}

/**
 * Reads a file at the base and at the head of the pull request. A file that is missing at base
 * has an undefined `base`. The file is unused when either side can't be read, other than a base
 * that is missing, or when either side is over `maxMib` MiB. The limit applies to the text read,
 * before anything parses it. The reason never holds file content or an error message.
 */
async function readFilePair(
  octokit: Octokit,
  owner: string,
  repo: string,
  pull: PullRange,
  path: string,
  maxMib: number
): Promise<FilePair> {
  try {
    const [base, head] = await Promise.all([
      readContent(octokit, owner, repo, path, pull.baseSha).catch((error) => {
        if (isNotFound(error)) return undefined;
        throw error;
      }),
      readContent(octokit, owner, repo, path, pull.headSha),
    ]);
    if (Math.max(byteLength(base), byteLength(head)) > maxMib * MIB) {
      return { unused: `over the ${maxMib} MiB limit` };
    }
    return { base, head };
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    return { unused: typeof status === "number" ? `unreadable (HTTP ${status})` : "unreadable" };
  }
}

/**
 * The changes of one lockfile and the names it resolves from another registry, or why the
 * changes can't be told.
 */
type LockfileRead = { changes: LockChange[]; elsewhere: Set<string> } | { unused: string };

/**
 * Reads the changes of one lockfile between the base and the head of the pull request. A
 * lockfile that is missing at base is new, so every package in it counts as new. The lockfile is
 * unused when either side can't be read, other than a base that is missing, when either side is
 * over MAX_LOCKFILE_MIB, when it isn't valid JSON, or when the head has no `packages` map. The
 * reason never holds lockfile content or an error message.
 */
async function readLockfile(
  octokit: Octokit,
  owner: string,
  repo: string,
  pull: PullRange,
  path: string
): Promise<LockfileRead> {
  const pair = await readFilePair(octokit, owner, repo, pull, path, MAX_LOCKFILE_MIB);
  if ("unused" in pair) return pair;
  const { base, head } = pair;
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
  dependencies: DependencyFacts[],
  now: () => number
): Promise<LockChange[]> {
  const lockfiles = [...new Set(pull.files.filter((file) => LOCKFILE.test(file)))].sort();
  const timeIsUp = lockfiles.length > 0 ? startTimer(now) : () => false;
  const reads: LockfileRead[] = [];
  // One lockfile at a time, so memory holds at most the two sides of one.
  for (const path of lockfiles.slice(0, MAX_LOCKFILES)) {
    reads.push(
      timeIsUp()
        ? { unused: TIME_LIMIT_REASON }
        : await readLockfile(octokit, owner, repo, pull, path)
    );
  }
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

function logUnusedGoSum(path: string, reason: string): void {
  // JSON.stringify keeps a crafted path on one line.
  core.info(`Package diff: ${JSON.stringify(path)} not used (${reason}).`);
}

/**
 * Reads the changes of one `go.sum` between the base and the head of the pull request. The file is
 * unused when either side can't be read, other than a base that is missing, when either side is
 * over MAX_GO_SUM_MIB, when either side isn't text, or when its parse throws.
 */
async function readGoSum(
  octokit: Octokit,
  owner: string,
  repo: string,
  pull: PullRange,
  path: string
): Promise<{ changes: GoModuleChange[] } | { unused: string }> {
  const pair = await readFilePair(octokit, owner, repo, pull, path, MAX_GO_SUM_MIB);
  if ("unused" in pair) return pair;
  const { base, head } = pair;
  // The API returns JSON, not text, for a directory or a submodule.
  if ((base !== undefined && typeof base !== "string") || typeof head !== "string") {
    return { unused: "not a text file" };
  }
  try {
    return { changes: changedModules(base, head) };
  } catch {
    return { unused: "can't be parsed" };
  }
}

/**
 * The Go modules that the changed `go.sum` files add or move to another version, marked public
 * or not. Reads at most MAX_GO_SUMS files, in path order. A `go.sum` that is not used is logged
 * with the reason and adds no module. Once `timeIsUp` returns true, reads no file and looks up no
 * repository.
 */
async function goChanges(
  octokit: Octokit,
  owner: string,
  repo: string,
  pull: PullRange,
  now: () => number
): Promise<GoModuleChange[]> {
  const goSums = [...new Set(pull.files.filter((file) => GO_SUM.test(file)))].sort();
  if (goSums.length === 0) return [];
  const timeIsUp = startTimer(now);
  const reads: Awaited<ReturnType<typeof readGoSum>>[] = [];
  // One go.sum at a time, so memory holds at most the two sides of one.
  for (const path of goSums.slice(0, MAX_GO_SUMS)) {
    reads.push(
      timeIsUp() ? { unused: TIME_LIMIT_REASON } : await readGoSum(octokit, owner, repo, pull, path)
    );
  }
  const changes: GoModuleChange[][] = [];
  reads.forEach((read, index) => {
    if ("unused" in read) logUnusedGoSum(goSums[index], read.unused);
    else changes.push(read.changes);
  });
  for (const path of goSums.slice(MAX_GO_SUMS)) {
    logUnusedGoSum(path, `over the limit of ${MAX_GO_SUMS} go.sum files`);
  }
  return markPublicModules(octokit, mergeModuleChanges(changes), timeIsUp);
}

/**
 * Describes what changed inside the packages that a Dependabot pull request bumps: the pip and
 * uv packages Dependabot names, every npm package that the changed `package-lock.json` files add
 * or move to another version, and every Go module that the changed `go.sum` files add or move to
 * another version. Reads at most MAX_LOCKFILES lockfiles and at most MAX_GO_SUMS `go.sum` files,
 * each in path order. Doesn't use a lockfile over MAX_LOCKFILE_MIB MiB or a `go.sum` over
 * MAX_GO_SUM_MIB MiB. Also checks the npm bumps Dependabot names for a lockfile that can't be
 * used, for a lockfile over the limit of MAX_LOCKFILES, when no `package-lock.json` changed, and
 * when the pull request changes a `yarn.lock`, `pnpm-lock.yaml`, `npm-shrinkwrap.json`,
 * `bun.lock` or `bun.lockb`. Skips a named bump whose name or `@scope/` a lockfile that it read
 * resolves from another registry. Takes the Go modules from the `go.sum` files alone, and
 * downloads only those that `markPublicModules` marks public. Runs the npm part when a dependency
 * has the ecosystem `npm_and_yarn`, and the Go part when one has `go_modules`. Logs each lockfile
 * and `go.sum` it doesn't use with the reason. Starts the time limit that the three diffs share
 * when the first of them has something to read, and once it has passed, reads no lockfile or
 * `go.sum` and looks up no repository. Describes the GitHub Actions bumps from the refs that
 * `workflowChanges` move them between. Returns the Python, npm, Go and GitHub Actions sections as
 * markdown joined by a blank line, or undefined when none has one. Never throws.
 */
export async function describeDependencyDiffs(
  octokit: Octokit,
  owner: string,
  repo: string,
  pull: PullRange,
  dependencies: DependencyFacts[],
  options?: DescribeOptions
): Promise<string | undefined> {
  const now = options?.now ?? Date.now;
  const python = await describePackageDiffs(dependencies, options);
  const npm = dependencies.some((dep) => dep.ecosystem === NPM_ECOSYSTEM)
    ? await describeNpmDiffs(
        await npmChanges(octokit, owner, repo, pull, dependencies, now),
        options
      )
    : undefined;
  const go = dependencies.some((dep) => dep.ecosystem === GO_ECOSYSTEM)
    ? await describeGoDiffs(await goChanges(octokit, owner, repo, pull, now), options)
    : undefined;
  const actions = await describeActionDiffs(
    octokit,
    dependencies,
    pull.workflowChanges ?? [],
    options
  );
  const sections = [python, npm, go, actions].filter((section) => section !== undefined);
  return sections.length > 0 ? sections.join("\n\n") : undefined;
}
