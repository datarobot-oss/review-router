import * as fs from "fs";
import * as path from "path";
import {
  ActionCommit,
  DependencyFacts,
  deriveUpdateType,
  evaluateDependencies,
  isPrerelease,
  parseDependencies,
} from "../../src/gate/dependabot";
import { DependabotPolicy, parsePolicy } from "../../src/gate/policy";

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, "../fixtures/dependabot", `${name}.txt`), "utf8");

describe("parseDependencies", () => {
  it("reads one dependency with its versions, type, update type and group", () => {
    expect(parseDependencies([fixture("npm-group-single")], "npm_and_yarn")).toEqual([
      {
        name: "@aws-sdk/client-s3",
        ecosystem: "npm_and_yarn",
        dependencyType: "direct:production",
        updateType: "minor",
        group: "aws-sdk",
        version: "3.1157.0",
        previous: "3.1153.0",
      },
    ]);
  });

  it("reads every dependency of a grouped update", () => {
    const deps = parseDependencies([fixture("npm-group-three")], "npm_and_yarn");
    expect(deps.map((d) => d.name)).toEqual([
      "@typescript-eslint/eslint-plugin",
      "@typescript-eslint/parser",
      "typescript-eslint",
    ]);
    expect(deps.every((d) => d.dependencyType === "direct:development")).toBe(true);
    expect(deps.every((d) => d.updateType === "patch")).toBe(true);
    expect(deps.map((d) => d.previous)).toEqual(["8.72.0", "8.72.0", "8.72.0"]);
  });

  it("reads the previous version of a single bump, without the trailing period", () => {
    const [dep] = parseDependencies([fixture("pip-minor")], "pip");
    expect(dep).toMatchObject({ name: "pypdf", previous: "6.20.1", version: "6.21.2" });
  });

  it("leaves the update type empty when the metadata has none", () => {
    const [dep] = parseDependencies([fixture("pip-no-update-type")], "pip");
    expect(dep.updateType).toBeUndefined();
    expect(dep).toMatchObject({ previous: "6.21.2", version: "6.21.4" });
  });

  it("reads a major bump of a GitHub Action", () => {
    const [dep] = parseDependencies([fixture("actions-major")], "github_actions");
    expect(dep).toMatchObject({ name: "actions/checkout", updateType: "major", previous: "4.2.2" });
  });

  it("collects the dependencies of every commit", () => {
    const deps = parseDependencies([fixture("pip-minor"), fixture("actions-major")], "pip");
    expect(deps.map((d) => d.name)).toEqual(["pypdf", "actions/checkout"]);
  });

  it("returns nothing for a message without a metadata block", () => {
    expect(parseDependencies(["Bump pypdf\n\nBumps pypdf from 1.0.0 to 1.0.1."], "pip")).toEqual(
      []
    );
  });

  it("returns nothing when the metadata block is not valid YAML", () => {
    const broken =
      "Bumps x from 1.0.0 to 1.0.1.\n\n---\nupdated-dependencies:\n- dependency-name: [oops\n...\n";
    expect(parseDependencies([broken], "pip")).toEqual([]);
  });

  it("returns nothing when the metadata is not a list of dependencies", () => {
    expect(parseDependencies(["---\nupdated-dependencies: nope\n...\n"], "pip")).toEqual([]);
  });

  it("does not guess the previous version when one name has two different bumps to the same version", () => {
    const message = [
      "Updates `x` from 1.0.0 to 1.0.2",
      "Updates `x` from 1.0.1 to 1.0.2",
      "",
      "---",
      "updated-dependencies:",
      "- dependency-name: x",
      "  dependency-version: 1.0.2",
      "  dependency-type: direct:production",
      "...",
    ].join("\n");
    expect(parseDependencies([message], "pip")[0].previous).toBeUndefined();
  });

  it("keeps a version such as 1.10 as written, not as the number 1.1", () => {
    const message =
      "---\nupdated-dependencies:\n- dependency-name: x\n  dependency-version: 1.10\n...\n";
    expect(parseDependencies([message], "pip")[0].version).toBe("1.10");
  });

  it("keeps a numeric package name as text", () => {
    const message =
      "---\nupdated-dependencies:\n- dependency-name: 123\n  dependency-version: 1.0.1\n...\n";
    expect(parseDependencies([message], "pip")[0].name).toBe("123");
  });

  it.each([
    ["a scalar entry", "- ok-one\n- dependency-name: fine\n  dependency-version: 1.0.1"],
    [
      "an entry without a name",
      "- dependency-version: 2.0.0\n  update-type: version-update:semver-major\n- dependency-name: fine\n  dependency-version: 1.0.1",
    ],
    [
      "an entry whose name is a list",
      "- dependency-name: [a, b]\n- dependency-name: fine\n  dependency-version: 1.0.1",
    ],
    ["an empty list", "[]"],
  ])("returns nothing for the whole commit when it holds %s", (_label, entries) => {
    const message = `---\nupdated-dependencies:\n${entries}\n...\n`;
    expect(parseDependencies([message], "pip")).toEqual([]);
  });

  it("returns nothing for the whole pull request when one commit lists no dependency", () => {
    const empty = "---\nupdated-dependencies: []\n...\n";
    expect(parseDependencies([fixture("pip-minor"), empty], "pip")).toEqual([]);
  });

  it("returns nothing for the whole pull request when one commit has no readable metadata", () => {
    const good = fixture("pip-minor");
    expect(parseDependencies([good, "A commit with no metadata"], "pip")).toEqual([]);
    expect(parseDependencies(["A commit with no metadata", good], "pip")).toEqual([]);
  });

  it("keeps a missing dependency type as an empty string, so no allow-list matches it", () => {
    const message =
      "---\nupdated-dependencies:\n- dependency-name: x\n  dependency-version: 1.0.1\n...\n";
    expect(parseDependencies([message], "pip")[0].dependencyType).toBe("");
  });
});

