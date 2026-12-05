import { createHash } from "crypto";
import { DependencyFacts } from "../../../src/gate/dependabot";
import { describePackageDiffs, resetPackageDiffClock } from "../../../src/gate/package-diff/report";
import { buildWheel, WheelEntry } from "../../fixtures/wheel";

beforeEach(() => resetPackageDiffClock());

const CRAFTED_REASON = "see [x](https://evil.example) <img src=x> &#64;user \u202e done";
const CRAFTED_LINE = "Not checked: `see [x](https://evil.example) <img src=x> &#64;user   done`";

const dep = (
  name: string,
  previous: string,
  version: string,
  ecosystem = "pip"
): DependencyFacts => ({
  name,
  ecosystem,
  dependencyType: "direct:production",
  previous,
  version,
});

/** A fake PyPI that serves one pure wheel per `name@version`, and 404 for anything else. */
function fakeIndex(releases: Record<string, WheelEntry[]>) {
  const wheels = new Map(
    Object.entries(releases).map(([release, entries]) => [release, buildWheel(entries)])
  );
  return jest.fn(async (url: string, _init: { signal: AbortSignal; redirect: "error" }) => {
    const json = /^https:\/\/pypi\.org\/pypi\/([^/]+)\/([^/]+)\/json$/.exec(url);
    const release = json ? `${json[1]}@${json[2]}` : url.split("/").pop()!;
    const wheel = wheels.get(release);
    const filename = `${release}-py3-none-any.whl`;
    return {
      ok: wheel !== undefined,
      status: wheel ? 200 : 404,
      json: async () => ({
        urls: [
          {
            packagetype: "bdist_wheel",
            filename,
            url: `https://files.pythonhosted.org/packages/${release}`,
            size: wheel?.length ?? 0,
            digests: {
              sha256: createHash("sha256")
                .update(wheel ?? "")
                .digest("hex"),
            },
          },
        ],
      }),
      arrayBuffer: async () => new Uint8Array(wheel ?? []).buffer,
    };
  });
}

/** The fake PyPI of `fakeIndex`, each of whose responses arrives after the time limit. */
function slowIndex(releases: Record<string, WheelEntry[]>) {
  const index = fakeIndex(releases);
  let time = 0;
  const fetchFn = jest.fn(async (url: string, init: { signal: AbortSignal; redirect: "error" }) => {
    time = 301_000;
    return index(url, init);
  });
  return { fetchFn, now: () => time };
}

