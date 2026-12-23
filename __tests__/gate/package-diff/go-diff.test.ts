import { createHash } from "crypto";
import { diffModules, GoDiff, hasGoFacts } from "../../../src/gate/package-diff/go-diff";
import { ModuleZip } from "../../../src/gate/package-diff/go-zip";
import * as golang from "../../../src/gate/package-diff/golang";

const MAX_READ_BYTES = 10 * 1024 * 1024;
const OVER_FILE_LIMIT = MAX_READ_BYTES + 1;
const BLOB = "A".repeat(200);
const CRASH = "// crash";
const PLAIN = "package m\n";
const { scanGoFile, scanGoImports } = golang;

type Files = Record<string, string | { content: string; size: number }>;

const importing = (path: string, body = "") => `package m\nimport "${path}"\n${body}`;
const sized = (content: string, size: number) => ({ content, size });

const moduleZip = (files: Files, archiveSize = 0): ModuleZip => {
  const entries = Object.entries(files).map(([path, file]) => ({
    path,
    content: typeof file === "string" ? file : file.content,
    size: typeof file === "string" ? Buffer.byteLength(file) : file.size,
  }));
  const contents = new Map(entries.map(({ path, content }) => [path, content]));
  return {
    h1: "h1:fake",
    files: new Map(
      entries.map(({ path, content, size }) => [
        path,
        { sha256: createHash("sha256").update(content).digest("hex"), size },
      ])
    ),
    size: archiveSize,
    text: jest.fn((path: string) => {
      const content = contents.get(path);
      if (content === undefined) throw new Error(`${path} is not in the module zip.`);
      return content;
    }),
  };
};

const diff = (before: Files | undefined, after: Files, beforeEachFile?: () => void): GoDiff =>
  diffModules(before && moduleZip(before), moduleZip(after), beforeEachFile);

describe("diffModules capability imports", () => {
  it("reports a capability import new to the module", () => {
    const result = diff({ "run.go": PLAIN }, { "run.go": importing("os/exec") });

    expect(result.newUses).toEqual([
      { use: "os/exec", capability: "process", files: ["run.go"], newToPackage: true },
    ]);
  });

  it("lists the changed files that import it in sorted order", () => {
    const result = diff(
      { "b.go": PLAIN, "a.go": PLAIN },
      { "b.go": importing("net"), "a.go": importing("net") }
    );

    expect(result.newUses[0].files).toEqual(["a.go", "b.go"]);
  });

  it("lists the uses in sorted order", () => {
    const result = diff(
      { "a.go": PLAIN },
      { "a.go": 'package m\nimport (\n\t"unsafe"\n\t"net/http"\n)\n' }
    );

    expect(result.newUses.map((use) => use.use)).toEqual(["net/http", "unsafe"]);
  });

  it("ignores a capability that an unchanged file imports", () => {
    const result = diff(
      { "a.go": importing("net"), "b.go": PLAIN },
      { "a.go": importing("net"), "b.go": importing("net") }
    );

    expect(result.newUses).toEqual([]);
  });

  it("ignores a capability that the old version of the changed file imported", () => {
    const result = diff({ "a.go": importing("net") }, { "a.go": importing("net", "var x = 1\n") });

    expect(result.newUses).toEqual([]);
  });

  it("ignores a capability that a removed file imported", () => {
    const result = diff({ "gone.go": importing("net") }, { "b.go": importing("net") });

    expect(result.newUses).toEqual([]);
  });

  it("ignores an import that is not a capability", () => {
    const result = diff({ "a.go": PLAIN }, { "a.go": importing("fmt") });

    expect(result.newUses).toEqual([]);
  });

  it("reports a use as new to the package when the old version of a changed file over 10 MiB lacks it", () => {
    const result = diff(
      { "big.go": sized(PLAIN, OVER_FILE_LIMIT) },
      { "big.go": sized("package m\nvar x = 1\n", OVER_FILE_LIMIT), "b.go": importing("net") }
    );

    expect(result.newUses).toEqual([
      { use: "net", capability: "network", files: ["b.go"], newToPackage: true },
    ]);
  });

  it("ignores a capability that an unchanged file over 10 MiB imports", () => {
    const big = sized(importing("net"), OVER_FILE_LIMIT);

    const result = diff(
      { "big.go": big, "a.go": PLAIN },
      { "big.go": big, "a.go": importing("net") }
    );

    expect(result.newUses).toEqual([]);
  });

  it("ignores a capability that a removed file over 10 MiB imported", () => {
    const result = diff(
      { "gone.go": sized(importing("net"), OVER_FILE_LIMIT) },
      { "b.go": importing("net") }
    );

    expect(result.newUses).toEqual([]);
  });
});

