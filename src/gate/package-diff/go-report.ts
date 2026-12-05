import { byteSize, code, count, listed, notChecked, plural, startClock } from "./format";
import { diffModules, GoDiff, hasGoFacts } from "./go-diff";
import { assertProxyRequest, fetchModuleZip, isModuleVersion } from "./go-proxy";
import { ModuleZip, openModuleZip } from "./go-zip";
import { GoModuleChange } from "./gosum";
import { FetchFn } from "./pypi";
import { DescribeOptions } from "./report";

/**
 * The most module changes per call that `markPublicModules` looks up and `describeGoDiffs` takes.
 */
export const MAX_MODULES = 50;
const MAX_NAMES = 10;
const MAX_FILES = 3;
const HASH_MISMATCH = "The zip on proxy.golang.org doesn't match its go.sum hash.";
const HASH_CONFLICT = "The go.sum files list different hashes for a version of this module.";

/** A version as it can stand in a line of markdown: as it is when valid, else a code span. */
function versionText(version: string): string {
  return isModuleVersion(version) ? version : code(version);
}

function inFiles(files: string[]): string {
  return `in ${plural(files.length, "file", "files")}: ${listed(files, MAX_FILES)}`;
}

function countsLine(diff: GoDiff): string {
  const [filesBefore, filesAfter] = diff.goFiles;
  const [sizeBefore, sizeAfter] = diff.zipSize;
  if (diff.isNew) return `- Go files: ${count(filesAfter)}. Zip size: ${byteSize(sizeAfter)}.`;
  return (
    `- Go files: ${count(filesBefore)} before, ${count(filesAfter)} after, ` +
    `${count(diff.changedFiles)} changed. ` +
    `Zip size: ${byteSize(sizeBefore)} before, ${byteSize(sizeAfter)} after.`
  );
}

function renderDiff(diff: GoDiff): string[] {
  // A new module has no previous version, so none of its facts is "new".
  const { isNew } = diff;
  const lines: string[] = [];
  for (const use of diff.newUses) {
    const label = isNew ? "Uses" : "New";
    const newToModule = use.newToPackage && !isNew ? ", new to the module," : "";
    lines.push(
      `- ${label} ${code(use.use)} (${use.capability})${newToModule} ${inFiles(use.files)}.`
    );
  }
  if (diff.newInits.length > 0) {
    const label = isNew ? "`init()`" : "New `init()`";
    lines.push(
      `- ${label}, which runs on import, in a package that can run commands, ` +
        `${inFiles(diff.newInits)}.`
    );
  }
  if (diff.newVarCalls.length > 0) {
    const label = isNew
      ? "Package-level `var` set by a call"
      : "New package-level `var` set by a call";
    lines.push(
      `- ${label}, which runs on import, in a package that can run commands, ` +
        `${inFiles(diff.newVarCalls)}.`
    );
  }
  if (diff.newLinkname.length > 0) {
    const label = isNew ? "`//go:linkname`" : "New `//go:linkname`";
    lines.push(`- ${label} ${inFiles(diff.newLinkname)}.`);
  }
  if (diff.newNative.length > 0) {
    const label = isNew ? "Native code" : "New native code";
    lines.push(`- ${label}: ${listed(diff.newNative, MAX_FILES)}.`);
  }
  if (diff.changedNative.length > 0) {
    lines.push(`- Changed native code: ${listed(diff.changedNative, MAX_FILES)}.`);
  }
  if (diff.newHosts.length > 0) {
    const label = isNew ? "Network hosts" : "New network hosts";
    lines.push(`- ${label} in the code: ${listed(diff.newHosts, MAX_NAMES)}.`);
  }
  if (diff.newBlobs.length > 0) {
    const strings = diff.newBlobs.length === 1 ? "string" : "strings";
    const label = isNew ? `Long base64 ${strings}` : `New long base64 ${strings}`;
    lines.push(`- ${label} ${inFiles(diff.newBlobs)}.`);
  }
  lines.push(countsLine(diff));
  const { notRead } = diff;
  if (notRead.length > 0) {
    const [verb, whose] = notRead.length === 1 ? ["was", "its"] : ["were", "their"];
    lines.push(
      `- ${plural(notRead.length, "file", "files")} ${verb} not read in full, so ${whose} ` +
        `facts were not checked: ${listed(notRead, MAX_FILES)}.`
    );
  }
  return lines;
}

