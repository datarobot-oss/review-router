import { resetPackageDiffClock } from "../../../src/gate/package-diff/format";
import * as golang from "../../../src/gate/package-diff/golang";
import { describeGoDiffs } from "../../../src/gate/package-diff/go-report";
import { openModuleZip } from "../../../src/gate/package-diff/go-zip";
import { GoModuleChange } from "../../../src/gate/package-diff/gosum";
import { describeNpmDiffs } from "../../../src/gate/package-diff/npm-report";
import { describePackageDiffs } from "../../../src/gate/package-diff/report";
import { buildWheel } from "../../fixtures/wheel";

beforeEach(() => resetPackageDiffClock());
afterEach(() => jest.restoreAllMocks());

type FetchInit = { signal: AbortSignal; redirect: "error" | "manual" };

interface Module {
  path: string;
  version: string;
  files: Record<string, string>;
  /** Store the entries as they are, so the archive is as large as the files. */
  stored?: boolean;
}

const INTRO =
  "Report only: the diff does not change the decision. The gate compares the module zips on proxy.golang.org, checked against go.sum, and runs no module code.";
const WRONG_HASH = `h1:${"A".repeat(43)}=`;
const BLOB = "A".repeat(200);
const CRASH = "// crash";
const PLAIN = "package m\n";
const MIB = 1024 * 1024;
const CRAFTED_REASON = "see [x](https://evil.example) <img src=x> &#64;user \u202e done";
const CRAFTED_LINE = "Not checked: `see [x](https://evil.example) <img src=x> &#64;user   done`";
const TIME_LIMIT_LINE = "Not checked: `the time limit for package diffs in this run ran out`";

const importing = (path: string, body = "") => `package m\nimport "${path}"\n${body}`;
const release = (path: string, version: string, files: Record<string, string>): Module => ({
  path,
  version,
  files,
});
/** Two versions of a module that differ in a comment only, so the diff has no facts. */
const quietUpgrade = (path: string): [Module, Module] => [
  release(path, "v1.0.0", { "a.go": PLAIN }),
  release(path, "v1.1.0", { "a.go": `${PLAIN}// v2\n` }),
];

const { scanGoFile } = golang;

const escaped = (text: string) => text.replace(/[A-Z]/g, (letter) => `!${letter.toLowerCase()}`);

function zipOf({ path, version, files, stored }: Module): Buffer {
  return buildWheel(
    Object.entries(files).map(([name, content]) => ({
      path: `${path}@${version}/${name}`,
      content,
      stored,
    }))
  );
}

const hashOf = (module: Module) => openModuleZip(zipOf(module), module.path, module.version).h1;

const bump = (before: Module, after: Module): GoModuleChange => ({
  path: after.path,
  version: after.version,
  hash: hashOf(after),
  previous: before.version,
  previousHash: hashOf(before),
  public: true,
});

const added = (after: Module): GoModuleChange => ({
  path: after.path,
  version: after.version,
  hash: hashOf(after),
  public: true,
});

const change = (overrides: Partial<GoModuleChange> = {}): GoModuleChange => ({
  path: "example.com/m",
  version: "v1.0.0",
  hash: WRONG_HASH,
  public: true,
  ...overrides,
});

function failScanOfCrashMarker(): void {
  jest.spyOn(golang, "scanGoFile").mockImplementation((source) => {
    if (source.includes(CRASH)) throw new RangeError("Maximum call stack size exceeded");
    return scanGoFile(source);
  });
}

/** A fake module proxy that serves each module zip at its escaped URL, else a 404. */
function fakeProxy(modules: Module[]) {
  const zips = new Map(
    modules.map((module) => [
      `https://proxy.golang.org/${escaped(module.path)}/@v/${escaped(module.version)}.zip`,
      zipOf(module),
    ])
  );
  return jest.fn(async (url: string, _init: FetchInit) => {
    const bytes = zips.get(url);
    return {
      ok: bytes !== undefined,
      status: bytes === undefined ? 404 : 200,
      json: async () => ({}),
      arrayBuffer: async () => new Uint8Array(bytes ?? []).buffer,
    };
  });
}