describe("diffModules init functions", () => {
  it.each(["os/exec", "plugin", "C"])(
    "reports a new init in a package where an unchanged file imports %s",
    (path) => {
      const result = diff(
        { "x/a.go": PLAIN, "x/b.go": importing(path) },
        { "x/a.go": "package m\nfunc init() {}\n", "x/b.go": importing(path) }
      );

      expect(result.newInits).toEqual(["x/a.go"]);
    }
  );

  it("reports a new init in a file that imports a process capability itself", () => {
    const result = diff({ "a.go": PLAIN }, { "a.go": importing("syscall", "func init() {}\n") });

    expect(result.newInits).toEqual(["a.go"]);
  });

  it("reports the init of a new file in sorted order", () => {
    const result = diff(
      { "x/b.go": importing("syscall") },
      {
        "x/b.go": importing("syscall"),
        "x/d.go": "package m\nfunc init() {}\n",
        "x/c.go": "package m\nfunc init() {}\n",
      }
    );

    expect(result.newInits).toEqual(["x/c.go", "x/d.go"]);
  });

  it.each(["net", "unsafe"])("ignores a new init in a package that only imports %s", (path) => {
    const result = diff(
      { "x/a.go": PLAIN, "x/b.go": importing(path) },
      { "x/a.go": "package m\nfunc init() {}\n", "x/b.go": importing(path) }
    );

    expect(result.newInits).toEqual([]);
  });

  it("ignores a new init when the process import sits in another directory", () => {
    const result = diff(
      { "x/a.go": PLAIN, "y/b.go": importing("syscall") },
      { "x/a.go": "package m\nfunc init() {}\n", "y/b.go": importing("syscall") }
    );

    expect(result.newInits).toEqual([]);
  });

  it("ignores a process import in a test file of the package", () => {
    const result = diff(
      { "x/a.go": PLAIN, "x/a_test.go": importing("syscall") },
      { "x/a.go": "package m\nfunc init() {}\n", "x/a_test.go": importing("syscall") }
    );

    expect(result.newInits).toEqual([]);
  });

  it("ignores an init that the old version of the file had", () => {
    const result = diff(
      { "x/a.go": "package m\nfunc init() {}\n", "x/b.go": importing("syscall") },
      { "x/a.go": "package m\nfunc init() {}\nvar x = 1\n", "x/b.go": importing("syscall") }
    );

    expect(result.newInits).toEqual([]);
  });
});

describe("diffModules package-level var calls", () => {
  const runsAtLoad = importing("os/exec", 'var _ = exec.Command("touch", "x").Run()\n');
  const callsInPlace = "package m\nvar x = func() int { return 1 }()\n";

  it("reports a new var call in a file that imports a process capability itself", () => {
    const result = diff({ "a.go": PLAIN }, { "a.go": runsAtLoad });

    expect(result.newVarCalls).toEqual(["a.go"]);
  });

  it.each(["os/exec", "plugin", "C"])(
    "reports a new var call in a package where an unchanged file imports %s",
    (path) => {
      const result = diff(
        { "x/a.go": PLAIN, "x/b.go": importing(path) },
        { "x/a.go": callsInPlace, "x/b.go": importing(path) }
      );

      expect(result.newVarCalls).toEqual(["x/a.go"]);
    }
  );

  it("reports a var call in a file that already had an init", () => {
    const result = diff(
      { "a.go": importing("os/exec", "func init() {}\n") },
      { "a.go": importing("os/exec", 'func init() {}\nvar _ = exec.Command("sh").Run()\n') }
    );

    expect(result.newVarCalls).toEqual(["a.go"]);
    expect(result.newInits).toEqual([]);
  });

  it("reports an init and a var call of one file under their own facts", () => {
    const result = diff(
      { "a.go": PLAIN },
      { "a.go": importing("os/exec", 'func init() {}\nvar _ = exec.Command("sh").Run()\n') }
    );

    expect([result.newInits, result.newVarCalls]).toEqual([["a.go"], ["a.go"]]);
  });

  it("reports the var calls of new files in sorted order", () => {
    const result = diff(
      { "x/b.go": importing("syscall") },
      { "x/b.go": importing("syscall"), "x/d.go": callsInPlace, "x/c.go": callsInPlace }
    );

    expect(result.newVarCalls).toEqual(["x/c.go", "x/d.go"]);
  });

  it("reports a var call in a file that the new version adds", () => {
    const result = diff({ "a.go": PLAIN }, { "a.go": PLAIN, "b.go": runsAtLoad });

    expect(result.newVarCalls).toEqual(["b.go"]);
  });

  it("ignores a var call that the old version of the file had", () => {
    const result = diff(
      { "a.go": runsAtLoad },
      { "a.go": importing("os/exec", 'var _ = exec.Command("touch", "x").Run()\nvar y = 1\n') }
    );

    expect(result.newVarCalls).toEqual([]);
  });

  it("ignores a var call in a package that has no use that runs commands", () => {
    const result = diff({ "x/a.go": PLAIN }, { "x/a.go": callsInPlace });

    expect(result.newVarCalls).toEqual([]);
  });

  it.each(["net", "unsafe"])("ignores a new var call in a package that only imports %s", (path) => {
    const result = diff(
      { "x/a.go": PLAIN, "x/b.go": importing(path) },
      { "x/a.go": callsInPlace, "x/b.go": importing(path) }
    );

    expect(result.newVarCalls).toEqual([]);
  });

  it("ignores a new var call when the process import sits in another directory", () => {
    const result = diff(
      { "x/a.go": PLAIN, "y/b.go": importing("syscall") },
      { "x/a.go": callsInPlace, "y/b.go": importing("syscall") }
    );

    expect(result.newVarCalls).toEqual([]);
  });

  it("ignores a call that is not through an import that runs commands", () => {
    const result = diff(
      { "a.go": PLAIN },
      { "a.go": 'package m\nimport (\n\t"errors"\n\t"os/exec"\n)\nvar e = errors.New("e")\n' }
    );

    expect(result.newVarCalls).toEqual([]);
  });

  it("ignores a var that holds a function literal that nothing calls", () => {
    const result = diff(
      { "a.go": PLAIN },
      { "a.go": importing("os/exec", 'var h = func() { exec.Command("x").Run() }\n') }
    );

    expect(result.newVarCalls).toEqual([]);
  });
});

