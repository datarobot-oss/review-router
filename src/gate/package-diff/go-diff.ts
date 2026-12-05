import { NewUse } from "./diff";
import { ModuleZip } from "./go-zip";
import { goCapability, GoFileScan, RUNS_COMMANDS, scanGoFile, scanGoImports } from "./golang";

// A larger Go file is hashed by the zip reader but never read here.
const MAX_READ_BYTES = 10 * 1024 * 1024;
// The extensions of the files that go/build compiles or links, and of prebuilt libraries.
// Extensions are case-sensitive, as in go/build.
const NATIVE_EXTENSIONS = new Set([
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".m",
  ".h",
  ".hh",
  ".hpp",
  ".hxx",
  ".f",
  ".F",
  ".for",
  ".f90",
  ".s",
  ".S",
  ".sx",
  ".swig",
  ".swigcxx",
  ".syso",
  ".so",
  ".a",
  ".dylib",
  ".dll",
]);

type ModuleFiles = ModuleZip["files"];

/** What changed between two versions of a Go module, or what a new module holds. */
export interface GoDiff {
  /** True when the module has no old version, so every fact counts as new. */
  isNew: boolean;
  /**
   * Capability imports that no file of the old version has, with the changed files of the new
   * version that import them. `newToPackage` is true when every file of the old version was read.
   * In a new module every capability import counts, and `newToPackage` is false.
   */
  newUses: NewUse[];
  /**
   * Changed files that declare an `init()` function the old version of the file lacked, in a
   * package where a file of the new version imports something that can run commands.
   */
  newInits: string[];
  /** Changed files with a `//go:linkname` directive that the old version of the file lacked. */
  newLinkname: string[];
  /** Files of the new version that go/build compiles or links, or that are prebuilt libraries. */
  newNative: string[];
  /** Hosts in changed files that no old version of a changed file has. */
  newHosts: string[];
  /** Changed files with a long base64 string that the old version of the file lacked. */
  newBlobs: string[];
  /** The number of Go files read per version, counting a file too large to read. */
  goFiles: [number, number];
  /** The number of Go files of the new version that are new or differ from the old version. */
  changedFiles: number;
  /** The archive size in bytes of each version, 0 for a missing old version. */
  zipSize: [number, number];
  /**
   * Files whose facts were not checked in at least one version: too large to read, or a read or
   * scan that failed.
   */
  notRead: string[];
}

function isDirectory(path: string): boolean {
  return path === "" || path.endsWith("/");
}

/** True for a `.go` file that goes into a build: not a test, not in `testdata`, not hidden. */
function isGoSource(path: string): boolean {
  const elements = path.split("/");
  const name = elements[elements.length - 1];
  return (
    name.endsWith(".go") &&
    !name.endsWith("_test.go") &&
    !name.startsWith("_") &&
    !name.startsWith(".") &&
    !elements.includes("testdata")
  );
}

function isNative(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot >= 0 && NATIVE_EXTENSIONS.has(name.slice(dot));
}

/** The directory of a path with its trailing slash, or an empty string at the module root. */
function directoryOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/") + 1);
}

function goSources(zip: ModuleZip | undefined): ModuleFiles {
  return new Map(
    [...(zip?.files ?? [])].filter(([path]) => !isDirectory(path) && isGoSource(path))
  );
}

function tooLarge(files: ModuleFiles): string[] {
  return [...files].filter(([, file]) => file.size > MAX_READ_BYTES).map(([path]) => path);
}

function union<T>(sets: Iterable<Set<T>>): Set<T> {
  const all = new Set<T>();
  for (const set of sets) for (const item of set) all.add(item);
  return all;
}

/**
 * Reads one file and passes its text to `scan`. A file that cannot be read or scanned, for
 * example when a crafted file makes a regular expression throw, goes into `unread`. Returns
 * undefined for it, so the other files still count.
 */
function read<T>(
  zip: ModuleZip,
  path: string,
  unread: Set<string>,
  scan: (source: string) => T
): T | undefined {
  try {
    return scan(zip.text(path));
  } catch {
    unread.add(path);
    return undefined;
  }
}

/**
 * Compares two versions of a Go module, or lists what a new module holds when `before` is
 * undefined. Reads the `.go` files that a build compiles, without running any of their code.
 * Scans in full the files of `after` that are new or differ from `before`, their old versions,
 * and the files that `after` removes. Reads only the imports of unchanged files. Skips a file
 * over 10 MiB, and names it and any file that fails to read or scan in `notRead`. Calls
 * `beforeEachFile`, when given, before each full scan, so the caller can stop the diff by
 * throwing. Throws what `beforeEachFile` throws.
 */
