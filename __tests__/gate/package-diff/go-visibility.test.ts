import { GoModuleChange } from "../../../src/gate/package-diff/gosum";
import {
  markPublicModules,
  publicModulePaths,
  resetRepositoryLookups,
} from "../../../src/gate/package-diff/go-visibility";
import { Octokit } from "../../../src/types";

const lookup = (owner: string, repo: string) => ({
  owner,
  repo,
  request: { signal: expect.any(AbortSignal) },
});

const change = (path: string, overrides: Partial<GoModuleChange> = {}): GoModuleChange => ({
  path,
  version: "v1.2.0",
  hash: "h1:AAAA",
  previous: "v1.1.0",
  previousHash: "h1:BBBB",
  ...overrides,
});

/**
 * A fake Octokit whose `repos.get` answers by `owner/repo`: the value of `private` for a boolean,
 * the error for an error, and a 404 for a repository that isn't listed.
 */
function fakeOctokit(repositories: Record<string, boolean | Error> = {}) {
  const get = jest.fn(async (params: { owner: string; repo: string }) => {
    const answer = repositories[`${params.owner}/${params.repo}`];
    if (answer === undefined) throw Object.assign(new Error("Not Found"), { status: 404 });
    if (answer instanceof Error) throw answer;
    return { data: { private: answer } };
  });
  return { octokit: { rest: { repos: { get } } } as unknown as Octokit, get };
}

const visibility = async (octokit: Octokit, paths: string[]) =>
  (
    await markPublicModules(
      octokit,
      paths.map((path) => change(path))
    )
  ).map((marked) => marked.public);

beforeEach(() => resetRepositoryLookups());

