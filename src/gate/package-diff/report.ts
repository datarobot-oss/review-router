import { DependencyFacts } from "../dependabot";
import { diffSnapshots, PackageDiff, snapshotWheel } from "./diff";
import {
  code,
  count,
  listed,
  notChecked,
  plural,
  resetPackageDiffClock,
  startClock,
} from "./format";
import { FetchFn, fetchWheel } from "./pypi";

// Callers that reset the shared clock import it from here.
export { resetPackageDiffClock };

const PYPI_ECOSYSTEMS = new Set(["pip", "uv"]);
const MAX_PACKAGES = 10;
const MAX_NAMES = 10;
const MAX_FILES = 3;
// Up to 64 characters of a Python version, including an epoch (`1!2.0`) and a local part
// (`1.0+x_y-z`). An underscore stands only between letters or digits, where markdown doesn't read
// it as emphasis.
const PLAIN_VERSION = /^(?:[0-9A-Za-z.+!-]|(?<=[0-9A-Za-z])_(?=[0-9A-Za-z])){1,64}$/;

export interface DescribeOptions {
  fetchFn?: FetchFn;
  now?: () => number;
}

interface Bump {
  name: string;
  previous: string;
  version: string;
}

/**
 * A version as it can stand in a line of markdown: as it is when PLAIN_VERSION matches, else a code
 * span.
 */
function versionText(version: string): string {
  return PLAIN_VERSION.test(version) ? version : code(version);
}

function bumpsToCheck(dependencies: DependencyFacts[]): Bump[] {
  const seen = new Set<string>();
  const bumps: Bump[] = [];
  for (const dep of dependencies) {
    if (!PYPI_ECOSYSTEMS.has(dep.ecosystem) || !dep.previous || !dep.version) continue;
    if (dep.previous === dep.version) continue;
    const key = `${dep.name.toLowerCase()} ${dep.previous} ${dep.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    bumps.push({ name: dep.name, previous: dep.previous, version: dep.version });
  }
  return bumps;
}

function renderDiff(diff: PackageDiff): string[] {
  const [before, after] = diff.definitions;
  const scope = diff.notCompared.length > 0 ? " in the files compared" : "";
  const lines = [
    `- Public API${scope}: ${plural(before, "name", "names")} before, ${count(after)} after. ` +
      `${count(diff.removed.length)} removed, ${count(diff.changed.length)} changed, ` +
      `${count(diff.added.length)} added.`,
  ];
  if (diff.removed.length > 0) lines.push(`- Removed: ${listed(diff.removed, MAX_NAMES)}.`);
  if (diff.changed.length > 0) {
    lines.push(`- Changed signature: ${listed(diff.changed, MAX_NAMES)}.`);
  }
  if (diff.newUses.length === 0) {
    const where = diff.notRead.length > 0 ? " in the files read" : "";
    lines.push(
      `- No new process, network, native code, deserialization or dynamic code use${where}.`
    );
  }
  for (const use of diff.newUses) {
    const fresh = use.newToPackage ? ", new to the package," : "";
    lines.push(
      `- New \`${use.use}\` (${use.capability})${fresh} in ` +
        `${plural(use.files.length, "file", "files")}: ${listed(use.files, MAX_FILES)}.`
    );
  }
  const hooks = diff.newStartupHooks;
  if (hooks.length === 1) {
    lines.push(
      `- New startup hook: ${listed(hooks, MAX_NAMES)}. Python runs it whenever it starts.`
    );
  } else if (hooks.length > 1) {
    lines.push(
      `- New startup hooks: ${listed(hooks, MAX_NAMES)}. Python runs them whenever it starts.`
    );
  }
  const [filesBefore, filesAfter] = diff.pythonFiles;
  lines.push(`- Python files: ${count(filesBefore)} before, ${count(filesAfter)} after.`);
  const { notRead, notCompared } = diff;
  if (notRead.length > 0) {
    const [verb, whose] = notRead.length === 1 ? ["was", "its"] : ["were", "their"];
    lines.push(
      `- ${plural(notRead.length, "file", "files")} ${verb} too large to read, so ${whose} ` +
        `uses were not checked: ${listed(notRead, MAX_FILES)}.`
    );
  }
  if (notCompared.length > 0) {
    const [verb, whose] = notCompared.length === 1 ? ["was", "its"] : ["were", "their"];
    lines.push(
      `- ${plural(notCompared.length, "file", "files")} did not fully parse or ${verb} too ` +
        `large to read, so ${whose} definitions were not compared: ` +
        `${listed(notCompared, MAX_FILES)}.`
    );
  }
  return lines;
}

async function describeBump(
  bump: Bump,
  fetchFn: FetchFn | undefined,
  checkTime: () => void
): Promise<string[]> {
  const [before, after] = await Promise.all([
    fetchWheel(bump.name, bump.previous, fetchFn),
    fetchWheel(bump.name, bump.version, fetchFn),
  ]);
  return renderDiff(
    diffSnapshots(snapshotWheel(before, checkTime), snapshotWheel(after, checkTime))
  );
}

/**
 * Describes what changed inside each pip and uv package a pull request bumps, from the wheels on
 * PyPI. Checks at most MAX_PACKAGES packages per call. Stops before the next package, or the next
 * file of a package, once the time limit of the run has passed. The limit starts at the first call
 * in the process that had a package to check, or at the first read of `describeDependencyDiffs`.
 * Returns markdown for the check details, or undefined when there is nothing to check. Never
 * throws: a package that can't be checked gets its reason instead.
 */
export async function describePackageDiffs(
  dependencies: DependencyFacts[],
  options: DescribeOptions = {}
): Promise<string | undefined> {
  const bumps = bumpsToCheck(dependencies);
  if (bumps.length === 0) return undefined;
  const checkTime = startClock(options.now ?? Date.now);

  const sections: string[] = [];
  for (const bump of bumps.slice(0, MAX_PACKAGES)) {
    const heading = `### ${code(bump.name)} ${versionText(bump.previous)} → ${versionText(bump.version)}`;
    let body: string[];
    try {
      checkTime();
      body = await describeBump(bump, options.fetchFn, checkTime);
    } catch (error) {
      body = [notChecked(error)];
    }
    sections.push([heading, "", ...body].join("\n"));
  }
  const rest = bumps.length - MAX_PACKAGES;
  if (rest > 0) {
    sections.push(
      rest === 1
        ? "1 more package was not checked."
        : `${count(rest)} more packages were not checked.`
    );
  }

  return [
    "## Package diff",
    "",
    "Report only: the diff does not change the decision. The gate compares the wheels published on PyPI and runs no package code.",
    "",
    sections.join("\n\n"),
  ].join("\n");
}