export function diffModules(
  before: ModuleZip | undefined,
  after: ModuleZip,
  beforeEachFile?: () => void
): GoDiff {
  const oldFiles = goSources(before);
  const newFiles = goSources(after);
  const unreadOld = new Set(tooLarge(oldFiles));
  const unreadNew = new Set(tooLarge(newFiles));
  const changed = [...newFiles]
    .filter(([path, file]) => oldFiles.get(path)?.sha256 !== file.sha256)
    .map(([path]) => path);
  const changedSet = new Set(changed);

  const scanInFull = (zip: ModuleZip, path: string, unread: Set<string>) => {
    beforeEachFile?.();
    return read(zip, path, unread, scanGoFile);
  };

  const newScans = new Map<string, GoFileScan>();
  for (const path of changed.filter((changedPath) => !unreadNew.has(changedPath))) {
    const scan = scanInFull(after, path, unreadNew);
    if (scan) newScans.set(path, scan);
  }

  const oldScans = new Map<string, GoFileScan>();
  if (before) {
    for (const path of oldFiles.keys()) {
      const unchanged = newFiles.has(path) && !changedSet.has(path);
      if (unreadOld.has(path) || unchanged) continue;
      const scan = scanInFull(before, path, unreadOld);
      if (scan) oldScans.set(path, scan);
    }
  }

  const unchangedImports = new Map<string, Set<string>>();
  for (const path of newFiles.keys()) {
    if (changedSet.has(path) || unreadNew.has(path)) continue;
    const imports = read(after, path, unreadNew, scanGoImports);
    if (imports) unchangedImports.set(path, imports);
    else unreadOld.add(path);
  }

  const oldImports = union([
    ...[...oldScans.values()].map((scan) => scan.imports),
    ...unchangedImports.values(),
  ]);
  const newToPackage = before !== undefined && unreadOld.size === 0;
  const uses = new Map<string, NewUse>();
  for (const [path, scan] of newScans) {
    for (const imported of scan.imports) {
      const capability = goCapability(imported);
      if (!capability || oldImports.has(imported)) continue;
      const use: NewUse = uses.get(imported) ?? {
        use: imported,
        capability,
        files: [],
        newToPackage,
      };
      use.files.push(path);
      uses.set(imported, use);
    }
  }
  const newUses = [...uses.values()]
    .map((use) => ({ ...use, files: use.files.sort() }))
    .sort((a, b) => a.use.localeCompare(b.use));

  const runsCommands = new Set<string>();
  const noteImports = (path: string, imports: Set<string>) => {
    if ([...imports].some((imported) => RUNS_COMMANDS.has(imported))) {
      runsCommands.add(directoryOf(path));
    }
  };
  for (const [path, scan] of newScans) noteImports(path, scan.imports);
  for (const [path, imports] of unchangedImports) noteImports(path, imports);

  const gained = (fact: (scan: GoFileScan) => boolean): string[] =>
    [...newScans]
      .filter(([path, scan]) => {
        const old = oldScans.get(path);
        return fact(scan) && !(old && fact(old));
      })
      .map(([path]) => path)
      .sort();
  const oldHosts = union(changed.map((path) => oldScans.get(path)?.hosts ?? new Set<string>()));

  return {
    isNew: before === undefined,
    newUses,
    newInits: gained((scan) => scan.init).filter((path) => runsCommands.has(directoryOf(path))),
    newLinkname: gained((scan) => scan.linkname),
    newNative: [...after.files.keys()]
      .filter((path) => !isDirectory(path) && isNative(path) && !before?.files.has(path))
      .sort(),
    newHosts: [...union([...newScans.values()].map((scan) => scan.hosts))]
      .filter((host) => !oldHosts.has(host))
      .sort(),
    newBlobs: gained((scan) => scan.blob),
    goFiles: [oldFiles.size, newFiles.size],
    changedFiles: changed.length,
    zipSize: [before?.size ?? 0, after.size],
    notRead: [...union([unreadOld, unreadNew])].sort(),
  };
}

/**
 * True when the diff holds anything a reader should look at, beyond counts and sizes. A module
 * new to the build always does.
 */
export function hasGoFacts(diff: GoDiff): boolean {
  return (
    diff.isNew ||
    diff.newUses.length > 0 ||
    diff.newInits.length > 0 ||
    diff.newLinkname.length > 0 ||
    diff.newNative.length > 0 ||
    diff.newHosts.length > 0 ||
    diff.newBlobs.length > 0 ||
    diff.notRead.length > 0
  );
}
