import { createHash } from "crypto";
import { resetPackageDiffClock } from "../../../src/gate/package-diff/format";
import { LockChange } from "../../../src/gate/package-diff/lockfile";
import { NpmManifest } from "../../../src/gate/package-diff/npm-registry";
import { describeNpmDiffs } from "../../../src/gate/package-diff/npm-report";
import { describePackageDiffs } from "../../../src/gate/package-diff/report";
import { buildTarball } from "../../fixtures/tarball";

beforeEach(() => resetPackageDiffClock());

type FetchInit = { signal: AbortSignal; redirect: "error" };

interface Release {
  files?: Record<string, string>;
  manifest?: Omit<Partial<NpmManifest>, "dist"> & { dist?: Partial<NpmManifest["dist"]> };
}

const CRAFTED_REASON = "see [x](https://evil.example) <img src=x> &#64;user \u202e done";
const CRAFTED_LINE = "Not checked: `see [x](https://evil.example) <img src=x> &#64;user   done`";

const INTRO =
  "Report only: the diff does not change the decision. The gate compares the tarballs published on the npm registry and runs no package code.";

const bump = (name: string, previous: string, version: string): LockChange => ({
  name,
  previous,
  version,
  fromPublicRegistry: true,
});

const added = (name: string, version: string): LockChange => ({
  name,
  version,
  fromPublicRegistry: true,
});

/** A fake npm registry that serves manifests and tarballs per `name@version`, else a 404. */
function fakeRegistry(releases: Record<string, Release>) {
  const documents = new Map<string, unknown>();
  const tarballs = new Map<string, Buffer>();
  for (const [release, { files = {}, manifest = {} }] of Object.entries(releases)) {
    const at = release.lastIndexOf("@");
    const [name, version] = [release.slice(0, at), release.slice(at + 1)];
    const bytes = buildTarball(
      Object.entries(files).map(([path, content]) => ({ path: `package/${path}`, content }))
    );
    const tarball = `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`;
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    tarballs.set(tarball, bytes);
    documents.set(`https://registry.npmjs.org/${name.replaceAll("/", "%2F")}/${version}`, {
      name,
      version,
      ...manifest,
      dist: { tarball, integrity, ...manifest.dist },
    });
  }
  return jest.fn(async (url: string, _init: FetchInit) => {
    const document = documents.get(url);
    const bytes = tarballs.get(url);
    const found = document !== undefined || bytes !== undefined;
    return {
      ok: found,
      status: found ? 200 : 404,
      json: async () => document,
      arrayBuffer: async () => new Uint8Array(bytes ?? []).buffer,
    };
  });
}

/** The fake registry, each of whose responses arrives after the time limit. */
function slowRegistry(releases: Record<string, Release>) {
  const registry = fakeRegistry(releases);
  let time = 0;
  const fetchFn = jest.fn(async (url: string, init: FetchInit) => {
    time = 301_000;
    return registry(url, init);
  });
  return { fetchFn, now: () => time };
}

const quiet: Release = { files: { "index.js": "module.exports = 1;" } };

