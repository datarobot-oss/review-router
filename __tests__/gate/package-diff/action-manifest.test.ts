import {
  diffManifests,
  isPinned,
  readManifest,
} from "../../../src/gate/package-diff/action-manifest";

const SHA = "08c6903cd8c0fde910a37f88322edcfb5dd907a8";
const DIGEST = `sha256:${"a".repeat(64)}`;

const node = (using: string, extra = "") =>
  `name: x\nruns:\n  using: ${using}\n  main: dist/index.js\n${extra}`;

const composite = (...uses: string[]) =>
  [
    "runs:",
    "  using: composite",
    "  steps:",
    ...uses.map((use) => `    - uses: ${use}`),
    "    - run: echo hi",
    "      shell: bash",
  ].join("\n");

describe("isPinned", () => {
  it.each([
    [`actions/setup-go@${SHA}`, true],
    ["./local/action", true],
    [`docker://alpine@${DIGEST}`, true],
    ["actions/setup-go@v6", false],
    [`actions/setup-go@${SHA.slice(0, 7)}`, false],
    [`actions/setup-go@${SHA.toUpperCase()}`, false],
    ["docker://alpine:3.20", false],
    ["actions/setup-go", false],
  ])("reads %j as pinned: %s", (use, pinned) => {
    expect(isPinned(use)).toBe(pinned);
  });
});

describe("readManifest", () => {
  it("reads the runtime, entry points, image, nested actions and token inputs", () => {
    const text = [
      "inputs:",
      "  token:",
      "    default: ${{ github.token }}",
      "  path:",
      "    default: .",
      "runs:",
      "  using: docker",
      "  image: docker://alpine:3.20",
      "  pre-entrypoint: setup.sh",
      "  post-entrypoint: cleanup.sh",
    ].join("\n");

    expect(readManifest(text)).toEqual({
      using: "docker",
      entryPoints: { "pre-entrypoint": "setup.sh", "post-entrypoint": "cleanup.sh" },
      image: "docker://alpine:3.20",
      uses: [],
      tokenInputs: ["token"],
    });
  });

  it("reads the pre and post entry points of a JavaScript action", () => {
    const text = node("node24", "  pre: dist/setup.js\n  post: dist/cleanup.js\n");

    expect(readManifest(text).entryPoints).toEqual({
      pre: "dist/setup.js",
      post: "dist/cleanup.js",
    });
  });

  it("reads the nested actions of a composite action", () => {
    expect(readManifest(composite("actions/setup-go@v6", "./inner")).uses).toEqual([
      "actions/setup-go@v6",
      "./inner",
    ]);
  });

  it("lists a nested action that several steps use once", () => {
    expect(readManifest(composite("actions/setup-go@v6", "actions/setup-go@v6")).uses).toEqual([
      "actions/setup-go@v6",
    ]);
  });

  it.each([
    ["no runs section", "name: x"],
    ["a runs section that isn't a map", "runs: node24"],
    ["a document that isn't a map", "- a\n- b"],
  ])("rejects %s", (_what, text) => {
    expect(() => readManifest(text)).toThrow("no runs section");
  });

  it("rejects text that isn't YAML", () => {
    expect(() => readManifest("runs: [")).toThrow();
  });
});

describe("diffManifests", () => {
  it("reports nothing for a manifest that only changed its description", () => {
    const before = readManifest(node("node24"));
    const after = readManifest(`description: new\n${node("node24")}`);

    expect(diffManifests(before, after)).toEqual({
      newEntryPoints: [],
      newUses: [],
      unpinnedUses: [],
      newTokenInputs: [],
    });
  });

  it("reports a runtime change", () => {
    const diff = diffManifests(readManifest(node("node20")), readManifest(node("node24")));

    expect(diff.using).toEqual({ before: "node20", after: "node24" });
  });

  it("reports an entry point the previous version didn't have", () => {
    const before = readManifest(node("node24", "  post: dist/post.js\n"));
    const after = readManifest(node("node24", "  pre: dist/pre.js\n  post: dist/post.js\n"));

    expect(diffManifests(before, after).newEntryPoints).toEqual([
      { name: "pre", path: "dist/pre.js" },
    ]);
  });

  it("reports a changed image and an image not pinned to a digest", () => {
    const before = readManifest(`runs:\n  using: docker\n  image: docker://alpine@${DIGEST}`);
    const after = readManifest("runs:\n  using: docker\n  image: docker://alpine:3.20");

    expect(diffManifests(before, after).image).toEqual({
      before: `docker://alpine@${DIGEST}`,
      after: "docker://alpine:3.20",
      pinned: false,
    });
  });

  it("reports an unchanged image only when it isn't pinned", () => {
    const pinned = readManifest(`runs:\n  using: docker\n  image: docker://alpine@${DIGEST}`);
    const tagged = readManifest("runs:\n  using: docker\n  image: docker://alpine:3.20");

    expect(diffManifests(pinned, pinned).image).toBeUndefined();
    expect(diffManifests(tagged, tagged).image).toEqual({
      after: "docker://alpine:3.20",
      pinned: false,
    });
  });

  it("reads a Dockerfile in the repository as pinned, since it ships with the commit", () => {
    const manifest = readManifest("runs:\n  using: docker\n  image: Dockerfile");

    expect(diffManifests(manifest, manifest).image).toBeUndefined();
  });

  it("reports new nested actions, and every nested action not pinned to a commit", () => {
    const before = readManifest(composite("actions/setup-go@v5"));
    const after = readManifest(composite("actions/setup-go@v6", `actions/cache@${SHA}`));

    expect(diffManifests(before, after)).toMatchObject({
      newUses: ["actions/setup-go@v6", `actions/cache@${SHA}`],
      unpinnedUses: ["actions/setup-go@v6"],
    });
  });

  it("reports an input that newly defaults to the workflow token", () => {
    const withInput = (value: string) =>
      readManifest(`inputs:\n  token:\n    default: ${value}\n${node("node24")}`);

    const diff = diffManifests(withInput("''"), withInput("${{ github.token }}"));

    expect(diff.newTokenInputs).toEqual(["token"]);
  });

  it("leaves out an input that already defaulted to the workflow token", () => {
    const manifest = readManifest(
      `inputs:\n  token:\n    default: \${{ github.token }}\n${node("node24")}`
    );

    expect(diffManifests(manifest, manifest).newTokenInputs).toEqual([]);
  });

  it("reports everything as new without a previous manifest", () => {
    const after = readManifest(composite("actions/setup-go@v6"));

    expect(diffManifests(undefined, after)).toMatchObject({
      using: { after: "composite" },
      newUses: ["actions/setup-go@v6"],
    });
  });
});
