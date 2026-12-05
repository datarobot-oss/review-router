import {
  byteSize,
  code,
  count,
  heading,
  hostsLine,
  listed,
  moreNotChecked,
  nativeLine,
  notChecked,
  nothingToReport,
  plural,
  startClock,
  tooLargeToRead,
} from "./format";
import { LockChange } from "./lockfile";
import { diffNpm, hasFacts, NpmDiff, snapshotNpm } from "./npm-diff";
import { fetchManifest, fetchTarball, isPackageVersion } from "./npm-registry";
import { FetchFn } from "./pypi";
import { DescribeOptions } from "./report";

const MAX_PACKAGES = 30;
const MAX_NAMES = 10;
const MAX_FILES = 3;
// A `preinstall` line can hold a whole obfuscated payload. The first part says what it does.
const MAX_COMMAND_CHARS = 300;
const MOVED_REGISTRY_LINE =
  "- Moved to the public npm registry from another registry, so the previous version is not compared.";

function shortened(command: string): string {
  return command.length > MAX_COMMAND_CHARS ? `${command.slice(0, MAX_COMMAND_CHARS)}…` : command;
}

function filesLine(diff: NpmDiff): string {
  const [filesBefore, filesAfter] = diff.scriptFiles;
  const [sizeBefore, sizeAfter] = diff.unpackedSize;
  if (diff.isNew) {
    const unpacked = sizeAfter > 0 ? ` Unpacked size: ${byteSize(sizeAfter)}.` : "";
    return `- JavaScript files: ${count(filesAfter)}.${unpacked}`;
  }
  const files = `- JavaScript files: ${count(filesBefore)} before, ${count(filesAfter)} after.`;
  return sizeBefore > 0 && sizeAfter > 0
    ? `${files} Unpacked size: ${byteSize(sizeBefore)} before, ${byteSize(sizeAfter)} after.`
    : files;
}

function renderDiff(diff: NpmDiff): string[] {
  // A package new to the lockfile has no previous version, so none of its facts is "new".
  const { isNew } = diff;
  const lines: string[] = [];
  for (const { name, command, changed } of diff.installScripts) {
    const label = changed ? "Changed" : isNew ? "Install script" : "New";
    const noun = isNew && !changed ? "" : " install script";
    lines.push(
      `- ${label}${noun} ${code(name)}: ${code(shortened(command))}. npm runs it on install ` +
        "unless the repository blocks install scripts."
    );
  }
  if (diff.provenanceLost) {
    lines.push("- Published without provenance, while the previous version had it.");
  }
  if (diff.newPublisher !== undefined) {
    lines.push(
      `- Published by ${code(diff.newPublisher)}, while the previous version came from ` +
        "GitHub Actions trusted publishing."
    );
  }
  if (diff.newDependencies.length > 0) {
    const label = isNew ? "Dependencies" : "New dependencies";
    lines.push(`- ${label}: ${listed(diff.newDependencies, MAX_NAMES)}.`);
  }
  for (const use of diff.newUses) {
    const label = isNew ? "Uses" : "New";
    const newToPackage = use.newToPackage && !isNew ? ", new to the package," : "";
    lines.push(
      `- ${label} \`${use.use}\` (${use.capability})${newToPackage} in ` +
        `${plural(use.files.length, "file", "files")}: ${listed(use.files, MAX_FILES)}.`
    );
  }
  if (diff.newHosts.length > 0) lines.push(hostsLine(diff.newHosts, isNew, MAX_NAMES));
  if (diff.newObfuscated.length > 0) {
    const files = isNew
      ? plural(diff.newObfuscated.length, "file", "files")
      : plural(diff.newObfuscated.length, "new file", "new files");
    lines.push(`- Obfuscated code in ${files}: ${listed(diff.newObfuscated, MAX_FILES)}.`);
  }
  if (diff.newNative.length > 0) lines.push(nativeLine(diff.newNative, isNew, MAX_FILES));
  lines.push(filesLine(diff));
  const { notRead, unparsed } = diff;
  if (notRead.length > 0) lines.push(tooLargeToRead(notRead, MAX_FILES));
  if (unparsed.length > 0) {
    const whose = unparsed.length === 1 ? "its" : "their";
    lines.push(
      `- ${plural(unparsed.length, "file", "files")} did not fully parse, so ${whose} ` +
        `uses may be incomplete: ${listed(unparsed, MAX_FILES)}.`
    );
  }
  return lines;
}

async function download(name: string, version: string, fetchFn: FetchFn | undefined) {
  const manifest = await fetchManifest(name, version, fetchFn);
  return { manifest, archive: await fetchTarball(manifest, fetchFn) };
}

async function describeChange(
  change: LockChange,
  fetchFn: FetchFn | undefined,
  checkTime: () => void
): Promise<NpmDiff> {
  const previous = change.previousElsewhere ? undefined : change.previous;
  const [before, after] = await Promise.all([
    previous === undefined ? undefined : download(change.name, previous, fetchFn),
    download(change.name, change.version, fetchFn),
  ]);
  return diffNpm(
    before && snapshotNpm(before.manifest, before.archive, checkTime),
    snapshotNpm(after.manifest, after.archive, checkTime)
  );
}

/**
 * Describes what changed inside each npm package that a lockfile adds or moves to another
 * version, from the manifests and tarballs on the public npm registry. Checks at most
 * MAX_PACKAGES packages per call, and only those that the lockfile resolves from the public
 * registry. Doesn't download a previous version that the base lockfile resolved from another
 * registry: diffs the new version alone and says so, even when that check fails. Stops before the
 * next package, or the next file of a package, once the time limit shared with the Python diff
 * has passed. Returns markdown for the check details, or undefined when the list is empty. Never
 * throws: a package that can't be checked gets its reason instead.
 */
export async function describeNpmDiffs(
  changes: LockChange[],
  options: DescribeOptions = {}
): Promise<string | undefined> {
  if (changes.length === 0) return undefined;
  const checkTime = startClock(options.now ?? Date.now);
  const registry = changes.filter((change) => change.fromPublicRegistry);
  const elsewhere = changes.filter((change) => !change.fromPublicRegistry);

  const sections: string[] = [];
  const withoutFacts: string[] = [];
  for (const change of registry.slice(0, MAX_PACKAGES)) {
    const title = heading(change.name, change.previous, change.version, isPackageVersion);
    let body: string[];
    try {
      checkTime();
      const diff = await describeChange(change, options.fetchFn, checkTime);
      if (!hasFacts(diff)) {
        withoutFacts.push(change.name);
        continue;
      }
      body = renderDiff(diff);
    } catch (error) {
      body = [notChecked(error)];
    }
    if (change.previousElsewhere) body.unshift(MOVED_REGISTRY_LINE);
    sections.push([title, "", ...body].join("\n"));
  }

  const parts = [...sections];
  if (withoutFacts.length > 0) {
    parts.push(
      nothingToReport(withoutFacts, sections.length > 0, ["package", "packages"], MAX_NAMES)
    );
  }
  if (elsewhere.length > 0) {
    const names = elsewhere.map((change) => change.name);
    parts.push(`Not checked, not from the public npm registry: ${listed(names, MAX_NAMES)}.`);
  }
  const rest = registry.length - MAX_PACKAGES;
  if (rest > 0) parts.push(moreNotChecked(rest, "package", "packages"));

  return [
    "## npm package diff",
    "",
    "Report only: the diff does not change the decision. The gate compares the tarballs published on the npm registry and runs no package code.",
    "",
    parts.join("\n\n"),
  ].join("\n");
}
