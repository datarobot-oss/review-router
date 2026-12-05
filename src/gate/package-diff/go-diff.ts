import { NewUse } from "./diff";
import { ModuleZip } from "./go-zip";
import { goCapability, GoFileScan, RUNS_COMMANDS, scanGoFile, scanGoImports } from "./golang";

// A Go file over this size gets only its imports read, never a full scan.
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
// The prebuilt object and library files among NATIVE_EXTENSIONS. A reviewer can read a change to
// source code such as `.s` or `.c` in a diff, but not a change to these.
const PREBUILT_EXTENSIONS = new Set([".syso", ".so", ".a", ".dylib", ".dll"]);

type ModuleFiles = ModuleZip["files"];

const NO_DIRECTORIES: ReadonlySet<string> = new Set();

/** What changed between two versions of a Go module, or what a new module holds. */
export interface GoDiff {
  /** True when the module has no old version, so every fact counts as new. */
  isNew: boolean;
  /**
   * Capability imports that no file of the old version has, with the changed files of the new
   * version that import them. `newToPackage` is true when every file of the old version was read.
   * In a new module every capability import counts, and `newToPackage` is true.
   */
  newUses: NewUse[];
  /**
   * Changed files that declare an `init()` function the old version of the file lacked, in a
   * package where a file of the new version imports something in RUNS_COMMANDS.
   */
  newInits: string[];
  /**
   * Changed files with a top-level `var` set by a call that runs at load (see
   * `GoFileScan.varCalls`), which the old version of the file lacked, in a package where a file of
   * the new version imports something in RUNS_COMMANDS. Kept apart from `newInits`, so a file that
   * already had `init()` can't hide it.
   */
  newVarCalls: string[];
  /** Changed files with a `//go:linkname` directive that the old version of the file lacked. */
  newLinkname: string[];
  /**
   * Files of the new version with an extension that go/build compiles or links, or of a prebuilt
   * library, outside `testdata` and without a leading `_` or `.` in the file name, whatever their
   * build constraints. A `testdata` directory
   * that a build file imports counts as a build directory. A file counts as new when the old
   * version did not build it, including a file the old version held in a `testdata` directory that
   * no build file imported.
   */
  newNative: string[];
  /**
   * Prebuilt files (PREBUILT_EXTENSIONS) that the build set of both versions holds and whose bytes
   * differ. Empty for a new module. Not a file that `newNative` lists.
   */
  changedPrebuilt: string[];
  /** Hosts in changed files that no old version of a changed file has. */
  newHosts: string[];
  /** Changed files with a long base64 string that the old version of the file lacked. */
  newBlobs: string[];
  /**
   * The number of Go source files that the diff reads, as `[old, new]`, counting a file too large
   * to read.
   */
  goFiles: [number, number];
  /** The number of Go files of the new version that are new or differ from the old version. */
  changedFiles: number;
  /** The archive size in bytes of each version, 0 for a missing old version. */
  zipSize: [number, number];
  /**
   * Files whose facts were not checked in at least one version: a changed file over
   * MAX_READ_BYTES, or a read or scan that failed.
   */
  notRead: string[];
}

function isDirectory(path: string): boolean {
  return path === "" || path.endsWith("/");
}

/** The directory of a path without a trailing slash, or an empty string at the module root. */
function directoryOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf("/"), 0));
}

/**
 * True for a file that a build can use: not named with a leading `_` or `.`, and not in a
 * `testdata` directory unless `testdataDirectories` holds its directory.
 */
function isBuildFile(path: string, testdataDirectories: ReadonlySet<string>): boolean {
  const elements = path.split("/");
  const name = elements[elements.length - 1];
  const inTestdata = elements.slice(0, -1).includes("testdata");
  return (
    !isDirectory(path) &&
    !name.startsWith("_") &&
    !name.startsWith(".") &&
    (!inTestdata || testdataDirectories.has(directoryOf(path)))
  );
}

function isGoSource(path: string, testdataDirectories: ReadonlySet<string>): boolean {
  return (
    isBuildFile(path, testdataDirectories) && path.endsWith(".go") && !path.endsWith("_test.go")
  );
}

function isPrebuilt(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot >= 0 && PREBUILT_EXTENSIONS.has(name.slice(dot));
}

function isNative(path: string, testdataDirectories: ReadonlySet<string>): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return (
    isBuildFile(path, testdataDirectories) && dot >= 0 && NATIVE_EXTENSIONS.has(name.slice(dot))
  );
}

