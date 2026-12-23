import { diffNpm, hasFacts, NpmDiff, snapshotNpm } from "../../../src/gate/package-diff/npm-diff";
import { NpmManifest } from "../../../src/gate/package-diff/npm-registry";
import { buildTarball } from "../../fixtures/tarball";

const OVER_FILE_LIMIT = 2 * 1024 * 1024 + 1;

const manifest = (over: Partial<NpmManifest> = {}): NpmManifest => ({
  name: "pkg",
  version: "1.0.0",
  dist: { tarball: "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz" },
  ...over,
});

const snapshot = (files: Record<string, string> = {}, over: Partial<NpmManifest> = {}) =>
  snapshotNpm(
    manifest(over),
    buildTarball(
      Object.entries(files).map(([path, content]) => ({ path: `package/${path}`, content }))
    )
  );

const diff = (before: Parameters<typeof snapshot>, after: Parameters<typeof snapshot>): NpmDiff =>
  diffNpm(snapshot(...before), snapshot(...after));

const attested = {
  dist: { tarball: "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz", attestations: {} },
};

describe("snapshotNpm", () => {
  it("records the manifest facts and the facts of each script", () => {
    const result = snapshot(
      {
        "index.js": "require('child_process'); fetch('https://api.evil.io/x');",
        "lib/obf.js": "var _0x3f2a = 1;",
        "lib/broken.js": "let = = ;",
        "build/addon.node": "ELF",
        "README.md": "# pkg",
      },
      {
        scripts: { postinstall: "node install.js", test: "jest" },
        dependencies: { a: "^1.0.0" },
        optionalDependencies: { b: "^1.0.0" },
        _npmUser: { name: "GitHub Actions" },
        dist: {
          tarball: "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz",
          attestations: {},
          unpackedSize: 4096,
        },
      }
    );

    expect(Object.fromEntries(result.installScripts)).toEqual({ postinstall: "node install.js" });
    expect(result.provenance).toBe(true);
    expect(result.publisher).toBe("GitHub Actions");
    expect([...result.dependencies].sort()).toEqual(["a", "b"]);
    expect(Object.fromEntries([...result.uses].map(([use, files]) => [use, [...files]]))).toEqual({
      child_process: ["index.js"],
    });
    expect([...result.hosts]).toEqual(["api.evil.io"]);
    expect([...result.obfuscated]).toEqual(["lib/obf.js"]);
    expect([...result.native]).toEqual(["build/addon.node"]);
    expect([...result.unparsed]).toEqual(["lib/broken.js"]);
    expect(result.scriptFiles).toBe(3);
    expect(result.unpackedSize).toBe(4096);
  });

  it("names a script too large to read", () => {
    const result = snapshot({ "big.js": "#".repeat(OVER_FILE_LIMIT), "small.js": "a;" });

    expect([...result.skipped]).toEqual(["big.js"]);
    expect(result.scriptFiles).toBe(2);
  });

  it("stops before a later file when the caller throws", () => {
    const archive = buildTarball([
      { path: "package/a.js", content: "x = 1;" },
      { path: "package/b.js", content: "y = 2;" },
    ]);
    const beforeEachFile = jest
      .fn()
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error("out of time");
      });

    expect(() => snapshotNpm(manifest(), archive, beforeEachFile)).toThrow("out of time");
  });
});

describe("diffNpm install scripts", () => {
  it.each(["preinstall", "install", "postinstall"])(
    "reports a %s script that the new version adds",
    (name) => {
      const result = diff([{}], [{}, { scripts: { [name]: "node install.js" } }]);

      expect(result.installScripts).toEqual([{ name, command: "node install.js", changed: false }]);
    }
  );

  it("reports an install script whose command changed", () => {
    const result = diff(
      [{}, { scripts: { preinstall: "node a.js" } }],
      [{}, { scripts: { preinstall: "node b.js" } }]
    );

    expect(result.installScripts).toEqual([
      { name: "preinstall", command: "node b.js", changed: true },
    ]);
  });

  it("ignores an install script that stays the same", () => {
    const scripts = { install: "node-gyp rebuild" };

    expect(diff([{}, { scripts }], [{}, { scripts }]).installScripts).toEqual([]);
  });

  it("ignores scripts that npm doesn't run on install", () => {
    const result = diff([{}], [{}, { scripts: { prepare: "tsc", test: "jest" } }]);

    expect(result.installScripts).toEqual([]);
  });
});