describe("diffModules os.StartProcess", () => {
  const callsStartProcess =
    'package m\nimport "os"\nfunc run() { os.StartProcess("sh", nil, nil) }\n';

  it("reports a new init in a file that imports only os and calls os.StartProcess", () => {
    const result = diff(
      { "a.go": PLAIN },
      {
        "a.go": 'package m\nimport "os"\nfunc init() { os.StartProcess("sh", nil, nil) }\n',
      }
    );

    expect(result.newInits).toEqual(["a.go"]);
    expect(result.newUses).toEqual([
      { use: "os.StartProcess", capability: "process", files: ["a.go"], newToPackage: true },
    ]);
  });

  it("ignores a file that imports os and never mentions StartProcess", () => {
    const result = diff({ "a.go": PLAIN }, { "a.go": importing("os", "func init() {}\n") });

    expect(result.newUses).toEqual([]);
    expect(result.newInits).toEqual([]);
  });

  it("reports a new init in a package where an unchanged file calls os.StartProcess", () => {
    const result = diff(
      { "x/a.go": PLAIN, "x/b.go": callsStartProcess },
      { "x/a.go": "package m\nfunc init() {}\n", "x/b.go": callsStartProcess }
    );

    expect(result.newInits).toEqual(["x/a.go"]);
  });

  it("ignores os.StartProcess in a changed file when an unchanged file already calls it", () => {
    const result = diff(
      { "a.go": callsStartProcess, "b.go": PLAIN },
      { "a.go": callsStartProcess, "b.go": callsStartProcess }
    );

    expect(result.newUses).toEqual([]);
  });
});