describe("describeNpmDiffs", () => {
  it("returns nothing for an empty list", async () => {
    const fetchFn = fakeRegistry({});

    expect(await describeNpmDiffs([], { fetchFn })).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("reports the facts of a bump", async () => {
    const fetchFn = fakeRegistry({
      "pkg@1.0.0": {
        files: { "index.js": "a;", "lib/a.js": "b;", "b.js": "c;" },
        manifest: {
          _npmUser: { name: "GitHub Actions" },
          dist: { attestations: {}, unpackedSize: 12 * 1024 },
        },
      },
      "pkg@1.1.0": {
        files: {
          "index.js": "a;",
          "lib/a.js": "b;",
          "lib/run.js": "require('child_process'); fetch('https://api.evil.io/x');",
          "dist/x.js": "var _0x3f2a = 1;",
          "build/addon.node": "ELF",
        },
        manifest: {
          scripts: { postinstall: "node install.js" },
          dependencies: { a: "^1.0.0", b: "^1.0.0" },
          _npmUser: { name: "someone" },
          dist: { unpackedSize: 14 * 1024 },
        },
      },
    });

    const report = await describeNpmDiffs([bump("pkg", "1.0.0", "1.1.0")], { fetchFn });

    expect(report).toBe(
      [
        "## npm package diff",
        "",
        INTRO,
        "",
        "### `pkg` 1.0.0 → 1.1.0",
        "",
        "- New install script `postinstall`: `node install.js`. npm runs it on install unless the repository blocks install scripts.",
        "- Published without provenance, while the previous version had it.",
        "- Published by `someone`, while the previous version came from GitHub Actions trusted publishing.",
        "- New dependencies: `a`, `b`.",
        "- New `child_process` (process), new to the package, in 1 file: `lib/run.js`.",
        "- New network hosts in the code: `api.evil.io`.",
        "- Obfuscated code in 1 new file: `dist/x.js`.",
        "- New native code: `build/addon.node`.",
        "- JavaScript files: 3 before, 4 after. Unpacked size: 12 KiB before, 14 KiB after.",
      ].join("\n")
    );
    expect(fetchFn.mock.calls.map(([, init]) => init.redirect)).toEqual([
      "error",
      "error",
      "error",
      "error",
    ]);
  });

  it("heads a package new to the lockfile with its version and says it is new", async () => {
    const fetchFn = fakeRegistry({
      "fresh@2.0.0": {
        files: { "index.js": "require('net');" },
        manifest: { dist: { unpackedSize: 3 * 1024 * 1024 } },
      },
    });

    const report = await describeNpmDiffs([added("fresh", "2.0.0")], { fetchFn });

    expect(report).toContain(
      [
        "### `fresh` 2.0.0, new",
        "",
        "- Uses `net` (network) in 1 file: `index.js`.",
        "- JavaScript files: 1. Unpacked size: 3.0 MiB.",
      ].join("\n")
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("lists every fact of a package new to the lockfile without the word new", async () => {
    const fetchFn = fakeRegistry({
      "fresh@2.0.0": {
        files: {
          "index.js": "require('child_process'); fetch('https://api.evil.io/x');",
          "o.js": "var _0x3f2a = 1;",
          "addon.node": "ELF",
        },
        manifest: {
          scripts: { postinstall: "node install.js" },
          dependencies: { a: "^1.0.0" },
        },
      },
    });

    const report = await describeNpmDiffs([added("fresh", "2.0.0")], { fetchFn });

    expect(report).toContain(
      [
        "### `fresh` 2.0.0, new",
        "",
        "- Install script `postinstall`: `node install.js`. npm runs it on install unless the repository blocks install scripts.",
        "- Dependencies: `a`.",
        "- Uses `child_process` (process) in 1 file: `index.js`.",
        "- Network hosts in the code: `api.evil.io`.",
        "- Obfuscated code in 1 file: `o.js`.",
        "- Native code: `addon.node`.",
        "- JavaScript files: 2.",
      ].join("\n")
    );
  });

  it("gives a package new to the lockfile its own heading when it has nothing to report", async () => {
    const fetchFn = fakeRegistry({
      "fresh@2.0.0": quiet,
      "a@1.0.0": quiet,
      "a@1.1.0": quiet,
    });

    const report = await describeNpmDiffs([added("fresh", "2.0.0"), bump("a", "1.0.0", "1.1.0")], {
      fetchFn,
    });

    expect(report).toContain("### `fresh` 2.0.0, new\n\n- JavaScript files: 1.");
    expect(report?.endsWith("\n\n1 more package changed with nothing to report: `a`.")).toBe(true);
  });

  it("tells a changed install script from a new one", async () => {
    const fetchFn = fakeRegistry({
      "pkg@1.0.0": { ...quiet, manifest: { scripts: { preinstall: "node a.js" } } },
      "pkg@1.1.0": {
        ...quiet,
        manifest: { scripts: { preinstall: "node b.js", postinstall: "node c.js" } },
      },
    });

    const report = await describeNpmDiffs([bump("pkg", "1.0.0", "1.1.0")], { fetchFn });

    expect(report).toContain(
      "- Changed install script `preinstall`: `node b.js`. npm runs it on install unless the repository blocks install scripts.\n- New install script `postinstall`: `node c.js`. npm runs it"
    );
  });

  it("leaves out the unpacked size when the registry lists none", async () => {
    const fetchFn = fakeRegistry({
      "pkg@1.0.0": { files: { "index.js": "a;" } },
      "pkg@1.1.0": { files: { "index.js": "require('net');" } },
    });

    const report = await describeNpmDiffs([bump("pkg", "1.0.0", "1.1.0")], { fetchFn });

    expect(report?.endsWith("- JavaScript files: 1 before, 1 after.")).toBe(true);
    expect(report).not.toContain("Unpacked size");
  });

  it("collapses packages with nothing to report into one last line", async () => {
    const fetchFn = fakeRegistry({
      "loud@1.0.0": quiet,
      "loud@1.1.0": { files: { "index.js": "eval(x);" } },
      "a@1.0.0": quiet,
      "a@1.1.0": quiet,
      "b@1.0.0": quiet,
      "b@1.1.0": quiet,
    });

    const report = await describeNpmDiffs(
      [bump("loud", "1.0.0", "1.1.0"), bump("a", "1.0.0", "1.1.0"), bump("b", "1.0.0", "1.1.0")],
      { fetchFn }
    );

    expect(report?.match(/^### /gm)).toHaveLength(1);
    expect(report?.endsWith("\n\n2 more packages changed with nothing to report: `a`, `b`.")).toBe(
      true
    );
  });

  it("says one package changed with nothing to report when it has no section before it", async () => {
    const fetchFn = fakeRegistry({ "a@1.0.0": quiet, "a@1.1.0": quiet });

    const report = await describeNpmDiffs([bump("a", "1.0.0", "1.1.0")], { fetchFn });

    expect(report).toBe(
      ["## npm package diff", "", INTRO, "", "1 package changed with nothing to report: `a`."].join(
        "\n"
      )
    );
  });

  it("names at most ten packages with nothing to report", async () => {
    const names = Array.from({ length: 12 }, (_, index) => `p${index}`);
    const fetchFn = fakeRegistry(
      Object.fromEntries(
        names.flatMap((name) => [
          [`${name}@1.0.0`, quiet],
          [`${name}@1.1.0`, quiet],
        ])
      )
    );

    const report = await describeNpmDiffs(
      names.map((name) => bump(name, "1.0.0", "1.1.0")),
      { fetchFn }
    );

    expect(report).toContain(
      "12 packages changed with nothing to report: `p0`, `p1`, `p2`, `p3`, `p4`, `p5`, `p6`, `p7`, `p8`, `p9` and 2 more."
    );
  });

  it("compares only the head version of a package that moved from another registry", async () => {
    const fetchFn = fakeRegistry({
      "@corp/x@1.1.0": {
        files: { "index.js": "module.exports = 1;" },
        manifest: { scripts: { postinstall: "node install.js" } },
      },
    });
    const change: LockChange = {
      name: "@corp/x",
      previous: "1.0.0",
      version: "1.1.0",
      fromPublicRegistry: true,
      previousElsewhere: true,
    };

    const report = await describeNpmDiffs([change], { fetchFn });

    expect(report).toContain(
      [
        "### `@corp/x` 1.0.0 → 1.1.0",
        "",
        "- Moved to the public npm registry from another registry, so the previous version is not compared.",
        "- Install script `postinstall`: `node install.js`. npm runs it on install unless the repository blocks install scripts.",
        "- JavaScript files: 1.",
      ].join("\n")
    );
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
      "https://registry.npmjs.org/@corp%2Fx/1.1.0",
      "https://registry.npmjs.org/@corp/x/-/x-1.1.0.tgz",
    ]);
  });

  it("reports the move from another registry of a package whose head version it could not check", async () => {
    const fetchFn = fakeRegistry({});
    const change: LockChange = {
      name: "@corp/x",
      previous: "1.0.0",
      version: "1.1.0",
      fromPublicRegistry: true,
      previousElsewhere: true,
    };

    const report = await describeNpmDiffs([change], { fetchFn });

    expect(report).toContain(
      [
        "### `@corp/x` 1.0.0 → 1.1.0",
        "",
        "- Moved to the public npm registry from another registry, so the previous version is not compared.",
        "Not checked: `The npm registry has no version @corp/x 1.1.0 (HTTP 404).`",
      ].join("\n")
    );
  });

  it("names a package from another registry without sending it to the public one", async () => {
    const fetchFn = fakeRegistry({});
    const changes: LockChange[] = [
      { name: "@corp/x", version: "1.0.0", fromPublicRegistry: false },
      { name: "@corp/y", previous: "1.0.0", version: "1.1.0", fromPublicRegistry: false },
    ];

    const report = await describeNpmDiffs(changes, { fetchFn });

    expect(report).toContain(
      "Not checked, not from the public npm registry: `@corp/x`, `@corp/y`."
    );
    expect(report).not.toContain("###");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("reports a package it could not check and goes on with the next", async () => {
    const fetchFn = fakeRegistry({
      "good@1.0.0": quiet,
      "good@1.1.0": { files: { "index.js": "eval(x);" } },
    });

    const report = await describeNpmDiffs(
      [bump("private-pkg", "1.0.0", "1.1.0"), bump("good", "1.0.0", "1.1.0")],
      { fetchFn }
    );

    expect(report).toContain(
      "### `private-pkg` 1.0.0 → 1.1.0\n\nNot checked: `The npm registry has no version private-pkg 1.0.0 (HTTP 404).`"
    );
    expect(report).toContain("### `good` 1.0.0 → 1.1.0\n\n- New `eval` (dynamic code)");
  });

  it("reports a tarball that fails its integrity check as not checked", async () => {
    const fetchFn = fakeRegistry({
      "pkg@1.0.0": quiet,
      "pkg@1.1.0": { ...quiet, manifest: { dist: { integrity: `sha512-${"A".repeat(86)}==` } } },
    });

    const report = await describeNpmDiffs([bump("pkg", "1.0.0", "1.1.0")], { fetchFn });

    expect(report).toContain(
      "Not checked: `pkg 1.1.0 does not match the integrity hash the npm registry lists.`"
    );
  });

  it("keeps a crafted name off the registry and on one line", async () => {
    const fetchFn = fakeRegistry({});

    const report = await describeNpmDiffs([bump("../x`\n- No new use.", "1.0.0", "1.1.0")], {
      fetchFn,
    });

    expect(report).toContain(
      "### `../x' - No new use.` 1.0.0 → 1.1.0\n\nNot checked: `The package name is not valid on the npm registry.`"
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("renders a reason that holds markdown, HTML, an entity and an override in one code span", async () => {
    const fetchFn = jest.fn(async (_url: string, _init: FetchInit) => {
      throw new Error(CRAFTED_REASON);
    });

    const report = await describeNpmDiffs([added("pkg", "1.0.0")], { fetchFn });

    expect(report).toContain(`### \`pkg\` 1.0.0, new\n\n${CRAFTED_LINE}`);
    expect(report?.split("\n")).toContain(CRAFTED_LINE);
  });

  it("keeps a crafted version on one line of the heading and the reason", async () => {
    const fetchFn = fakeRegistry({ "pkg@1.0.0": quiet });

    const report = await describeNpmDiffs(
      [bump("pkg", "1.0.0", "1.1`\n- Fine."), added("fresh", "2`\n- Fine.")],
      { fetchFn }
    );

    expect(report).toContain(
      "### `pkg` 1.0.0 → `1.1' - Fine.`\n\nNot checked: `The version is not a valid npm version.`"
    );
    expect(report).toContain("### `fresh` `2' - Fine.`, new\n\nNot checked:");
  });

  it("renders a version that holds markdown inside a code span", async () => {
    const fetchFn = fakeRegistry({ "pkg@1.0.0": quiet });
    const crafted = "1.0.0 [x](https://evil.example)";

    const report = await describeNpmDiffs(
      [bump("pkg", "1.0.0", crafted), bump("old", crafted, "1.0.0"), added("fresh", crafted)],
      { fetchFn }
    );

    expect(report).toContain(
      "### `pkg` 1.0.0 → `1.0.0 [x](https://evil.example)`\n\nNot checked: `The version is not a valid npm version.`"
    );
    expect(report).toContain(
      "### `old` `1.0.0 [x](https://evil.example)` → 1.0.0\n\nNot checked: `The version is not a valid npm version.`"
    );
    expect(report).toContain(
      "### `fresh` `1.0.0 [x](https://evil.example)`, new\n\nNot checked: `The version is not a valid npm version.`"
    );
    expect(report).not.toMatch(/Not checked:.*\]\(/);
  });

  it("keeps a crafted file name and install command on one line", async () => {
    const fetchFn = fakeRegistry({
      "pkg@1.0.0": quiet,
      "pkg@1.1.0": {
        files: { "x`\n- No new use.\n`.js": "require('child_process');" },
        manifest: { scripts: { postinstall: "node a.js`\n- Fine." } },
      },
    });

    const report = await describeNpmDiffs([bump("pkg", "1.0.0", "1.1.0")], { fetchFn });

    expect(report).toContain("- New install script `postinstall`: `node a.js' - Fine.`. npm runs");
    expect(report).toContain("in 1 file: `x' - No new use. '.js`.");
  });

  it("keeps a crafted publisher name on one line", async () => {
    const fetchFn = fakeRegistry({
      "pkg@1.0.0": { ...quiet, manifest: { _npmUser: { name: "GitHub Actions" } } },
      "pkg@1.1.0": { ...quiet, manifest: { _npmUser: { name: "x`\n- No new use." } } },
    });

    const report = await describeNpmDiffs([bump("pkg", "1.0.0", "1.1.0")], { fetchFn });

    expect(report).toContain(
      "- Published by `x' - No new use.`, while the previous version came from GitHub Actions trusted publishing."
    );
  });

  it("cuts a long install command", async () => {
    const fetchFn = fakeRegistry({
      "pkg@1.0.0": quiet,
      "pkg@1.1.0": { ...quiet, manifest: { scripts: { preinstall: "x".repeat(400) } } },
    });

    const report = await describeNpmDiffs([bump("pkg", "1.0.0", "1.1.0")], { fetchFn });

    expect(report).toContain(`\`preinstall\`: \`${"x".repeat(300)}…\`. npm runs`);
  });

  it("names files that are too large to read or did not fully parse", async () => {
    const fetchFn = fakeRegistry({
      "pkg@1.0.0": quiet,
      "pkg@1.1.0": {
        files: {
          "index.js": "module.exports = 1;",
          "big.js": "#".repeat(2 * 1024 * 1024 + 1),
          "broken.js": "let = = ;",
        },
      },
    });

    const report = await describeNpmDiffs([bump("pkg", "1.0.0", "1.1.0")], { fetchFn });

    expect(report).toContain(
      "- 1 file was too large to read, so its uses were not checked: `big.js`."
    );
    expect(report).toContain(
      "- 1 file did not fully parse, so its uses may be incomplete: `broken.js`."
    );
  });

  it("checks at most thirty packages and counts the rest", async () => {
    const names = Array.from({ length: 32 }, (_, index) => `p${index}`);
    const fetchFn = fakeRegistry({});

    const report = await describeNpmDiffs(
      names.map((name) => bump(name, "1.0.0", "1.1.0")),
      { fetchFn }
    );

    expect(report?.match(/^### /gm)).toHaveLength(30);
    expect(report).toContain("2 more packages were not checked.");
  });

  it("counts one package over the limit in the singular", async () => {
    const names = Array.from({ length: 31 }, (_, index) => `p${index}`);
    const fetchFn = fakeRegistry({});

    const report = await describeNpmDiffs(
      names.map((name) => bump(name, "1.0.0", "1.1.0")),
      { fetchFn }
    );

    expect(report?.endsWith("\n\n1 more package was not checked.")).toBe(true);
  });

  it("does not count a package from another registry against the limit", async () => {
    const names = Array.from({ length: 30 }, (_, index) => `p${index}`);
    const fetchFn = fakeRegistry({});
    const changes = [
      ...names.map((name) => bump(name, "1.0.0", "1.1.0")),
      { name: "@corp/x", version: "1.0.0", fromPublicRegistry: false },
    ];

    const report = await describeNpmDiffs(changes, { fetchFn });

    expect(report).toContain("Not checked, not from the public npm registry: `@corp/x`.");
    expect(report).not.toContain("were not checked");
  });

  it("stops reading a package when the time limit runs out during its downloads", async () => {
    const slow = slowRegistry({ "a@1.0.0": quiet, "a@1.1.0": quiet });

    const report = await describeNpmDiffs([bump("a", "1.0.0", "1.1.0")], slow);

    expect(report).toContain(
      "### `a` 1.0.0 → 1.1.0\n\nNot checked: `the time limit for package diffs in this run ran out`"
    );
  });

  it("stops downloading once the time limit has run out", async () => {
    const slow = slowRegistry({
      "a@1.0.0": quiet,
      "a@1.1.0": quiet,
      "b@1.0.0": quiet,
      "b@1.1.0": quiet,
    });

    const report = await describeNpmDiffs(
      [bump("a", "1.0.0", "1.1.0"), bump("b", "1.0.0", "1.1.0")],
      slow
    );

    expect(report).toContain(
      "### `b` 1.0.0 → 1.1.0\n\nNot checked: `the time limit for package diffs in this run ran out`"
    );
    expect(slow.fetchFn).toHaveBeenCalledTimes(4);
  });

  it("stops at the time limit shared with the Python diff", async () => {
    let time = 0;
    const now = () => time;
    const pypi = jest.fn(async (_url: string, _init: FetchInit) => ({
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
      { fetchFn: pypi, now }
    );
    time = 301_000;
    const fetchFn = fakeRegistry({ "b@1.0.0": quiet, "b@1.1.0": quiet });

    const report = await describeNpmDiffs([bump("b", "1.0.0", "1.1.0")], { fetchFn, now });

    expect(report).toContain(
      "### `b` 1.0.0 → 1.1.0\n\nNot checked: `the time limit for package diffs in this run ran out`"
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