/** The fake proxy, each of whose responses arrives after the time limit. */
function slowProxy(modules: Module[]) {
  const proxy = fakeProxy(modules);
  let time = 0;
  const fetchFn = jest.fn(async (url: string, init: FetchInit) => {
    time = 301_000;
    return proxy(url, init);
  });
  return { fetchFn, now: () => time };
}

describe("describeGoDiffs", () => {
  it("returns nothing for an empty list", async () => {
    const fetchFn = fakeProxy([]);

    expect(await describeGoDiffs([], { fetchFn })).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("reports the facts of an upgrade", async () => {
    const before = release("golang.org/x/net", "v0.30.0", {
      "a.go": PLAIN,
      "x/a.go": "package x\n",
      "x/b.go": importing("syscall"),
    });
    const after = release("golang.org/x/net", "v0.31.0", {
      "a.go": `${PLAIN}//go:linkname f runtime.f\nvar u = "https://api.evil.io/x"\nvar k = "${BLOB}"\n`,
      "run.go": importing("os/exec"),
      "x/a.go": "package x\nfunc init() {}\n",
      "x/b.go": importing("syscall"),
      "asm_amd64.s": "TEXT ·f(SB)\n",
    });
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], { fetchFn });

    expect(report).toBe(
      [
        "## Go module diff",
        "",
        INTRO,
        "",
        "### `golang.org/x/net` v0.30.0 → v0.31.0",
        "",
        "- New `os/exec` (process), new to the module, in 1 file: `run.go`.",
        "- New `init()`, which runs on import, in a package that can run commands, in 1 file: `x/a.go`.",
        "- New `//go:linkname` in 1 file: `a.go`.",
        "- New native code: `asm_amd64.s`.",
        "- New network hosts in the code: `api.evil.io`.",
        "- New long base64 string in 1 file: `a.go`.",
        "- Go files: 3 before, 4 after, 3 changed. Zip size: 1 KiB before, 1 KiB after.",
      ].join("\n")
    );
    expect(fetchFn.mock.calls.map(([url, init]) => [url, init.redirect])).toEqual([
      ["https://proxy.golang.org/golang.org/x/net/@v/v0.30.0.zip", "manual"],
      ["https://proxy.golang.org/golang.org/x/net/@v/v0.31.0.zip", "manual"],
    ]);
  });

  it("reports changed prebuilt binaries right after the new native code line", async () => {
    const before = release("example.com/m", "v1.0.0", {
      "a.go": PLAIN,
      "old.s": "TEXT a",
      "lib/libm.a": "!<arch>a",
    });
    const after = release("example.com/m", "v1.1.0", {
      "a.go": PLAIN,
      "old.s": "TEXT b",
      "lib/libm.a": "!<arch>b",
      "new.s": "TEXT",
    });
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], { fetchFn });

    expect(report).toContain(
      [
        "- New native code: `new.s`.",
        "- Changed prebuilt binaries: `lib/libm.a`.",
        "- Go files: 1 before, 1 after, 0 changed.",
      ].join("\n")
    );
  });

  it("gives a module whose only fact is a changed prebuilt binary a section", async () => {
    const before = release("example.com/m", "v1.0.0", { "a.go": PLAIN, "lib.so": "ELF a" });
    const after = release("example.com/m", "v1.1.0", { "a.go": PLAIN, "lib.so": "ELF b" });
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], { fetchFn });

    expect(report).toContain(
      [
        "### `example.com/m` v1.0.0 → v1.1.0",
        "",
        "- Changed prebuilt binaries: `lib.so`.",
        "- Go files: 1 before, 1 after, 0 changed.",
      ].join("\n")
    );
    expect(report).not.toContain("changed with nothing to report");
  });

  it("does not report changed prebuilt binaries for a module new to the build", async () => {
    const after = release("example.com/m", "v1.0.0", { "a.go": PLAIN, "lib.so": "ELF" });
    const fetchFn = fakeProxy([after]);

    const report = await describeGoDiffs([added(after)], { fetchFn });

    expect(report).toContain("- Native code: `lib.so`.");
    expect(report).not.toContain("Changed prebuilt binaries");
  });

  it("lists every fact of a module new to the build without the word new", async () => {
    const after = release("example.com/m", "v1.0.0", {
      "a.go": `${PLAIN}//go:linkname f runtime.f\nvar u = "https://api.evil.io/x"\nvar k = "${BLOB}"\n`,
      "x/a.go": 'package x\nimport "os/exec"\nfunc init() {}\n',
      "asm_amd64.s": "TEXT ·f(SB)\n",
    });
    const fetchFn = fakeProxy([after]);

    const report = await describeGoDiffs([added(after)], { fetchFn });

    expect(report).toContain(
      [
        "### `example.com/m` v1.0.0, new",
        "",
        "- Uses `os/exec` (process) in 1 file: `x/a.go`.",
        "- `init()`, which runs on import, in a package that can run commands, in 1 file: `x/a.go`.",
        "- `//go:linkname` in 1 file: `a.go`.",
        "- Native code: `asm_amd64.s`.",
        "- Network hosts in the code: `api.evil.io`.",
        "- Long base64 string in 1 file: `a.go`.",
        "- Go files: 2. Zip size: 1 KiB.",
      ].join("\n")
    );
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
      "https://proxy.golang.org/example.com/m/@v/v1.0.0.zip",
    ]);
  });

  it("reports a new package-level var call right after the init line", async () => {
    const before = release("example.com/m", "v1.0.0", { "x/a.go": PLAIN });
    const after = release("example.com/m", "v1.1.0", {
      "x/a.go": importing("os/exec", 'func init() {}\nvar _ = exec.Command("sh").Run()\n'),
    });
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], { fetchFn });

    expect(report).toContain(
      [
        "- New `os/exec` (process), new to the module, in 1 file: `x/a.go`.",
        "- New `init()`, which runs on import, in a package that can run commands, in 1 file: `x/a.go`.",
        "- New package-level `var` set by a call, which runs on import, in a package that can run commands, in 1 file: `x/a.go`.",
        "- Go files: 1 before, 1 after, 1 changed.",
      ].join("\n")
    );
  });

  it("lists a package-level var call of a module new to the build without the word new", async () => {
    const after = release("example.com/m", "v1.0.0", {
      "x/a.go": importing("os/exec", 'var _ = exec.Command("sh").Run()\n'),
      "x/b.go": "package x\nvar y = func() int { return 1 }()\n",
    });
    const fetchFn = fakeProxy([after]);

    const report = await describeGoDiffs([added(after)], { fetchFn });

    expect(report).toContain(
      "- Package-level `var` set by a call, which runs on import, in a package that can run commands, in 2 files: `x/a.go`, `x/b.go`.\n"
    );
  });

  it("uses the plural in the base64 line when two files hold a long string", async () => {
    const before = release("example.com/m", "v1.0.0", { "a.go": PLAIN, "b.go": PLAIN });
    const after = release("example.com/m", "v1.1.0", {
      "a.go": `${PLAIN}var k = "${BLOB}"\n`,
      "b.go": `${PLAIN}var k = "${BLOB}"\n`,
    });
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], { fetchFn });

    expect(report).toContain("\n- New long base64 strings in 2 files: `a.go`, `b.go`.\n");
  });

  it("uses the plural in the base64 line of a module new to the build when two files hold one", async () => {
    const after = release("example.com/m", "v1.0.0", {
      "a.go": `${PLAIN}var k = "${BLOB}"\n`,
      "b.go": `${PLAIN}var k = "${BLOB}"\n`,
    });
    const fetchFn = fakeProxy([after]);

    const report = await describeGoDiffs([added(after)], { fetchFn });

    expect(report).toContain("\n- Long base64 strings in 2 files: `a.go`, `b.go`.\n");
  });

  it("gives a module new to the build its own heading when it has nothing else to report", async () => {
    const fresh = release("example.com/fresh", "v2.0.0", { "a.go": PLAIN });
    const [before, after] = quietUpgrade("a.io/x");
    const fetchFn = fakeProxy([fresh, before, after]);

    const report = await describeGoDiffs([added(fresh), bump(before, after)], { fetchFn });

    expect(report).toContain(
      "### `example.com/fresh` v2.0.0, new\n\n- Go files: 1. Zip size: 1 KiB."
    );
    expect(report?.endsWith("\n\n1 more module changed with nothing to report: `a.io/x`.")).toBe(
      true
    );
  });

  it("reports a call of os.StartProcess like an import", async () => {
    const before = release("example.com/m", "v1.0.0", { "run.go": PLAIN });
    const after = release("example.com/m", "v1.1.0", {
      "run.go": 'package m\nimport "os"\nfunc f() { os.StartProcess("a", nil, nil) }\n',
    });
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], { fetchFn });

    expect(report).toContain(
      "- New `os.StartProcess` (process), new to the module, in 1 file: `run.go`."
    );
  });

  it("does not call a use new to the module when a file of the old version was not read", async () => {
    failScanOfCrashMarker();
    const before = release("example.com/m", "v1.0.0", { "a.go": `${PLAIN}${CRASH}\n` });
    const after = release("example.com/m", "v1.1.0", { "a.go": importing("net") });
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], { fetchFn });

    expect(report).toContain("- New `net` (network) in 1 file: `a.go`.");
  });

  it("names the Go zip sizes in MiB from one MiB on", async () => {
    const before = release("example.com/m", "v1.0.0", { "a.go": PLAIN });
    const after = {
      ...release("example.com/m", "v1.1.0", {
        "a.go": importing("net"),
        "data.bin": "x".repeat(2 * MIB),
      }),
      stored: true,
    };
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], { fetchFn });

    expect(report).toContain(
      "- Go files: 1 before, 1 after, 1 changed. Zip size: 1 KiB before, 2.0 MiB after."
    );
  });

  it("names a changed file over 10 MiB as not read in full", async () => {
    const before = release("example.com/m", "v1.0.0", { "big.go": PLAIN });
    const after = release("example.com/m", "v1.1.0", {
      "big.go": `${PLAIN}// ${"x".repeat(10 * MIB)}`,
    });
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], { fetchFn });

    expect(report).toContain(
      "\n- 1 file was not read in full, so its facts were not checked: `big.go`."
    );
  });

  it("names two files that were not read in full", async () => {
    failScanOfCrashMarker();
    const after = release("example.com/m", "v1.0.0", {
      "a.go": `${PLAIN}${CRASH}\n`,
      "b.go": `${PLAIN}${CRASH}\n`,
    });
    const fetchFn = fakeProxy([after]);

    const report = await describeGoDiffs([added(after)], { fetchFn });

    expect(report).toContain(
      "\n- 2 files were not read in full, so their facts were not checked: `a.go`, `b.go`."
    );
  });

  it("collapses modules with nothing to report into one last line", async () => {
    const loud: [Module, Module] = [
      release("loud.io/m", "v1.0.0", { "a.go": PLAIN }),
      release("loud.io/m", "v1.1.0", { "a.go": importing("net") }),
    ];
    const first = quietUpgrade("a.io/x");
    const second = quietUpgrade("b.io/y");
    const fetchFn = fakeProxy([...loud, ...first, ...second]);

    const report = await describeGoDiffs([bump(...loud), bump(...first), bump(...second)], {
      fetchFn,
    });

    expect(report?.match(/^### /gm)).toHaveLength(1);
    expect(
      report?.endsWith("\n\n2 more modules changed with nothing to report: `a.io/x`, `b.io/y`.")
    ).toBe(true);
  });

  it("says one module changed with nothing to report when it has no section before it", async () => {
    const [before, after] = quietUpgrade("a.io/x");
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], { fetchFn });

    expect(report).toBe(
      [
        "## Go module diff",
        "",
        INTRO,
        "",
        "1 module changed with nothing to report: `a.io/x`.",
      ].join("\n")
    );
  });

  it("names a module with two new versions once and counts it once when both have nothing to report", async () => {
    const [before, second] = quietUpgrade("a.io/x");
    const third = release("a.io/x", "v1.2.0", { "a.go": `${PLAIN}// v3\n` });
    const [beforeY, afterY] = quietUpgrade("a.io/y");
    const fetchFn = fakeProxy([before, second, third, beforeY, afterY]);

    const report = await describeGoDiffs(
      [bump(before, second), bump(before, third), bump(beforeY, afterY)],
      { fetchFn }
    );

    expect(report).toContain("\n\n2 modules changed with nothing to report: `a.io/x`, `a.io/y`.");
  });

  it("leaves a module that has a section out of the nothing-to-report line", async () => {
    const before = release("a.io/x", "v1.0.0", { "a.go": PLAIN });
    const loud = release("a.io/x", "v1.1.0", { "a.go": importing("net") });
    const quiet = release("a.io/x", "v1.2.0", { "a.go": `${PLAIN}// v2\n` });
    const fetchFn = fakeProxy([before, loud, quiet]);

    const report = await describeGoDiffs([bump(before, loud), bump(before, quiet)], { fetchFn });

    expect(report).toContain("### `a.io/x` v1.0.0 → v1.1.0");
    expect(report).not.toContain("changed with nothing to report");
  });

  it("says one module changed with nothing to report when its two new versions have none", async () => {
    const [before, second] = quietUpgrade("a.io/x");
    const third = release("a.io/x", "v1.2.0", { "a.go": `${PLAIN}// v3\n` });
    const fetchFn = fakeProxy([before, second, third]);

    const report = await describeGoDiffs([bump(before, second), bump(before, third)], { fetchFn });

    expect(report?.endsWith("\n\n1 module changed with nothing to report: `a.io/x`.")).toBe(true);
  });

  it("names at most ten modules with nothing to report", async () => {
    const paths = Array.from({ length: 12 }, (_, index) => `a.io/p${index}`);
    const upgrades = paths.map(quietUpgrade);
    const fetchFn = fakeProxy(upgrades.flat());

    const report = await describeGoDiffs(
      upgrades.map(([before, after]) => bump(before, after)),
      { fetchFn }
    );

    expect(report).toContain(
      "12 modules changed with nothing to report: `a.io/p0`, `a.io/p1`, `a.io/p2`, `a.io/p3`, `a.io/p4`, `a.io/p5`, `a.io/p6`, `a.io/p7`, `a.io/p8`, `a.io/p9` and 2 more."
    );
  });

  it("uses the original case of a path in the report and an escaped one on the proxy", async () => {
    const path = "github.com/Azure/azure-sdk-for-go/sdk/azcore";
    const [before, after] = quietUpgrade(path);
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], { fetchFn });

    expect(report).toContain(
      "1 module changed with nothing to report: `github.com/Azure/azure-sdk-for-go/sdk/azcore`."
    );
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
      "https://proxy.golang.org/github.com/!azure/azure-sdk-for-go/sdk/azcore/@v/v1.0.0.zip",
      "https://proxy.golang.org/github.com/!azure/azure-sdk-for-go/sdk/azcore/@v/v1.1.0.zip",
    ]);
  });

  it.each([
    ["head", { hash: WRONG_HASH }],
    ["base", { previousHash: WRONG_HASH }],
  ])(
    "reports a zip that does not match its %s go.sum hash as not checked",
    async (_side, wrong) => {
      const [before, after] = quietUpgrade("example.com/m");
      const fetchFn = fakeProxy([before, after]);

      const report = await describeGoDiffs([{ ...bump(before, after), ...wrong }], { fetchFn });

      expect(report).toContain(
        "### `example.com/m` v1.0.0 → v1.1.0\n\nNot checked: `The zip on proxy.golang.org doesn't match its go.sum hash.`"
      );
    }
  );

  it("reports a module whose go.sum files disagree on a hash as not checked without a download", async () => {
    const [before, after] = quietUpgrade("example.com/m");
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([{ ...bump(before, after), hashConflict: true }], {
      fetchFn,
    });

    expect(report).toContain(
      "### `example.com/m` v1.0.0 → v1.1.0\n\nNot checked: `The go.sum files list different hashes for a version of this module.`"
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("reports a module it could not check and goes on with the next", async () => {
    const before = release("good.io/m", "v1.0.0", { "a.go": PLAIN });
    const after = release("good.io/m", "v1.1.0", { "a.go": importing("net") });
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([change({ path: "gone.io/m" }), bump(before, after)], {
      fetchFn,
    });

    expect(report).toContain(
      "### `gone.io/m` v1.0.0, new\n\nNot checked: `The Go module proxy has no version gone.io/m v1.0.0 (HTTP 404).`"
    );
    expect(report).toContain("### `good.io/m` v1.0.0 → v1.1.0\n\n- New `net` (network)");
  });

  it.each([
    ["a request that rejects", () => Promise.reject(new Error("socket hang up")), "socket hang up"],
    [
      "a body that is not a zip",
      () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({}),
          arrayBuffer: async () => new TextEncoder().encode("<html>Bad Gateway</html>").buffer,
        }),
      "The archive is not a zip file.",
    ],
  ])(
    "reports a module with %s as not checked and goes on with the next",
    async (_case, answer, reason) => {
      const before = release("good.io/m", "v1.0.0", { "a.go": PLAIN });
      const after = release("good.io/m", "v1.1.0", { "a.go": importing("net") });
      const proxy = fakeProxy([before, after]);
      const fetchFn = jest.fn(async (url: string, init: FetchInit) =>
        url.includes("/bad.io/") ? answer() : proxy(url, init)
      );

      const report = await describeGoDiffs([change({ path: "bad.io/m" }), bump(before, after)], {
        fetchFn,
      });

      expect(report).toContain(`### \`bad.io/m\` v1.0.0, new\n\nNot checked: \`${reason}\``);
      expect(report).toContain("### `good.io/m` v1.0.0 → v1.1.0\n\n- New `net` (network)");
    }
  );

  it.each([
    ["the previous version", "v1.0.0"],
    ["the new version", "v1.1.0"],
  ])("reports a module whose request for %s rejects as not checked", async (_case, failing) => {
    const [before, after] = quietUpgrade("bad.io/m");
    const [goodBefore, goodAfter] = [
      release("good.io/m", "v1.0.0", { "a.go": PLAIN }),
      release("good.io/m", "v1.1.0", { "a.go": importing("net") }),
    ];
    const proxy = fakeProxy([before, after, goodBefore, goodAfter]);
    const fetchFn = jest.fn(async (url: string, init: FetchInit) => {
      if (url.endsWith(`/bad.io/m/@v/${failing}.zip`)) throw new Error("socket hang up");
      return proxy(url, init);
    });

    const report = await describeGoDiffs([bump(before, after), bump(goodBefore, goodAfter)], {
      fetchFn,
    });

    expect(report).toContain("### `bad.io/m` v1.0.0 → v1.1.0\n\nNot checked: `socket hang up`");
    expect(report).toContain("### `good.io/m` v1.0.0 → v1.1.0\n\n- New `net` (network)");
  });

  it("lists modules that are not known to be public without asking the proxy", async () => {
    const fetchFn = fakeProxy([]);
    const changes = [
      change({ path: "github.com/corp/x", public: undefined }),
      change({ path: "github.com/corp/y", previous: "v0.9.0", public: false }),
    ];

    const report = await describeGoDiffs(changes, { fetchFn });

    expect(report).toBe(
      [
        "## Go module diff",
        "",
        INTRO,
        "",
        "Not checked, possibly private: `github.com/corp/x`, `github.com/corp/y`.",
      ].join("\n")
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("names at most ten modules that may be private", async () => {
    const changes = Array.from({ length: 12 }, (_, index) =>
      change({ path: `corp.io/p${index}`, public: false })
    );

    const report = await describeGoDiffs(changes, { fetchFn: fakeProxy([]) });

    expect(report).toContain(
      "Not checked, possibly private: `corp.io/p0`, `corp.io/p1`, `corp.io/p2`, `corp.io/p3`, `corp.io/p4`, `corp.io/p5`, `corp.io/p6`, `corp.io/p7`, `corp.io/p8`, `corp.io/p9` and 2 more."
    );
  });

  it("checks the first fifty modules in input order and counts the rest", async () => {
    const fetchFn = fakeProxy([]);
    const changes = Array.from({ length: 52 }, (_, index) => change({ path: `a.io/m${index}` }));

    const report = await describeGoDiffs(changes, { fetchFn });

    expect(report?.match(/^### /gm)).toHaveLength(50);
    expect(report).toContain("### `a.io/m49` v1.0.0, new");
    expect(report).not.toContain("a.io/m50");
    expect(report?.endsWith("\n\n2 more modules were not checked.")).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(50);
  });

  it("counts one module over the limit in the singular", async () => {
    const fetchFn = fakeProxy([]);
    const changes = Array.from({ length: 51 }, (_, index) => change({ path: `a.io/m${index}` }));

    const report = await describeGoDiffs(changes, { fetchFn });

    expect(report?.endsWith("\n\n1 more module was not checked.")).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(50);
  });

  it("counts a module that may be private against the limit", async () => {
    const changes = [
      change({ path: "corp.io/x", public: false }),
      ...Array.from({ length: 50 }, (_, index) => change({ path: `a.io/m${index}` })),
    ];

    const report = await describeGoDiffs(changes, { fetchFn: fakeProxy([]) });

    expect(report?.match(/^### /gm)).toHaveLength(49);
    expect(report).toContain("Not checked, possibly private: `corp.io/x`.");
    expect(report).not.toContain("a.io/m49");
    expect(report?.endsWith("\n\n1 more module was not checked.")).toBe(true);
  });

  it("lists 49 modules that may be private within the first fifty and counts the public one past them", async () => {
    const fetchFn = fakeProxy([]);
    const changes = [
      ...Array.from({ length: 49 }, (_, index) =>
        change({ path: `corp.io/p${index}`, public: false })
      ),
      change({ path: "a.io/first" }),
      change({ path: "a.io/second" }),
    ];

    const report = await describeGoDiffs(changes, { fetchFn });

    expect(report?.match(/^### /gm)).toEqual(["### "]);
    expect(report).toContain("### `a.io/first` v1.0.0, new");
    expect(report).toContain("`corp.io/p9` and 39 more.");
    expect(report?.endsWith("\n\n1 more module was not checked.")).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("keeps a crafted path off the proxy and on one line", async () => {
    const fetchFn = fakeProxy([]);

    const report = await describeGoDiffs(
      [change({ path: "../x`\n- No new use.", previous: "v1.0.0", version: "v1.1.0" })],
      { fetchFn }
    );

    expect(report).toContain(
      "### `../x' - No new use.` v1.0.0 → v1.1.0\n\nNot checked: `The module path is not valid on the Go module proxy.`"
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    ["an invalid new version", { previous: "v1.0.0", version: "v1.1" }],
    ["an invalid previous version", { previous: "1.0", version: "v1.1.0" }],
    ["an invalid version of a module new to the build", { version: "latest" }],
  ])("makes no request for a module with %s", async (_case, versions) => {
    const fetchFn = fakeProxy([]);

    const report = await describeGoDiffs([change({ path: "a.io/pkg", ...versions })], { fetchFn });

    expect(report).toContain("Not checked: `The version is not a valid Go module version.`");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("renders a version that holds markdown inside a code span", async () => {
    const fetchFn = fakeProxy([]);
    const crafted = "v1.0.0 [x](https://evil.example)";

    const report = await describeGoDiffs(
      [
        change({ path: "a.io/pkg", previous: "v1.0.0", version: crafted }),
        change({ path: "a.io/old", previous: crafted, version: "v1.0.0" }),
        change({ path: "a.io/fresh", version: crafted }),
      ],
      { fetchFn }
    );

    expect(report).toContain(
      "### `a.io/pkg` v1.0.0 → `v1.0.0 [x](https://evil.example)`\n\nNot checked: `The version is not a valid Go module version.`"
    );
    expect(report).toContain(
      "### `a.io/old` `v1.0.0 [x](https://evil.example)` → v1.0.0\n\nNot checked:"
    );
    expect(report).toContain(
      "### `a.io/fresh` `v1.0.0 [x](https://evil.example)`, new\n\nNot checked:"
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("keeps a crafted file name on one line", async () => {
    const after = release("example.com/m", "v1.0.0", { "x`\t.go": importing("net") });
    const fetchFn = fakeProxy([after]);

    const report = await describeGoDiffs([added(after)], { fetchFn });

    expect(report).toContain("- Uses `net` (network) in 1 file: `x' .go`.");
  });

  it("renders a reason that holds markdown, HTML, an entity and an override in one code span", async () => {
    const fetchFn = jest.fn(async (_url: string, _init: FetchInit) => {
      throw new Error(CRAFTED_REASON);
    });

    const report = await describeGoDiffs([change()], { fetchFn });

    expect(report).toContain(`### \`example.com/m\` v1.0.0, new\n\n${CRAFTED_LINE}`);
    expect(report?.split("\n")).toContain(CRAFTED_LINE);
  });

  it("cuts a reason of 1,000 characters to 300 and ends it with an ellipsis", async () => {
    const fetchFn = jest.fn(async (_url: string, _init: FetchInit) => {
      throw new Error("x".repeat(1000));
    });

    const report = await describeGoDiffs([change()], { fetchFn });

    expect(report).toContain(`\n\nNot checked: \`${"x".repeat(300)}…\``);
  });

  it("keeps a crafted entry name in a zip error on one line", async () => {
    const after = release("example.com/m", "v1.0.0", { "x`\n- No new use.": "data" });
    const fetchFn = fakeProxy([after]);

    const report = await describeGoDiffs([change()], { fetchFn });

    expect(report).toContain(
      "### `example.com/m` v1.0.0, new\n\nNot checked: `example.com/m@v1.0.0/x' - No new use. has a newline in its name.`"
    );
    expect(report).not.toMatch(/^- No new use/m);
  });

  it("stops reading a module when the time limit runs out during its downloads", async () => {
    const [before, after] = quietUpgrade("a.io/x");
    const slow = slowProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], slow);

    expect(report).toContain(`### \`a.io/x\` v1.0.0 → v1.1.0\n\n${TIME_LIMIT_LINE}`);
  });

  it("stops downloading once the time limit has run out", async () => {
    const aBefore = release("a.io/x", "v1.0.0", { "a.go": PLAIN });
    const aAfter = release("a.io/x", "v1.1.0", { "a.go": PLAIN });
    const [bBefore, bAfter] = quietUpgrade("b.io/y");
    const slow = slowProxy([aBefore, aAfter, bBefore, bAfter]);

    const report = await describeGoDiffs([bump(aBefore, aAfter), bump(bBefore, bAfter)], slow);

    expect(report).toContain(`### \`b.io/y\` v1.0.0 → v1.1.0\n\n${TIME_LIMIT_LINE}`);
    expect(slow.fetchFn).toHaveBeenCalledTimes(2);
  });

  it("stops at the time limit shared with the Python and npm diffs", async () => {
    let time = 0;
    const now = () => time;
    const offline = jest.fn(async (_url: string, _init: FetchInit) => ({
      ok: false,
      status: 404,
      json: async () => ({}),
      arrayBuffer: async () => new ArrayBuffer(0),
    }));
    await describePackageDiffs(
      [
        {
          name: "a",
          ecosystem: "pip",
          dependencyType: "direct:production",
          previous: "1",
          version: "2",
        },
      ],
      { fetchFn: offline, now }
    );
    await describeNpmDiffs(
      [{ name: "b", previous: "1.0.0", version: "1.1.0", fromPublicRegistry: true }],
      { fetchFn: offline, now }
    );
    time = 301_000;
    const [before, after] = quietUpgrade("a.io/x");
    const fetchFn = fakeProxy([before, after]);

    const report = await describeGoDiffs([bump(before, after)], { fetchFn, now });

    expect(report).toContain(`### \`a.io/x\` v1.0.0 → v1.1.0\n\n${TIME_LIMIT_LINE}`);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