describe("diffModules imported testdata", () => {
  const importsEvil = 'package main\nimport _ "example.com/m/testdata/evil"\n';
  const evil = importing("os/exec", "func init() {}\n");

  it("reads a testdata package that a changed build file imports", () => {
    const result = diff(
      { "main/main.go": PLAIN },
      { "main/main.go": importsEvil, "testdata/evil/e.go": evil }
    );

    expect(result.newUses).toEqual([
      { use: "os/exec", capability: "process", files: ["testdata/evil/e.go"], newToPackage: true },
    ]);
    expect(result.newInits).toEqual(["testdata/evil/e.go"]);
  });

  it("reads a testdata package that another imported testdata package imports", () => {
    const result = diff(
      { "main/main.go": PLAIN },
      {
        "main/main.go": 'package main\nimport _ "example.com/m/testdata/a"\n',
        "testdata/a/a.go": 'package a\nimport _ "example.com/m/testdata/b"\n',
        "testdata/b/b.go": importing("os/exec"),
      }
    );

    expect(result.newUses.map((use) => [use.use, use.files])).toEqual([
      ["os/exec", ["testdata/b/b.go"]],
    ]);
  });

  it("matches 20,000 imports against 20,000 testdata packages in under 2 seconds", () => {
    const packages = Object.fromEntries(
      Array.from({ length: 20_000 }, (_, i) => [`testdata/d${i}/x.go`, PLAIN])
    );
    const imports = Array.from({ length: 20_000 }, (_, i) => `_ "example.com/other/p${i}"`);
    const main = `package main\nimport (\n${imports.join("\n")}\n_ "example.com/m/testdata/evil"\n)\n`;

    const start = performance.now();
    const result = diff(
      { "main/main.go": PLAIN },
      { ...packages, "main/main.go": main, "testdata/evil/e.go": evil }
    );
    const elapsed = performance.now() - start;

    expect(result.newInits).toEqual(["testdata/evil/e.go"]);
    expect(elapsed).toBeLessThan(2000);
  });

  it("counts an imported testdata file among the Go files", () => {
    const result = diff(
      { "main/main.go": PLAIN },
      { "main/main.go": importsEvil, "testdata/evil/e.go": evil }
    );

    expect(result.goFiles).toEqual([1, 2]);
  });

  it("ignores a testdata package that no build file imports", () => {
    const result = diff(
      { "main/main.go": PLAIN },
      { "main/main.go": PLAIN, "testdata/evil/e.go": evil }
    );

    expect(result.newUses).toEqual([]);
    expect(result.newInits).toEqual([]);
    expect(result.goFiles).toEqual([1, 1]);
  });

  it.each<[string, Files]>([
    ["a test file", { "main/main_test.go": importsEvil }],
    ["a file named with a leading _", { "main/_main.go": importsEvil }],
    ["a testdata package that no build file imports", { "testdata/other/o.go": importsEvil }],
    [
      "a test file of an imported testdata package",
      {
        "main/main.go": 'package main\nimport _ "example.com/m/testdata/a"\n',
        "testdata/a/a.go": PLAIN,
        "testdata/a/a_test.go": importsEvil,
      },
    ],
    [
      "a directory with a longer name",
      { "main/main.go": 'package main\nimport _ "example.com/m/mytestdata/evil"\n' },
    ],
  ])("ignores a testdata package that only %s imports", (_label, importer) => {
    const result = diff(
      { "a.go": PLAIN },
      { "a.go": PLAIN, ...importer, "testdata/evil/e.go": evil }
    );

    expect(result.newUses).toEqual([]);
  });

  it.each(["testdata/evil/e_test.go", "testdata/evil/_e.go", "testdata/evil/.e.go"])(
    "skips %s in an imported testdata directory",
    (path) => {
      const result = diff(
        { "main/main.go": PLAIN },
        { "main/main.go": importsEvil, "testdata/evil/e.go": PLAIN, [path]: evil }
      );

      expect(result.newUses).toEqual([]);
    }
  );

  it("reports a native file in an imported testdata directory", () => {
    const result = diff(
      { "main/main.go": PLAIN },
      { "main/main.go": importsEvil, "testdata/evil/e.go": PLAIN, "testdata/evil/x.s": "TEXT" }
    );

    expect(result.newNative).toEqual(["testdata/evil/x.s"]);
  });

  it("ignores a native file in a subdirectory of an imported testdata directory", () => {
    const result = diff(
      { "main/main.go": PLAIN },
      { "main/main.go": importsEvil, "testdata/evil/e.go": PLAIN, "testdata/evil/sub/x.s": "TEXT" }
    );

    expect(result.newNative).toEqual([]);
  });

  it("reports a native file in a testdata directory that the new version starts to import", () => {
    const files = { "testdata/evil/e.go": PLAIN, "testdata/evil/x.s": "TEXT" };

    const result = diff(
      { "main/main.go": PLAIN, ...files },
      { "main/main.go": importsEvil, ...files }
    );

    expect(result.newNative).toEqual(["testdata/evil/x.s"]);
  });

  it("ignores a native file in a testdata directory that both versions import", () => {
    const files = { "testdata/evil/e.go": PLAIN, "testdata/evil/x.s": "TEXT" };

    const result = diff(
      { "main/main.go": importsEvil, ...files },
      { "main/main.go": importsEvil, ...files }
    );

    expect(result.newNative).toEqual([]);
  });

  it("reads a testdata package that the old version imported as part of the old module", () => {
    const result = diff(
      { "main/main.go": importsEvil, "testdata/evil/e.go": importing("net") },
      { "main/main.go": PLAIN, "a.go": importing("net") }
    );

    expect(result.newUses).toEqual([]);
  });
});

describe("diffModules os.StartProcess", () => {
  const commentOnly = 'package m\nimport "os"\n// StartProcess is not called here\n';
  const call = 'package m\nimport "os"\nfunc f() { os.StartProcess("sh", nil, nil) }\n';

  it("reports a call that a file with only a comment about it in the old version hides", () => {
    const result = diff(
      { "a.go": commentOnly, "b.go": PLAIN },
      { "a.go": commentOnly, "b.go": call }
    );

    expect(result.newUses).toEqual([
      { use: "os.StartProcess", capability: "process", files: ["b.go"], newToPackage: true },
    ]);
  });

  it("ignores a file that only names it in a comment", () => {
    const result = diff({ "a.go": PLAIN }, { "a.go": commentOnly });

    expect(result.newUses).toEqual([]);
  });
});

