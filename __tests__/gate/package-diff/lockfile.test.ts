import {
  changedPackages,
  LockChange,
  mergeChanges,
  resolvedElsewhere,
} from "../../../src/gate/package-diff/lockfile";

const REGISTRY = "https://registry.npmjs.org";

const entry = (name: string, version: string, over: object = {}) => ({
  version,
  resolved: `${REGISTRY}/${name}/-/${name.split("/").pop()}-${version}.tgz`,
  ...over,
});

const lockfile = (packages: Record<string, object>) =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: { "": { name: "root", version: "1.0.0" }, ...packages },
  });

const change = (over: Partial<LockChange> & Pick<LockChange, "name" | "version">): LockChange => ({
  fromPublicRegistry: true,
  ...over,
});

describe("changedPackages", () => {
  it("lists packages whose version changed", () => {
    const base = lockfile({ "node_modules/a": entry("a", "1.0.0") });
    const head = lockfile({ "node_modules/a": entry("a", "1.1.0") });

    expect(changedPackages(base, head)).toEqual([
      { name: "a", previous: "1.0.0", version: "1.1.0", fromPublicRegistry: true },
    ]);
  });

  it("lists a package new to the lockfile without a previous version", () => {
    const base = lockfile({ "node_modules/a": entry("a", "1.0.0") });
    const head = lockfile({
      "node_modules/a": entry("a", "1.0.0"),
      "node_modules/b": entry("b", "2.0.0"),
    });

    expect(changedPackages(base, head)).toEqual([
      { name: "b", previous: undefined, version: "2.0.0", fromPublicRegistry: true },
    ]);
  });

  it("takes the name after the last node_modules", () => {
    const head = lockfile({ "node_modules/x/node_modules/@s/y": entry("@s/y", "1.0.0") });

    expect(changedPackages(undefined, head)?.map((c) => c.name)).toEqual(["@s/y"]);
  });

  it("takes the name of an aliased package from its name field", () => {
    const head = lockfile({
      "node_modules/short": entry("real-name", "1.0.0", { name: "real-name" }),
    });

    expect(changedPackages(undefined, head)?.map((c) => c.name)).toEqual(["real-name"]);
  });

  it("marks a package resolved from another registry", () => {
    const head = lockfile({
      "node_modules/a": { version: "1.0.0", resolved: "https://npm.corp.example/a.tgz" },
    });

    expect(changedPackages(undefined, head)).toEqual([
      { name: "a", previous: undefined, version: "1.0.0", fromPublicRegistry: false },
    ]);
  });

  it("marks a package that names no registry", () => {
    const head = lockfile({ "node_modules/a": { version: "1.0.0" } });

    expect(changedPackages(undefined, head)?.map((c) => c.fromPublicRegistry)).toEqual([false]);
  });

  it("marks a previous version that the base resolved from another registry", () => {
    const base = lockfile({
      "node_modules/@corp/x": {
        version: "1.0.0",
        resolved: "https://npm.corp.example/@corp/x/-/x-1.0.0.tgz",
      },
    });
    const head = lockfile({ "node_modules/@corp/x": entry("@corp/x", "1.1.0") });

    expect(changedPackages(base, head)).toEqual([
      {
        name: "@corp/x",
        previous: "1.0.0",
        version: "1.1.0",
        fromPublicRegistry: true,
        previousElsewhere: true,
      },
    ]);
  });

  it("does not mark a previous version from a base entry without a resolved URL", () => {
    const base = lockfile({ "node_modules/a": { version: "1.0.0" } });
    const head = lockfile({ "node_modules/a": entry("a", "1.1.0") });

    expect(changedPackages(base, head)).toStrictEqual([
      { name: "a", previous: "1.0.0", version: "1.1.0", fromPublicRegistry: true },
    ]);
  });

  it("leaves out the root entry, links, workspace folders and unchanged packages", () => {
    const base = lockfile({ "node_modules/same": entry("same", "1.0.0") });
    const head = lockfile({
      "node_modules/same": entry("same", "1.0.0"),
      "node_modules/linked": { resolved: "packages/linked", link: true },
      "packages/linked": { version: "0.1.0" },
      "node_modules/changed": entry("changed", "3.0.0"),
    });

    expect(changedPackages(base, head)?.map((c) => c.name)).toEqual(["changed"]);
  });

  it("leaves out a package that only moved in the tree", () => {
    const base = lockfile({ "node_modules/c": entry("c", "1.0.0") });
    const head = lockfile({ "node_modules/a/node_modules/c": entry("c", "1.0.0") });

    expect(changedPackages(base, head)).toEqual([]);
  });

  it("takes the previous version from the same place in the tree", () => {
    const base = lockfile({
      "node_modules/c": entry("c", "1.0.0"),
      "node_modules/a/node_modules/c": entry("c", "2.0.0"),
    });
    const head = lockfile({
      "node_modules/c": entry("c", "3.0.0"),
      "node_modules/a/node_modules/c": entry("c", "2.0.0"),
    });

    expect(changedPackages(base, head)).toEqual([
      { name: "c", previous: "1.0.0", version: "3.0.0", fromPublicRegistry: true },
    ]);
  });

  it("takes the previous version from the hoisted copy when a nested copy is new", () => {
    const base = lockfile({ "node_modules/minimatch": entry("minimatch", "10.0.3") });
    const head = lockfile({
      "node_modules/minimatch": entry("minimatch", "10.0.3"),
      "node_modules/eslint/node_modules/minimatch": entry("minimatch", "11.0.9"),
    });

    expect(changedPackages(base, head)).toEqual([
      { name: "minimatch", previous: "10.0.3", version: "11.0.9", fromPublicRegistry: true },
    ]);
  });

  it("prefers the hoisted copy to the first nested copy of the base", () => {
    const base = lockfile({
      "node_modules/a/node_modules/c": entry("c", "1.0.0"),
      "node_modules/c": entry("c", "2.0.0"),
    });
    const head = lockfile({
      "node_modules/a/node_modules/c": entry("c", "1.0.0"),
      "node_modules/c": entry("c", "2.0.0"),
      "node_modules/z/node_modules/c": entry("c", "3.0.0"),
    });

    expect(changedPackages(base, head)?.map((c) => c.previous)).toEqual(["2.0.0"]);
  });

  it("takes the previous version from the first base key in sorted order without a hoisted copy", () => {
    const base = lockfile({
      "node_modules/m/node_modules/c": entry("c", "2.0.0"),
      "node_modules/a/node_modules/c": entry("c", "1.0.0"),
    });
    const head = lockfile({
      "node_modules/m/node_modules/c": entry("c", "2.0.0"),
      "node_modules/a/node_modules/c": entry("c", "1.0.0"),
      "node_modules/z/node_modules/c": entry("c", "3.0.0"),
    });

    expect(changedPackages(base, head)?.map((c) => c.previous)).toEqual(["1.0.0"]);
  });

  it("lists a version that appears in several places once", () => {
    const head = lockfile({
      "node_modules/c": entry("c", "1.0.0"),
      "node_modules/a/node_modules/c": entry("c", "1.0.0"),
    });

    expect(changedPackages(undefined, head)).toHaveLength(1);
  });

  it("gives undefined for a lockfile without packages", () => {
    const head = JSON.stringify({ lockfileVersion: 1, dependencies: {} });

    expect(changedPackages(undefined, head)).toBeUndefined();
  });

  it("treats a missing base as empty", () => {
    const head = lockfile({
      "node_modules/a": entry("a", "1.0.0"),
      "node_modules/b": entry("b", "2.0.0"),
    });

    expect(changedPackages(undefined, head)?.map((c) => [c.name, c.previous])).toEqual([
      ["a", undefined],
      ["b", undefined],
    ]);
  });

  it("treats a base without packages as empty", () => {
    const base = JSON.stringify({ lockfileVersion: 1, dependencies: {} });
    const head = lockfile({ "node_modules/a": entry("a", "1.0.0") });

    expect(changedPackages(base, head)?.map((c) => c.name)).toEqual(["a"]);
  });

  it("keeps a crafted name as it is", () => {
    const head = lockfile({ "node_modules/../../x": entry("x", "1.0.0") });

    expect(changedPackages(undefined, head)?.map((c) => c.name)).toEqual(["../../x"]);
  });

  it("fails with a plain message for a head that isn't JSON", () => {
    expect(() => changedPackages(undefined, "<<<<<<< HEAD")).toThrow(
      "The head package-lock.json is not valid JSON."
    );
  });

  it("fails with a plain message for a base that isn't JSON", () => {
    expect(() => changedPackages("{", lockfile({}))).toThrow(
      "The base package-lock.json is not valid JSON."
    );
  });
});

