import {
  DEFAULT_SETTINGS,
  matchesAny,
  matchesDependency,
  matchesName,
  parsePolicy,
} from "../../src/gate/policy";

const dependabot = (body: string) => parsePolicy(`dependabot:\n${body}`).dependabot;

describe("parsePolicy", () => {
  it("reads the Dependabot family with the dr-auto-merge field names", () => {
    const policy = dependabot(
      [
        "  allowed_paths: ['requirements/**', Dockerfile]",
        "  max_changed_files: 3",
        "  update_types: [patch]",
      ].join("\n")
    );
    expect(policy?.allowedPaths).toEqual(["requirements/**", "Dockerfile"]);
    expect(policy?.maxChangedFiles).toBe(3);
    expect(policy?.defaults.updateTypes).toEqual(["patch"]);
  });

  it("fills every default for a block that only lists paths", () => {
    const policy = dependabot("  allowed_paths: ['a']");
    expect(policy?.maxChangedFiles).toBe(10);
    expect(policy?.defaults).toEqual(DEFAULT_SETTINGS);
    expect(policy?.rules).toEqual([]);
  });

  it("defaults to patch and minor, all dependency types, a score of 70, 3 days of age and a person for unknowns", () => {
    expect(DEFAULT_SETTINGS).toEqual({
      ecosystems: ["npm_and_yarn", "pip", "uv", "go_modules"],
      updateTypes: ["patch", "minor"],
      dependencyTypes: ["direct:production", "direct:development", "indirect"],
      minCompatibility: 70,
      unknownCompatibility: "human",
      unknownUpdateType: "derive",
      zeroMinorIsMajor: true,
      allowPrerelease: false,
      minReleaseAge: 3,
      unknownReleaseAge: "human",
      provenanceChange: "human",
    });
  });

  it("reads every default setting", () => {
    const policy = dependabot(
      [
        "  allowed_paths: [a]",
        "  defaults:",
        "    ecosystems: [docker]",
        "    update_types: [patch]",
        "    dependency_types: [indirect]",
        "    min_compatibility: 0",
        "    unknown_compatibility: pass",
        "    unknown_update_type: human",
        "    zero_minor_is_major: false",
        "    allow_prerelease: true",
        "    min_release_age: 0",
        "    unknown_release_age: pass",
        "    provenance_change: pass",
      ].join("\n")
    );
    expect(policy?.defaults).toEqual({
      ecosystems: ["docker"],
      updateTypes: ["patch"],
      dependencyTypes: ["indirect"],
      minCompatibility: 0,
      unknownCompatibility: "pass",
      unknownUpdateType: "human",
      zeroMinorIsMajor: false,
      allowPrerelease: true,
      minReleaseAge: 0,
      unknownReleaseAge: "pass",
      provenanceChange: "pass",
    });
  });

  it("reads rules in order, with a match and either an action or settings", () => {
    const policy = dependabot(
      [
        "  allowed_paths: [a]",
        "  rules:",
        "    - match: { dependency: '@types/*', dependency_type: direct:development }",
        "      update_types: [patch, minor, major]",
        "      min_compatibility: 0",
        "    - match: { dependency: cryptography }",
        "      action: human",
        "    - match: { ecosystem: npm_and_yarn, update_type: patch, group: tools }",
        "      action: pass",
      ].join("\n")
    );
    expect(policy?.rules).toEqual([
      {
        match: { dependency: "@types/*", dependencyType: "direct:development" },
        settings: { updateTypes: ["patch", "minor", "major"], minCompatibility: 0 },
      },
      { match: { dependency: "cryptography" }, settings: {}, action: "human" },
      {
        match: { ecosystem: "npm_and_yarn", updateType: "patch", group: "tools" },
        settings: {},
        action: "pass",
      },
    ]);
  });

  it("keeps the top-level update_types as a shorthand for the default", () => {
    expect(
      dependabot("  allowed_paths: [a]\n  update_types: [major]")?.defaults.updateTypes
    ).toEqual(["major"]);
  });

  it("rejects update_types set both at the top level and in defaults", () => {
    expect(() =>
      dependabot(
        "  allowed_paths: [a]\n  update_types: [patch]\n  defaults:\n    update_types: [minor]"
      )
    ).toThrow(/update_types/);
  });

  it("enables no family for an empty file or one that only holds comments", () => {
    expect(parsePolicy("")).toEqual({});
    expect(parsePolicy("# dependabot:\n#   allowed_paths: [a]\n")).toEqual({});
  });

  it("enables no family when the Dependabot block lists no path", () => {
    expect(dependabot("  allowed_paths: []")).toBeUndefined();
  });

  it("ignores unknown top-level keys, so a newer file still parses", () => {
    expect(parsePolicy("future: true\n")).toEqual({});
  });

  it("ignores the reminders block, even an invalid one, so it can't break the gate", () => {
    expect(parsePolicy("reminders:\n  interval_hours: 6\n  bogus: 1\n")).toEqual({});
  });

  it("rejects an unknown key inside the Dependabot block, since a typo could loosen a limit", () => {
    expect(() => dependabot("  allowed_paths: [a]\n  min_compatability: 90")).toThrow(
      /min_compatability/
    );
    expect(() =>
      dependabot("  allowed_paths: [a]\n  defaults:\n    min_compatability: 90")
    ).toThrow(/min_compatability/);
  });

  it("rejects an unknown key in a rule or its match", () => {
    expect(() =>
      dependabot(
        "  allowed_paths: [a]\n  rules:\n    - match: { dependency: x }\n      acton: human"
      )
    ).toThrow(/acton/);
    expect(() =>
      dependabot(
        "  allowed_paths: [a]\n  rules:\n    - match: { dependancy: x }\n      action: human"
      )
    ).toThrow(/dependancy/);
  });

  it("rejects a rule with no match, an empty match, or no effect", () => {
    expect(() => dependabot("  allowed_paths: [a]\n  rules:\n    - action: human")).toThrow(
      /match/
    );
    expect(() =>
      dependabot("  allowed_paths: [a]\n  rules:\n    - match: {}\n      action: human")
    ).toThrow(/match/);
    expect(() =>
      dependabot("  allowed_paths: [a]\n  rules:\n    - match: { dependency: x }")
    ).toThrow(/action or a setting/);
  });

  it("rejects a rule that sets both an action and settings", () => {
    expect(() =>
      dependabot(
        "  allowed_paths: [a]\n  rules:\n    - match: { dependency: x }\n      action: pass\n      min_compatibility: 0"
      )
    ).toThrow(/both/);
  });

  it("rejects an action other than human or pass", () => {
    expect(() =>
      dependabot(
        "  allowed_paths: [a]\n  rules:\n    - match: { dependency: x }\n      action: maybe"
      )
    ).toThrow(/action/);
  });

  it("rejects a match value of the wrong kind", () => {
    const rule = (match: string) =>
      dependabot(`  allowed_paths: [a]\n  rules:\n    - match: { ${match} }\n      action: human`);
    expect(() => rule("update_type: huge")).toThrow(/update_type/);
    expect(() => rule("dependency_type: transitive")).toThrow(/dependency_type/);
    expect(() => rule("dependency: 5")).toThrow(/dependency/);
  });

  it("rejects text that is not YAML or not a mapping", () => {
    expect(() => parsePolicy("dependabot: [unclosed")).toThrow();
    expect(() => parsePolicy("- a\n- b")).toThrow();
  });

  it("rejects a file limit that is not a positive integer", () => {
    expect(() => dependabot("  allowed_paths: [a]\n  max_changed_files: 0")).toThrow(
      /max_changed_files/
    );
  });

  it.each([
    ["ecosystems: []", /ecosystems/],
    ["ecosystems: npm_and_yarn", /ecosystems/],
    ["ecosystems: [1]", /ecosystems/],
    ["update_types: [huge]", /update_types/],
    ["update_types: []", /update_types/],
    ["dependency_types: [other]", /dependency_types/],
    ["dependency_types: []", /dependency_types/],
    ["min_compatibility: 101", /min_compatibility/],
    ["min_compatibility: -1", /min_compatibility/],
    ["min_compatibility: 7.5", /min_compatibility/],
    ["unknown_compatibility: maybe", /unknown_compatibility/],
    ["unknown_update_type: guess", /unknown_update_type/],
    ["zero_minor_is_major: yes please", /zero_minor_is_major/],
    ["allow_prerelease: 1", /allow_prerelease/],
    ["min_release_age: -1", /min_release_age/],
    ["min_release_age: 1.5", /min_release_age/],
    ["min_release_age: 366", /min_release_age/],
    ["unknown_release_age: wait", /unknown_release_age/],
    ["provenance_change: ignore", /provenance_change/],
  ])("rejects the default %s", (line, message) => {
    expect(() => dependabot(`  allowed_paths: [a]\n  defaults:\n    ${line}`)).toThrow(message);
  });

  it("rejects an allowed path that is not a string", () => {
    expect(() => dependabot("  allowed_paths: [1]")).toThrow(/allowed_paths/);
  });

  it("reads the release settings of a rule", () => {
    const policy = dependabot(
      "  allowed_paths: [a]\n  rules:\n    - match: { dependency: 'corp-*' }\n      min_release_age: 0\n      unknown_release_age: pass"
    );

    expect(policy?.rules[0].settings).toEqual({ minReleaseAge: 0, unknownReleaseAge: "pass" });
  });

  it("tells whether any setting needs the release facts", () => {
    const off = "  defaults:\n    min_release_age: 0\n    provenance_change: pass";
    expect(dependabot("  allowed_paths: [a]")?.usesReleaseFacts).toBe(true);
    expect(dependabot(`  allowed_paths: [a]\n${off}`)?.usesReleaseFacts).toBe(false);
    expect(
      dependabot(
        `  allowed_paths: [a]\n${off}\n  rules:\n    - match: { dependency: x }\n      provenance_change: human`
      )?.usesReleaseFacts
    ).toBe(true);
    expect(
      dependabot(
        `  allowed_paths: [a]\n${off}\n  rules:\n    - match: { dependency: x }\n      min_release_age: 1`
      )?.usesReleaseFacts
    ).toBe(true);
  });

  it("tells whether any setting needs the compatibility score", () => {
    expect(dependabot("  allowed_paths: [a]")?.usesCompatibility).toBe(true);
    expect(
      dependabot("  allowed_paths: [a]\n  defaults:\n    min_compatibility: 0")?.usesCompatibility
    ).toBe(false);
    expect(
      dependabot(
        "  allowed_paths: [a]\n  defaults:\n    min_compatibility: 0\n  rules:\n    - match: { dependency: x }\n      min_compatibility: 80"
      )?.usesCompatibility
    ).toBe(true);
  });
});