describe("markPublicModules", () => {
  it("marks a module on a public GitHub repository public", async () => {
    const { octokit, get } = fakeOctokit({ "google/uuid": false });

    expect(await visibility(octokit, ["github.com/google/uuid"])).toEqual([true]);
    expect(get).toHaveBeenCalledWith(lookup("google", "uuid"));
  });

  it.each([
    ["a private repository", { "corp/secret": true }],
    ["a repository that returns 404", {}],
    [
      "a repository that returns 403",
      { "corp/secret": Object.assign(new Error("x"), { status: 403 }) },
    ],
    ["a failing API", { "corp/secret": Object.assign(new Error("x"), { status: 500 }) }],
    ["a failing network", { "corp/secret": new Error("socket hang up") }],
  ])("marks a module on GitHub private for %s", async (_case, repositories) => {
    const { octokit } = fakeOctokit(repositories);

    expect(await visibility(octokit, ["github.com/corp/secret"])).toEqual([false]);
  });

  it("marks a module private when the answer has no private flag", async () => {
    const get = jest.fn(async () => ({ data: {} }));
    const octokit = { rest: { repos: { get } } } as unknown as Octokit;

    expect(await visibility(octokit, ["github.com/a/b"])).toEqual([false]);
  });

  it("asks once for a repository that holds several modules", async () => {
    const { octokit, get } = fakeOctokit({ "a/b": false });

    const result = await visibility(octokit, [
      "github.com/a/b",
      "github.com/a/b/v2",
      "github.com/a/b/sub/pkg",
    ]);

    expect(result).toEqual([true, true, true]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("asks once for a repository written in two cases, with the spelling it meets first", async () => {
    const { octokit, get } = fakeOctokit({ "Azure/azure-sdk-for-go": false });

    const result = await visibility(octokit, [
      "github.com/Azure/azure-sdk-for-go/sdk/azcore",
      "github.com/azure/azure-sdk-for-go/sdk/azidentity",
    ]);

    expect(result).toEqual([true, true]);
    expect(get.mock.calls).toEqual([[lookup("Azure", "azure-sdk-for-go")]]);
  });

  it("asks for an upper-case repository as written", async () => {
    const { octokit, get } = fakeOctokit({ "Azure/azure-sdk-for-go": false });

    await visibility(octokit, ["github.com/Azure/azure-sdk-for-go/sdk/azcore"]);

    expect(get).toHaveBeenCalledWith(lookup("Azure", "azure-sdk-for-go"));
  });

  it("keeps a repository that fails marked private for every module in it", async () => {
    const { octokit, get } = fakeOctokit({});

    const result = await visibility(octokit, ["github.com/a/b", "github.com/a/b/v2"]);

    expect(result).toEqual([false, false]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("asks once for a repository across calls", async () => {
    const { octokit, get } = fakeOctokit({ "a/b": false });

    await visibility(octokit, ["github.com/a/b"]);
    const second = await visibility(octokit, ["github.com/A/B/v2"]);

    expect(second).toEqual([true]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("keeps a repository that fails marked private in later calls", async () => {
    const { octokit, get } = fakeOctokit({});

    await visibility(octokit, ["github.com/a/b"]);
    const second = await visibility(octokit, ["github.com/a/b/v2"]);

    expect(second).toEqual([false]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("asks again for a repository after the lookups are reset", async () => {
    const { octokit, get } = fakeOctokit({ "a/b": false });
    await visibility(octokit, ["github.com/a/b"]);

    resetRepositoryLookups();
    await visibility(octokit, ["github.com/a/b"]);

    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each([
    "golang.org/x/net",
    "google.golang.org/grpc",
    "cloud.google.com/go/storage",
    "k8s.io/api",
    "sigs.k8s.io/yaml",
    "go.opentelemetry.io/otel",
    "go.uber.org/zap",
    "go.mongodb.org/mongo-driver",
    "go.yaml.in/yaml/v3",
    "go.etcd.io/bbolt",
  ])("trusts %s without a call", async (path) => {
    const { octokit, get } = fakeOctokit();

    expect(await visibility(octokit, [path])).toEqual([true]);
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    ["gopkg.in/yaml.v3", "go-yaml", "yaml"],
    ["gopkg.in/natefinch/lumberjack.v2", "natefinch", "lumberjack"],
    ["gopkg.in/check.v1-unstable", "go-check", "check"],
  ])("asks for the GitHub repository behind %s", async (path, owner, repo) => {
    const { octokit, get } = fakeOctokit({ [`${owner}/${repo}`]: false });

    expect(await visibility(octokit, [path])).toEqual([true]);
    expect(get).toHaveBeenCalledWith(lookup(owner, repo));
  });

  it("marks a gopkg.in module on a private repository private", async () => {
    const { octokit } = fakeOctokit({ "corp/internal": true });

    expect(await visibility(octokit, ["gopkg.in/corp/internal.v1"])).toEqual([false]);
  });

  it.each(["gopkg.in/yaml", "gopkg.in/a/b/c.v1", "gopkg.in/.v1", "gopkg.in/a/.v1"])(
    "marks %s private without a call",
    async (path) => {
      const { octokit, get } = fakeOctokit();

      expect(await visibility(octokit, [path])).toEqual([false]);
      expect(get).not.toHaveBeenCalled();
    }
  );

  it.each([
    "go.corp.io/x",
    "golang.org.evil.io/x",
    "evil.golang.org/x",
    "GOLANG.org/x/net",
    "k8s.io.evil.com/api",
    "github.com.evil.io/a/b",
    "GitHub.com/google/uuid",
    "bitbucket.org/a/b",
  ])("marks %s private without a call", async (path) => {
    const { octokit, get } = fakeOctokit({ "google/uuid": false, "a/b": false });

    expect(await visibility(octokit, [path])).toEqual([false]);
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    "github.com",
    "github.com/a",
    "github.com/a/",
    "github.com//b",
    "github.com/./b",
    "github.com/../b",
    "github.com/a/..",
    "github.com/a b/c",
    "github.com/a/b%2Fc",
  ])("marks %s private without a call", async (path) => {
    const { octokit, get } = fakeOctokit();

    expect(await visibility(octokit, [path])).toEqual([false]);
    expect(get).not.toHaveBeenCalled();
  });

  it("keeps the other fields and the order of each change", async () => {
    const { octokit } = fakeOctokit({ "a/b": false });
    const changes = [
      change("go.corp.io/x", { previous: undefined, previousHash: undefined }),
      change("github.com/a/b/v2", { version: "v2.0.0" }),
    ];

    const result = await markPublicModules(octokit, changes);

    expect(result).toEqual([
      {
        path: "go.corp.io/x",
        version: "v1.2.0",
        hash: "h1:AAAA",
        previous: undefined,
        previousHash: undefined,
        public: false,
      },
      {
        path: "github.com/a/b/v2",
        version: "v2.0.0",
        hash: "h1:AAAA",
        previous: "v1.1.0",
        previousHash: "h1:BBBB",
        public: true,
      },
    ]);
  });

  it("looks up only the first fifty changes and leaves the rest as they are", async () => {
    const { octokit, get } = fakeOctokit(
      Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`o/r${index}`, false]))
    );
    const changes = Array.from({ length: 51 }, (_, index) => change(`github.com/o/r${index}`));

    const result = await markPublicModules(octokit, changes);

    expect(get).toHaveBeenCalledTimes(50);
    expect(result).toHaveLength(51);
    expect(result.filter((marked) => marked.public === true)).toHaveLength(50);
    expect(result[50]).toEqual(changes[50]);
    expect(result[50].public).toBeUndefined();
  });

  it("leaves public unset for a repository it would look up once the time is up", async () => {
    const { octokit, get } = fakeOctokit({ "a/b": false });

    const [marked] = await markPublicModules(octokit, [change("github.com/a/b")], () => true);

    expect(marked.public).toBeUndefined();
    expect(marked).toEqual(change("github.com/a/b"));
    expect(get).not.toHaveBeenCalled();
  });

  it("checks the time before each lookup and stops looking up once it is up", async () => {
    const { octokit, get } = fakeOctokit({ "a/b": false, "c/d": false });
    const timeIsUp = jest.fn().mockReturnValueOnce(false).mockReturnValue(true);

    const result = await markPublicModules(
      octokit,
      [change("github.com/a/b"), change("github.com/c/d")],
      timeIsUp
    );

    expect(result.map((marked) => marked.public)).toEqual([true, undefined]);
    expect(get.mock.calls).toEqual([[lookup("a", "b")]]);
  });

  it("still marks a trusted host and a repository it already knows once the time is up", async () => {
    const { octokit, get } = fakeOctokit({ "a/b": false });
    await visibility(octokit, ["github.com/a/b"]);
    get.mockClear();

    const result = await markPublicModules(
      octokit,
      [change("golang.org/x/net"), change("github.com/A/B/v2")],
      () => true
    );

    expect(result.map((marked) => marked.public)).toEqual([true, true]);
    expect(get).not.toHaveBeenCalled();
  });

  it("returns an empty list without a call", async () => {
    const { octokit, get } = fakeOctokit();

    expect(await markPublicModules(octokit, [])).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });
});

describe("publicModulePaths", () => {
  it("returns the paths that markPublicModules marks public", async () => {
    const { octokit } = fakeOctokit({ "google/uuid": false, "corp/secret": true });

    const paths = await publicModulePaths(octokit, [
      "github.com/google/uuid",
      "github.com/corp/secret",
      "golang.org/x/net",
      "corp.example/lib",
    ]);

    expect(paths).toEqual(new Set(["github.com/google/uuid", "golang.org/x/net"]));
  });

  it("classifies every path, past the fifty that markPublicModules takes at once", async () => {
    const { octokit } = fakeOctokit(
      Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`o/r${index}`, false]))
    );
    const paths = Array.from({ length: 60 }, (_, index) => `github.com/o/r${index}`);

    expect(await publicModulePaths(octokit, paths)).toEqual(new Set(paths));
  });

  it("returns an empty set without a call", async () => {
    const { octokit, get } = fakeOctokit();

    expect(await publicModulePaths(octokit, [])).toEqual(new Set());
    expect(get).not.toHaveBeenCalled();
  });
});
