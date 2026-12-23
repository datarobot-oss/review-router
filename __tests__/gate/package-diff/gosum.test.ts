import {
  changedModules,
  compareVersions,
  GoModuleChange,
  mergeModuleChanges,
} from "../../../src/gate/package-diff/gosum";

const goSum = (...lines: string[]) => lines.join("\n") + "\n";

const change = (
  over: Partial<GoModuleChange> & Pick<GoModuleChange, "path" | "version">
): GoModuleChange => ({ hash: "h1:HASH=", ...over });

describe("changedModules", () => {
  it("finds a module whose zip line moved to another version", () => {
    const base = goSum("a.io/m v1.0.0 h1:AAA=", "a.io/m v1.0.0/go.mod h1:BBB=");
    const head = goSum("a.io/m v1.1.0 h1:CCC=");

    expect(changedModules(base, head)).toEqual([
      {
        path: "a.io/m",
        previous: "v1.0.0",
        previousHash: "h1:AAA=",
        version: "v1.1.0",
        hash: "h1:CCC=",
      },
    ]);
  });

  it("ignores go.mod lines", () => {
    const base = goSum("a.io/m v1.0.0/go.mod h1:BBB=");
    const head = goSum("a.io/m v1.1.0/go.mod h1:DDD=");

    expect(changedModules(base, head)).toEqual([]);
  });

  it("marks a path with no zip line at base as new", () => {
    const base = goSum("a.io/m v1.0.0 h1:AAA=", "b.io/n v2.0.0/go.mod h1:BBB=");
    const head = goSum("a.io/m v1.0.0 h1:AAA=", "b.io/n v2.0.0 h1:NNN=");

    const [added, ...rest] = changedModules(base, head);

    expect(added).toEqual({ path: "b.io/n", version: "v2.0.0", hash: "h1:NNN=" });
    expect(added.previous).toBeUndefined();
    expect(added.previousHash).toBeUndefined();
    expect(rest).toEqual([]);
  });

  it("diffs against the highest base version when the head keeps the old one", () => {
    const base = goSum("a.io/m v1.0.0 h1:AAA=", "a.io/m v1.2.0 h1:BBB=");
    const head = goSum("a.io/m v1.0.0 h1:AAA=", "a.io/m v1.2.0 h1:BBB=", "a.io/m v1.3.0 h1:CCC=");

    expect(changedModules(base, head)).toEqual([
      {
        path: "a.io/m",
        previous: "v1.2.0",
        previousHash: "h1:BBB=",
        version: "v1.3.0",
        hash: "h1:CCC=",
      },
    ]);
  });

  it("takes the highest base version by semver, not by line order", () => {
    const base = goSum("a.io/m v1.10.0 h1:TEN=", "a.io/m v1.9.0 h1:NINE=");
    const head = goSum("a.io/m v1.11.0 h1:ELEVEN=");

    const [moved] = changedModules(base, head);

    expect(moved.previous).toBe("v1.10.0");
    expect(moved.previousHash).toBe("h1:TEN=");
  });

  it("diffs each new head version against the same highest base version", () => {
    const base = goSum("a.io/m v1.0.0 h1:AAA=");
    const head = goSum("a.io/m v1.0.0 h1:AAA=", "a.io/m v1.1.0 h1:BBB=", "a.io/m v1.2.0 h1:CCC=");

    expect(changedModules(base, head)).toEqual([
      {
        path: "a.io/m",
        previous: "v1.0.0",
        previousHash: "h1:AAA=",
        version: "v1.1.0",
        hash: "h1:BBB=",
      },
      {
        path: "a.io/m",
        previous: "v1.0.0",
        previousHash: "h1:AAA=",
        version: "v1.2.0",
        hash: "h1:CCC=",
      },
    ]);
  });

  it("counts a version present at base and head as unchanged even when the head adds a newer one", () => {
    const base = goSum("a.io/m v1.2.0 h1:AAA=");
    const head = goSum("a.io/m v1.2.0 h1:AAA=", "a.io/m v1.3.0 h1:BBB=");

    expect(changedModules(base, head).map((c) => c.version)).toEqual(["v1.3.0"]);
  });

  it("leaves out a module whose versions are all at base", () => {
    const base = goSum("a.io/m v1.0.0 h1:AAA=", "a.io/m v1.1.0 h1:BBB=");
    const head = goSum("a.io/m v1.0.0 h1:AAA=");

    expect(changedModules(base, head)).toEqual([]);
  });

  it("lists the changes in head order", () => {
    const head = goSum("z.io/z v1.0.0 h1:ZZZ=", "a.io/a v1.0.0 h1:AAA=");

    expect(changedModules(undefined, head).map((c) => c.path)).toEqual(["z.io/z", "a.io/a"]);
  });

  it("reads a missing base as empty", () => {
    const head = goSum("a.io/m v1.0.0 h1:AAA=", "b.io/n v2.0.0 h1:BBB=");

    expect(changedModules(undefined, head)).toEqual([
      { path: "a.io/m", version: "v1.0.0", hash: "h1:AAA=" },
      { path: "b.io/n", version: "v2.0.0", hash: "h1:BBB=" },
    ]);
  });

  it("reads a blank base as empty", () => {
    expect(changedModules("", goSum("a.io/m v1.0.0 h1:AAA="))).toHaveLength(1);
  });

  it("reads a head with no zip lines as no changes", () => {
    expect(changedModules(goSum("a.io/m v1.0.0 h1:AAA="), "")).toEqual([]);
  });

  it("reads a go.sum with CRLF line endings", () => {
    const base = "a.io/m v1.0.0 h1:AAA=\r\na.io/m v1.0.0/go.mod h1:BBB=\r\n";
    const head = "a.io/m v1.1.0 h1:CCC=\r\n";

    expect(changedModules(base, head)).toEqual([
      {
        path: "a.io/m",
        previous: "v1.0.0",
        previousHash: "h1:AAA=",
        version: "v1.1.0",
        hash: "h1:CCC=",
      },
    ]);
  });

  it("skips lines that aren't go.sum lines", () => {
    const head = [
      "",
      "// a comment",
      "# a.io/m v1.0.0 h1:AAA=",
      "a.io/m v1.0.0",
      "a.io/m v1.0.0 sha256:AAA=",
      "a.io/m garbage h1:AAA=",
      "b.io/n v2.0.0 h1:BBB=",
      "",
    ].join("\n");

    expect(changedModules(undefined, head)).toEqual([
      { path: "b.io/n", version: "v2.0.0", hash: "h1:BBB=" },
    ]);
  });

  it("reads a line separated by a tab and repeated spaces as a change", () => {
    const base = goSum("a.io/m v1.0.0 h1:AAA=");
    const head = "a.io/m\tv1.1.0    h1:CCC=\n";

    expect(changedModules(base, head)).toEqual([
      {
        path: "a.io/m",
        previous: "v1.0.0",
        previousHash: "h1:AAA=",
        version: "v1.1.0",
        hash: "h1:CCC=",
      },
    ]);
  });

  it("ignores whitespace around the fields of a line", () => {
    const head = " \t a.io/m v1.1.0 h1:CCC= \t \n";

    expect(changedModules(undefined, head)).toEqual([
      { path: "a.io/m", version: "v1.1.0", hash: "h1:CCC=" },
    ]);
  });

  it.each([
    { name: "a no-break space", separator: "\u00a0" },
    { name: "a next line character", separator: "\u0085" },
    { name: "an em space", separator: "\u2003" },
    { name: "an ideographic space", separator: "\u3000" },
    { name: "a vertical tab", separator: "\v" },
    { name: "a form feed", separator: "\f" },
    { name: "a carriage return", separator: "\r" },
  ])("reads fields separated by $name as the go command does", ({ separator }) => {
    const head = `a.io/m${separator}v1.1.0${separator}h1:CCC=\n`;

    expect(changedModules(undefined, head)).toEqual([
      { path: "a.io/m", version: "v1.1.0", hash: "h1:CCC=" },
    ]);
  });

  it("does not split fields on a byte order mark, which the go command keeps in a field", () => {
    const head = "a.io/m\ufeffv1.1.0 h1:CCC=\n";

    expect(changedModules(undefined, head)).toEqual([]);
  });

  it.each([
    { fields: 1, line: "a.io/m" },
    { fields: 2, line: "a.io/m v1.0.0" },
    { fields: 4, line: "a.io/m v1.0.0 h1:AAA= extra" },
  ])("ignores a line with $fields field(s)", ({ line }) => {
    const head = goSum(line, "b.io/n v2.0.0 h1:BBB=");

    expect(changedModules(undefined, head)).toEqual([
      { path: "b.io/n", version: "v2.0.0", hash: "h1:BBB=" },
    ]);
  });

  it("keeps the first hash of a repeated line", () => {
    const head = goSum("a.io/m v1.0.0 h1:FIRST=", "a.io/m v1.0.0 h1:SECOND=");

    expect(changedModules(undefined, head)).toEqual([
      { path: "a.io/m", version: "v1.0.0", hash: "h1:FIRST=" },
    ]);
  });
});

