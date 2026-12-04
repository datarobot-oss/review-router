import { DependencyFacts } from "../dependabot";
import { diffSnapshots, PackageDiff, snapshotWheel } from "./diff";
import { FetchFn, fetchWheel } from "./pypi";

const PYPI_ECOSYSTEMS = new Set(["pip", "uv"]);
const MAX_PACKAGES = 10;
// Far more than a real package needs. With the downloads in flight and one file's parse on top,
// a run still ends well inside the 10-minute job timeout of the setup guide.
const TIME_LIMIT_MS = 300_000;
const TIME_LIMIT_REASON = "the time limit for package diffs in this run ran out";
const MAX_NAMES = 10;
const MAX_FILES = 3;
// Names and paths come from package authors. Keeping them on one line inside a code span stops
// them from adding lines to the report, such as a forged "No new ... use".
// eslint-disable-next-line no-control-regex -- matching control characters is the purpose.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;

// One deadline for all calls in the process, so the package diffs of a sweep share one time
// budget.
let runDeadline: number | undefined;

/** Forgets the deadline of earlier calls. Only tests need it: a run is one process. */
export function resetPackageDiffClock(): void {
  runDeadline = undefined;
}

export interface DescribeOptions {
  fetchFn?: FetchFn;
  now?: () => number;
}

interface Bump {
  name: string;
  previous: string;
  version: string;
}

function count(value: number): string {
  return value.toLocaleString("en-US");
}

function plural(value: number, one: string, many: string): string {
  return `${count(value)} ${value === 1 ? one : many}`;
}

function plain(text: string): string {
  return text.replace(CONTROL_CHARACTERS, " ").replace(/`/g, "'");
}

function code(text: string): string {
  return `\`${plain(text)}\``;
}

function listed(items: string[], limit: number): string {
  const shown = items.slice(0, limit).map(code).join(", ");
  return items.length > limit ? `${shown} and ${count(items.length - limit)} more` : shown;
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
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
 * file of a package, once TIME_LIMIT_MS has passed since the first call in the process that had
 * a package to check. Returns markdown for
 * the check details, or undefined when there is nothing to check. Never throws: a package that
 * can't be checked gets its reason instead.
 */
export async function describePackageDiffs(
  dependencies: DependencyFacts[],
  options: DescribeOptions = {}
): Promise<string | undefined> {
  const bumps = bumpsToCheck(dependencies);
  if (bumps.length === 0) return undefined;
  const now = options.now ?? Date.now;
  runDeadline ??= now() + TIME_LIMIT_MS;
  const deadline = runDeadline;
  const checkTime = () => {
    if (now() > deadline) throw new Error(TIME_LIMIT_REASON);
  };

  const sections: string[] = [];
  for (const bump of bumps.slice(0, MAX_PACKAGES)) {
    const heading = `### ${code(bump.name)} ${plain(bump.previous)} → ${plain(bump.version)}`;
    let body: string[];
    try {
      checkTime();
      body = await describeBump(bump, options.fetchFn, checkTime);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      body = [`Not checked: ${sentence(plain(reason))}`];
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