describe("deriveUpdateType", () => {
  it.each([
    ["1.2.3", "1.2.4", "patch"],
    ["1.2.3", "1.3.0", "minor"],
    ["1.2.3", "2.0.0", "major"],
    ["8.72.0", "8.72.1", "patch"],
    ["v1.2.3", "v1.4.0", "minor"],
    ["1.2", "1.3", "minor"],
    ["1.2", "2.0", "major"],
    ["3.1153.0", "3.1157.0", "minor"],
    ["1.0.0-rc.1", "1.0.1", "patch"],
  ])("reads %s to %s as %s", (from, to, expected) => {
    expect(deriveUpdateType(from, to)).toBe(expected);
  });

  it.each([
    [undefined, "1.0.0"],
    ["1.0.0", undefined],
    ["abc", "def"],
    ["1.0.0", "1.0.0"],
    ["2.0.0", "1.9.9"],
  ])("returns nothing for %s to %s", (from, to) => {
    expect(deriveUpdateType(from, to)).toBeUndefined();
  });
});

describe("isPrerelease", () => {
  it.each([
    "1.0.0-rc.1",
    "2.0.0-beta",
    "1.2.3-alpha.2",
    "2.0.0b1",
    "1.0.0a1",
    "2.0.0rc1",
    "2.0.0c1",
    "1.2.3.dev4",
    "1.0.0-next.3",
    "5.0.0.Alpha1",
    "7.1.0.beta1",
    "7.1.0.rc1",
    "1.0.0.pre1",
    "1.0.0.snapshot",
    "1.0.0.canary.2",
    "1.0.0.next.2",
  ])("treats %s as a prerelease", (version) => expect(isPrerelease(version)).toBe(true));

  it.each([
    "1.2.3",
    "3.1157.0",
    "1.2.3+build.5",
    "1.2.3+build.dev5",
    "1.0.0.post1",
    "2026.11.0",
    undefined,
  ])("treats %s as a release", (version) => expect(isPrerelease(version)).toBe(false));
});

const policy = (body = ""): DependabotPolicy => {
  const parsed = parsePolicy(`dependabot:\n  allowed_paths: [a]\n${body}`).dependabot;
  if (!parsed) throw new Error("test policy is off");
  return parsed;
};

const LONG_AGO = { publishedAt: Date.parse("2020-01-01T00:00:00Z"), provenance: false };

const dep = (over: Partial<DependencyFacts> = {}): DependencyFacts => ({
  name: "pypdf",
  ecosystem: "pip",
  dependencyType: "direct:production",
  updateType: "patch",
  version: "6.0.1",
  previous: "6.0.0",
  compatibility: 90,
  released: LONG_AGO,
  ...over,
});