/**
 * The `testdata` directories of a module that its build files import, directly or through one
 * another, as paths relative to the module. An import matches a directory when the import path
 * ends with `/` and the directory.
 */
function importedTestdata(zip: ModuleZip): Set<string> {
  // Go builds an imported `testdata` package, though `./...` skips it. Matching by the ending
  // needs no module path, and a false match only reads more files.
  const readImports = (path: string): Set<string> => {
    try {
      return scanGoImports(zip.text(path));
    } catch {
      return new Set();
    }
  };
  const built: string[] = [];
  const pending = new Map<string, string[]>();
  for (const path of zip.files.keys()) {
    const directory = directoryOf(path);
    if (isGoSource(path, NO_DIRECTORIES)) built.push(path);
    else if (isGoSource(path, new Set([directory]))) {
      const paths = pending.get(directory) ?? [];
      paths.push(path);
      pending.set(directory, paths);
    }
  }

  const included = new Set<string>();
  if (pending.size === 0) return included;
  const tree = suffixTree(pending.keys());
  const imports = union(built.map(readImports));
  // A Set visits the entries that the loop adds, so an imported package adds its own imports.
  for (const imported of imports) {
    for (const directory of directoriesEnding(tree, imported)) {
      const paths = pending.get(directory);
      if (!paths) continue;
      pending.delete(directory);
      included.add(directory);
      for (const path of paths) for (const found of readImports(path)) imports.add(found);
    }
  }
  return included;
}

/** Directory paths stored by their elements from the last to the first. */
interface SuffixNode {
  /** The directory whose first element is this node. */
  directory?: string;
  /** The next node for each element that comes before this one. */
  before: Map<string, SuffixNode>;
}

function suffixTree(directories: Iterable<string>): SuffixNode {
  const root: SuffixNode = { before: new Map() };
  for (const directory of directories) {
    let node = root;
    for (const element of directory.split("/").reverse()) {
      let next = node.before.get(element);
      if (!next) {
        next = { before: new Map() };
        node.before.set(element, next);
      }
      node = next;
    }
    node.directory = directory;
  }
  return root;
}

/** The directories of `tree` that `path` ends with after a `/`, in time linear in `path`. */
function directoriesEnding(tree: SuffixNode, path: string): string[] {
  const elements = path.split("/");
  const found: string[] = [];
  let node: SuffixNode | undefined = tree;
  for (let index = elements.length - 1; index >= 1 && node; index--) {
    node = node.before.get(elements[index]);
    if (node?.directory !== undefined) found.push(node.directory);
  }
  return found;
}

function goSources(
  zip: ModuleZip | undefined,
  testdataDirectories: ReadonlySet<string>
): ModuleFiles {
  return new Map([...(zip?.files ?? [])].filter(([path]) => isGoSource(path, testdataDirectories)));
}

function isTooLarge(file: { size: number } | undefined): boolean {
  return file !== undefined && file.size > MAX_READ_BYTES;
}

function union<T>(sets: Iterable<Set<T>>): Set<T> {
  const all = new Set<T>();
  for (const set of sets) for (const item of set) all.add(item);
  return all;
}

/**
 * Reads one file and passes its text to `scan`. A file that cannot be read or scanned goes into
 * `unread`, and the function returns undefined for it.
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

/** The Go source files of the new version that are new or differ from the old version. */
interface ChangedFiles {
  /** Paths of the changed files, in the order of the new version. */
  paths: string[];
  pathSet: Set<string>;
  /** The changed files that are over MAX_READ_BYTES in the old version. */
  largeOld: Set<string>;
  /** The changed files that are over MAX_READ_BYTES in the new version. */
  largeNew: Set<string>;
}

function changedFiles(oldFiles: ModuleFiles, newFiles: ModuleFiles): ChangedFiles {
  const paths = [...newFiles]
    .filter(([path, file]) => oldFiles.get(path)?.sha256 !== file.sha256)
    .map(([path]) => path);
  return {
    paths,
    pathSet: new Set(paths),
    largeOld: new Set(paths.filter((path) => isTooLarge(oldFiles.get(path)))),
    largeNew: new Set(paths.filter((path) => isTooLarge(newFiles.get(path)))),
  };
}

/** The scans of the files that were read in full, and the imports of every file that was read. */
interface Scans {
  scans: Map<string, GoFileScan>;
  imports: Map<string, Set<string>>;
}