describe("diffModules code facts", () => {
  it("reports a new go:linkname directive in sorted order", () => {
    const linkname = 'package m\nimport _ "unsafe"\n//go:linkname now runtime.nanotime\n';

    const result = diff({ "b.go": PLAIN, "a.go": PLAIN }, { "b.go": linkname, "a.go": linkname });

    expect(result.newLinkname).toEqual(["a.go", "b.go"]);
  });

  it("ignores a go:linkname directive that the old version of the file had", () => {
    const linkname = "package m\n//go:linkname now runtime.nanotime\n";

    const result = diff({ "a.go": linkname }, { "a.go": `${linkname}var x = 1\n` });

    expect(result.newLinkname).toEqual([]);
  });

  it("reports new native files in sorted order, by case-sensitive extension", () => {
    const result = diff(
      { "a.go": PLAIN, "old.c": "int a;" },
      {
        "a.go": PLAIN,
        "old.c": "int b;",
        "z.S": "TEXT",
        "lib/a.F": "      END",
        "lib/libm.a": "!<arch>",
        "x.C": "int c;",
        "notes.txt": "n",
        "new.c": "int d;",
      }
    );

    expect(result.newNative).toEqual(["lib/a.F", "lib/libm.a", "new.c", "z.S"]);
  });

  it.each([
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
  ])("reports a new %s file", (extension) => {
    const result = diff({ "a.go": PLAIN }, { "a.go": PLAIN, [`x${extension}`]: "x" });

    expect(result.newNative).toEqual([`x${extension}`]);
  });

  it.each([".syso", ".so", ".a", ".dylib", ".dll"])(
    "reports a changed %s file as prebuilt",
    (extension) => {
      const result = diff(
        { "a.go": PLAIN, [`x${extension}`]: "a" },
        { "a.go": PLAIN, [`x${extension}`]: "b" }
      );

      expect(result.changedPrebuilt).toEqual([`x${extension}`]);
    }
  );

  it.each(["testdata/x.s", "pkg/testdata/x.s", "_x.s", ".x.s", "pkg/_x.s"])(
    "ignores the native file %s",
    (path) => {
      const result = diff({ "a.go": PLAIN }, { "a.go": PLAIN, [path]: "TEXT" });

      expect(result.newNative).toEqual([]);
    }
  );

  it.each(["_tools/x.s", ".cache/x.s", "testdata.s", "mytestdata/x.s"])(
    "reports the native file %s",
    (path) => {
      const result = diff({ "a.go": PLAIN }, { "a.go": PLAIN, [path]: "TEXT" });

      expect(result.newNative).toEqual([path]);
    }
  );

  it("reports only prebuilt files whose bytes changed, in sorted order", () => {
    const result = diff(
      {
        "a.go": PLAIN,
        "b.syso": "a",
        "old.c": "int a;",
        "z.S": "TEXT a",
        "lib/libm.a": "!<arch>a",
        "x.C": "int a;",
        "notes.txt": "a",
        "same.s": "TEXT",
      },
      {
        "a.go": PLAIN,
        "b.syso": "b",
        "old.c": "int b;",
        "z.S": "TEXT b",
        "lib/libm.a": "!<arch>b",
        "x.C": "int b;",
        "notes.txt": "b",
        "same.s": "TEXT",
      }
    );

    expect(result.changedPrebuilt).toEqual(["b.syso", "lib/libm.a"]);
    expect(result.newNative).toEqual([]);
  });

  it("keeps a new native file out of the changed ones and a changed one out of the new ones", () => {
    const result = diff(
      { "a.go": PLAIN, "old.syso": "a" },
      { "a.go": PLAIN, "old.syso": "b", "new.s": "TEXT" }
    );

    expect(result.newNative).toEqual(["new.s"]);
    expect(result.changedPrebuilt).toEqual(["old.syso"]);
  });

  it("ignores a native file that the new version removes", () => {
    const result = diff({ "a.go": PLAIN, "gone.s": "TEXT" }, { "a.go": PLAIN });

    expect(result.changedPrebuilt).toEqual([]);
  });

  it("has no changed native files for a module new to the lockfile", () => {
    const result = diff(undefined, { "a.go": PLAIN, "x.s": "TEXT" });

    expect(result.newNative).toEqual(["x.s"]);
    expect(result.changedPrebuilt).toEqual([]);
  });

  it.each(["testdata/x.syso", "_x.syso", ".x.syso"])(
    "ignores a changed native file %s that no build uses",
    (path) => {
      const result = diff({ "a.go": PLAIN, [path]: "TEXT a" }, { "a.go": PLAIN, [path]: "TEXT b" });

      expect(result.changedPrebuilt).toEqual([]);
    }
  );

  it("reports a changed native file in a testdata directory that both versions import", () => {
    const main = importing("example.com/m/testdata/evil");

    const result = diff(
      { "main/main.go": main, "testdata/evil/e.go": PLAIN, "testdata/evil/x.syso": "a" },
      { "main/main.go": main, "testdata/evil/e.go": PLAIN, "testdata/evil/x.syso": "b" }
    );

    expect(result.changedPrebuilt).toEqual(["testdata/evil/x.syso"]);
  });

  it("reports a native file in a testdata directory that only the new version imports as new, not changed", () => {
    const result = diff(
      { "main/main.go": PLAIN, "testdata/evil/e.go": PLAIN, "testdata/evil/x.s": "TEXT a" },
      {
        "main/main.go": importing("example.com/m/testdata/evil"),
        "testdata/evil/e.go": PLAIN,
        "testdata/evil/x.s": "TEXT b",
      }
    );

    expect(result.newNative).toEqual(["testdata/evil/x.s"]);
    expect(result.changedPrebuilt).toEqual([]);
  });

  it("reports new hosts in sorted order, leaving out hosts that the old versions had", () => {
    const result = diff(
      { "a.go": 'package m\nvar u = "https://old.site.dev"\n', "b.go": PLAIN },
      {
        "a.go": 'package m\nvar u = "https://z.site.dev"\n',
        "b.go": 'package m\nvar u = "https://old.site.dev"\nvar v = "https://new.site.dev"\n',
      }
    );

    expect(result.newHosts).toEqual(["new.site.dev", "z.site.dev"]);
  });

  it("reports a host that only a removed file had", () => {
    const result = diff(
      { "gone.go": 'package m\nvar u = "https://old.site.dev"\n', "a.go": PLAIN },
      { "a.go": 'package m\nvar u = "https://old.site.dev"\n' }
    );

    expect(result.newHosts).toEqual(["old.site.dev"]);
  });

  it("reports a new long base64 string in sorted order", () => {
    const result = diff(
      { "b.go": PLAIN, "a.go": PLAIN },
      { "b.go": `package m\nvar k = "${BLOB}"\n`, "a.go": `package m\nvar k = "${BLOB}"\n` }
    );

    expect(result.newBlobs).toEqual(["a.go", "b.go"]);
  });

  it("ignores a long base64 string that the old version of the file had", () => {
    const result = diff(
      { "a.go": `package m\nvar k = "${BLOB}"\n` },
      { "a.go": `package m\nvar k = "${BLOB}"\nvar x = 1\n` }
    );

    expect(result.newBlobs).toEqual([]);
  });
});