describe("ecosystem names", () => {
  const rule = (name: string) =>
    dependabot(
      `  allowed_paths: [a]\n  rules:\n    - match: { ecosystem: ${name} }\n      action: human`
    )?.rules[0].match.ecosystem;
  const listed = (name: string) =>
    dependabot(`  allowed_paths: [a]\n  defaults:\n    ecosystems: [${name}]`)?.defaults.ecosystems;

  it.each([
    ["npm", "npm_and_yarn"],
    ["npm_and_yarn", "npm_and_yarn"],
    ["github-actions", "github_actions"],
    ["github_actions", "github_actions"],
    ["gomod", "go_modules"],
    ["go_modules", "go_modules"],
    ["pip", "pip"],
    ["uv", "uv"],
    ["docker", "docker"],
  ])("reads %s as %s, the name in Dependabot branches", (written, stored) => {
    expect(rule(written)).toBe(stored);
    expect(listed(written)).toEqual([stored]);
  });

  it("rejects a name that is no Dependabot ecosystem, since a rule that never matches loosens the policy", () => {
    expect(() => rule("githubactions")).toThrow(/ecosystem/);
    expect(() => listed("pipp")).toThrow(/ecosystems/);
  });
});

describe("matchesDependency", () => {
  it("matches pip and uv names without case and with - _ . treated alike", () => {
    expect(matchesDependency("Typing_Extensions", "typing-extensions", "pip")).toBe(true);
    expect(matchesDependency("typing.extensions", "typing-extensions", "uv")).toBe(true);
    expect(matchesDependency("PyYAML", "py*", "pip")).toBe(true);
    expect(matchesDependency("django-rest", "django", "pip")).toBe(false);
  });

  it("keeps other ecosystems exact", () => {
    expect(matchesDependency("Foo", "foo", "npm_and_yarn")).toBe(false);
    expect(matchesDependency("foo_bar", "foo-bar", "npm_and_yarn")).toBe(false);
    expect(matchesDependency("@types/node", "@types/*", "npm_and_yarn")).toBe(true);
  });
});

