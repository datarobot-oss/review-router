import * as core from "@actions/core";
import { addActionAdvisories, addActionFacts } from "../../src/gate/action-facts";
import { WorkflowChange } from "../../src/gate/actions";
import { DependencyFacts } from "../../src/gate/dependabot";
import { Octokit } from "../../src/types";

jest.mock("@actions/core");

beforeEach(() => jest.clearAllMocks());

const OLD = "1111111111111111111111111111111111111111";
const NEW = "2222222222222222222222222222222222222222";
const OTHER = "3333333333333333333333333333333333333333";
const SIGNED_AT = "2026-11-17T22:02:13Z";
const PUBLISHED_AT = "2026-11-17T22:04:02Z";

const checkout = (over: Partial<DependencyFacts> = {}): DependencyFacts => ({
  name: "actions/checkout",
  ecosystem: "github_actions",
  dependencyType: "direct:production",
  version: "7.0.1",
  previous: "7.0.0",
  ...over,
});

const swapIn = (before: string, after: string, name = "actions/checkout"): WorkflowChange => ({
  path: ".github/workflows/ci.yml",
  status: "modified",
  patch: [
    "@@ -1 +1 @@",
    `-      - uses: ${name}@${before}`,
    `+      - uses: ${name}@${after}`,
  ].join("\n"),
});

interface Repo {
  defaultBranch?: string;
  /** Tag name to `[type, sha]`, where an annotated tag points to a tag object. */
  refs?: Record<string, [string, string]>;
  tagObjects?: Record<string, string>;
  /** Commit SHA to `verified_at`, or null for an unsigned commit. */
  commits?: Record<string, string | null>;
  releases?: Record<string, { published_at: string; immutable: boolean }>;
  /** Commit SHA to the status of a compare from the default branch. */
  compares?: Record<string, string>;
  /** A call, as `calls` records it, that fails with a 500. */
  failing?: string;
}

const notFound = () => Object.assign(new Error("Not Found"), { status: 404 });