const verdict = (deps: DependencyFacts[], body = "") => evaluateDependencies(deps, policy(body));
const failed = (result: ReturnType<typeof evaluateDependencies>) => (result.ok ? "" : result.why);

describe("evaluateDependencies with the defaults", () => {
  it("passes a patch update with a good score", () => {
    expect(verdict([dep()]).ok).toBe(true);
  });

  it("passes a minor update", () => {
    expect(verdict([dep({ updateType: "minor" })]).ok).toBe(true);
  });

  it("sends a major update to a person", () => {
    const result = verdict([dep({ updateType: "major" })]);
    expect(result.ok).toBe(false);
    expect(failed(result)).toContain("pypdf");
    expect(failed(result)).toContain("major");
  });

  it("passes a score at the minimum and fails one below it", () => {
    expect(verdict([dep({ compatibility: 70 })]).ok).toBe(true);
    const low = verdict([dep({ compatibility: 69 })]);
    expect(low.ok).toBe(false);
    expect(failed(low)).toContain("69%");
  });

  it("sends an unknown score to a person", () => {
    const result = verdict([dep({ compatibility: undefined })]);
    expect(result.ok).toBe(false);
    expect(failed(result)).toContain("unknown");
  });

  it("derives a missing update type from the versions", () => {
    expect(
      verdict([dep({ updateType: undefined, previous: "6.21.2", version: "6.21.4" })]).ok
    ).toBe(true);
    const major = verdict([dep({ updateType: undefined, previous: "6.21.2", version: "7.0.0" })]);
    expect(major.ok).toBe(false);
  });

  it("sends an update to a person when its type is missing and can't be derived", () => {
    const result = verdict([dep({ updateType: undefined, previous: undefined })]);
    expect(result.ok).toBe(false);
    expect(failed(result)).toContain("update type");
  });

  it("treats a minor bump below 1.0 as a major one", () => {
    const zero = dep({ updateType: "minor", previous: "0.3.1", version: "0.4.0" });
    expect(verdict([zero]).ok).toBe(false);
    expect(
      verdict([{ ...zero, previous: "0.3.1", version: "0.3.2", updateType: "patch" }]).ok
    ).toBe(true);
    expect(verdict([{ ...zero, previous: "1.3.1", version: "1.4.0" }]).ok).toBe(true);
  });

  it("treats a minor bump to a 0.x version as major even when the previous version is unknown", () => {
    const body = "  defaults:\n    min_compatibility: 0";
    const zero = dep({ updateType: "minor", previous: undefined, version: "0.5.0" });
    expect(verdict([zero], body).ok).toBe(false);
    expect(verdict([{ ...zero, version: "1.5.0" }], body).ok).toBe(true);
  });

  it("sends a minor bump to a person when no version is known to tell if it is below 1.0", () => {
    const body = "  defaults:\n    min_compatibility: 0";
    expect(
      verdict([dep({ updateType: "minor", previous: undefined, version: undefined })], body).ok
    ).toBe(false);
  });

  it("sends a prerelease to a person", () => {
    const result = verdict([dep({ version: "6.1.0-rc.1", updateType: "minor" })]);
    expect(result.ok).toBe(false);
    expect(failed(result)).toContain("prerelease");
  });

  it("sends a dependency of an unknown type to a person", () => {
    expect(verdict([dep({ dependencyType: "" })]).ok).toBe(false);
  });

  it("sends a version that OSV lists as malicious to a person, and names the advisory", () => {
    const result = verdict([
      dep({ name: "evil", version: "1.0.1", advisories: ["GHSA-xxxx-yyyy-zzzz", "MAL-2025-1"] }),
    ]);
    expect(result.ok).toBe(false);
    expect(failed(result)).toBe("`evil`: OSV lists 1.0.1 as malicious (MAL-2025-1).");
  });

  it("sends an action that GitHub lists as malicious code to a person", () => {
    const result = evaluateDependencies(
      [
        dep({
          name: "tj-actions/changed-files",
          ecosystem: "github_actions",
          version: "45.0.7",
          advisories: ["GHSA-mrrh-fwg8-r2c3"],
          malicious: ["GHSA-mrrh-fwg8-r2c3"],
        }),
      ],
      policy(
        "  defaults:\n    ecosystems: [github_actions]\n  rules:\n    - match: { dependency: '*' }\n      action: pass"
      )
    );

    expect(failed(result)).toBe(
      "`tj-actions/changed-files`: GitHub lists 45.0.7 as malicious (GHSA-mrrh-fwg8-r2c3)."
    );
  });

  it("sends a pull request with more dependencies than the OSV check covers to a person", () => {
    const many = Array.from({ length: 101 }, (_, i) => dep({ name: `p${i}` }));

    const result = verdict(many);

    expect(result.ok).toBe(false);
    expect(failed(result)).toBe(
      "It updates 101 dependencies, more than the 100 that the OSV check covers."
    );
    expect(verdict(many.slice(0, 100)).ok).toBe(true);
  });

  it("passes a version with known vulnerabilities only", () => {
    expect(verdict([dep({ advisories: ["GHSA-6757-jp84-gxfx", "PYSEC-2021-142"] })]).ok).toBe(true);
  });

  it("needs every dependency of a group to pass, and names the one that fails", () => {
    const result = verdict([dep(), dep({ name: "other", updateType: "major" })]);
    expect(result.ok).toBe(false);
    expect(failed(result)).toContain("other");
    expect(failed(result)).not.toContain("pypdf:");
  });

  it("sends a pull request with no dependency metadata to a person", () => {
    const result = verdict([]);
    expect(result.ok).toBe(false);
    expect(failed(result)).toContain("metadata");
  });

  it("names every dependency in the summary of a pass", () => {
    const result = verdict([dep(), dep({ name: "other", compatibility: 80 })]);
    expect(result.ok && result.summary).toContain("pypdf");
    expect(result.ok && result.summary).toContain("other");
  });
});

