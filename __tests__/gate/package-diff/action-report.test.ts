import { WorkflowChange } from "../../../src/gate/actions";
import { DependencyFacts } from "../../../src/gate/dependabot";
import { describeActionDiffs } from "../../../src/gate/package-diff/action-report";
import { resetPackageDiffClock } from "../../../src/gate/package-diff/format";
import { Octokit } from "../../../src/types";

const OLD = "1111111111111111111111111111111111111111";
const NEW = "2222222222222222222222222222222222222222";

const checkout = (over: Partial<DependencyFacts> = {}): DependencyFacts => ({
  name: "actions/checkout",
  ecosystem: "github_actions",
  dependencyType: "direct:production",
  version: "7.0.1",
  previous: "7.0.0",
  ...over,
});

const swapIn = (name = "actions/checkout", before = OLD, after = NEW): WorkflowChange => ({
  path: ".github/workflows/ci.yml",
  status: "modified",
  patch: `@@ -1 +1 @@\n-      - uses: ${name}@${before}\n+      - uses: ${name}@${after}`,
});

const node = (using: string) => `runs:\n  using: ${using}\n  main: dist/index.js\n`;

interface Repo {
  /** `ref:path` to file content. */
  files?: Record<string, string>;
  changed?: string[];
  /** The status of the comparison from the old ref to the new one. */
  status?: string;
  /** The files of the comparison from the new ref to the old one. */
  reverse?: string[];
  failing?: "content" | "compare";
}

function fakeOctokit(repo: Repo) {
  const fail = () => Object.assign(new Error("Server Error"), { status: 500 });
  const calls: string[] = [];
  const octokit = {
    rest: {
      repos: {
        getContent: jest.fn(async ({ path, ref }: { path: string; ref: string }) => {
          calls.push(`content ${ref}:${path}`);
          if (repo.failing === "content") throw fail();
          const content = repo.files?.[`${ref}:${path}`];
          if (content === undefined) throw Object.assign(new Error("Not Found"), { status: 404 });
          return { data: content };
        }),
        compareCommitsWithBasehead: jest.fn(async ({ basehead }: { basehead: string }) => {
          calls.push(`compare ${basehead}`);
          if (repo.failing === "compare") throw fail();
          const backwards = basehead.startsWith(NEW);
          const files = (backwards ? repo.reverse : repo.changed) ?? [];
          return {
            data: {
              status: backwards ? "ahead" : (repo.status ?? "ahead"),
              files: files.map((filename) => ({ filename })),
            },
          };
        }),
      },
    },
  };
  return { octokit: octokit as unknown as Octokit, calls };
}

async function report(repo: Repo, deps = [checkout()], changes = [swapIn()]) {
  const { octokit } = fakeOctokit(repo);
  return describeActionDiffs(octokit, deps, changes);
}

beforeEach(() => resetPackageDiffClock());

