/**
 * One Go module that a `go.sum` file adds or moves to another version. The `go.sum` hash is the
 * one on the module's zip line.
 */
export interface GoModuleChange {
  path: string;
  version: string;
  hash: string;
  /** The highest version at base, or undefined when the module has no zip line at base. */
  previous?: string;
  /** The base hash of `previous`. */
  previousHash?: string;
  /**
   * True when the changes that `mergeModuleChanges` joins list two hashes for `version` or
   * `previous`. Set by `mergeModuleChanges`.
   */
  hashConflict?: boolean;
  /** True when the module may be fetched from proxy.golang.org. Set by `markPublicModules`. */
  public?: boolean;
}

/**
 * The whitespace that Go's `strings.Fields` splits on. JavaScript's `\s` also matches U+FEFF and
 * lacks U+0085.
 */
const FIELD_SEPARATOR =
  /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;
/** The version field of a zip line. A `/go.mod` line has a `/` in its version. */
const VERSION_FIELD = /^v[^/]+$/;
const HASH_FIELD = /^h1:[A-Za-z0-9+/]+=*$/;

const SEMVER =
  /^v(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?)?)?$/;
const NUMERIC = /^\d+$/;
const LEADING_ZERO_NUMBER = /^0\d+$/;

interface Semver {
  /** Major, minor and patch as digit strings, so huge numbers stay exact. */
  core: [string, string, string];
  /** The dot-separated prerelease identifiers, empty for a release. */
  prerelease: string[];
}

function order<T extends string | number>(a: T, b: T): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function compareNumbers(a: string, b: string): number {
  return a.length === b.length ? order(a, b) : order(a.length, b.length);
}

/** The parts of a version that `semver.Compare` accepts, or undefined for an invalid version. */
function parseSemver(version: string): Semver | undefined {
  const match = SEMVER.exec(version);
  if (!match) return undefined;
  const prerelease = match[4]?.split(".") ?? [];
  const build = match[5]?.split(".") ?? [];
  if (prerelease.some((id) => id === "" || LEADING_ZERO_NUMBER.test(id))) return undefined;
  if (build.includes("")) return undefined;
  return { core: [match[1], match[2] ?? "0", match[3] ?? "0"], prerelease };
}

function compareIdentifiers(a: string, b: string): number {
  const aNumeric = NUMERIC.test(a);
  const bNumeric = NUMERIC.test(b);
  if (aNumeric && bNumeric) return compareNumbers(a, b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return order(a, b);
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return order(b.length, a.length);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const result = compareIdentifiers(a[i], b[i]);
    if (result !== 0) return result;
  }
  return order(a.length, b.length);
}

/**
 * Compares two Go module versions the way `golang.org/x/mod/semver.Compare` does. Returns -1, 0
 * or 1. The numbers compare in the order major, minor, patch. A prerelease sorts below its
 * release, and its identifiers compare as SemVer 2.0 says. Build metadata, such as
 * `+incompatible`, is ignored. A string that isn't a valid version sorts below every valid one,
 * and two of them are equal.
 */
export function compareVersions(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left && !right) return 0;
  if (!left) return -1;
  if (!right) return 1;
  for (let i = 0; i < left.core.length; i++) {
    const result = compareNumbers(left.core[i], right.core[i]);
    if (result !== 0) return result;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

/**
 * The zip hash of each version by module path, from the zip lines of a `go.sum` file. Splits each
 * line into fields on any run of whitespace, as the go command does, and reads only a line of 3
 * fields, `<path> <version> h1:<base64>`.
 */
function zipHashes(goSum: string | undefined): Map<string, Map<string, string>> {
  const modules = new Map<string, Map<string, string>>();
  for (const line of (goSum ?? "").split("\n")) {
    const fields = line.split(FIELD_SEPARATOR).filter((field) => field !== "");
    if (fields.length !== 3) continue;
    const [path, version, hash] = fields;
    if (!VERSION_FIELD.test(version) || !HASH_FIELD.test(hash)) continue;
    const versions = modules.get(path) ?? new Map<string, string>();
    if (!versions.has(version)) versions.set(version, hash);
    modules.set(path, versions);
  }
  return modules;
}

/**
 * Lists the module versions that the zip lines of `head` add or move, compared with `base`, in
 * head order. Ignores `/go.mod` lines and lines that aren't `go.sum` lines. A version that `base`
 * has for the path is unchanged, even when `head` also has a newer one. Each other head version
 * is a change against the highest `base` version of its path, and is new when `base` has no zip
 * line for the path. Treats a missing `base` as empty.
 */
export function changedModules(base: string | undefined, head: string): GoModuleChange[] {
  const before = zipHashes(base);
  const changes: GoModuleChange[] = [];
  for (const [path, versions] of zipHashes(head)) {
    const baseVersions = before.get(path) ?? new Map<string, string>();
    let previous: { version: string; hash: string } | undefined;
    for (const [version, hash] of baseVersions) {
      if (!previous || compareVersions(version, previous.version) > 0) {
        previous = { version, hash };
      }
    }
    for (const [version, hash] of versions) {
      if (baseVersions.has(version)) continue;
      changes.push({
        path,
        version,
        hash,
        previous: previous?.version,
        previousHash: previous?.hash,
      });
    }
  }
  return changes;
}

/**
 * Joins lists of changes into one, with one change for each module path and version, at the place
 * where the pair first appears. Of changes that share a pair, keeps the one with a previous
 * version, and among those the one with the highest previous version. Sets `hashConflict` on each
 * kept change whose `version` or `previous` has two hashes across all the changes.
 */
export function mergeModuleChanges(lists: GoModuleChange[][]): GoModuleChange[] {
  const changes = lists.flat();
  const hashes = new Map<string, Set<string>>();
  const addHash = (path: string, version: string, hash: string) => {
    const key = JSON.stringify([path, version]);
    hashes.set(key, (hashes.get(key) ?? new Set()).add(hash));
  };
  const conflicts = (path: string, version: string | undefined) =>
    version !== undefined && (hashes.get(JSON.stringify([path, version]))?.size ?? 0) > 1;

  const merged = new Map<string, GoModuleChange>();
  for (const change of changes) {
    addHash(change.path, change.version, change.hash);
    if (change.previous !== undefined && change.previousHash !== undefined) {
      addHash(change.path, change.previous, change.previousHash);
    }
    const key = JSON.stringify([change.path, change.version]);
    const kept = merged.get(key);
    const higher =
      change.previous !== undefined &&
      (kept?.previous === undefined || compareVersions(change.previous, kept.previous) > 0);
    if (!kept || higher) merged.set(key, change);
  }
  return [...merged.values()].map((change) =>
    conflicts(change.path, change.version) || conflicts(change.path, change.previous)
      ? { ...change, hashConflict: true }
      : change
  );
}
