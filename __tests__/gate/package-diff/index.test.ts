import * as core from "@actions/core";
import { DependencyFacts } from "../../../src/gate/dependabot";
import { describeDependencyDiffs } from "../../../src/gate/package-diff";
import { resetPackageDiffClock, startClock } from "../../../src/gate/package-diff/format";
import { resetRepositoryLookups } from "../../../src/gate/package-diff/go-visibility";
import * as gosum from "../../../src/gate/package-diff/gosum";
import { Octokit } from "../../../src/types";

jest.mock("@actions/core");

beforeEach(() => {
  resetPackageDiffClock();
  resetRepositoryLookups();
  jest.mocked(core.info).mockClear();
});

afterEach(() => jest.restoreAllMocks());

type FetchInit = { signal: AbortSignal; redirect: "error" };

const REGISTRY = "https://registry.npmjs.org";

const dep = (
  name: string,
  previous: string,
  version: string,
  ecosystem = "npm_and_yarn"
): DependencyFacts => ({
  name,
  ecosystem,
  dependencyType: "direct:production",
  previous,
  version,
});

const entry = (name: string, version: string) => ({
  version,
  resolved: `${REGISTRY}/${name}/-/${name}-${version}.tgz`,
});

const lockfile = (packages: Record<string, object>) =>
  JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "root" }, ...packages } });

function notFound(): Error {
  return Object.assign(new Error("Not Found"), { status: 404 });
}

/**
 * A fake Octokit whose `repos.getContent` serves raw files by `ref:path`, a 404 for a missing
 * one, and the error for a value that is one. Its `repos.get` answers `private` by `owner/repo`,
 * and a 404 for a repository that isn't listed.
 */
function fakeOctokit(
  lockfiles: Record<string, string | object> = {},
  repositories: Record<string, boolean> = {}
) {
  const getContent = jest.fn(async (params: { path: string; ref: string }) => {
    const content = lockfiles[`${params.ref}:${params.path}`];
    if (content === undefined) throw notFound();
    if (content instanceof Error) throw content;
    return { data: content };
  });
  const get = jest.fn(async (params: { owner: string; repo: string }) => {
    const isPrivate = repositories[`${params.owner}/${params.repo}`];
    if (isPrivate === undefined) throw notFound();
    return { data: { private: isPrivate } };
  });
  return {
    octokit: { rest: { repos: { getContent, get } } } as unknown as Octokit,
    getContent,
    get,
  };
}

/** A registry with no packages, so a report names the packages the diff tried to check. */
const emptyRegistry = () =>
  jest.fn(async (_url: string, _init: FetchInit) => ({
    ok: false,
    status: 404,
    json: async () => ({}),
    arrayBuffer: async () => new ArrayBuffer(0),
  }));

const HASH = `h1:${"A".repeat(43)}=`;

const goDep = (name: string, previous: string, version: string) =>
  dep(name, previous, version, "go_modules");

/** The `go.sum` of modules, each with a zip line and a `/go.mod` line. */
const goSum = (...modules: [path: string, version: string][]) =>
  modules
    .map(([path, version]) => `${path} ${version} ${HASH}\n${path} ${version}/go.mod ${HASH}\n`)
    .join("");

const pull = (files: string[]) => ({ baseSha: "base1", headSha: "head1", files });