describe("describeActionDiffs", () => {
  it("reports the files changed and what changed in action.yml", async () => {
    const result = await report({
      files: { [`${OLD}:action.yml`]: node("node20"), [`${NEW}:action.yml`]: node("node24") },
      changed: ["action.yml", "dist/index.js"],
    });

    expect(result).toContain("## GitHub Actions diff");
    expect(result).toContain("### `actions/checkout` 7.0.0 → 7.0.1");
    expect(result).toContain(
      "- 2 files changed between `1111111` and `2222222`: `action.yml`, `dist/index.js`."
    );
    expect(result).toContain("- Runtime changed: `node20` → `node24`.");
  });

  it("says so when action.yml has nothing to report", async () => {
    const result = await report({
      files: { [`${OLD}:action.yml`]: node("node24"), [`${NEW}:action.yml`]: node("node24") },
    });

    expect(result).toContain(
      "- No change to the runtime, entry points, image, nested actions or token inputs."
    );
    expect(result).toContain("- No file changed between `1111111` and `2222222`.");
  });

  it("lists entry points, the image, nested actions and token inputs", async () => {
    const after = [
      "inputs:",
      "  token:",
      "    default: ${{ github.token }}",
      "runs:",
      "  using: composite",
      "  steps:",
      "    - uses: actions/setup-go@v6",
    ].join("\n");
    const result = await report({
      files: { [`${OLD}:action.yml`]: node("node24"), [`${NEW}:action.yml`]: after },
    });

    expect(result).toContain("- New nested actions: `actions/setup-go@v6`.");
    expect(result).toContain("- Nested actions not pinned to a commit SHA: `actions/setup-go@v6`.");
    expect(result).toContain("- New inputs that default to the workflow token: `token`.");
  });

  it("reports a new entry point and an image without a digest", async () => {
    const after =
      "runs:\n  using: docker\n  image: docker://alpine:3.20\n  post-entrypoint: x.sh\n";
    const result = await report({
      files: {
        [`${OLD}:action.yml`]: "runs:\n  using: docker\n  image: Dockerfile\n",
        [`${NEW}:action.yml`]: after,
      },
    });

    expect(result).toContain("- New `post-entrypoint` entry point: `x.sh`.");
    expect(result).toContain(
      "- Docker image changed: `Dockerfile` → `docker://alpine:3.20`, not pinned to a digest."
    );
  });

  it("falls back to action.yaml", async () => {
    const result = await report({
      files: { [`${OLD}:action.yaml`]: node("node20"), [`${NEW}:action.yaml`]: node("node24") },
    });

    expect(result).toContain("- Runtime changed: `node20` → `node24`.");
  });

  it("reads the action.yml of each subdirectory the workflows use", async () => {
    const dep = checkout({ name: "github/codeql-action" });
    const changes = [swapIn("github/codeql-action/init"), swapIn("github/codeql-action/analyze")];
    const result = await report(
      {
        files: {
          [`${OLD}:init/action.yml`]: node("node20"),
          [`${NEW}:init/action.yml`]: node("node24"),
          [`${OLD}:analyze/action.yml`]: node("node24"),
          [`${NEW}:analyze/action.yml`]: node("node24"),
        },
      },
      [dep],
      changes
    );

    expect(result).toContain("- `init/action.yml`: Runtime changed: `node20` → `node24`.");
    expect(result).toContain(
      "- `analyze/action.yml`: No change to the runtime, entry points, image, nested actions or token inputs."
    );
  });

  it("reports every fact of a new action.yml as new", async () => {
    const result = await report({ files: { [`${NEW}:action.yml`]: node("node24") } });

    expect(result).toContain("- Runtime: `node24`.");
  });

  it("says when the new version has no action.yml", async () => {
    const result = await report({ files: {} });

    expect(result).toContain("- No `action.yml` or `action.yaml` at `2222222`.");
  });

  it("says why action.yml can't be read", async () => {
    const result = await report({ failing: "content" });

    expect(result).toContain("- `action.yml` not checked: `Server Error`");
  });

  it("says why action.yml can't be parsed", async () => {
    const result = await report({ files: { [`${NEW}:action.yml`]: "name: x" } });

    expect(result).toContain("- `action.yml` not checked: `no runs section`");
  });

  it("names action.yaml when that is the file that can't be parsed", async () => {
    const result = await report({ files: { [`${NEW}:action.yaml`]: "name: x" } });

    expect(result).toContain("- `action.yaml` not checked: `no runs section`");
  });

  it("doesn't parse an action.yml over 1 MiB", async () => {
    const large = node("node24") + "#".repeat(1024 * 1024);

    const result = await report({ files: { [`${NEW}:action.yml`]: large } });

    expect(result).toContain("- `action.yml` not checked: `over the 1 MiB limit`");
  });

  it("reads at most 3 subdirectories and names the rest", async () => {
    const dep = checkout({ name: "github/codeql-action" });
    const changes = ["analyze", "autobuild", "init", "upload-sarif"].map((path) =>
      swapIn(`github/codeql-action/${path}`)
    );
    const { octokit, calls } = fakeOctokit({});

    const result = await describeActionDiffs(octokit, [dep], changes);

    expect(result).toContain("- Not checked, past the limit of 3 directories: `upload-sarif/`.");
    expect(calls.some((call) => call.includes("upload-sarif"))).toBe(false);
  });

  it("reads no action.yml for a reusable workflow", async () => {
    const workflow = "actions/checkout/.github/workflows/reusable.yml";
    const { octokit, calls } = fakeOctokit({ files: {} });

    await describeActionDiffs(octokit, [checkout()], [swapIn(workflow)]);

    expect(calls.filter((call) => call.startsWith("content"))).toEqual([]);
  });

  it("lists the reverse comparison alone when the new ref is behind", async () => {
    const result = await report({ files: {}, status: "behind", reverse: ["init/action.yml"] });

    expect(result).toContain(
      "- 1 file changed between `1111111` and `2222222`: `init/action.yml`."
    );
  });

  it("shows a version with markdown in it as code", async () => {
    const result = await report({ files: {} }, [checkout({ version: "7__bold__" })]);

    expect(result).toContain("### `actions/checkout` 7.0.0 → `7__bold__`");
  });

  it("reads an action that shares a file with an action without a version", async () => {
    const change: WorkflowChange = {
      path: ".github/workflows/ci.yml",
      status: "modified",
      patch: [
        "@@ -1,2 +1,2 @@",
        `-      - uses: actions/checkout@${OLD}`,
        `-      - uses: actions/cache@${OLD}`,
        `+      - uses: actions/checkout@${NEW}`,
        `+      - uses: actions/cache@${NEW}`,
      ].join("\n"),
    };
    const deps = [checkout(), checkout({ name: "actions/cache", version: undefined })];

    const result = await report({ files: {} }, deps, [change]);

    expect(result).toContain("### `actions/checkout` 7.0.0 → 7.0.1");
  });

  it("says why the changed files can't be listed", async () => {
    const result = await report({ files: {}, failing: "compare" });

    expect(result).toContain("- Changed files not checked: `Server Error`");
  });

  it("counts the files under .github/ and lists the others", async () => {
    const result = await report({
      files: {},
      changed: [".github/workflows/ci.yml", ".github/dependabot.yml", "dist/index.js"],
    });

    expect(result).toContain(
      "- 3 files changed between `1111111` and `2222222`, 2 of them under `.github/`: `dist/index.js`."
    );
  });

  it("adds the files of the reverse comparison when the new ref isn't ahead", async () => {
    const { octokit, calls } = fakeOctokit({
      files: {},
      status: "diverged",
      changed: ["a.js"],
      reverse: ["a.js", "b.js"],
    });

    const result = await describeActionDiffs(octokit, [checkout()], [swapIn()]);

    expect(result).toContain("- 2 files changed between `1111111` and `2222222`: `a.js`, `b.js`.");
    expect(calls).toContain(`compare ${NEW}...${OLD}`);
  });

  it("compares once when the new ref is ahead", async () => {
    const { octokit, calls } = fakeOctokit({ files: {}, changed: ["a.js"] });

    await describeActionDiffs(octokit, [checkout()], [swapIn()]);

    expect(calls.filter((call) => call.startsWith("compare"))).toEqual([`compare ${OLD}...${NEW}`]);
  });

  it("marks a list of changed files that GitHub cut short", async () => {
    const changed = Array.from({ length: 300 }, (_, i) => `f${i}`);

    const result = await report({ files: {}, changed });

    expect(result).toContain("- 300 or more files changed between");
  });

  it("names tag refs as they are", async () => {
    const result = await report(
      { files: {} },
      [checkout()],
      [swapIn("actions/checkout", "v7.0.0", "v7.0.1")]
    );

    expect(result).toContain("- No `action.yml` or `action.yaml` at `v7.0.1`.");
  });

  it("lists the actions without one ref pair as not checked", async () => {
    const changes = [
      swapIn(),
      swapIn("actions/checkout", OLD, "3333333333333333333333333333333333333333"),
    ];

    const result = await report({}, [checkout()], changes);

    expect(result).toContain(
      "Not checked, the workflows don't move the action from one ref to one other: `actions/checkout`."
    );
  });

  it("stops reading once the time limit has passed", async () => {
    let reads = 0;
    const now = () => (reads++ === 0 ? 0 : 300_001);
    const { octokit, calls } = fakeOctokit({});

    const result = await describeActionDiffs(octokit, [checkout()], [swapIn()], { now });

    expect(result).toContain("- Changed files not checked: `the time limit for package diffs");
    expect(calls).toEqual([]);
  });

  it("checks at most 10 actions", async () => {
    const deps = Array.from({ length: 12 }, (_, i) => checkout({ name: `org/action${i}` }));
    const changes = deps.map((dep) => swapIn(dep.name));
    const { octokit, calls } = fakeOctokit({});

    const result = await describeActionDiffs(octokit, deps, changes);

    expect(result).toContain("2 more actions were not checked.");
    expect(calls.filter((call) => call.startsWith("compare"))).toHaveLength(10);
  });

  it("reads nothing for an action name that isn't a GitHub repository", async () => {
    const { octokit, calls } = fakeOctokit({});

    await describeActionDiffs(octokit, [checkout({ name: "../admin" })], [swapIn("../admin")]);

    expect(calls).toEqual([]);
  });

  it("returns undefined without an Actions update", async () => {
    const result = await report({}, [checkout({ ecosystem: "npm_and_yarn" })]);

    expect(result).toBeUndefined();
  });
});