describe("evaluateDependencies by ecosystem", () => {
  it.each(["npm_and_yarn", "pip", "uv", "go_modules"])("passes %s by default", (ecosystem) => {
    expect(verdict([dep({ ecosystem })]).ok).toBe(true);
  });

  it.each(["docker", "github_actions", "cargo", ""])(
    "sends %s to a person by default, since its score is not verified",
    (ecosystem) => {
      const result = verdict([dep({ ecosystem })]);
      expect(result.ok).toBe(false);
      expect(failed(result)).toContain("ecosystem");
    }
  );

  it("passes another ecosystem when a repository lists it", () => {
    expect(
      verdict([dep({ ecosystem: "docker" })], "  defaults:\n    ecosystems: [docker]").ok
    ).toBe(true);
    expect(verdict([dep({ ecosystem: "pip" })], "  defaults:\n    ecosystems: [docker]").ok).toBe(
      false
    );
  });

  it("lets a rule allow an ecosystem for one dependency only", () => {
    const body = "  rules:\n    - match: { dependency: 'node' }\n      ecosystems: [docker]";
    expect(verdict([dep({ name: "node", ecosystem: "docker" })], body).ok).toBe(true);
    expect(verdict([dep({ name: "redis", ecosystem: "docker" })], body).ok).toBe(false);
  });
});

describe("evaluateDependencies with settings", () => {
  it("lets the update types be widened", () => {
    expect(
      verdict([dep({ updateType: "major" })], "  update_types: [patch, minor, major]").ok
    ).toBe(true);
  });

  it("limits the dependency types", () => {
    const body = "  defaults:\n    dependency_types: [direct:development]";
    expect(verdict([dep()], body).ok).toBe(false);
    expect(verdict([dep({ dependencyType: "direct:development" })], body).ok).toBe(true);
  });

  it("turns the score off with a minimum of 0, so an unknown score passes", () => {
    expect(
      verdict([dep({ compatibility: undefined })], "  defaults:\n    min_compatibility: 0").ok
    ).toBe(true);
  });

  it("lets an unknown score pass when the setting says so, but still checks a known one", () => {
    const body = "  defaults:\n    unknown_compatibility: pass";
    expect(verdict([dep({ compatibility: undefined })], body).ok).toBe(true);
    expect(verdict([dep({ compatibility: 10 })], body).ok).toBe(false);
  });

  it("sends a missing update type to a person when the setting says not to derive", () => {
    const body = "  defaults:\n    unknown_update_type: human";
    expect(verdict([dep({ updateType: undefined })], body).ok).toBe(false);
    expect(verdict([dep()], body).ok).toBe(true);
  });

  it("can allow prereleases and bumps below 1.0", () => {
    const body = "  defaults:\n    allow_prerelease: true\n    zero_minor_is_major: false";
    expect(verdict([dep({ version: "6.1.0-rc.1", updateType: "minor" })], body).ok).toBe(true);
    expect(
      verdict([dep({ previous: "0.3.1", version: "0.4.0", updateType: "minor" })], body).ok
    ).toBe(true);
  });
});