describe("diffNpm provenance and publisher", () => {
  it("reports lost provenance", () => {
    expect(diff([{}, attested], [{}]).provenanceLost).toBe(true);
  });

  it.each([
    ["kept", attested, attested],
    ["gained", {}, attested],
    ["absent from both", {}, {}],
  ])("does not report provenance that is %s", (_case, before, after) => {
    expect(diff([{}, before], [{}, after]).provenanceLost).toBe(false);
  });

  it("reports a move away from trusted publishing", () => {
    const result = diff(
      [{}, { _npmUser: { name: "GitHub Actions" } }],
      [{}, { _npmUser: { name: "someone" } }]
    );

    expect(result.leftTrustedPublishing).toBe(true);
  });

  it("names the user that published after trusted publishing", () => {
    const result = diff(
      [{}, { _npmUser: { name: "GitHub Actions" } }],
      [{}, { _npmUser: { name: "someone" } }]
    );

    expect(result.newPublisher).toBe("someone");
  });

  it("names no user when trusted publishing stays", () => {
    const trusted = { _npmUser: { name: "GitHub Actions" } };

    expect(diff([{}, trusted], [{}, trusted]).newPublisher).toBeUndefined();
  });

  it.each([
    ["a move to GitHub Actions", "someone", "GitHub Actions"],
    ["trusted publishing that stays", "GitHub Actions", "GitHub Actions"],
    ["a move between people", "someone", "someone-else"],
  ])("does not report %s", (_case, before, after) => {
    const result = diff([{}, { _npmUser: { name: before } }], [{}, { _npmUser: { name: after } }]);

    expect(result.leftTrustedPublishing).toBe(false);
  });

  it("does not report a publisher that the new manifest leaves out", () => {
    const result = diff([{}, { _npmUser: { name: "GitHub Actions" } }], [{}]);

    expect(result.leftTrustedPublishing).toBe(false);
  });
});

describe("diffNpm dependencies", () => {
  it("reports new dependencies and optional dependencies by name", () => {
    const result = diff(
      [{}, { dependencies: { kept: "^1.0.0" } }],
      [
        {},
        {
          dependencies: { kept: "^2.0.0", added: "^1.0.0" },
          optionalDependencies: { optional: "^1.0.0" },
        },
      ]
    );

    expect(result.newDependencies).toEqual(["added", "optional"]);
  });

  it("does not report a dependency that moves between the two lists", () => {
    const result = diff(
      [{}, { dependencies: { moved: "^1.0.0" } }],
      [{}, { optionalDependencies: { moved: "^1.0.0" } }]
    );

    expect(result.newDependencies).toEqual([]);
  });
});

describe("diffNpm capability uses", () => {
  it("reports a capability use new to the package", () => {
    const result = diff([{ "a.js": "x = 1;" }], [{ "a.js": "x = 1;", "b.js": "require('net');" }]);

    expect(result.newUses).toEqual([
      { use: "net", capability: "network", files: ["b.js"], newToPackage: true },
    ]);
  });

  it("reports a use that spreads to another file as not new to the package", () => {
    const result = diff(
      [{ "a.js": "require('net');" }],
      [{ "a.js": "require('net');", "b.js": "require('node:net');" }]
    );

    expect(result.newUses).toEqual([
      { use: "net", capability: "network", files: ["b.js"], newToPackage: false },
    ]);
  });

  it("lists a use new to the package before one that only spreads", () => {
    const result = diff(
      [{ "a.js": "require('net');" }],
      [{ "a.js": "require('net');", "b.js": "require('net'); require('vm');" }]
    );

    expect(result.newUses.map((use) => [use.use, use.newToPackage])).toEqual([
      ["vm", true],
      ["net", false],
    ]);
  });

  it("does not call a use new to the package when the old version had a file too large to read", () => {
    const result = diff(
      [{ "big.js": "#".repeat(OVER_FILE_LIMIT) }],
      [{ "big.js": "#".repeat(OVER_FILE_LIMIT), "b.js": "require('net');" }]
    );

    expect(result.newUses.map((use) => use.newToPackage)).toEqual([false]);
  });

  it("leaves out the uses of a file the old version was too large to read and names it", () => {
    const result = diff([{ "a.js": "#".repeat(OVER_FILE_LIMIT) }], [{ "a.js": "require('net');" }]);

    expect(result.newUses).toEqual([]);
    expect(result.notRead).toEqual(["a.js"]);
  });

  it("names the files whose uses were not checked", () => {
    const result = diff(
      [{ "old.js": "#".repeat(OVER_FILE_LIMIT) }],
      [{ "old.js": "#".repeat(OVER_FILE_LIMIT), "big.js": "#".repeat(OVER_FILE_LIMIT) }]
    );

    expect(result.notRead).toEqual(["big.js", "old.js"]);
  });

  it("reports nothing for uses that stay in the same files", () => {
    const files = { "a.js": "require('net'); eval(x);" };

    expect(diff([files], [files]).newUses).toEqual([]);
  });
});

