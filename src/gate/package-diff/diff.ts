import { Capability, capabilityOf, scanModule } from "./python";
import { readWheel } from "./wheel";

// A `.pth` file runs only from the top of site-packages: the wheel root or its purelib and
// platlib data directories.
const STARTUP_HOOK = /^([^/]+\.data\/(purelib|platlib)\/)?[^/]+\.pth$/;

export interface Definition {
  file: string;
  /** The parameter list of a callable, or "class". */
  signature: string;
}

/** The facts of one package version, read from its wheel. */
export interface PackageSnapshot {
  pythonFiles: number;
  /** Python files that did not fully parse. */
  unparsed: Set<string>;
  /** Python files too large to read. */
  skipped: Set<string>;
  /** Public functions, classes and methods by qualified name. */
  definitions: Map<string, Definition>;
  /** The files that make each use, such as `subprocess` or `eval`. */
  uses: Map<string, Set<string>>;
  /** `.pth` files that install at the top of site-packages. Python runs their imports at start. */
  startupHooks: Set<string>;
}

export interface NewUse {
  use: string;
  capability: Capability;
  /** Files of the new version that use it and did not in the old one. */
  files: string[];
  /** True when no file of the old version used it. */
  newToPackage: boolean;
}

/** What changed between two versions of a package. */
export interface PackageDiff {
  pythonFiles: [number, number];
  definitions: [number, number];
  removed: string[];
  changed: string[];
  added: string[];
  newUses: NewUse[];
  newStartupHooks: string[];
  /**
   * Files that did not fully parse, or were too large to read, in at least one version. Their
   * definitions are not compared.
   */
  notCompared: string[];
  /** Files of the new version too large to read, so their uses were not checked. */
  notRead: string[];
}

/** Reads the facts of a wheel without running any of its code. Throws a WheelError. */
export function snapshotWheel(archive: Buffer): PackageSnapshot {
  const wheel = readWheel(archive);
  const snapshot: PackageSnapshot = {
    pythonFiles: wheel.sources.size + wheel.skipped.length,
    unparsed: new Set(),
    skipped: new Set(wheel.skipped),
    definitions: new Map(),
    uses: new Map(),
    startupHooks: new Set(wheel.paths.filter((path) => STARTUP_HOOK.test(path))),
  };
  for (const [path, source] of wheel.sources) {
    const scan = scanModule(path, source);
    if (!scan.parsed) snapshot.unparsed.add(path);
    for (const [name, signature] of scan.definitions) {
      snapshot.definitions.set(name, { file: path, signature });
    }
    for (const use of scan.uses) {
      const files = snapshot.uses.get(use) ?? new Set<string>();
      files.add(path);
      snapshot.uses.set(use, files);
    }
  }
  return snapshot;
}

/**
 * Compares two snapshots. Leaves out definitions in a file that did not fully parse, or was too
 * large to read, in at least one snapshot.
 */
export function diffSnapshots(before: PackageSnapshot, after: PackageSnapshot): PackageDiff {
  const notCompared = new Set([
    ...before.unparsed,
    ...before.skipped,
    ...after.unparsed,
    ...after.skipped,
  ]);
  const compared = (definition: Definition) => !notCompared.has(definition.file);

  const removed: string[] = [];
  const changed: string[] = [];
  for (const [name, old] of before.definitions) {
    const current = after.definitions.get(name);
    if (!compared(old) || (current && !compared(current))) continue;
    if (!current) removed.push(name);
    else if (current.signature !== old.signature) changed.push(name);
  }
  const added = [...after.definitions]
    .filter(([name, definition]) => compared(definition) && !before.definitions.has(name))
    .map(([name]) => name);

  const newUses: NewUse[] = [];
  for (const [use, files] of after.uses) {
    const earlier = before.uses.get(use);
    const fresh = [...files].filter((file) => !earlier?.has(file)).sort();
    const capability = capabilityOf(use);
    if (fresh.length > 0 && capability) {
      newUses.push({ use, capability, files: fresh, newToPackage: !earlier });
    }
  }
  newUses.sort(
    (a, b) => Number(b.newToPackage) - Number(a.newToPackage) || a.use.localeCompare(b.use)
  );

  return {
    pythonFiles: [before.pythonFiles, after.pythonFiles],
    definitions: [before.definitions.size, after.definitions.size],
    removed: removed.sort(),
    changed: changed.sort(),
    added: added.sort(),
    newUses,
    newStartupHooks: [...after.startupHooks]
      .filter((hook) => !before.startupHooks.has(hook))
      .sort(),
    notCompared: [...notCompared].sort(),
    notRead: [...after.skipped].sort(),
  };
}