describe("evaluateDependencies with release facts", () => {
  const NOW = Date.parse("2026-12-05T12:00:00Z");
  const HOUR = 60 * 60 * 1000;
  const at = (over: Partial<DependencyFacts>, body = "") =>
    evaluateDependencies([dep(over)], policy(body), NOW);
  const young = (hours: number) => ({ publishedAt: NOW - hours * HOUR, provenance: false });

  it("waits for a version younger than the minimum age, and says until when", () => {
    const result = at({ released: young(5) });

    expect(result).toEqual({
      ok: false,
      why: "`pypdf`: 6.0.1 was published at 2026-12-05 07:00 UTC, under the 3-day minimum.",
      waitUntil: NOW - 5 * HOUR + 72 * HOUR,
    });
  });

  it.each(["pip", "uv", "npm_and_yarn", "go_modules", "github_actions"])(
    "waits for a young version from %s",
    (ecosystem) => {
      const body = `  defaults:\n    ecosystems: [${ecosystem}]`;

      const result = at({ ecosystem, released: young(5) }, body);

      expect(failed(result)).toContain("under the 3-day minimum");
    }
  );

  it("passes a version exactly at the minimum age", () => {
    expect(at({ released: young(72) }).ok).toBe(true);
  });

  it("names the publish time of a version stamped after now as it is", () => {
    expect(failed(at({ released: young(-0.5) }))).toBe(
      "`pypdf`: 6.0.1 was published at 2026-12-05 12:30 UTC, under the 3-day minimum."
    );
  });

  it("names the minimum that the policy sets", () => {
    expect(failed(at({ released: young(50) }, "  defaults:\n    min_release_age: 7"))).toBe(
      "`pypdf`: 6.0.1 was published at 2026-12-03 10:00 UTC, under the 7-day minimum."
    );
  });

  it("sends a version with an unknown publish time to a person unless the policy allows it", () => {
    const result = at({ released: undefined });

    expect(result).toEqual({
      ok: false,
      why: "`pypdf`: the publish time of 6.0.1 is unknown.",
    });
    expect(at({ released: undefined }, "  defaults:\n    unknown_release_age: pass").ok).toBe(true);
  });

  it("passes a young version that fixes a vulnerability whose fix is younger than the minimum", () => {
    const fix = { id: "GHSA-w3gc-668g-rf8f", fixedVersion: "6.0.1", fixedAt: NOW - 5 * HOUR };

    const result = at({ released: young(5), fixes: [fix] });

    expect(result).toEqual({
      ok: true,
      summary:
        "Dependabot updates inside the policy: `pypdf` (patch, 90%, fixes GHSA-w3gc-668g-rf8f).",
    });
  });

  it("waits for a young version whose fix has been out longer than the minimum", () => {
    const fix = { id: "GHSA-w3gc-668g-rf8f", fixedVersion: "6.0.0.1", fixedAt: NOW - 80 * HOUR };

    const result = at({ released: young(5), fixes: [fix] });

    expect(result).toMatchObject({ ok: false, waitUntil: NOW - 5 * HOUR + 72 * HOUR });
  });

  it("doesn't check the age when the minimum is 0", () => {
    expect(at({ released: young(1) }, "  defaults:\n    min_release_age: 0").ok).toBe(true);
  });

  it("doesn't check the age of an ecosystem the gate can't look up", () => {
    const body = "  defaults:\n    ecosystems: [docker]";

    expect(at({ ecosystem: "docker", released: undefined }, body).ok).toBe(true);
  });

  it("sends a GitHub Action of unknown age to a person", () => {
    const body = "  defaults:\n    ecosystems: [github_actions]";

    const result = at({ ecosystem: "github_actions", released: undefined }, body);

    expect(result).toMatchObject({ ok: false, why: expect.stringContaining("publish time") });
  });

  it("sends a version that lost the provenance of the previous one to a person", () => {
    const result = at({
      previousRelease: { provenance: true, sourceRepository: "github.com/org/repo" },
    });

    expect(failed(result)).toBe("`pypdf`: 6.0.1 has no provenance, 6.0.0 had it.");
    expect(result).not.toHaveProperty("waitUntil");
  });

  it("sends a version built from another repository to a person", () => {
    const result = at({
      released: { ...LONG_AGO, provenance: true, sourceRepository: "github.com/evil/repo" },
      previousRelease: { provenance: true, sourceRepository: "github.com/org/repo" },
    });

    expect(failed(result)).toBe(
      "`pypdf`: 6.0.1 was built from github.com/evil/repo, 6.0.0 from github.com/org/repo."
    );
  });

  it("sends a version built from a repository the gate can't read to a person", () => {
    const result = at({
      released: { ...LONG_AGO, provenance: true },
      previousRelease: { provenance: true, sourceRepository: "github.com/org/repo" },
    });

    expect(failed(result)).toBe(
      "`pypdf`: 6.0.1 was built from an unknown repository, 6.0.0 from github.com/org/repo."
    );
  });

  it("passes a version with a known repository when the previous one had none", () => {
    const result = at({
      released: { ...LONG_AGO, provenance: true, sourceRepository: "github.com/org/repo" },
      previousRelease: { provenance: true },
    });

    expect(result.ok).toBe(true);
  });

  it("passes a provenance change when the policy allows it", () => {
    const lost = { previousRelease: { provenance: true } };

    expect(at(lost, "  defaults:\n    provenance_change: pass").ok).toBe(true);
  });

  it("passes a version without provenance when the previous version is unknown", () => {
    expect(at({ previousRelease: undefined }).ok).toBe(true);
  });

  describe("for a GitHub Action", () => {
    const ACTIONS = "  defaults:\n    ecosystems: [github_actions]";
    const commit = { signed: true, immutable: true, onDefaultBranch: true };
    const action = (released: Partial<ActionCommit>, previous: ActionCommit = commit) =>
      at(
        {
          name: "actions/checkout",
          ecosystem: "github_actions",
          version: "7.0.1",
          previous: "7.0.0",
          released: { ...LONG_AGO, action: { ...commit, matchesTag: true, ...released } },
          previousRelease: { provenance: false, action: previous },
        },
        ACTIONS
      );

    it("passes a version that kept every trait of the previous one", () => {
      expect(action({}).ok).toBe(true);
    });

    it.each([
      [{ matchesTag: false }, "the pinned commit of 7.0.1 isn't the commit its tag names"],
      [{ signed: false }, "7.0.1 has an unsigned commit, 7.0.0 had a signed one"],
      [{ immutable: false }, "7.0.1 has no immutable release, 7.0.0 had one"],
      [{ onDefaultBranch: false }, "7.0.1 is not on the default branch, 7.0.0 was"],
    ])("sends %j to a person", (change, reason) => {
      expect(failed(action(change))).toBe(`\`actions/checkout\`: ${reason}.`);
    });

    it("passes a trait the previous version lacked too", () => {
      const unsigned = { ...commit, signed: false, onDefaultBranch: false };

      expect(action({ signed: false, onDefaultBranch: false }, unsigned).ok).toBe(true);
    });

    it("sends a moved tag to a person even when the previous version is unknown", () => {
      const result = at(
        {
          ecosystem: "github_actions",
          released: { ...LONG_AGO, action: { ...commit, matchesTag: false } },
          previousRelease: undefined,
        },
        ACTIONS
      );

      expect(failed(result)).toContain("isn't the commit its tag names");
    });
  });

  it("waits until the youngest version of a group is old enough", () => {
    const result = evaluateDependencies(
      [dep({ released: young(5) }), dep({ name: "other", released: young(1) })],
      policy(),
      NOW
    );

    expect(result).toMatchObject({ ok: false, waitUntil: NOW - 1 * HOUR + 72 * HOUR });
  });

  it("sends a group to a person when one version is too new and another fails a setting", () => {
    const result = evaluateDependencies(
      [dep({ released: young(5) }), dep({ name: "other", updateType: "major" })],
      policy(),
      NOW
    );

    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("waitUntil");
  });

  it("sends a version that is too new and fails a setting to a person for the setting", () => {
    const result = at({ released: young(5), updateType: "major" });

    expect(failed(result)).toBe("`pypdf`: the update type major is not allowed.");
    expect(result).not.toHaveProperty("waitUntil");
  });

  it("lets a pass rule skip the age and provenance checks", () => {
    const body = "  rules:\n    - match: { dependency: pypdf }\n      action: pass";

    expect(at({ released: young(1), previousRelease: { provenance: true } }, body).ok).toBe(true);
  });
});

