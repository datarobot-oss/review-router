import { NewUse } from "./diff";
import { scanScript, scriptCapability } from "./javascript";
import { NpmManifest } from "./npm-registry";
import { readTarball } from "./tarball";

const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];
const NATIVE_FILE = /\.(node|wasm)$/i;
// The `_npmUser` of a version that npm trusted publishing from GitHub Actions published.
const TRUSTED_PUBLISHER = "GitHub Actions";

/** The facts of one package version, read from its registry manifest and tarball. */
export interface NpmSnapshot {
  /** The `preinstall`, `install` and `postinstall` commands, by script name. */
  installScripts: Map<string, string>;
  /** True when the version was published with provenance. */
  provenance: boolean;
  /** The npm user that published the version. */
  publisher?: string;
  /** Names in `dependencies` and `optionalDependencies`. */
  dependencies: Set<string>;
  /** The files that make each use, such as `child_process` or `eval`. */
  uses: Map<string, Set<string>>;
  hosts: Set<string>;
  /** Files with `_0x` identifiers. */
  obfuscated: Set<string>;
  /** `.node` and `.wasm` files. */
  native: Set<string>;
  scriptFiles: number;
  /** Scripts that did not fully parse. */
  unparsed: Set<string>;
  /** Scripts too large to read. */
  skipped: Set<string>;
  /** The unpacked size in bytes that the registry lists, or 0 when it lists none. */
  unpackedSize: number;
}

/** What changed between two versions of a package, or what a new package holds. */
export interface NpmDiff {
  /** True when the package has no old version, so every fact counts as new. */
  isNew: boolean;
  /**
   * Install scripts that the new version adds or whose command changed, with the new command.
   * `changed` is true when the old version had the script with another command.
   */
  installScripts: { name: string; command: string; changed: boolean }[];
  provenanceLost: boolean;
  leftTrustedPublishing: boolean;
  /** The npm user that published the new version, set when `leftTrustedPublishing` is true. */
  newPublisher?: string;
  newDependencies: string[];
  newUses: NewUse[];
  newHosts: string[];
  /** Files of the new version with `_0x` identifiers that the old version had none of. */
  newObfuscated: string[];
  newNative: string[];
  scriptFiles: [number, number];
  unpackedSize: [number, number];
  /**
   * Files whose uses were not checked: too large to read in the new version, or in the old
   * version when the new one makes a use in them.
   */
  notRead: string[];
  /** Files of the new version that did not fully parse, and did fully in the old version. */
  unparsed: string[];
}

function emptySnapshot(): NpmSnapshot {
  return {
    installScripts: new Map(),
    provenance: false,
    dependencies: new Set(),
    uses: new Map(),
    hosts: new Set(),
    obfuscated: new Set(),
    native: new Set(),
    scriptFiles: 0,
    unparsed: new Set(),
    skipped: new Set(),
    unpackedSize: 0,
  };
}

/**
 * Reads the facts of a package version without running any of its code. Calls `beforeEachFile`,
 * when given, before it parses each script, so the caller can stop the read by throwing. Throws a
 * TarballError, or what `beforeEachFile` throws.
 */
export function snapshotNpm(
  manifest: NpmManifest,
  archive: Buffer,
  beforeEachFile?: () => void
): NpmSnapshot {
  const tarball = readTarball(archive);
  const snapshot: NpmSnapshot = {
    ...emptySnapshot(),
    installScripts: new Map(
      INSTALL_SCRIPTS.flatMap((name) => {
        const command = manifest.scripts?.[name];
        return command === undefined ? [] : [[name, command] as const];
      })
    ),
    provenance: Boolean(manifest.dist.attestations),
    publisher: manifest._npmUser?.name,
    dependencies: new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ]),
    native: new Set(tarball.paths.filter((path) => NATIVE_FILE.test(path))),
    scriptFiles: tarball.sources.size + tarball.skipped.length,
    skipped: new Set(tarball.skipped),
    unpackedSize: manifest.dist.unpackedSize ?? 0,
  };
  for (const [path, source] of tarball.sources) {
    beforeEachFile?.();
    const scan = scanScript(source);
    if (!scan.parsed) snapshot.unparsed.add(path);
    if (scan.obfuscated) snapshot.obfuscated.add(path);
    for (const host of scan.hosts) snapshot.hosts.add(host);
    for (const use of scan.uses) {
      const files = snapshot.uses.get(use) ?? new Set<string>();
      files.add(path);
      snapshot.uses.set(use, files);
    }
  }
  return snapshot;
}

const absent =
  <T>(owner: Set<T>) =>
  (item: T) =>
    !owner.has(item);

/**
 * Compares two snapshots. Without a `before`, every fact of `after` counts as new, and a lost
 * provenance or trusted publishing cannot happen.
 */
export function diffNpm(before: NpmSnapshot | undefined, after: NpmSnapshot): NpmDiff {
  const old = before ?? emptySnapshot();

  const newUses: NewUse[] = [];
  const notRead = new Set(after.skipped);
  for (const [use, files] of after.uses) {
    const capability = scriptCapability(use);
    if (!capability) continue;
    const earlier = old.uses.get(use);
    const fresh: string[] = [];
    for (const file of files) {
      if (old.skipped.has(file)) notRead.add(file);
      else if (!earlier?.has(file)) fresh.push(file);
    }
    if (fresh.length > 0) {
      const newToPackage = !earlier && old.skipped.size === 0;
      newUses.push({ use, capability, files: fresh.sort(), newToPackage });
    }
  }
  newUses.sort(
    (a, b) => Number(b.newToPackage) - Number(a.newToPackage) || a.use.localeCompare(b.use)
  );

  const leftTrustedPublishing =
    old.publisher === TRUSTED_PUBLISHER &&
    after.publisher !== undefined &&
    after.publisher !== TRUSTED_PUBLISHER;

  return {
    isNew: before === undefined,
    installScripts: [...after.installScripts]
      .filter(([name, command]) => old.installScripts.get(name) !== command)
      .map(([name, command]) => ({ name, command, changed: old.installScripts.has(name) })),
    provenanceLost: old.provenance && !after.provenance,
    leftTrustedPublishing,
    newPublisher: leftTrustedPublishing ? after.publisher : undefined,
    newDependencies: [...after.dependencies].filter(absent(old.dependencies)).sort(),
    newUses,
    newHosts: [...after.hosts].filter(absent(old.hosts)).sort(),
    newObfuscated: [...after.obfuscated].filter(absent(old.obfuscated)).sort(),
    newNative: [...after.native].filter(absent(old.native)).sort(),
    scriptFiles: [old.scriptFiles, after.scriptFiles],
    unpackedSize: [old.unpackedSize, after.unpackedSize],
    notRead: [...notRead].sort(),
    unparsed: [...after.unparsed].filter(absent(old.unparsed)).sort(),
  };
}

/**
 * True when the diff holds anything a reader should look at, beyond counts and sizes. A package
 * new to the lockfile always does.
 */
export function hasFacts(diff: NpmDiff): boolean {
  return (
    diff.isNew ||
    diff.provenanceLost ||
    diff.leftTrustedPublishing ||
    diff.installScripts.length > 0 ||
    diff.newDependencies.length > 0 ||
    diff.newUses.length > 0 ||
    diff.newHosts.length > 0 ||
    diff.newObfuscated.length > 0 ||
    diff.newNative.length > 0 ||
    diff.notRead.length > 0 ||
    diff.unparsed.length > 0
  );
}