/**
 * Scans in full each changed file of `after` that is not too large, and reads only the imports of
 * a large one. A file that can't be read goes into `unread`.
 */
function scanChangedFiles(
  after: ModuleZip,
  changed: ChangedFiles,
  unread: Set<string>,
  beforeEachFile?: () => void
): Scans {
  const result: Scans = { scans: new Map(), imports: new Map() };
  for (const path of changed.paths) {
    if (changed.largeNew.has(path)) {
      const imports = read(after, path, unread, scanGoImports);
      if (imports) result.imports.set(path, imports);
    } else {
      beforeEachFile?.();
      const scan = read(after, path, unread, scanGoFile);
      if (scan) {
        result.scans.set(path, scan);
        result.imports.set(path, scan.imports);
      }
    }
  }
  return result;
}

/**
 * Scans in full each changed file of `before` that is not too large, and reads only the imports of
 * a large changed file and of a file that `newFiles` lacks. Skips the unchanged files that
 * `newFiles` holds, since the new version supplies their imports. A file that can't be read goes
 * into `unread`.
 */
function scanOldFiles(
  before: ModuleZip | undefined,
  oldFiles: ModuleFiles,
  newFiles: ModuleFiles,
  changed: ChangedFiles,
  unread: Set<string>,
  beforeEachFile?: () => void
): Scans {
  const result: Scans = { scans: new Map(), imports: new Map() };
  if (!before) return result;
  for (const path of oldFiles.keys()) {
    if (changed.pathSet.has(path) && !changed.largeOld.has(path)) {
      beforeEachFile?.();
      const scan = read(before, path, unread, scanGoFile);
      if (scan) result.scans.set(path, scan);
    } else if (changed.pathSet.has(path) || !newFiles.has(path)) {
      const imports = read(before, path, unread, scanGoImports);
      if (imports) result.imports.set(path, imports);
    }
  }
  return result;
}

/**
 * Reads the imports of each file of `after` that is not changed. A file that can't be read goes
 * into `unreadNew` and `unreadOld`, since its old version is the same file.
 */
function readUnchangedImports(
  after: ModuleZip,
  newFiles: ModuleFiles,
  changed: ChangedFiles,
  unreadNew: Set<string>,
  unreadOld: Set<string>
): Map<string, Set<string>> {
  const importsByPath = new Map<string, Set<string>>();
  for (const path of newFiles.keys()) {
    if (changed.pathSet.has(path)) continue;
    const imports = read(after, path, unreadNew, scanGoImports);
    if (imports) importsByPath.set(path, imports);
    else unreadOld.add(path);
  }
  return importsByPath;
}

/**
 * The capability imports of the changed files that `oldImports` lacks, each with its files, sorted
 * by import and by path.
 */