describe("evaluateDependencies with rules", () => {
  const rule = (match: string, rest: string) =>
    `  rules:\n    - match: { ${match} }\n${rest
      .split("\n")
      .map((line) => `      ${line}`)
      .join("\n")}`;

  it("applies the settings of a matching rule only to what it matches", () => {
    const body = rule(
      "dependency: '@types/*'",
      "update_types: [patch, minor, major]\nmin_compatibility: 0"
    );
    const types = dep({ name: "@types/node", updateType: "major", compatibility: undefined });
    expect(verdict([types], body).ok).toBe(true);
    expect(verdict([{ ...types, name: "pypdf" }], body).ok).toBe(false);
  });

  it("keeps the defaults a rule does not mention", () => {
    const body = rule("dependency: pypdf", "update_types: [major]");
    expect(verdict([dep({ updateType: "major", compatibility: 10 })], body).ok).toBe(false);
  });

  it("sends a dependency to a person on an action of human, and names the rule", () => {
    const result = verdict(
      [dep({ name: "cryptography" })],
      rule("dependency: cryptography", "action: human")
    );
    expect(result.ok).toBe(false);
    expect(failed(result)).toContain("rule 1");
  });

  it("passes a dependency on an action of pass, whatever its update type or score", () => {
    const body = rule("dependency: pypdf", "action: pass");
    expect(
      verdict([dep({ updateType: "major", compatibility: 1, version: "7.0.0-rc.1" })], body).ok
    ).toBe(true);
  });

  it("lets the first matching rule decide when none says human", () => {
    const body = [
      "  rules:",
      "    - match: { dependency: pypdf }",
      "      action: pass",
      "    - match: { dependency: '*' }",
      "      update_types: [patch]",
    ].join("\n");
    expect(verdict([dep({ updateType: "major" })], body).ok).toBe(true);
    const reversed = [
      "  rules:",
      "    - match: { dependency: '*' }",
      "      update_types: [patch]",
      "    - match: { dependency: pypdf }",
      "      action: pass",
    ].join("\n");
    expect(verdict([dep({ updateType: "major" })], reversed).ok).toBe(false);
  });

  it("lets a human rule win over an earlier rule that loosens, wherever it sits", () => {
    const body = [
      "  rules:",
      "    - match: { dependency: '*' }",
      "      update_types: [patch, minor, major]",
      "    - match: { dependency: cryptography }",
      "      action: human",
    ].join("\n");
    const result = verdict([dep({ name: "cryptography", updateType: "major" })], body);
    expect(result.ok).toBe(false);
    expect(failed(result)).toContain("rule 2");
  });

  it("sends a malicious version to a person even when a rule passes it", () => {
    const body = rule("dependency: pypdf", "action: pass");
    expect(verdict([dep({ advisories: ["MAL-2025-1"] })], body).ok).toBe(false);
  });

  it("lets a human rule win over an earlier pass rule", () => {
    const body = [
      "  rules:",
      "    - match: { dependency: '*' }",
      "      action: pass",
      "    - match: { ecosystem: docker }",
      "      action: human",
    ].join("\n");
    expect(verdict([dep({ ecosystem: "docker" })], body).ok).toBe(false);
    expect(verdict([dep({ ecosystem: "pip" })], body).ok).toBe(true);
  });

  it("matches on the ecosystem, the dependency type and the group", () => {
    const human = (match: string) => rule(match, "action: human");
    expect(verdict([dep()], human("ecosystem: pip")).ok).toBe(false);
    expect(verdict([dep()], human("ecosystem: npm_and_yarn")).ok).toBe(true);
    expect(verdict([dep()], human("dependency_type: direct:production")).ok).toBe(false);
    expect(verdict([dep()], human("dependency_type: indirect")).ok).toBe(true);
    expect(verdict([dep({ group: "tools" })], human("group: 'to*'")).ok).toBe(false);
    expect(verdict([dep()], human("group: tools")).ok).toBe(true);
  });

  it("matches on the update type, derived when the metadata lacks it", () => {
    const body = rule("update_type: minor", "action: human");
    expect(verdict([dep({ updateType: "minor" })], body).ok).toBe(false);
    expect(
      verdict([dep({ updateType: undefined, previous: "1.0.0", version: "1.1.0" })], body).ok
    ).toBe(false);
    expect(verdict([dep({ updateType: "patch" })], body).ok).toBe(true);
  });

  it("matches a rule on the update type the policy enforces, not the raw one", () => {
    // A 0.x minor bump counts as major, so a rule that holds back majors must catch it.
    const body = [
      "  defaults:",
      "    update_types: [patch, minor, major]",
      "    min_compatibility: 0",
      "  rules:",
      "    - match: { update_type: major }",
      "      action: human",
    ].join("\n");
    const zero = dep({ updateType: "minor", previous: "0.4.0", version: "0.5.0" });
    const result = verdict([zero], body);
    expect(result.ok).toBe(false);
    expect(failed(result)).toContain("rule 1");
  });

  it("does not let a rule match a derived update type when the policy does not trust derivation", () => {
    const body = [
      "  defaults:",
      "    unknown_update_type: human",
      "  rules:",
      "    - match: { update_type: patch }",
      "      action: pass",
    ].join("\n");
    const indirect = dep({ updateType: undefined, previous: "1.0.0", version: "1.0.1" });
    const result = verdict([indirect], body);
    expect(result.ok).toBe(false);
    expect(failed(result)).toContain("update type");
  });

  it("matches pip and uv package names the way pip does: any case, and - _ . alike", () => {
    const human = rule("dependency: typing-extensions", "action: human");
    expect(verdict([dep({ name: "typing_extensions" })], human).ok).toBe(false);
    expect(verdict([dep({ name: "Typing.Extensions", ecosystem: "uv" })], human).ok).toBe(false);
    expect(verdict([dep({ name: "Django" })], rule("dependency: django", "action: human")).ok).toBe(
      false
    );
    expect(verdict([dep({ name: "PyYAML" })], rule("dependency: 'py*'", "action: human")).ok).toBe(
      false
    );
  });

  it("keeps npm package names case-sensitive", () => {
    const human = rule("dependency: foo", "action: human");
    expect(verdict([dep({ name: "Foo", ecosystem: "npm_and_yarn" })], human).ok).toBe(true);
    expect(verdict([dep({ name: "foo", ecosystem: "npm_and_yarn" })], human).ok).toBe(false);
  });

  it("needs every key of a match to hold", () => {
    const body = rule("dependency: pypdf, ecosystem: npm_and_yarn", "action: human");
    expect(verdict([dep()], body).ok).toBe(true);
  });
});