describe("diffNpm code facts", () => {
  it("reports new hosts, new obfuscated files and new native files", () => {
    const result = diff(
      [{ "a.js": "fetch('https://old.site.dev');", "old.node": "ELF", "o.js": "var _0xabcd = 1;" }],
      [
        {
          "a.js": "fetch('https://old.site.dev'); fetch('https://new.site.dev');",
          "old.node": "ELF",
          "new.wasm": "wasm",
          "o.js": "var _0xabcd = 1;",
          "x.js": "var _0x1234 = 1;",
        },
      ]
    );

    expect(result.newHosts).toEqual(["new.site.dev"]);
    expect(result.newObfuscated).toEqual(["x.js"]);
    expect(result.newNative).toEqual(["new.wasm"]);
  });

  it("counts the script files and the unpacked size of both versions", () => {
    const dist = (unpackedSize: number) => ({
      dist: { tarball: "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz", unpackedSize },
    });

    const result = diff(
      [{ "a.js": "a;", "b.js": "b;" }, dist(1000)],
      [{ "a.js": "a;", "b.js": "b;", "c.js": "c;" }, dist(2500)]
    );

    expect(result.scriptFiles).toEqual([2, 3]);
    expect(result.unpackedSize).toEqual([1000, 2500]);
  });

  it("names a new file that did not fully parse, not one that failed in both versions", () => {
    const result = diff(
      [{ "same.js": "let = = ;", "other.js": "let = = ;" }],
      [{ "same.js": "let = = ;", "other.js": "let = = ;", "new.js": "let = = ;" }]
    );

    expect(result.unparsed).toEqual(["new.js"]);
  });

  it("names a file that parsed before and does not now", () => {
    const result = diff([{ "a.js": "a;" }], [{ "a.js": "let = = ;" }]);

    expect(result.unparsed).toEqual(["a.js"]);
  });
});

describe("diffNpm for a package new to the lockfile", () => {
  it("reports every fact of the package", () => {
    const after = snapshot(
      {
        "index.js": "require('child_process'); fetch('https://api.evil.io/x');",
        "o.js": "var _0x3f2a = 1;",
        "addon.node": "ELF",
      },
      {
        scripts: { postinstall: "node install.js" },
        dependencies: { a: "^1.0.0" },
        _npmUser: { name: "someone" },
      }
    );

    const result = diffNpm(undefined, after);

    expect(result).toEqual({
      isNew: true,
      installScripts: [{ name: "postinstall", command: "node install.js", changed: false }],
      provenanceLost: false,
      leftTrustedPublishing: false,
      newDependencies: ["a"],
      newUses: [
        { use: "child_process", capability: "process", files: ["index.js"], newToPackage: true },
      ],
      newHosts: ["api.evil.io"],
      newObfuscated: ["o.js"],
      newNative: ["addon.node"],
      scriptFiles: [0, 2],
      unpackedSize: [0, 0],
      notRead: [],
      unparsed: [],
    });
  });

  it("is not new when the old version exists", () => {
    expect(diff([{}], [{}]).isNew).toBe(false);
  });
});

describe("hasFacts", () => {
  const quiet: NpmDiff = {
    isNew: false,
    installScripts: [],
    provenanceLost: false,
    leftTrustedPublishing: false,
    newDependencies: [],
    newUses: [],
    newHosts: [],
    newObfuscated: [],
    newNative: [],
    scriptFiles: [3, 4],
    unpackedSize: [10, 20],
    notRead: [],
    unparsed: [],
  };

  it("is false for two identical snapshots", () => {
    const files = { "a.js": "require('net');" };

    expect(hasFacts(diff([files], [files]))).toBe(false);
  });

  it("is false when only the counts change", () => {
    expect(hasFacts(quiet)).toBe(false);
  });

  it.each<[string, Partial<NpmDiff>]>([
    ["an install script", { installScripts: [{ name: "install", command: "x", changed: false }] }],
    ["a package new to the lockfile", { isNew: true }],
    ["lost provenance", { provenanceLost: true }],
    ["a move away from trusted publishing", { leftTrustedPublishing: true }],
    ["a new dependency", { newDependencies: ["a"] }],
    [
      "a new use",
      { newUses: [{ use: "net", capability: "network", files: [], newToPackage: true }] },
    ],
    ["a new host", { newHosts: ["a.dev"] }],
    ["a new obfuscated file", { newObfuscated: ["a.js"] }],
    ["a new native file", { newNative: ["a.node"] }],
    ["a file not read", { notRead: ["a.js"] }],
    ["a file not fully parsed", { unparsed: ["a.js"] }],
  ])("is true for %s", (_name, over) => {
    expect(hasFacts({ ...quiet, ...over })).toBe(true);
  });
});