async function download(
  path: string,
  version: string,
  hash: string | undefined,
  fetchFn: FetchFn | undefined
): Promise<ModuleZip> {
  const zip = openModuleZip(await fetchModuleZip(path, version, fetchFn), path, version);
  if (zip.h1 !== hash) throw new Error(HASH_MISMATCH);
  return zip;
}

async function describeChange(
  change: GoModuleChange,
  fetchFn: FetchFn | undefined,
  checkTime: () => void
): Promise<GoDiff> {
  const { path, version, previous } = change;
  assertProxyRequest(path, version);
  if (previous !== undefined) assertProxyRequest(path, previous);
  const [before, after] = await Promise.all([
    previous === undefined ? undefined : download(path, previous, change.previousHash, fetchFn),
    download(path, version, change.hash, fetchFn),
  ]);
  return diffModules(before, after, checkTime);
}

/**
 * Describes what changed inside each Go module that a `go.sum` file adds or moves to another
 * version, from the module zips on proxy.golang.org. Checks each zip against its `go.sum` hash.
 * Takes the first MAX_MODULES changes in input order and counts the rest as not checked. Of those,
 * checks the ones whose `public` is true, and lists the others as possibly private without
 * requesting them. A change with `hashConflict` gets that as its reason, without a download. So
 * does a change whose path or version, new or previous, `assertProxyRequest` rejects. Once the time
 * limit shared with the Python and npm diffs has passed, the module in progress and each later
 * public module get the time limit as their reason. Names each module that has nothing to report
 * once, however many of its versions have none. Returns markdown for the check details, or
 * undefined when the list is empty. Never throws: a module that can't be checked gets its reason
 * instead.
 */
export async function describeGoDiffs(
  changes: GoModuleChange[],
  options: DescribeOptions = {}
): Promise<string | undefined> {
  if (changes.length === 0) return undefined;
  const checkTime = startClock(options.now ?? Date.now);
  const inScope = changes.slice(0, MAX_MODULES);
  const publicChanges = inScope.filter((change) => change.public === true);
  const possiblyPrivate = inScope.filter((change) => change.public !== true);

  const sections: string[] = [];
  const withoutFacts = new Set<string>();
  for (const change of publicChanges) {
    const heading =
      `### ${code(change.path)} ` +
      (change.previous === undefined
        ? `${versionText(change.version)}, new`
        : `${versionText(change.previous)} → ${versionText(change.version)}`);
    let body: string[];
    try {
      if (change.hashConflict) throw new Error(HASH_CONFLICT);
      checkTime();
      const diff = await describeChange(change, options.fetchFn, checkTime);
      if (!hasGoFacts(diff)) {
        withoutFacts.add(change.path);
        continue;
      }
      body = renderDiff(diff);
    } catch (error) {
      body = [notChecked(error)];
    }
    sections.push([heading, "", ...body].join("\n"));
  }

  const parts = [...sections];
  if (withoutFacts.size > 0) {
    const noun = sections.length > 0 ? ["more module", "more modules"] : ["module", "modules"];
    parts.push(
      `${plural(withoutFacts.size, noun[0], noun[1])} changed with nothing to report: ` +
        `${listed([...withoutFacts], MAX_NAMES)}.`
    );
  }
  if (possiblyPrivate.length > 0) {
    const paths = possiblyPrivate.map((change) => change.path);
    parts.push(`Not checked, possibly private: ${listed(paths, MAX_NAMES)}.`);
  }
  const rest = changes.length - MAX_MODULES;
  if (rest > 0) {
    parts.push(
      rest === 1
        ? "1 more module was not checked."
        : `${count(rest)} more modules were not checked.`
    );
  }

  return [
    "## Go module diff",
    "",
    "Report only: the diff does not change the decision. The gate compares the module zips on proxy.golang.org, checked against go.sum, and runs no module code.",
    "",
    parts.join("\n\n"),
  ].join("\n");
}