describe("describePackageDiffs", () => {
  it("returns nothing when no pip or uv dependency has both versions", async () => {
    const fetchFn = fakeIndex({});

    const report = await describePackageDiffs(
      [
        dep("left-pad", "1.0.0", "1.1.0", "npm_and_yarn"),
        { ...dep("pkg", "1.0", "1.1"), previous: undefined },
      ],
      { fetchFn }
    );

    expect(report).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("reports API changes and new capability uses of a bump", async () => {
    const fetchFn = fakeIndex({
      "sdk@1.0": [{ path: "sdk/api.py", content: "def get(key): ...\ndef old(): ...\n" }],
      "sdk@1.1": [
        { path: "sdk/api.py", content: "def get(key, default=None): ...\n" },
        { path: "sdk/_vendor/engine.py", content: "import subprocess\nimport ctypes\n" },
      ],
    });

    const report = await describePackageDiffs([dep("sdk", "1.0", "1.1", "uv")], { fetchFn });

    expect(report).toBe(
      [
        "## Package diff",
        "",
        "Report only: the diff does not change the decision. The gate compares the wheels published on PyPI and runs no package code.",
        "",
        "### `sdk` 1.0 → 1.1",
        "",
        "- Public API: 2 names before, 1 after. 1 removed, 1 changed, 0 added.",
        "- Removed: `sdk.api.old`.",
        "- Changed signature: `sdk.api.get`.",
        "- New `ctypes` (native code), new to the package, in 1 file: `sdk/_vendor/engine.py`.",
        "- New `subprocess` (process), new to the package, in 1 file: `sdk/_vendor/engine.py`.",
        "- Python files: 1 before, 2 after.",
      ].join("\n")
    );
  });

  it("says so when a bump adds no capability use", async () => {
    const wheel = [{ path: "pkg/m.py", content: "def f(): ...\n" }];
    const fetchFn = fakeIndex({ "pkg@1.0": wheel, "pkg@1.1": wheel });

    const report = await describePackageDiffs([dep("pkg", "1.0", "1.1")], { fetchFn });

    expect(report).toContain(
      "- No new process, network, native code, deserialization or dynamic code use."
    );
  });

  it("lists at most three files of a use and counts the rest", async () => {
    const fetchFn = fakeIndex({
      "pkg@1.0": [{ path: "pkg/a.py", content: "x = 1\n" }],
      "pkg@1.1": ["a", "b", "c", "d", "e"].map((name) => ({
        path: `pkg/${name}.py`,
        content: "import socket\n",
      })),
    });

    const report = await describePackageDiffs([dep("pkg", "1.0", "1.1")], { fetchFn });

    expect(report).toContain(
      "- New `socket` (network), new to the package, in 5 files: `pkg/a.py`, `pkg/b.py`, `pkg/c.py` and 2 more."
    );
  });

  it("names a new startup hook and files that did not parse", async () => {
    const fetchFn = fakeIndex({
      "pkg@1.0": [{ path: "pkg/m.py", content: "x = 1\n" }],
      "pkg@1.1": [
        { path: "pkg/m.py", content: "x = (:\n" },
        { path: "pkg-hook.pth", content: "import pkg\n" },
      ],
    });

    const report = await describePackageDiffs([dep("pkg", "1.0", "1.1")], { fetchFn });

    expect(report).toContain(
      "- New startup hook: `pkg-hook.pth`. Python runs it whenever it starts."
    );
    expect(report).toContain(
      "- 1 file did not fully parse or was too large to read, so its definitions were not compared: `pkg/m.py`."
    );
  });

  it("says the public API counts cover the files compared when a file was not compared", async () => {
    const fetchFn = fakeIndex({
      "pkg@1.0": [
        { path: "pkg/api.py", content: "def get(): ...\n" },
        { path: "pkg/m.py", content: "def a(): ...\ndef b(): ...\n" },
      ],
      "pkg@1.1": [
        { path: "pkg/api.py", content: "def get(): ...\ndef put(): ...\n" },
        { path: "pkg/m.py", content: "def a(): ...\n(:\n" },
      ],
    });

    const report = await describePackageDiffs([dep("pkg", "1.0", "1.1")], { fetchFn });

    expect(report).toContain(
      "- Public API in the files compared: 1 name before, 2 after. 0 removed, 0 changed, 1 added."
    );
  });

  it("says which files of the new version were too large to check for uses", async () => {
    const fetchFn = fakeIndex({
      "pkg@1.0": [{ path: "pkg/m.py", content: "x = 1\n" }],
      "pkg@1.1": [
        { path: "pkg/m.py", content: "x = 1\n" },
        { path: "pkg/big.py", content: "import subprocess\n" + "#".repeat(2 * 1024 * 1024) },
      ],
    });

    const report = await describePackageDiffs([dep("pkg", "1.0", "1.1")], { fetchFn });

    expect(report).toContain(
      "- No new process, network, native code, deserialization or dynamic code use in the files read."
    );
    expect(report).toContain(
      "- 1 file was too large to read, so its uses were not checked: `pkg/big.py`."
    );
  });

  it("reports a package it could not check and goes on with the next", async () => {
    const fetchFn = fakeIndex({
      "good@1.0": [{ path: "good/m.py", content: "x = 1\n" }],
      "good@1.1": [{ path: "good/m.py", content: "x = 1\n" }],
    });

    const report = await describePackageDiffs(
      [dep("private-pkg", "1.0", "1.1"), dep("good", "1.0", "1.1")],
      { fetchFn }
    );

    expect(report).toContain(
      "### `private-pkg` 1.0 → 1.1\n\nNot checked: `PyPI has no release private-pkg 1.0 (HTTP 404).`"
    );
    expect(report).toContain("### `good` 1.0 → 1.1\n\n- Public API:");
  });

  it("checks one bump once when the metadata lists it twice", async () => {
    const wheel = [{ path: "pkg/m.py", content: "x = 1\n" }];
    const fetchFn = fakeIndex({ "pkg@1.0": wheel, "pkg@1.1": wheel });

    const report = await describePackageDiffs(
      [dep("pkg", "1.0", "1.1"), dep("pkg", "1.0", "1.1")],
      {
        fetchFn,
      }
    );

    expect(report?.match(/### `pkg`/g)).toHaveLength(1);
  });

  it("checks at most ten packages and counts the rest", async () => {
    const names = Array.from({ length: 12 }, (_, index) => `p${index}`);
    const fetchFn = fakeIndex({});

    const report = await describePackageDiffs(
      names.map((name) => dep(name, "1.0", "1.1")),
      { fetchFn }
    );

    expect(report?.match(/^### /gm)).toHaveLength(10);
    expect(report).toContain("2 more packages were not checked.");
  });

  it("stops reading a package when the time limit runs out during its downloads", async () => {
    const wheel = [{ path: "pkg/m.py", content: "import subprocess\n" }];
    const slow = slowIndex({ "a@1.0": wheel, "a@1.1": wheel });

    const report = await describePackageDiffs([dep("a", "1.0", "1.1")], slow);

    expect(report).toContain(
      "### `a` 1.0 → 1.1\n\nNot checked: `the time limit for package diffs in this run ran out`"
    );
  });

  it("stops downloading once the time limit has run out", async () => {
    const wheel = [{ path: "pkg/m.py", content: "x = 1\n" }];
    const slow = slowIndex({ "a@1.0": wheel, "a@1.1": wheel, "b@1.0": wheel, "b@1.1": wheel });

    const report = await describePackageDiffs(
      [dep("a", "1.0", "1.1"), dep("b", "1.0", "1.1")],
      slow
    );

    expect(report).toContain(
      "### `b` 1.0 → 1.1\n\nNot checked: `the time limit for package diffs in this run ran out`"
    );
    expect(slow.fetchFn).toHaveBeenCalledTimes(4);
  });

  it("shares the time limit across the pull requests of one run", async () => {
    const wheel = [{ path: "pkg/m.py", content: "x = 1\n" }];
    const fetchFn = fakeIndex({ "a@1.0": wheel, "a@1.1": wheel, "b@1.0": wheel, "b@1.1": wheel });
    let time = 0;
    const now = () => time;
    await describePackageDiffs([dep("a", "1.0", "1.1")], { fetchFn, now });
    time = 301_000;

    const report = await describePackageDiffs([dep("b", "1.0", "1.1")], { fetchFn, now });

    expect(report).toContain("Not checked: `the time limit for package diffs in this run ran out`");
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it("renders a reason that holds markdown, HTML, an entity and an override in one code span", async () => {
    const fetchFn = jest.fn(
      async (_url: string, _init: { signal: AbortSignal; redirect: "error" }) => {
        throw new Error(CRAFTED_REASON);
      }
    );

    const report = await describePackageDiffs([dep("pkg", "1.0", "1.1")], { fetchFn });

    expect(report).toContain(`### \`pkg\` 1.0 → 1.1\n\n${CRAFTED_LINE}`);
    expect(report?.split("\n")).toContain(CRAFTED_LINE);
  });

  it("renders a version that holds markdown inside a code span", async () => {
    const fetchFn = fakeIndex({});
    const crafted = "1.0 [x](https://evil.example)";

    const report = await describePackageDiffs(
      [dep("a", crafted, "1.1"), dep("b", "1.0", crafted)],
      { fetchFn }
    );

    expect(report).toContain("### `a` `1.0 [x](https://evil.example)` → 1.1\n\nNot checked:");
    expect(report).toContain("### `b` 1.0 → `1.0 [x](https://evil.example)`\n\nNot checked:");
  });

  it.each(["1.0.post1", "2024.1rc1", "1!2.0+local_build-1"])(
    "writes the valid version %s as it is",
    async (version) => {
      const fetchFn = fakeIndex({});

      const report = await describePackageDiffs([dep("pkg", "1.0", version)], { fetchFn });

      expect(report).toContain(`### \`pkg\` 1.0 → ${version}\n`);
    }
  );

  it.each([
    ["underscores at its ends", "__1.0__"],
    ["an underscore after a dot", "1._0"],
    ["65 characters", `1.${"0".repeat(63)}`],
  ])("renders a version with %s inside a code span", async (_label, version) => {
    const fetchFn = fakeIndex({});

    const report = await describePackageDiffs([dep("pkg", "1.0", version)], { fetchFn });

    expect(report).toContain(`### \`pkg\` 1.0 → \`${version}\`\n`);
  });

  it("keeps a crafted file name on one line of the report", async () => {
    const fetchFn = fakeIndex({
      "pkg@1.0": [{ path: "pkg/a.py", content: "x = 1\n" }],
      "pkg@1.1": [{ path: "pkg/x`\n- No new process use.\n`.py", content: "import subprocess\n" }],
    });

    const report = await describePackageDiffs([dep("pkg", "1.0", "1.1")], { fetchFn });

    expect(report).toContain(
      "- New `subprocess` (process), new to the package, in 1 file: `pkg/x' - No new process use. '.py`."
    );
  });
});
