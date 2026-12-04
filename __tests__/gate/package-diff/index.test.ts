import * as core from "@actions/core";
import { DependencyFacts } from "../../../src/gate/dependabot";
import { describeDependencyDiffs } from "../../../src/gate/package-diff";
import { resetPackageDiffClock } from "../../../src/gate/package-diff/format";
import { Octokit } from "../../../src/types";

jest.mock("@actions/core");

beforeEach(() => {
  resetPackageDiffClock();
  jest.mocked(core.info).mockClear();
});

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
 * A fake Octokit whose `repos.getContent` serves raw lockfiles by `ref:path`, a 404 for a missing
 * one, and the error for a value that is one.
 */
function fakeOctokit(lockfiles: Record<string, string | Error> = {}) {
  const getContent = jest.fn(async (params: { path: string; ref: string }) => {
    const content = lockfiles[`${params.ref}:${params.path}`];
    if (content === undefined) throw notFound();
    if (content instanceof Error) throw content;
    return { data: content };
  });
  return { octokit: { rest: { repos: { getContent } } } as unknown as Octokit, getContent };
}

/** A registry with no packages, so a report names the packages the diff tried to check. */
const emptyRegistry = () =>
  jest.fn(async (_url: string, _init: FetchInit) => ({
    ok: false,
    status: 404,
    json: async () => ({}),
    arrayBuffer: async () => new ArrayBuffer(0),
  }));

const pull = (files: string[]) => ({ baseSha: "base1", headSha: "head1", files });

const headings = (report: string | undefined) => report?.match(/^### .*$/gm);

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

  it("returns nothing when neither ecosystem has a package to check", async () => {
    const { octokit } = fakeOctokit();

    const report = await describeDependencyDiffs(octokit, "o", "r", pull([]), [], {
      fetchFn: emptyRegistry(),
    });

    expect(report).toBeUndefined();
  });
});