describe("evaluateDependencies on real Dependabot commits", () => {
  const real = (name: string, ecosystem: string, compatibility = 85) =>
    parseDependencies([fixture(name)], ecosystem).map((d) => ({
      ...d,
      compatibility,
      released: LONG_AGO,
    }));

  it("passes a security-style pip update with no update type, by deriving a patch from the versions", () => {
    expect(verdict(real("pip-no-update-type", "pip")).ok).toBe(true);
  });

  it("passes a grouped patch update of dev dependencies", () => {
    expect(verdict(real("npm-group-three", "npm_and_yarn")).ok).toBe(true);
  });

  it("sends a major GitHub Actions bump to a person", () => {
    expect(verdict(real("actions-major", "github_actions")).ok).toBe(false);
  });

  it("sends a pip update to a person when its score is low", () => {
    expect(verdict(real("pip-minor", "pip", 58)).ok).toBe(false);
  });

  it("sends a pip update with no score to a person unless the policy allows it", () => {
    const unscored = parseDependencies([fixture("pip-minor")], "pip").map((d) => ({
      ...d,
      released: LONG_AGO,
    }));
    expect(verdict(unscored).ok).toBe(false);
    expect(verdict(unscored, "  defaults:\n    unknown_compatibility: pass").ok).toBe(true);
  });
});