describe("matchesAny", () => {
  it("matches a literal path exactly", () => {
    expect(matchesAny("Dockerfile", ["Dockerfile"])).toBe(true);
    expect(matchesAny("Dockerfile.dev", ["Dockerfile"])).toBe(false);
  });

  it("lets * match within one directory only", () => {
    expect(matchesAny("a/b.txt", ["a/*.txt"])).toBe(true);
    expect(matchesAny("a/c/b.txt", ["a/*.txt"])).toBe(false);
  });

  it("lets ** match across directories, including none", () => {
    expect(matchesAny("a/b/c/d.txt", ["a/**"])).toBe(true);
    expect(matchesAny("a/d.txt", ["a/**/d.txt"])).toBe(true);
    expect(matchesAny("a/b/d.txt", ["a/**/d.txt"])).toBe(true);
  });

  it("matches the whole path, not a prefix or a suffix", () => {
    expect(matchesAny("xa/b", ["a/b"])).toBe(false);
    expect(matchesAny("a/bx", ["a/b"])).toBe(false);
  });

  it("treats regular-expression characters in a pattern as literal", () => {
    expect(matchesAny("a.b", ["a.b"])).toBe(true);
    expect(matchesAny("axb", ["a.b"])).toBe(false);
    expect(matchesAny("a(1)", ["a(1)"])).toBe(true);
  });

  it("matches nothing against an empty pattern list", () => {
    expect(matchesAny("a", [])).toBe(false);
  });

  it("does not let a path climb out of the pattern with dot segments", () => {
    expect(matchesAny("requirements/../src/app.py", ["requirements/**"])).toBe(false);
  });
});

describe("matchesName", () => {
  it("matches a package name exactly or by glob, across slashes", () => {
    expect(matchesName("pypdf", "pypdf")).toBe(true);
    expect(matchesName("@types/node", "@types/*")).toBe(true);
    expect(matchesName("@aws-sdk/client-s3", "@aws-sdk/*")).toBe(true);
    expect(matchesName("@aws-sdk/client-s3", "*")).toBe(true);
  });

  it("matches the whole name only", () => {
    expect(matchesName("pypdf2", "pypdf")).toBe(false);
    expect(matchesName("my-pypdf", "pypdf")).toBe(false);
    expect(matchesName("@types/node", "@type/*")).toBe(false);
  });

  it("treats regular-expression characters as literal", () => {
    expect(matchesName("a.b", "a.b")).toBe(true);
    expect(matchesName("axb", "a.b")).toBe(false);
  });

  it("is case-sensitive", () => {
    expect(matchesName("PyPDF", "pypdf")).toBe(false);
  });
});