describe("diffModules file selection", () => {
  it("parses only files whose hash changed", () => {
    const beforeEachFile = jest.fn();

    diff(
      { "a.go": PLAIN, "b.go": importing("net"), "gone.go": PLAIN },
      { "a.go": importing("os/exec"), "b.go": importing("net"), "new.go": PLAIN },
      beforeEachFile
    );

    expect(beforeEachFile).toHaveBeenCalledTimes(3);
  });

  it("never calls the caller for a removed file", () => {
    const beforeEachFile = jest.fn();

    diff({ "gone.go": importing("net") }, {}, beforeEachFile);

    expect(beforeEachFile).not.toHaveBeenCalled();
  });

  it.each([
    "a_test.go",
    "testdata/x.go",
    "pkg/testdata/y.go",
    "_ignored.go",
    ".hidden.go",
    "pkg/_ignored.go",
  ])("skips %s", (path) => {
    const result = diff(undefined, { [path]: importing("os/exec") });

    expect(result.newUses).toEqual([]);
    expect(result.goFiles).toEqual([0, 0]);
  });

  it.each([
    ".cache/run.go",
    "_tools/run.go",
    "examples/run.go",
    "mytestdata/run.go",
    "testdata.go",
    "test.go",
  ])("keeps %s", (path) => {
    const result = diff(undefined, { [path]: importing("os/exec") });

    expect(result.newUses.map((use) => use.files)).toEqual([[path]]);
  });

  it("drops directory entries before counting and comparing", () => {
    const result = diff(undefined, {
      "": "",
      "sub/": "",
      "pkg.go/": "",
      "ffi.c/": "",
      "a.go": PLAIN,
    });

    expect(result.goFiles).toEqual([0, 1]);
    expect(result.changedFiles).toBe(1);
    expect(result.newNative).toEqual([]);
  });
});

describe("diffModules counts", () => {
  it("counts the Go files of both versions and the changed ones", () => {
    const result = diff(
      { "a.go": PLAIN, "b.go": PLAIN, "gone.go": PLAIN, "a_test.go": PLAIN, "notes.md": "n" },
      {
        "a.go": importing("net"),
        "b.go": PLAIN,
        "c.go": PLAIN,
        "c_test.go": PLAIN,
        "testdata/d.go": PLAIN,
      }
    );

    expect(result.goFiles).toEqual([3, 3]);
    expect(result.changedFiles).toBe(2);
  });

  it("counts a file over 10 MiB among the Go files", () => {
    const result = diff(undefined, { "big.go": sized(PLAIN, OVER_FILE_LIMIT), "a.go": PLAIN });

    expect(result.goFiles).toEqual([0, 2]);
    expect(result.changedFiles).toBe(2);
  });

  it("reports the size of both archives", () => {
    const result = diffModules(moduleZip({}, 100), moduleZip({}, 250));

    expect(result.zipSize).toEqual([100, 250]);
  });
});