describe("compareVersions", () => {
  it.each([
    { a: "v1.10.0", b: "v1.9.0", expected: 1 },
    { a: "v1.9.0", b: "v1.10.0", expected: -1 },
    { a: "v2.0.0", b: "v1.99.99", expected: 1 },
    { a: "v1.2.0", b: "v1.1.99", expected: 1 },
    { a: "v1.0.10", b: "v1.0.9", expected: 1 },
    { a: "v1.0.0", b: "v1.0.0-rc.1", expected: 1 },
    { a: "v1.0.0-rc.1", b: "v1.0.0", expected: -1 },
    { a: "v1.0.0-rc.2", b: "v1.0.0-rc.1", expected: 1 },
    { a: "v1.0.0-alpha.10", b: "v1.0.0-alpha.9", expected: 1 },
    { a: "v1.0.0-alpha.beta", b: "v1.0.0-alpha.1", expected: 1 },
    { a: "v1.0.0-alpha.1", b: "v1.0.0-alpha.beta", expected: -1 },
    { a: "v1.0.0-alpha.1", b: "v1.0.0-alpha", expected: 1 },
    { a: "v1.0.0-alpha", b: "v1.0.0-alpha.1", expected: -1 },
    { a: "v1.0.0-beta", b: "v1.0.0-alpha", expected: 1 },
    { a: "v1.0.0-alpha.1", b: "v1.0.0-alpha.1", expected: 0 },
    { a: "v0.1.0", b: "v0.0.0-20240101000000-abcdef123456", expected: 1 },
    {
      a: "v0.0.0-20240201000000-bbbbbbbbbbbb",
      b: "v0.0.0-20240101000000-aaaaaaaaaaaa",
      expected: 1,
    },
    { a: "v2.0.0+incompatible", b: "v2.0.0", expected: 0 },
    { a: "v1.0.0+build.2", b: "v1.0.0+build.1", expected: 0 },
    { a: "v1", b: "v1.0.0", expected: 0 },
    { a: "v1.2", b: "v1.2.0", expected: 0 },
    { a: "v1.12345678901234567891.0", b: "v1.12345678901234567890.0", expected: 1 },
    { a: "v1.0.0", b: "garbage", expected: 1 },
    { a: "garbage", b: "v1.0.0", expected: -1 },
    { a: "garbage", b: "other", expected: 0 },
  ])("$a against $b gives $expected", ({ a, b, expected }) => {
    expect(compareVersions(a, b)).toBe(expected);
  });

  it.each([
    "",
    "garbage",
    "1.0.0",
    "v",
    "v1.",
    "v1.0.0.0",
    "v1.01.0",
    "v1-rc.1",
    "v1.0.0-",
    "v1.0.0-01",
    "v1.0.0-alpha..1",
    "v1.0.0-rc_1",
    "v1.0.0+",
    "v1.0.0+a..b",
    "v1.0.0 ",
  ])("treats %j as invalid, below every valid version", (version) => {
    expect(compareVersions(version, "v0.0.0")).toBe(-1);
  });
});