function fakeOctokit(repo: Repo, failWith?: Error) {
  const calls: string[] = [];
  const answer = <T>(value: T | undefined) => {
    if (failWith) throw failWith;
    if (calls[calls.length - 1] === repo.failing) {
      throw Object.assign(new Error("Server Error"), { status: 500 });
    }
    if (value === undefined) throw notFound();
    return { data: value };
  };
  const octokit = {
    rest: {
      repos: {
        get: jest.fn(async () => {
          calls.push("get");
          return answer({ default_branch: repo.defaultBranch ?? "main" });
        }),
        getCommit: jest.fn(async ({ ref }: { ref: string }) => {
          calls.push(`commit ${ref}`);
          const signedAt = repo.commits?.[ref];
          return answer(
            signedAt === undefined
              ? undefined
              : { commit: { verification: { verified: signedAt !== null, verified_at: signedAt } } }
          );
        }),
        getReleaseByTag: jest.fn(async ({ tag }: { tag: string }) => {
          calls.push(`release ${tag}`);
          return answer(repo.releases?.[tag]);
        }),
        compareCommitsWithBasehead: jest.fn(async ({ basehead }: { basehead: string }) => {
          calls.push(`compare ${basehead}`);
          const status = repo.compares?.[basehead.split("...")[1]];
          return answer(status === undefined ? undefined : { status });
        }),
      },
      git: {
        getRef: jest.fn(async ({ ref }: { ref: string }) => {
          calls.push(`ref ${ref}`);
          const found = repo.refs?.[ref.replace(/^tags\//, "")];
          return answer(found && { object: { type: found[0], sha: found[1] } });
        }),
        getTag: jest.fn(async ({ tag_sha }: { tag_sha: string }) => {
          calls.push(`tag ${tag_sha}`);
          const sha = repo.tagObjects?.[tag_sha];
          return answer(sha && { object: { sha } });
        }),
      },
    },
  };
  return { octokit: octokit as unknown as Octokit, calls };
}

/** A repository where both versions are signed, released, immutable and on the default branch. */
const healthy = (): Repo => ({
  refs: { "v7.0.1": ["commit", NEW], "v7.0.0": ["commit", OLD] },
  commits: { [NEW]: SIGNED_AT, [OLD]: "2026-06-18T13:50:00Z" },
  releases: {
    "v7.0.1": { published_at: PUBLISHED_AT, immutable: true },
    "v7.0.0": { published_at: "2026-06-18T13:53:05Z", immutable: true },
  },
  compares: { [NEW]: "behind", [OLD]: "behind" },
});

async function factsFor(repo: Repo, change = swapIn(OLD, NEW), dep = checkout()) {
  const { octokit } = fakeOctokit(repo);
  const [result] = await addActionFacts(octokit, [dep], [change]);
  return result;
}

describe("addActionFacts", () => {
  it("dates a signed commit by the later of its signature and its release", async () => {
    const result = await factsFor(healthy());

    expect(result.released).toEqual({
      publishedAt: Date.parse(PUBLISHED_AT),
      provenance: false,
      action: { signed: true, immutable: true, onDefaultBranch: true, matchesTag: true },
    });
    expect(result.previousRelease).toMatchObject({
      publishedAt: Date.parse("2026-06-18T13:53:05Z"),
      action: { signed: true, immutable: true, onDefaultBranch: true },
    });
  });

  it("dates a signed commit by its signature when the release is older", async () => {
    const repo = healthy();
    repo.releases!["v7.0.1"].published_at = "2026-01-01T00:00:00Z";

    const result = await factsFor(repo);

    expect(result.released?.publishedAt).toBe(Date.parse(SIGNED_AT));
  });

  it("dates an unsigned commit by its immutable release", async () => {
    const repo = healthy();
    repo.commits![NEW] = null;

    const result = await factsFor(repo);

    expect(result.released?.publishedAt).toBe(Date.parse(PUBLISHED_AT));
    expect(result.released?.action?.signed).toBe(false);
  });

  it("leaves the age of an unsigned commit with a mutable release unknown", async () => {
    const repo = healthy();
    repo.commits![NEW] = null;
    repo.releases!["v7.0.1"].immutable = false;

    const result = await factsFor(repo);

    expect(result.released?.publishedAt).toBeUndefined();
    expect(result.released?.action).toMatchObject({ signed: false, immutable: false });
  });

  it("marks a pinned commit that the version's tag doesn't name, and ignores that release", async () => {
    const repo = healthy();
    repo.commits![OTHER] = SIGNED_AT;
    repo.compares![OTHER] = "behind";

    const result = await factsFor(repo, swapIn(OLD, OTHER));

    expect(result.released?.action).toMatchObject({ matchesTag: false, immutable: false });
    expect(result.released?.publishedAt).toBe(Date.parse(SIGNED_AT));
  });

  it("follows an annotated tag to its commit", async () => {
    const repo = healthy();
    repo.refs!["v7.0.1"] = ["tag", "a1"];
    repo.tagObjects = { a1: NEW };

    const result = await factsFor(repo);

    expect(result.released?.action?.matchesTag).toBe(true);
  });

  it("finds a tag without the v prefix", async () => {
    const repo = healthy();
    repo.refs = { "7.0.1": ["commit", NEW], "7.0.0": ["commit", OLD] };
    repo.releases = { "7.0.1": { published_at: PUBLISHED_AT, immutable: true } };

    const result = await factsFor(repo);

    expect(result.released?.action).toMatchObject({ matchesTag: true, immutable: true });
  });

  it("resolves a tag pin to the commit the tag names", async () => {
    const repo = healthy();
    repo.refs!.v7 = ["commit", NEW];
    repo.refs!.v6 = ["commit", OLD];

    const result = await factsFor(
      repo,
      swapIn("v6", "v7"),
      checkout({ version: "7", previous: "6" })
    );

    expect(result.released).toMatchObject({
      publishedAt: Date.parse(SIGNED_AT),
      action: { signed: true, matchesTag: true },
    });
  });

  it("marks a commit outside the history of the default branch", async () => {
    const repo = healthy();
    repo.compares![NEW] = "diverged";

    const result = await factsFor(repo);

    expect(result.released?.action?.onDefaultBranch).toBe(false);
  });

  it("compares with the repository's own default branch", async () => {
    const repo = { ...healthy(), defaultBranch: "trunk" };
    const { octokit, calls } = fakeOctokit(repo);

    await addActionFacts(octokit, [checkout()], [swapIn(OLD, NEW)]);

    expect(calls).toContain(`compare trunk...${NEW}`);
  });

  it("leaves the facts unknown when the pinned commit can't be read", async () => {
    const repo = healthy();
    delete repo.commits![NEW];

    const result = await factsFor(repo);

    expect(result.released).toBeUndefined();
  });

  it.each([
    ["the tag", "ref tags/v7.0.1"],
    ["the release", "release v7.0.1"],
    ["the comparison with the default branch", `compare main...${NEW}`],
  ])("leaves the facts unknown when reading %s fails", async (_what, failing) => {
    const result = await factsFor({ ...healthy(), failing });

    expect(result.released).toBeUndefined();
    expect(result.previousRelease).toMatchObject({ action: { immutable: true } });
  });

  it("logs a failed lookup but not a missing one", async () => {
    const missing = healthy();
    delete missing.commits![NEW];

    await factsFor(missing);
    expect(core.info).not.toHaveBeenCalled();

    await factsFor({ ...healthy(), failing: `commit ${NEW}` });
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining("Server Error"));
  });

  it("reads each action of a file that swaps several", async () => {
    const { octokit } = fakeOctokit(healthy());
    const change: WorkflowChange = {
      path: ".github/workflows/ci.yml",
      status: "modified",
      patch: [
        "@@ -1,2 +1,2 @@",
        `-      - uses: actions/checkout@${OLD}`,
        `-      - uses: actions/setup-node@${OLD}`,
        `+      - uses: actions/checkout@${NEW}`,
        `+      - uses: actions/setup-node@${NEW}`,
      ].join("\n"),
    };
    const deps = [checkout(), checkout({ name: "actions/setup-node" })];

    const result = await addActionFacts(octokit, deps, [change]);

    expect(result.map((dep) => dep.released?.action?.matchesTag)).toEqual([true, true]);
  });

  it.each(["checkout", "../admin", "actions/.."])(
    "looks up nothing for %j, which isn't a GitHub repository",
    async (name) => {
      const { octokit, calls } = fakeOctokit(healthy());

      await addActionFacts(octokit, [checkout({ name })], [swapIn(OLD, NEW, name)]);

      expect(calls).toEqual([]);
    }
  );

  it("looks up nothing for an action whose refs disagree between files", async () => {
    const { octokit, calls } = fakeOctokit(healthy());
    const changes = [swapIn(OLD, NEW), swapIn(OLD, OTHER)];

    const [result] = await addActionFacts(octokit, [checkout()], changes);

    expect(result.released).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("reads an action in a subdirectory under its repository", async () => {
    const dep = checkout({ name: "github/codeql-action" });

    const result = await factsFor(healthy(), swapIn(OLD, NEW, "github/codeql-action/init"), dep);

    expect(result.released?.action?.matchesTag).toBe(true);
  });

  it("looks up nothing for other ecosystems", async () => {
    const { octokit, calls } = fakeOctokit(healthy());

    await addActionFacts(octokit, [checkout({ ecosystem: "npm_and_yarn" })], [swapIn(OLD, NEW)]);

    expect(calls).toEqual([]);
  });

  it("looks up at most 10 actions", async () => {
    const deps = Array.from({ length: 12 }, (_, i) => checkout({ name: `org/action${i}` }));
    const changes = deps.map((dep) => swapIn(OLD, NEW, dep.name));
    const { octokit } = fakeOctokit(healthy());

    const result = await addActionFacts(octokit, deps, changes);

    expect(result.filter((dep) => dep.released !== undefined)).toHaveLength(10);
  });

  it("leaves every action without facts when GitHub fails, and never throws", async () => {
    const { octokit } = fakeOctokit(healthy(), Object.assign(new Error("boom"), { status: 500 }));

    const [result] = await addActionFacts(octokit, [checkout()], [swapIn(OLD, NEW)]);

    expect(result.released).toBeUndefined();
  });

  it("leaves the input dependencies as they are", async () => {
    const input = [checkout()];
    const { octokit } = fakeOctokit(healthy());

    await addActionFacts(octokit, input, [swapIn(OLD, NEW)]);

    expect(input[0].released).toBeUndefined();
  });
});

describe("addActionAdvisories", () => {
  const advisory = (id: string, ...cwes: string[]) => ({
    ghsa_id: id,
    cwes: cwes.map((cwe_id) => ({ cwe_id })),
  });

  function fakeAdvisories(answer: object[] | Error) {
    const list = jest.fn(async (params: { ecosystem: string; affects: string }) => {
      if (answer instanceof Error) throw answer;
      return { data: answer, params };
    });
    const octokit = { rest: { securityAdvisories: { listGlobalAdvisories: list } } };
    return { octokit: octokit as unknown as Octokit, list };
  }

  it("lists the advisories of the new version and marks embedded malicious code", async () => {
    const { octokit, list } = fakeAdvisories([
      advisory("GHSA-mrrh-fwg8-r2c3", "CWE-506"),
      advisory("GHSA-cxww-7g56-2vh6", "CWE-22"),
    ]);

    const [result] = await addActionAdvisories(octokit, [checkout()]);

    expect(result.advisories).toEqual(["GHSA-mrrh-fwg8-r2c3", "GHSA-cxww-7g56-2vh6"]);
    expect(result.malicious).toEqual(["GHSA-mrrh-fwg8-r2c3"]);
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ ecosystem: "actions", affects: "actions/checkout@7.0.1" })
    );
  });

  it("asks about an action in a subdirectory by its repository", async () => {
    const { octokit, list } = fakeAdvisories([]);

    await addActionAdvisories(octokit, [checkout({ name: "github/codeql-action/init" })]);

    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ affects: "github/codeql-action@7.0.1" })
    );
  });

  it("records an empty list for a version without advisories", async () => {
    const { octokit } = fakeAdvisories([]);

    const [result] = await addActionAdvisories(octokit, [checkout()]);

    expect(result).toMatchObject({ advisories: [], malicious: [] });
  });

  it("drops an ID that isn't a GitHub advisory ID", async () => {
    const { octokit } = fakeAdvisories([advisory("GHSA-x](https://evil.example)", "CWE-506")]);

    const [result] = await addActionAdvisories(octokit, [checkout()]);

    expect(result).toMatchObject({ advisories: [], malicious: [] });
  });

  it("leaves an action unchecked when GitHub fails, and never throws", async () => {
    const { octokit } = fakeAdvisories(Object.assign(new Error("boom"), { status: 500 }));

    const [result] = await addActionAdvisories(octokit, [checkout()]);

    expect(result.advisories).toBeUndefined();
    expect(result.malicious).toBeUndefined();
  });

  it("asks nothing about a name that isn't a GitHub repository", async () => {
    const { octokit, list } = fakeAdvisories([]);

    await addActionAdvisories(octokit, [checkout({ name: "../admin" })]);

    expect(list).not.toHaveBeenCalled();
  });

  it("asks nothing about other ecosystems", async () => {
    const { octokit, list } = fakeAdvisories([]);

    await addActionAdvisories(octokit, [checkout({ ecosystem: "npm_and_yarn" })]);

    expect(list).not.toHaveBeenCalled();
  });
});