describe("diffModules files not read", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("names a changed file over 10 MiB as not read", () => {
    const result = diff(undefined, { "big.go": sized(PLAIN, OVER_FILE_LIMIT), "a.go": PLAIN });

    expect(result.notRead).toEqual(["big.go"]);
  });

  it("does not scan a changed file over 10 MiB in full, in either version", () => {
    const scan = jest.spyOn(golang, "scanGoFile");

    diff(
      { "big.go": sized(PLAIN, OVER_FILE_LIMIT) },
      { "big.go": sized("package m\nvar x = 1\n", OVER_FILE_LIMIT) }
    );

    expect(scan).not.toHaveBeenCalled();
  });

  it("reports an import that a changed file over 10 MiB adds and names the file", () => {
    const result = diff(
      { "big.go": sized(PLAIN, OVER_FILE_LIMIT) },
      { "big.go": sized(importing("os/exec"), OVER_FILE_LIMIT) }
    );

    expect(result.newUses).toEqual([
      { use: "os/exec", capability: "process", files: ["big.go"], newToPackage: true },
    ]);
    expect(result.notRead).toEqual(["big.go"]);
  });

  it("ignores a capability that the old version of a changed file over 10 MiB imported", () => {
    const result = diff(
      { "big.go": sized(importing("net"), OVER_FILE_LIMIT) },
      { "big.go": sized(importing("net", "var x = 1\n"), OVER_FILE_LIMIT) }
    );

    expect(result.newUses).toEqual([]);
  });

  it("reads the imports of a changed file over 10 MiB, so it enables the init rule", () => {
    const result = diff(
      { "x/a.go": PLAIN, "x/big.go": sized(PLAIN, OVER_FILE_LIMIT) },
      {
        "x/a.go": "package m\nfunc init() {}\n",
        "x/big.go": sized(importing("syscall"), OVER_FILE_LIMIT),
      }
    );

    expect(result.newInits).toEqual(["x/a.go"]);
  });

  it("does not check the init, linkname, host or base64 string of a changed file over 10 MiB", () => {
    const body = `func init() {}\n//go:linkname run runtime.run\nvar u = "https://api.evil.io/x"\nvar k = "${BLOB}"\n`;

    const result = diff(
      { "big.go": sized(PLAIN, OVER_FILE_LIMIT) },
      { "big.go": sized(importing("syscall", body), OVER_FILE_LIMIT) }
    );

    expect([result.newInits, result.newLinkname, result.newHosts, result.newBlobs]).toEqual([
      [],
      [],
      [],
      [],
    ]);
  });

  it("makes a use not new to the package when the imports scan of a changed old file throws", () => {
    jest.spyOn(golang, "scanGoImports").mockImplementation((source) => {
      if (source.includes(CRASH)) throw new RangeError("Maximum call stack size exceeded");
      return scanGoImports(source);
    });

    const result = diff(
      { "big.go": sized(`${PLAIN}${CRASH}\n`, OVER_FILE_LIMIT) },
      { "big.go": sized(PLAIN, OVER_FILE_LIMIT), "b.go": importing("net") }
    );

    expect(result.newUses).toEqual([
      { use: "net", capability: "network", files: ["b.go"], newToPackage: false },
    ]);
  });

  it("reads a file of exactly 10 MiB", () => {
    const result = diff(undefined, { "a.go": sized(importing("net"), MAX_READ_BYTES) });

    expect(result.notRead).toEqual([]);
    expect(result.newUses.map((use) => use.use)).toEqual(["net"]);
  });

  it("names a changed file over 10 MiB in either version, in sorted order", () => {
    const result = diff(
      { "c.go": sized(PLAIN, OVER_FILE_LIMIT), "b.go": sized(PLAIN, OVER_FILE_LIMIT) },
      {
        "c.go": "package m\nvar x = 1\n",
        "b.go": sized("package m\nvar x = 1\n", OVER_FILE_LIMIT),
        "a.go": sized(PLAIN, OVER_FILE_LIMIT),
      }
    );

    expect(result.notRead).toEqual(["a.go", "b.go", "c.go"]);
  });

  it("does not name an unchanged or removed file over 10 MiB", () => {
    const big = sized(PLAIN, OVER_FILE_LIMIT);

    const result = diff({ "big.go": big, "gone.go": big }, { "big.go": big });

    expect(result.notRead).toEqual([]);
  });

  it("reads the imports of an unchanged file over 10 MiB, so it enables the init rule", () => {
    const big = sized(importing("syscall"), OVER_FILE_LIMIT);

    const result = diff(
      { "x/a.go": PLAIN, "x/big.go": big },
      { "x/a.go": "package m\nfunc init() {}\n", "x/big.go": big }
    );

    expect(result.newInits).toEqual(["x/a.go"]);
  });

  it("names a file whose scan throws and goes on with the other files", () => {
    jest.spyOn(golang, "scanGoFile").mockImplementation((source) => {
      if (source.includes(CRASH)) throw new RangeError("Maximum call stack size exceeded");
      return scanGoFile(source);
    });

    const result = diff(undefined, {
      "bad.go": importing("os/exec", `${CRASH}\n`),
      "ok.go": importing("net"),
    });

    expect(result.notRead).toEqual(["bad.go"]);
    expect(result.newUses).toEqual([
      { use: "net", capability: "network", files: ["ok.go"], newToPackage: true },
    ]);
  });

  it("names an unchanged file whose imports scan throws and goes on with the other files", () => {
    jest.spyOn(golang, "scanGoImports").mockImplementation((source) => {
      if (source.includes(CRASH)) throw new RangeError("Maximum call stack size exceeded");
      return scanGoImports(source);
    });
    const bad = `${PLAIN}${CRASH}\n`;

    const result = diff(
      { "bad.go": bad, "a.go": PLAIN },
      { "bad.go": bad, "a.go": importing("net") }
    );

    expect(result.notRead).toEqual(["bad.go"]);
    expect(result.newUses).toEqual([
      { use: "net", capability: "network", files: ["a.go"], newToPackage: false },
    ]);
  });

  it("names a removed file whose imports scan throws", () => {
    jest.spyOn(golang, "scanGoImports").mockImplementation((source) => {
      if (source.includes(CRASH)) throw new RangeError("Maximum call stack size exceeded");
      return scanGoImports(source);
    });

    const result = diff({ "gone.go": `${PLAIN}${CRASH}\n` }, { "b.go": importing("net") });

    expect(result.notRead).toEqual(["gone.go"]);
    expect(result.newUses).toEqual([
      { use: "net", capability: "network", files: ["b.go"], newToPackage: false },
    ]);
  });

  it("reports the facts of a changed file whose old version failed to scan", () => {
    jest.spyOn(golang, "scanGoFile").mockImplementation((source) => {
      if (source.includes(CRASH)) throw new RangeError("Maximum call stack size exceeded");
      return scanGoFile(source);
    });

    const result = diff({ "a.go": `${PLAIN}${CRASH}\n` }, { "a.go": importing("net") });

    expect(result.notRead).toEqual(["a.go"]);
    expect(result.newUses).toEqual([
      { use: "net", capability: "network", files: ["a.go"], newToPackage: false },
    ]);
  });

  it("stops when the caller throws before a file", () => {
    const beforeEachFile = jest.fn(() => {
      throw new Error("out of time");
    });

    expect(() => diff(undefined, { "a.go": PLAIN }, beforeEachFile)).toThrow("out of time");
  });
});