function newCapabilityUses(
  changedImports: Map<string, Set<string>>,
  oldImports: Set<string>,
  newToPackage: boolean
): NewUse[] {
  const uses = new Map<string, NewUse>();
  for (const [path, imports] of changedImports) {
    for (const imported of imports) {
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
  return [...uses.values()]
    .map((use) => ({ ...use, files: use.files.sort() }))
    .sort((a, b) => a.use.localeCompare(b.use));
}

/**
 * The native files of the new version that the build of the old version lacks, and the prebuilt
 * files that both versions build and whose bytes differ, each in sorted order.
 */
function nativeFiles(
  before: ModuleZip | undefined,
  after: ModuleZip,
  oldTestdata: ReadonlySet<string>,
  newTestdata: ReadonlySet<string>
): { added: string[]; changed: string[] } {
  const added: string[] = [];
  const changed: string[] = [];
  for (const [path, file] of after.files) {
    if (!isNative(path, newTestdata)) continue;
    const old = before?.files.get(path);
    if (!old || !isNative(path, oldTestdata)) added.push(path);
    else if (old.sha256 !== file.sha256 && isPrebuilt(path)) changed.push(path);
  }
  return { added: added.sort(), changed: changed.sort() };
}

/** The directories where a file imports something in RUNS_COMMANDS. */
function commandDirectories(...importsOfFiles: Map<string, Set<string>>[]): Set<string> {
  const directories = new Set<string>();
  for (const importsByPath of importsOfFiles) {
    for (const [path, imports] of importsByPath) {
      if ([...imports].some((imported) => RUNS_COMMANDS.has(imported))) {
        directories.add(directoryOf(path));
      }
    }
  }
  return directories;
}

/** The files whose new scan has `fact` and whose old scan, if any, lacks it, in sorted order. */
function gainedFiles(
  newScans: Map<string, GoFileScan>,
  oldScans: Map<string, GoFileScan>,
  fact: (scan: GoFileScan) => boolean
): string[] {
  return [...newScans]
    .filter(([path, scan]) => {
      const old = oldScans.get(path);
      return fact(scan) && !(old && fact(old));
    })
    .map(([path]) => path)
    .sort();
}

/**
 * Compares two versions of a Go module, or lists what a new module holds when `before` is
 * undefined. Reads the `.go` files that don't end in `_test.go`, are outside `testdata` and have no
 * leading `_` or `.` in the file name, whatever their build constraints, without running any of
 * their code. A `testdata` directory counts as a build directory in a version when a build file of
 * that version imports it.
 * Scans in full the files of `after` that are new or differ from `before`, and their old
 * versions. Reads only the imports of unchanged files, of files that `after` removes, and of
 * changed files over MAX_READ_BYTES, which it names in `notRead` since it checks none of their
 * other facts. Also names in `notRead` any file that fails to read or scan. Calls `beforeEachFile`,
 * when given, before each full scan, so the caller can stop the diff by throwing. Throws what
 * `beforeEachFile` throws.
 */
export function diffModules(
  before: ModuleZip | undefined,
  after: ModuleZip,
  beforeEachFile?: () => void
): GoDiff {
  const oldTestdata = before ? importedTestdata(before) : NO_DIRECTORIES;
  const newTestdata = importedTestdata(after);
  const oldFiles = goSources(before, oldTestdata);
  const newFiles = goSources(after, newTestdata);
  const changed = changedFiles(oldFiles, newFiles);
  const unreadOld = new Set<string>();
  const unreadNew = new Set<string>();

  const newRead = scanChangedFiles(after, changed, unreadNew, beforeEachFile);
  const oldRead = scanOldFiles(before, oldFiles, newFiles, changed, unreadOld, beforeEachFile);
  const unchangedImports = readUnchangedImports(after, newFiles, changed, unreadNew, unreadOld);

  const oldImports = union([
    ...[...oldRead.scans.values()].map((scan) => scan.imports),
    ...unchangedImports.values(),
    ...oldRead.imports.values(),
  ]);
  const commandPackages = commandDirectories(newRead.imports, unchangedImports);
  const inCommandPackage = (path: string) => commandPackages.has(directoryOf(path));
  const native = nativeFiles(before, after, oldTestdata, newTestdata);
  const gained = (fact: (scan: GoFileScan) => boolean) =>
    gainedFiles(newRead.scans, oldRead.scans, fact);
  const oldHosts = union(
    changed.paths.map((path) => oldRead.scans.get(path)?.hosts ?? new Set<string>())
  );

  return {
    isNew: before === undefined,
    newUses: newCapabilityUses(newRead.imports, oldImports, unreadOld.size === 0),
    newInits: gained((scan) => scan.init).filter(inCommandPackage),
    newVarCalls: gained((scan) => scan.varCalls).filter(inCommandPackage),
    newLinkname: gained((scan) => scan.linkname),
    newNative: native.added,
    changedPrebuilt: native.changed,
    newHosts: [...union([...newRead.scans.values()].map((scan) => scan.hosts))]
      .filter((host) => !oldHosts.has(host))
      .sort(),
    newBlobs: gained((scan) => scan.blob),
    goFiles: [oldFiles.size, newFiles.size],
    changedFiles: changed.paths.length,
    zipSize: [before?.size ?? 0, after.size],
    notRead: [...union([changed.largeOld, changed.largeNew, unreadOld, unreadNew])].sort(),
  };
}

/**
 * True when the diff holds anything a reader should look at, beyond counts and sizes. A new
 * module always does.
 */
export function hasGoFacts(diff: GoDiff): boolean {
  return (
    diff.isNew ||
    diff.newUses.length > 0 ||
    diff.newInits.length > 0 ||
    diff.newVarCalls.length > 0 ||
    diff.newLinkname.length > 0 ||
    diff.newNative.length > 0 ||
    diff.changedPrebuilt.length > 0 ||
    diff.newHosts.length > 0 ||
    diff.newBlobs.length > 0 ||
    diff.notRead.length > 0
  );
}