describe("mergeModuleChanges", () => {
  it("merges the changes of two go.sum files and drops duplicates", () => {
    const first = changedModules(goSum("a.io/m v1.0.0 h1:AAA="), goSum("a.io/m v1.1.0 h1:BBB="));
    const second = changedModules(
      goSum("a.io/m v1.0.0 h1:AAA="),
      goSum("a.io/m v1.1.0 h1:BBB=", "b.io/n v2.0.0 h1:NNN=")
    );

    expect(mergeModuleChanges([first, second])).toEqual([
      {
        path: "a.io/m",
        previous: "v1.0.0",
        previousHash: "h1:AAA=",
        version: "v1.1.0",
        hash: "h1:BBB=",
      },
      { path: "b.io/n", version: "v2.0.0", hash: "h1:NNN=" },
    ]);
  });

  describe("for one module and version", () => {
    const fresh = change({ path: "a.io/m", version: "v2.0.0" });
    const fromV1 = change({
      path: "a.io/m",
      previous: "v1.0.0",
      previousHash: "h1:V1=",
      version: "v2.0.0",
    });
    const fromV15 = change({
      path: "a.io/m",
      previous: "v1.5.0",
      previousHash: "h1:V15=",
      version: "v2.0.0",
    });

    it.each([
      ["new in the first go.sum and upgraded in the second", [[fresh], [fromV1]]],
      ["upgraded in the first go.sum and new in the second", [[fromV1], [fresh]]],
    ])("merges a module that is %s into one change with the previous version", (_label, lists) => {
      expect(mergeModuleChanges(lists)).toEqual([fromV1]);
    });

    it.each([
      ["the higher previous version first", [[fromV15], [fromV1]]],
      ["the higher previous version last", [[fromV1], [fromV15]]],
    ])("merges two previous versions into the higher one, with %s", (_label, lists) => {
      expect(mergeModuleChanges(lists)).toEqual([fromV15]);
    });
  });

  it.each([
    [
      "the new version",
      [
        [change({ path: "a.io/m", version: "v1.1.0", hash: "h1:X=" })],
        [change({ path: "a.io/m", version: "v1.1.0", hash: "h1:Y=" })],
      ],
    ],
    [
      "the previous version",
      [
        [change({ path: "a.io/m", previous: "v1.0.0", previousHash: "h1:X=", version: "v1.1.0" })],
        [change({ path: "a.io/m", previous: "v1.0.0", previousHash: "h1:Y=", version: "v1.1.0" })],
      ],
    ],
  ])("marks a hash conflict when two go.sum files disagree on %s", (_label, lists) => {
    expect(mergeModuleChanges(lists).map((merged) => merged.hashConflict)).toEqual([true]);
  });

  it("marks both changes when one's new version is the other's previous with another hash", () => {
    const merged = mergeModuleChanges([
      [change({ path: "a.io/m", version: "v1.1.0", hash: "h1:X=" })],
      [change({ path: "a.io/m", previous: "v1.1.0", previousHash: "h1:Y=", version: "v1.2.0" })],
    ]);

    expect(merged.map((merge) => [merge.version, merge.hashConflict])).toEqual([
      ["v1.1.0", true],
      ["v1.2.0", true],
    ]);
  });

  it("leaves a module unmarked when another module has a hash conflict", () => {
    const merged = mergeModuleChanges([
      [
        change({ path: "a.io/m", version: "v1.1.0" }),
        change({ path: "b.io/n", version: "v1.0.0" }),
      ],
      [change({ path: "b.io/n", version: "v1.0.0", hash: "h1:OTHER=" })],
    ]);

    expect(merged.map((merge) => [merge.path, merge.hashConflict])).toEqual([
      ["a.io/m", undefined],
      ["b.io/n", true],
    ]);
  });

  it("keeps a module at the position where it first appears", () => {
    const merged = mergeModuleChanges([
      [
        change({ path: "a.io/m", version: "v2.0.0" }),
        change({ path: "b.io/n", version: "v1.0.0" }),
      ],
      [change({ path: "a.io/m", previous: "v1.0.0", version: "v2.0.0" })],
    ]);

    expect(merged.map((merge) => [merge.path, merge.previous])).toEqual([
      ["a.io/m", "v1.0.0"],
      ["b.io/n", undefined],
    ]);
  });

  it("keeps changes that differ in the version", () => {
    const merged = mergeModuleChanges([
      [change({ path: "a.io/m", previous: "v1.0.0", version: "v2.0.0" })],
      [change({ path: "a.io/m", previous: "v1.0.0", version: "v2.1.0" })],
    ]);

    expect(merged.map((merge) => merge.version)).toEqual(["v2.0.0", "v2.1.0"]);
  });

  it("keeps changes that differ in the path", () => {
    const merged = mergeModuleChanges([
      [change({ path: "a.io/m", version: "v1.0.0" })],
      [change({ path: "a.io/n", version: "v1.0.0" })],
    ]);

    expect(merged).toHaveLength(2);
  });

  it("gives an empty list for no lists", () => {
    expect(mergeModuleChanges([])).toEqual([]);
  });
});