const headings = (report: string | undefined) => report?.match(/^### .*$/gm);

const MIB = 1024 * 1024;
const TIME_LIMIT_MS = 300_000;
const TIME_LIMIT_REASON = "the time limit for package diffs in this run ran out";

/** The text followed by line breaks, so that it is exactly `bytes` long. */
const paddedTo = (text: string, bytes: number) => text + "\n".repeat(bytes - text.length);

describe("describeDependencyDiffs", () => {
  it("reads every changed package-lock.json at base and head", async () => {
    const { octokit, getContent } = fakeOctokit({
      "base1:package-lock.json": lockfile({ "node_modules/a": entry("a", "1.0.0") }),
      "head1:package-lock.json": lockfile({ "node_modules/a": entry("a", "1.1.0") }),
      "base1:web/package-lock.json": lockfile({ "node_modules/b": entry("b", "2.0.0") }),
      "head1:web/package-lock.json": lockfile({ "node_modules/b": entry("b", "2.1.0") }),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json", "web/package-lock.json", "src/index.ts"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(getContent.mock.calls.map(([params]) => [params.path, params.ref])).toEqual([
      ["package-lock.json", "base1"],
      ["package-lock.json", "head1"],
      ["web/package-lock.json", "base1"],
      ["web/package-lock.json", "head1"],
    ]);
    expect(getContent.mock.calls[0][0]).toMatchObject({
      owner: "o",
      repo: "r",
      mediaType: { format: "raw" },
    });
    expect(headings(report)).toEqual(["### `a` 1.0.0 → 1.1.0", "### `b` 2.0.0 → 2.1.0"]);
  });

  it("checks a package that changes in two lockfiles once", async () => {
    const base = lockfile({ "node_modules/a": entry("a", "1.0.0") });
    const head = lockfile({ "node_modules/a": entry("a", "1.1.0") });
    const { octokit } = fakeOctokit({
      "base1:package-lock.json": base,
      "head1:package-lock.json": head,
      "base1:web/package-lock.json": base,
      "head1:web/package-lock.json": head,
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json", "web/package-lock.json"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `a` 1.0.0 → 1.1.0"]);
  });

  it("checks the packages the lockfile changes, not only the one Dependabot names", async () => {
    const { octokit } = fakeOctokit({
      "base1:package-lock.json": lockfile({
        "node_modules/a": entry("a", "1.0.0"),
        "node_modules/c": entry("c", "3.0.0"),
      }),
      "head1:package-lock.json": lockfile({
        "node_modules/a": entry("a", "1.1.0"),
        "node_modules/c": entry("c", "3.2.0"),
      }),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `a` 1.0.0 → 1.1.0", "### `c` 3.0.0 → 3.2.0"]);
  });

  it("falls back to the bumps Dependabot names without a lockfile", async () => {
    const { octokit, getContent } = fakeOctokit();

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package.json", "yarn.lock"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `a` 1.0.0 → 1.1.0"]);
    expect(getContent).not.toHaveBeenCalled();
  });

  it.each([
    "yarn.lock",
    "pnpm-lock.yaml",
    "npm-shrinkwrap.json",
    "bun.lock",
    "bun.lockb",
    "web/yarn.lock",
  ])("also checks the named bumps when the pull request changes %s", async (other) => {
    const { octokit } = fakeOctokit({
      "base1:a/package-lock.json": lockfile({
        "node_modules/left-pad": entry("left-pad", "1.0.0"),
      }),
      "head1:a/package-lock.json": lockfile({
        "node_modules/left-pad": entry("left-pad", "1.1.0"),
      }),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["a/package-lock.json", other]),
      [dep("is-odd", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual([
      "### `left-pad` 1.0.0 → 1.1.0",
      "### `is-odd` 1.0.0 → 1.1.0",
    ]);
    expect(core.info).toHaveBeenCalledTimes(1);
    expect(core.info).toHaveBeenCalledWith(
      expect.stringContaining(`"${other}" not used (not a package-lock.json)`)
    );
  });

  it.each(["yarn.lock.md", "my-yarn.lock", "docs/pnpm-lock.yaml.txt", "package.json"])(
    "does not add the named bumps for %s",
    async (other) => {
      const { octokit } = fakeOctokit({
        "base1:a/package-lock.json": lockfile({
          "node_modules/left-pad": entry("left-pad", "1.0.0"),
        }),
        "head1:a/package-lock.json": lockfile({
          "node_modules/left-pad": entry("left-pad", "1.1.0"),
        }),
      });

      const report = await describeDependencyDiffs(
        octokit,
        "o",
        "r",
        pull(["a/package-lock.json", other]),
        [dep("is-odd", "1.0.0", "1.1.0")],
        { fetchFn: emptyRegistry() }
      );

      expect(headings(report)).toEqual(["### `left-pad` 1.0.0 → 1.1.0"]);
      expect(core.info).not.toHaveBeenCalled();
    }
  );

  it("falls back to the named bumps for a lockfile without packages", async () => {
    const version1 = JSON.stringify({ lockfileVersion: 1, dependencies: {} });
    const { octokit } = fakeOctokit({
      "base1:package-lock.json": version1,
      "head1:package-lock.json": version1,
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `a` 1.0.0 → 1.1.0"]);
  });

  it.each([
    ["scope", "@corp/a", "@corp/b", "corp"],
    ["name", "internal", "internal", "internal"],
  ])(
    "does not check a named bump that shares its %s with a package a lockfile resolves from another registry",
    async (_case, resolved, named, fragment) => {
      const privateEntry = {
        version: "1.0.0",
        resolved: `https://npm.corp.example/${resolved}/-/pkg-1.0.0.tgz`,
      };
      const version1 = JSON.stringify({ lockfileVersion: 1, dependencies: {} });
      const fetchFn = emptyRegistry();
      const { octokit } = fakeOctokit({
        "base1:a/package-lock.json": lockfile({
          [`node_modules/${resolved}`]: privateEntry,
          "node_modules/p": entry("p", "1.0.0"),
        }),
        "head1:a/package-lock.json": lockfile({
          [`node_modules/${resolved}`]: privateEntry,
          "node_modules/p": entry("p", "1.1.0"),
        }),
        "base1:b/package-lock.json": version1,
        "head1:b/package-lock.json": version1,
      });

      const report = await describeDependencyDiffs(
        octokit,
        "o",
        "r",
        pull(["a/package-lock.json", "b/package-lock.json"]),
        [dep(named, "1.0.0", "1.1.0"), dep("left-pad", "1.0.0", "1.1.0")],
        { fetchFn }
      );

      const urls = fetchFn.mock.calls.map(([url]) => url);
      expect(urls.filter((url) => url.includes(fragment))).toEqual([]);
      expect(headings(report)).toEqual(["### `p` 1.0.0 → 1.1.0", "### `left-pad` 1.0.0 → 1.1.0"]);
      expect(report).toContain(`Not checked, not from the public npm registry: \`${named}\`.`);
    }
  );

  it("falls back to the named bumps when a lockfile read fails for another reason than 404", async () => {
    const { octokit } = fakeOctokit({
      "base1:package-lock.json": lockfile({}),
      "head1:package-lock.json": Object.assign(new Error("Server Error"), { status: 500 }),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `a` 1.0.0 → 1.1.0"]);
  });

  it("falls back to the named bumps when the head lockfile is gone", async () => {
    const { octokit } = fakeOctokit({ "base1:package-lock.json": lockfile({}) });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `a` 1.0.0 → 1.1.0"]);
  });

  it("falls back to the named bumps for a lockfile that isn't JSON", async () => {
    const { octokit } = fakeOctokit({
      "base1:package-lock.json": lockfile({}),
      "head1:package-lock.json": "<<<<<<< HEAD",
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `a` 1.0.0 → 1.1.0"]);
  });

  it("reads at most ten lockfiles, in path order, and falls back to the named bumps for the rest", async () => {
    const paths = Array.from(
      { length: 12 },
      (_, index) => `d${String(index).padStart(2, "0")}/package-lock.json`
    );
    const { octokit, getContent } = fakeOctokit(
      Object.fromEntries(
        paths.flatMap((path) => [
          [`base1:${path}`, lockfile({})],
          [`head1:${path}`, lockfile({ "node_modules/p": entry("p", "1.0.0") })],
        ])
      )
    );

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull([...paths].reverse()),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect([...new Set(getContent.mock.calls.map(([params]) => params.path))]).toEqual(
      paths.slice(0, 10)
    );
    expect(headings(report)).toEqual(["### `p` 1.0.0, new", "### `a` 1.0.0 → 1.1.0"]);
    expect(jest.mocked(core.info).mock.calls).toEqual([
      [
        expect.stringContaining(
          '"d10/package-lock.json" not used (over the limit of 10 lockfiles)'
        ),
      ],
      [
        expect.stringContaining(
          '"d11/package-lock.json" not used (over the limit of 10 lockfiles)'
        ),
      ],
    ]);
  });

  it("reads exactly ten lockfiles without the fallback", async () => {
    const paths = Array.from({ length: 10 }, (_, index) => `d${index}/package-lock.json`);
    const { octokit } = fakeOctokit(
      Object.fromEntries(
        paths.flatMap((path) => [
          [`base1:${path}`, lockfile({})],
          [`head1:${path}`, lockfile({ "node_modules/p": entry("p", "1.0.0") })],
        ])
      )
    );

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(paths),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `p` 1.0.0, new"]);
    expect(core.info).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a head that fails with a status",
      { "head1:web/package-lock.json": Object.assign(new Error("Server Error"), { status: 500 }) },
      "unreadable (HTTP 500)",
    ],
    [
      "a head that fails without a status",
      { "head1:web/package-lock.json": new Error("socket hang up") },
      "unreadable)",
    ],
    ["a head that is gone", {}, "unreadable (HTTP 404)"],
    ["a head that isn't JSON", { "head1:web/package-lock.json": "<<<<<<< HEAD" }, "invalid JSON"],
    [
      "a head without a packages map",
      { "head1:web/package-lock.json": JSON.stringify({ lockfileVersion: 1 }) },
      "no packages map",
    ],
  ])("logs the path and the reason for %s", async (_case, lockfiles, reason) => {
    const { octokit } = fakeOctokit({ "base1:web/package-lock.json": lockfile({}), ...lockfiles });

    await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["web/package-lock.json"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(core.info).toHaveBeenCalledTimes(1);
    expect(core.info).toHaveBeenCalledWith(
      expect.stringContaining(`"web/package-lock.json" not used (${reason}`)
    );
  });

  it.each([
    ["the head", "head1", "base1"],
    ["the base", "base1", "head1"],
  ])(
    "logs a package-lock.json over 32 MiB at %s as not used and falls back to the named bumps",
    async (_case, big, small) => {
      const { octokit } = fakeOctokit({
        [`${big}:package-lock.json`]: paddedTo(lockfile({}), 32 * MIB + 1),
        [`${small}:package-lock.json`]: lockfile({}),
      });

      const report = await describeDependencyDiffs(
        octokit,
        "o",
        "r",
        pull(["package-lock.json"]),
        [dep("a", "1.0.0", "1.1.0")],
        { fetchFn: emptyRegistry() }
      );

      expect(headings(report)).toEqual(["### `a` 1.0.0 → 1.1.0"]);
      expect(jest.mocked(core.info).mock.calls).toEqual([
        [
          'Package diff: "package-lock.json" not used (over the 32 MiB limit). ' +
            "Using the npm bumps Dependabot names instead.",
        ],
      ]);
    }
  );

  it("reads a package-lock.json of exactly 32 MiB", async () => {
    const { octokit } = fakeOctokit({
      "base1:package-lock.json": lockfile({ "node_modules/a": entry("a", "1.0.0") }),
      "head1:package-lock.json": paddedTo(
        lockfile({ "node_modules/a": entry("a", "1.1.0"), "node_modules/b": entry("b", "2.0.0") }),
        32 * MIB
      ),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `a` 1.0.0 → 1.1.0", "### `b` 2.0.0, new"]);
    expect(core.info).not.toHaveBeenCalled();
  });

  it("reads the other lockfiles when one is over the limit", async () => {
    const { octokit } = fakeOctokit({
      "base1:package-lock.json": lockfile({}),
      "head1:package-lock.json": paddedTo(lockfile({}), 32 * MIB + 1),
      "base1:web/package-lock.json": lockfile({ "node_modules/b": entry("b", "2.0.0") }),
      "head1:web/package-lock.json": lockfile({ "node_modules/b": entry("b", "2.1.0") }),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json", "web/package-lock.json"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `b` 2.0.0 → 2.1.0", "### `a` 1.0.0 → 1.1.0"]);
  });

  it("reads no lockfile once the time limit has passed and falls back to the named bumps", async () => {
    startClock(() => 0);
    const fetchFn = emptyRegistry();
    const { octokit, getContent } = fakeOctokit({
      "base1:package-lock.json": lockfile({}),
      "head1:package-lock.json": lockfile({}),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn, now: () => TIME_LIMIT_MS + 1 }
    );

    expect(getContent).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(headings(report)).toEqual(["### `a` 1.0.0 → 1.1.0"]);
    expect(jest.mocked(core.info).mock.calls).toEqual([
      [
        `Package diff: "package-lock.json" not used (${TIME_LIMIT_REASON}). ` +
          "Using the npm bumps Dependabot names instead.",
      ],
    ]);
  });

  it("starts the time limit when it first reads a lockfile", async () => {
    const files = {
      "base1:package-lock.json": lockfile({}),
      "head1:package-lock.json": lockfile({}),
    };
    await describeDependencyDiffs(
      fakeOctokit(files).octokit,
      "o",
      "r",
      pull(["package-lock.json"]),
      [dep("a", "1.0.0", "1.0.0")],
      { fetchFn: emptyRegistry(), now: () => 0 }
    );
    const { octokit, getContent } = fakeOctokit(files);

    await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json"]),
      [dep("a", "1.0.0", "1.0.0")],
      { fetchFn: emptyRegistry(), now: () => TIME_LIMIT_MS + 1 }
    );

    expect(getContent).not.toHaveBeenCalled();
  });

  it("logs no lockfile content or error message", async () => {
    const { octokit } = fakeOctokit({
      "base1:package-lock.json": lockfile({}),
      "head1:package-lock.json": '{"secret": "token-123" ',
      "base1:web/package-lock.json": lockfile({}),
      "head1:web/package-lock.json": Object.assign(new Error("token-456"), { status: 502 }),
    });

    await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json", "web/package-lock.json"]),
      [dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    const logged = jest.mocked(core.info).mock.calls.join("\n");
    expect(logged).toContain("invalid JSON");
    expect(logged).not.toMatch(/token-|secret/);
  });

  it("keeps a crafted lockfile path on one log line", async () => {
    const path = "x\n::error::forged/package-lock.json";
    const { octokit } = fakeOctokit({ [`base1:${path}`]: lockfile({}), [`head1:${path}`]: "{" });

    await describeDependencyDiffs(octokit, "o", "r", pull([path]), [dep("a", "1.0.0", "1.1.0")], {
      fetchFn: emptyRegistry(),
    });

    const [line] = jest.mocked(core.info).mock.calls[0];
    expect(line).not.toContain("\n");
  });

  it("reads a lockfile missing at base as empty", async () => {
    const { octokit } = fakeOctokit({
      "head1:package-lock.json": lockfile({ "node_modules/b": entry("b", "2.0.0") }),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json"]),
      [dep("b", "1.9.0", "2.0.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `b` 2.0.0, new"]);
  });

  it.each([
    ["has no previous version", { ...dep("a", "1.0.0", "1.1.0"), previous: undefined }],
    ["does not change the version", dep("a", "1.1.0", "1.1.0")],
  ])("does not check a named bump that %s", async (_case, bump) => {
    const { octokit } = fakeOctokit();

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package.json"]),
      [bump],
      {
        fetchFn: emptyRegistry(),
      }
    );

    expect(report).toBeUndefined();
  });

  it("leaves out npm when no dependency is npm_and_yarn", async () => {
    const { octokit, getContent } = fakeOctokit();

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json", "requirements.txt"]),
      [dep("pypdf", "1.0", "1.1", "pip")],
      { fetchFn: emptyRegistry() }
    );

    expect(report).toContain("## Package diff");
    expect(report).not.toContain("## npm package diff");
    expect(getContent).not.toHaveBeenCalled();
  });

  it("joins the Python and npm sections with a blank line", async () => {
    const { octokit } = fakeOctokit();

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package.json"]),
      [dep("pypdf", "1.0", "1.1", "pip"), dep("a", "1.0.0", "1.1.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(report?.match(/^## .*$/gm)).toEqual(["## Package diff", "## npm package diff"]);
    expect(report).toContain("\n\n## npm package diff\n");
  });

  it("joins the Python, npm and Go sections with a blank line", async () => {
    const { octokit } = fakeOctokit({
      "base1:go.sum": goSum(["golang.org/x/net", "v0.1.0"]),
      "head1:go.sum": goSum(["golang.org/x/net", "v0.2.0"]),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [
        dep("pypdf", "1.0", "1.1", "pip"),
        dep("a", "1.0.0", "1.1.0"),
        goDep("golang.org/x/net", "v0.1.0", "v0.2.0"),
      ],
      { fetchFn: emptyRegistry() }
    );

    expect(report?.match(/^## .*$/gm)).toEqual([
      "## Package diff",
      "## npm package diff",
      "## Go module diff",
    ]);
    expect(report).toContain("\n\n## Go module diff\n");
  });

  it("reads every changed go.sum at base and head", async () => {
    const { octokit, getContent } = fakeOctokit({
      "base1:go.sum": goSum(["golang.org/x/net", "v0.1.0"]),
      "head1:go.sum": goSum(["golang.org/x/net", "v0.2.0"]),
      "base1:tools/go.sum": goSum(["golang.org/x/text", "v0.3.0"]),
      "head1:tools/go.sum": goSum(["golang.org/x/text", "v0.4.0"]),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["tools/go.sum", "go.sum", "main.go"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(getContent.mock.calls.map(([params]) => [params.path, params.ref])).toEqual([
      ["go.sum", "base1"],
      ["go.sum", "head1"],
      ["tools/go.sum", "base1"],
      ["tools/go.sum", "head1"],
    ]);
    expect(getContent.mock.calls[0][0]).toMatchObject({
      owner: "o",
      repo: "r",
      mediaType: { format: "raw" },
    });
    expect(headings(report)).toEqual([
      "### `golang.org/x/net` v0.1.0 → v0.2.0",
      "### `golang.org/x/text` v0.3.0 → v0.4.0",
    ]);
  });

  it("checks a module that changes in two go.sum files once", async () => {
    const base = goSum(["golang.org/x/net", "v0.1.0"]);
    const head = goSum(["golang.org/x/net", "v0.2.0"]);
    const { octokit } = fakeOctokit({
      "base1:go.sum": base,
      "head1:go.sum": head,
      "base1:tools/go.sum": base,
      "head1:tools/go.sum": head,
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum", "tools/go.sum"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `golang.org/x/net` v0.1.0 → v0.2.0"]);
  });

  it("reads a go.sum missing at base as empty", async () => {
    const { octokit } = fakeOctokit({
      "head1:go.sum": goSum(["golang.org/x/net", "v0.2.0"]),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `golang.org/x/net` v0.2.0, new"]);
  });

  it("leaves out Go when no dependency is go_modules", async () => {
    const { octokit, getContent } = fakeOctokit();

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum", "requirements.txt"]),
      [dep("pypdf", "1.0", "1.1", "pip")],
      { fetchFn: emptyRegistry() }
    );

    expect(report).toContain("## Package diff");
    expect(report).not.toContain("## Go module diff");
    expect(getContent).not.toHaveBeenCalled();
  });

  it("logs a go.sum it can't read and checks nothing for it", async () => {
    const fetchFn = emptyRegistry();
    const { octokit } = fakeOctokit({
      "base1:go.sum": goSum(["golang.org/x/net", "v0.1.0"]),
      "head1:go.sum": Object.assign(new Error("Server Error"), { status: 500 }),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn }
    );

    expect(report).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(jest.mocked(core.info).mock.calls).toEqual([
      ['Package diff: "go.sum" not used (unreadable (HTTP 500)).'],
    ]);
  });

  it.each([
    ["a head that is gone", {}, "unreadable (HTTP 404)"],
    [
      "a head that fails without a status",
      { "head1:go.sum": new Error("socket hang up") },
      "unreadable",
    ],
  ])("logs the reason for %s", async (_case, files, reason) => {
    const { octokit } = fakeOctokit({ "base1:go.sum": "", ...files });

    await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(jest.mocked(core.info).mock.calls).toEqual([
      [`Package diff: "go.sum" not used (${reason}).`],
    ]);
  });

  it("keeps a crafted go.sum path on one log line", async () => {
    const path = "x\n::error::forged/go.sum";
    const { octokit } = fakeOctokit({ [`base1:${path}`]: "" });

    await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull([path]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry() }
    );

    const [line] = jest.mocked(core.info).mock.calls[0];
    expect(line).not.toContain("\n");
  });

  it.each([
    ["a directory at head", { "head1:go.sum": [{ name: "go.sum", type: "file" }] }],
    ["a submodule at head", { "head1:go.sum": { type: "submodule", submodule_git_url: "x" } }],
    ["a directory at base", { "base1:go.sum": [{ name: "go.sum", type: "file" }] }],
  ])("logs a go.sum that is %s as not used and keeps the other sections", async (_case, files) => {
    const { octokit } = fakeOctokit({
      "base1:go.sum": goSum(["golang.org/x/net", "v0.1.0"]),
      "head1:go.sum": goSum(["golang.org/x/net", "v0.2.0"]),
      ...files,
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [
        dep("pypdf", "1.0", "1.1", "pip"),
        dep("a", "1.0.0", "1.1.0"),
        goDep("golang.org/x/net", "v0.1.0", "v0.2.0"),
      ],
      { fetchFn: emptyRegistry() }
    );

    expect(report?.match(/^## .*$/gm)).toEqual(["## Package diff", "## npm package diff"]);
    expect(jest.mocked(core.info).mock.calls).toEqual([
      ['Package diff: "go.sum" not used (not a text file).'],
    ]);
  });

  it("logs a go.sum whose parse throws as not used and reads the others", async () => {
    const { changedModules } = gosum;
    jest.spyOn(gosum, "changedModules").mockImplementation((base, head) => {
      if (head.includes("golang.org/x/net")) {
        throw new RangeError("Maximum call stack size exceeded");
      }
      return changedModules(base, head);
    });
    const { octokit } = fakeOctokit({
      "base1:go.sum": "",
      "head1:go.sum": goSum(["golang.org/x/net", "v0.2.0"]),
      "base1:tools/go.sum": "",
      "head1:tools/go.sum": goSum(["golang.org/x/text", "v0.4.0"]),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum", "tools/go.sum"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `golang.org/x/text` v0.4.0, new"]);
    expect(jest.mocked(core.info).mock.calls).toEqual([
      ['Package diff: "go.sum" not used (can\'t be parsed).'],
    ]);
  });

  it.each([
    ["the head", "head1", "base1"],
    ["the base", "base1", "head1"],
  ])(
    "logs a go.sum over 8 MiB at %s as not used and parses neither side",
    async (_case, big, small) => {
      const parse = jest.spyOn(gosum, "changedModules");
      const fetchFn = emptyRegistry();
      const { octokit } = fakeOctokit({
        [`${big}:go.sum`]: paddedTo(goSum(["golang.org/x/net", "v0.2.0"]), 8 * MIB + 1),
        [`${small}:go.sum`]: goSum(["golang.org/x/net", "v0.1.0"]),
      });

      const report = await describeDependencyDiffs(
        octokit,
        "o",
        "r",
        pull(["go.sum"]),
        [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
        { fetchFn }
      );

      expect(report).toBeUndefined();
      expect(parse).not.toHaveBeenCalled();
      expect(fetchFn).not.toHaveBeenCalled();
      expect(jest.mocked(core.info).mock.calls).toEqual([
        ['Package diff: "go.sum" not used (over the 8 MiB limit).'],
      ]);
    }
  );

  it("reads a go.sum of exactly 8 MiB", async () => {
    const { octokit } = fakeOctokit({
      "base1:go.sum": "",
      "head1:go.sum": paddedTo(goSum(["golang.org/x/net", "v0.2.0"]), 8 * MIB),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `golang.org/x/net` v0.2.0, new"]);
    expect(core.info).not.toHaveBeenCalled();
  });

  it("reads the other go.sum files when one is over the limit", async () => {
    const { octokit } = fakeOctokit({
      "base1:go.sum": "",
      "head1:go.sum": paddedTo(goSum(["golang.org/x/net", "v0.2.0"]), 8 * MIB + 1),
      "base1:tools/go.sum": "",
      "head1:tools/go.sum": goSum(["golang.org/x/text", "v0.4.0"]),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum", "tools/go.sum"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(headings(report)).toEqual(["### `golang.org/x/text` v0.4.0, new"]);
    expect(jest.mocked(core.info).mock.calls).toEqual([
      ['Package diff: "go.sum" not used (over the 8 MiB limit).'],
    ]);
  });

  it("reads no go.sum once the time limit has passed", async () => {
    startClock(() => 0);
    const fetchFn = emptyRegistry();
    const { octokit, getContent, get } = fakeOctokit({
      "base1:go.sum": "",
      "head1:go.sum": goSum(["github.com/google/uuid", "v1.6.0"]),
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [goDep("github.com/google/uuid", "v1.5.0", "v1.6.0")],
      { fetchFn, now: () => TIME_LIMIT_MS + 1 }
    );

    expect(report).toBeUndefined();
    expect(getContent).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(jest.mocked(core.info).mock.calls).toEqual([
      [`Package diff: "go.sum" not used (${TIME_LIMIT_REASON}).`],
    ]);
  });

  it("starts the time limit when it first reads a go.sum that changes nothing", async () => {
    const files = { "base1:go.sum": "", "head1:go.sum": "" };
    await describeDependencyDiffs(
      fakeOctokit(files).octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry(), now: () => 0 }
    );
    const { octokit, getContent } = fakeOctokit(files);

    await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry(), now: () => TIME_LIMIT_MS + 1 }
    );

    expect(getContent).not.toHaveBeenCalled();
  });

  it("does not start the time limit for a Go dependency when no go.sum changed", async () => {
    const files = { "base1:go.sum": "", "head1:go.sum": "" };
    await describeDependencyDiffs(
      fakeOctokit(files).octokit,
      "o",
      "r",
      pull(["go.mod"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry(), now: () => 0 }
    );
    const { octokit, getContent } = fakeOctokit(files);

    await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry(), now: () => TIME_LIMIT_MS + 1 }
    );

    expect(getContent).toHaveBeenCalledTimes(2);
  });

  it("does not start the time limit for an npm dependency when no lockfile changed and nothing moved", async () => {
    const files = {
      "base1:package-lock.json": lockfile({}),
      "head1:package-lock.json": lockfile({}),
    };
    await describeDependencyDiffs(
      fakeOctokit(files).octokit,
      "o",
      "r",
      pull(["package.json"]),
      [dep("a", "1.0.0", "1.0.0")],
      { fetchFn: emptyRegistry(), now: () => 0 }
    );
    const { octokit, getContent } = fakeOctokit(files);

    await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["package-lock.json"]),
      [dep("a", "1.0.0", "1.0.0")],
      { fetchFn: emptyRegistry(), now: () => TIME_LIMIT_MS + 1 }
    );

    expect(getContent).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["go.sum", goDep("golang.org/x/net", "v0.1.0", "v0.2.0"), ""],
    ["package-lock.json", dep("a", "1.0.0", "1.1.0"), lockfile({})],
  ])("reads one %s at a time, its base and head together", async (name, dependency, content) => {
    const paths = ["a", "b", "c"].map((dir) => `${dir}/${name}`);
    const { octokit, getContent } = fakeOctokit(
      Object.fromEntries(
        paths.flatMap((path) => [
          [`base1:${path}`, content],
          [`head1:${path}`, content],
        ])
      )
    );
    const serve = getContent.getMockImplementation()!;
    let inFlight = 0;
    let most = 0;
    getContent.mockImplementation(async (params) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      try {
        return await serve(params);
      } finally {
        inFlight--;
      }
    });

    await describeDependencyDiffs(octokit, "o", "r", pull(paths), [dependency], {
      fetchFn: emptyRegistry(),
    });

    expect(getContent).toHaveBeenCalledTimes(6);
    expect(most).toBe(2);
  });

  it("gives each file read a timeout", async () => {
    const { octokit, getContent } = fakeOctokit({ "base1:go.sum": "", "head1:go.sum": "" });

    await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry() }
    );

    expect(getContent).toHaveBeenCalledWith(
      expect.objectContaining({ request: { signal: expect.any(AbortSignal) } })
    );
  });

  it("looks up no repository once the time limit passes after the reads", async () => {
    let time = 0;
    const fetchFn = emptyRegistry();
    const { octokit, getContent, get } = fakeOctokit(
      {
        "base1:go.sum": "",
        "head1:go.sum": goSum(["github.com/google/uuid", "v1.6.0"]),
      },
      { "google/uuid": false }
    );
    const serve = getContent.getMockImplementation()!;
    getContent.mockImplementation(async (params) => {
      const content = await serve(params);
      time = TIME_LIMIT_MS + 1;
      return content;
    });

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [goDep("github.com/google/uuid", "v1.5.0", "v1.6.0")],
      { fetchFn, now: () => time }
    );

    expect(get).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(headings(report)).toBeNull();
    expect(report).toContain("Not checked, possibly private: `github.com/google/uuid`.");
  });

  it("reads at most ten go.sum files, in path order, and logs the rest", async () => {
    const paths = Array.from(
      { length: 12 },
      (_, index) => `d${String(index).padStart(2, "0")}/go.sum`
    );
    const { octokit, getContent } = fakeOctokit(
      Object.fromEntries(
        paths.flatMap((path) => [
          [`base1:${path}`, ""],
          [`head1:${path}`, goSum(["golang.org/x/net", "v0.1.0"])],
        ])
      )
    );

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull([...paths].reverse()),
      [goDep("golang.org/x/net", "v0.1.0", "v0.2.0")],
      { fetchFn: emptyRegistry() }
    );

    expect([...new Set(getContent.mock.calls.map(([params]) => params.path))]).toEqual(
      paths.slice(0, 10)
    );
    expect(headings(report)).toEqual(["### `golang.org/x/net` v0.1.0, new"]);
    expect(jest.mocked(core.info).mock.calls).toEqual([
      ['Package diff: "d10/go.sum" not used (over the limit of 10 go.sum files).'],
      ['Package diff: "d11/go.sum" not used (over the limit of 10 go.sum files).'],
    ]);
  });

  it("sends only modules on public repositories and trusted hosts to the proxy", async () => {
    const fetchFn = emptyRegistry();
    const { octokit } = fakeOctokit(
      {
        "base1:go.sum": goSum(
          ["github.com/google/uuid", "v1.5.0"],
          ["github.com/corp/secret", "v1.0.0"],
          ["go.corp.io/x", "v1.0.0"]
        ),
        "head1:go.sum": goSum(
          ["github.com/google/uuid", "v1.6.0"],
          ["github.com/corp/secret", "v1.1.0"],
          ["go.corp.io/x", "v1.1.0"]
        ),
      },
      { "google/uuid": false, "corp/secret": true }
    );

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      pull(["go.sum"]),
      [goDep("github.com/google/uuid", "v1.5.0", "v1.6.0")],
      { fetchFn }
    );

    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
      "https://proxy.golang.org/github.com/google/uuid/@v/v1.5.0.zip",
      "https://proxy.golang.org/github.com/google/uuid/@v/v1.6.0.zip",
    ]);
    expect(headings(report)).toEqual(["### `github.com/google/uuid` v1.5.0 → v1.6.0"]);
    expect(report).toContain(
      "Not checked, possibly private: `github.com/corp/secret`, `go.corp.io/x`."
    );
  });

  it("returns nothing when neither ecosystem has a package to check", async () => {
    const { octokit } = fakeOctokit();

    const report = await describeDependencyDiffs(octokit, "o", "r", pull([]), [], {
      fetchFn: emptyRegistry(),
    });

    expect(report).toBeUndefined();
  });

  it("describes the GitHub Actions bumps from the workflow changes", async () => {
    const [before, after] = ["1".repeat(40), "2".repeat(40)];
    const { octokit } = fakeOctokit({
      [`${before}:action.yml`]: "runs:\n  using: node20\n",
      [`${after}:action.yml`]: "runs:\n  using: node24\n",
    });
    const workflowChanges = [
      {
        path: ".github/workflows/ci.yml",
        status: "modified",
        patch: `@@ -1 +1 @@\n-  - uses: actions/checkout@${before}\n+  - uses: actions/checkout@${after}`,
      },
    ];

    const report = await describeDependencyDiffs(
      octokit,
      "o",
      "r",
      { ...pull([".github/workflows/ci.yml"]), workflowChanges },
      [dep("actions/checkout", "7.0.0", "7.0.1", "github_actions")]
    );

    expect(report).toContain("## GitHub Actions diff");
    expect(report).toContain("- Runtime changed: `node20` → `node24`.");
  });
});