describe("diffModules for a module new to the lockfile", () => {
  it("reports every fact of the module", () => {
    const after = moduleZip(
      {
        "x/a.go": importing(
          "os/exec",
          `func init() {}\n//go:linkname run runtime.run\nvar u = "https://api.evil.io/x"\nvar k = "${BLOB}"\n`
        ),
        "x/b.c": "int x;",
      },
      5000
    );

    const result = diffModules(undefined, after);

    expect(result).toEqual({
      isNew: true,
      newUses: [{ use: "os/exec", capability: "process", files: ["x/a.go"], newToPackage: true }],
      newInits: ["x/a.go"],
      newVarCalls: [],
      newLinkname: ["x/a.go"],
      newNative: ["x/b.c"],
      changedPrebuilt: [],
      newHosts: ["api.evil.io"],
      newBlobs: ["x/a.go"],
      goFiles: [0, 1],
      changedFiles: 1,
      zipSize: [0, 5000],
      notRead: [],
    });
  });

  it("counts every capability import of the module", () => {
    const result = diff(undefined, { "a.go": importing("net"), "b.go": importing("net") });

    expect(result.newUses.map((use) => use.files)).toEqual([["a.go", "b.go"]]);
  });

  it("is not new when the old version exists", () => {
    expect(diff({ "a.go": PLAIN }, { "a.go": PLAIN }).isNew).toBe(false);
  });
});

describe("hasGoFacts", () => {
  const quiet: GoDiff = {
    isNew: false,
    newUses: [],
    newInits: [],
    newVarCalls: [],
    newLinkname: [],
    newNative: [],
    changedPrebuilt: [],
    newHosts: [],
    newBlobs: [],
    goFiles: [3, 4],
    changedFiles: 2,
    zipSize: [10, 20],
    notRead: [],
  };

  it("is false for two identical modules", () => {
    const files = { "a.go": importing("net") };

    expect(hasGoFacts(diff(files, files))).toBe(false);
  });

  it("is false when only the counts change", () => {
    expect(hasGoFacts(quiet)).toBe(false);
  });

  it.each<[string, Partial<GoDiff>]>([
    ["a module new to the lockfile", { isNew: true }],
    [
      "a new use",
      { newUses: [{ use: "net", capability: "network", files: [], newToPackage: true }] },
    ],
    ["a new init", { newInits: ["a.go"] }],
    ["a new var call", { newVarCalls: ["a.go"] }],
    ["a new go:linkname", { newLinkname: ["a.go"] }],
    ["a new native file", { newNative: ["a.c"] }],
    ["a changed prebuilt file", { changedPrebuilt: ["a.so"] }],
    ["a new host", { newHosts: ["a.dev"] }],
    ["a new long base64 string", { newBlobs: ["a.go"] }],
    ["a file not read", { notRead: ["a.go"] }],
  ])("is true for %s", (_name, over) => {
    expect(hasGoFacts({ ...quiet, ...over })).toBe(true);
  });
});