describe("resolvedElsewhere", () => {
  const corp = (name: string, over: object = {}) => ({
    version: "1.0.0",
    resolved: `https://npm.corp.example/${name}/-/${name.split("/").pop()}-1.0.0.tgz`,
    ...over,
  });

  it("holds the name and the scope of a scoped package resolved from another registry", () => {
    const head = lockfile({ "node_modules/@corp/a": corp("@corp/a") });

    expect(resolvedElsewhere(head)).toEqual(new Set(["@corp/a", "@corp/"]));
  });

  it("holds the name of an unscoped package resolved from another registry", () => {
    const head = lockfile({ "node_modules/internal": corp("internal") });

    expect(resolvedElsewhere(head)).toEqual(new Set(["internal"]));
  });

  it("takes the name of an aliased package from its name field", () => {
    const head = lockfile({ "node_modules/short": corp("real", { name: "@corp/real" }) });

    expect(resolvedElsewhere(head)).toEqual(new Set(["@corp/real", "@corp/"]));
  });

  it("leaves out a package resolved from the public registry", () => {
    const head = lockfile({ "node_modules/a": entry("a", "1.0.0") });

    expect(resolvedElsewhere(head)).toEqual(new Set());
  });

  it("leaves out an entry that has no resolved URL", () => {
    const head = lockfile({
      "node_modules/a": { version: "1.0.0" },
      "node_modules/b": { version: "1.0.0", resolved: 7 },
    });

    expect(resolvedElsewhere(head)).toEqual(new Set());
  });

  it("leaves out the root, links and entries outside node_modules", () => {
    const head = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "root", version: "1.0.0", resolved: "https://npm.corp.example/root.tgz" },
        "node_modules/link": { resolved: "packages/link", link: true },
        "packages/app": corp("app"),
      },
    });

    expect(resolvedElsewhere(head)).toEqual(new Set());
  });

  it("is empty for a lockfile without a packages map", () => {
    expect(resolvedElsewhere(JSON.stringify({ lockfileVersion: 1, dependencies: {} }))).toEqual(
      new Set()
    );
  });

  it("fails with a plain message for a head that isn't JSON", () => {
    expect(() => resolvedElsewhere("<<<<<<< HEAD")).toThrow(
      "The head package-lock.json is not valid JSON."
    );
  });
});

describe("mergeChanges", () => {
  it("merges two lockfiles' changes once", () => {
    const first = [change({ name: "a", previous: "1.0.0", version: "1.1.0" })];
    const second = [
      change({ name: "a", previous: "1.0.0", version: "1.1.0" }),
      change({ name: "b", version: "2.0.0" }),
    ];

    expect(mergeChanges([first, second])).toEqual([
      change({ name: "a", previous: "1.0.0", version: "1.1.0" }),
      change({ name: "b", version: "2.0.0" }),
    ]);
  });

  it("keeps changes that differ in the previous version", () => {
    const merged = mergeChanges([
      [change({ name: "a", previous: "1.0.0", version: "2.0.0" })],
      [change({ name: "a", previous: "1.5.0", version: "2.0.0" })],
    ]);

    expect(merged).toHaveLength(2);
  });

  it("gives an empty list for no lists", () => {
    expect(mergeChanges([])).toEqual([]);
  });
});
