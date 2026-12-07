import {
  addAdvisories,
  describeAdvisories,
  isMalicious,
  resetAdvisoryBreaker,
} from "../../src/gate/advisories";
import { DependencyFacts } from "../../src/gate/dependabot";

jest.mock("@actions/core");

const dep = (over: Partial<DependencyFacts> = {}): DependencyFacts => ({
  name: "pypdf",
  ecosystem: "pip",
  dependencyType: "direct:production",
  version: "6.0.1",
  previous: "6.0.0",
  ...over,
});

type Init = {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  redirect: string;
};

/** A fake OSV that answers each query with the IDs at the same position. */
const osv = (...ids: string[][]) =>
  jest.fn(async (_url: string, _init: Init) => ({
    ok: true,
    json: async () => ({
      results: ids.map((list) =>
        list.length > 0
          ? { vulns: list.map((id) => ({ id, modified: "2026-01-01T00:00:00Z" })) }
          : {}
      ),
    }),
  }));

const answer = (body: unknown, ok = true) =>
  jest.fn(async (_url: string, _init: Init) => ({ ok, json: async () => body }));

const queries = (fetchFn: jest.Mock) =>
  JSON.parse(fetchFn.mock.calls[0][1].body as string).queries as unknown[];

const everyGoModule = async (paths: string[]) => new Set(paths);

beforeEach(() => resetAdvisoryBreaker());

describe("isMalicious", () => {
  it("is true for an OpenSSF malicious package ID only", () => {
    expect(isMalicious("MAL-2025-1234")).toBe(true);
    expect(isMalicious("GHSA-2c4m-59x9-fr2g")).toBe(false);
    expect(isMalicious("PYSEC-2021-142")).toBe(false);
  });
});

describe("addAdvisories", () => {
  it("asks OSV once for the new version of each bump under its OSV ecosystem", async () => {
    const fetchFn = osv([], [], [], []);

    await addAdvisories(
      [
        dep({ name: "pypdf", ecosystem: "pip", version: "6.0.1" }),
        dep({ name: "ruff", ecosystem: "uv", version: "0.9.0" }),
        dep({ name: "@aws-sdk/client-s3", ecosystem: "npm_and_yarn", version: "3.1.0" }),
        dep({ name: "github.com/google/uuid", ecosystem: "go_modules", version: "1.6.0" }),
      ],
      { fetchFn, publicGoModules: everyGoModule }
    );

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0][0]).toBe("https://api.osv.dev/v1/querybatch");
    expect(fetchFn.mock.calls[0][1]).toMatchObject({ method: "POST", redirect: "error" });
    expect(fetchFn.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(queries(fetchFn)).toEqual([
      { package: { name: "pypdf", ecosystem: "PyPI" }, version: "6.0.1" },
      { package: { name: "ruff", ecosystem: "PyPI" }, version: "0.9.0" },
      { package: { name: "@aws-sdk/client-s3", ecosystem: "npm" }, version: "3.1.0" },
      { package: { name: "github.com/google/uuid", ecosystem: "Go" }, version: "v1.6.0" },
    ]);
  });

  it("keeps the prefix of a Go version that already has one", async () => {
    const fetchFn = osv([]);

    await addAdvisories(
      [dep({ name: "github.com/google/uuid", ecosystem: "go_modules", version: "v1.6.0" })],
      { fetchFn, publicGoModules: everyGoModule }
    );

    expect(queries(fetchFn)).toEqual([
      { package: { name: "github.com/google/uuid", ecosystem: "Go" }, version: "v1.6.0" },
    ]);
  });

  it("sets the advisory IDs of each bump, and an empty list when OSV lists none", async () => {
    const fetchFn = osv(["GHSA-6757-jp84-gxfx", "PYSEC-2021-142"], []);

    const result = await addAdvisories([dep({ name: "pyyaml" }), dep({ name: "pypdf" })], {
      fetchFn,
    });

    expect(result.map((d) => d.advisories)).toEqual([
      ["GHSA-6757-jp84-gxfx", "PYSEC-2021-142"],
      [],
    ]);
  });

  it("asks about a Python package without the extras Dependabot names it with", async () => {
    const fetchFn = osv([]);

    await addAdvisories([dep({ name: "fastapi[standard]", ecosystem: "uv", version: "0.165.0" })], {
      fetchFn,
    });

    expect(queries(fetchFn)).toEqual([
      { package: { name: "fastapi", ecosystem: "PyPI" }, version: "0.165.0" },
    ]);
  });

  it("leaves the input dependencies as they are", async () => {
    const input = [dep()];

    await addAdvisories(input, { fetchFn: osv(["MAL-2025-1"]) });

    expect(input[0].advisories).toBeUndefined();
  });

  it("doesn't ask about a bump of another ecosystem or one without a new version", async () => {
    const fetchFn = osv([]);

    const result = await addAdvisories(
      [
        dep({ name: "actions/checkout", ecosystem: "github_actions" }),
        dep({ name: "nothing", version: undefined }),
        dep({ name: "pypdf" }),
      ],
      { fetchFn }
    );

    expect(queries(fetchFn)).toEqual([
      { package: { name: "pypdf", ecosystem: "PyPI" }, version: "6.0.1" },
    ]);
    expect(result.map((d) => d.advisories)).toEqual([undefined, undefined, []]);
  });

  it("never sends a Go module that isn't known to be public", async () => {
    const fetchFn = osv([]);
    const publicGoModules = jest.fn(async () => new Set(["github.com/google/uuid"]));

    const result = await addAdvisories(
      [
        dep({ name: "github.com/corp/secret", ecosystem: "go_modules" }),
        dep({ name: "github.com/google/uuid", ecosystem: "go_modules" }),
      ],
      { fetchFn, publicGoModules }
    );

    expect(publicGoModules).toHaveBeenCalledWith([
      "github.com/corp/secret",
      "github.com/google/uuid",
    ]);
    expect(queries(fetchFn)).toEqual([
      { package: { name: "github.com/google/uuid", ecosystem: "Go" }, version: "v6.0.1" },
    ]);
    expect(result.map((d) => d.advisories)).toEqual([undefined, []]);
  });

  it("sends no Go module when nothing says which are public", async () => {
    const fetchFn = osv();

    const result = await addAdvisories(
      [dep({ name: "github.com/google/uuid", ecosystem: "go_modules" })],
      { fetchFn }
    );

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result[0].advisories).toBeUndefined();
  });

  it("fills the 100 queries with bumps it may send, past Go modules it may not", async () => {
    const privateGo = Array.from({ length: 100 }, (_, i) =>
      dep({ name: `corp.example/m${i}`, ecosystem: "go_modules" })
    );
    const fetchFn = osv(["MAL-2025-1"]);

    const result = await addAdvisories([...privateGo, dep({ name: "evil" })], {
      fetchFn,
      publicGoModules: async () => new Set<string>(),
    });

    expect(queries(fetchFn)).toEqual([
      { package: { name: "evil", ecosystem: "PyPI" }, version: "6.0.1" },
    ]);
    expect(result[100].advisories).toEqual(["MAL-2025-1"]);
  });

  it("looks up the repositories of the first 100 Go modules only", async () => {
    const goDeps = Array.from({ length: 150 }, (_, i) =>
      dep({ name: `github.com/o/m${i}`, ecosystem: "go_modules" })
    );
    const publicGoModules = jest.fn(async (_paths: string[]) => new Set<string>());

    await addAdvisories(goDeps, { fetchFn: osv(), publicGoModules });

    expect(publicGoModules.mock.calls[0][0]).toHaveLength(100);
    expect(publicGoModules.mock.calls[0][0][99]).toBe("github.com/o/m99");
  });

  it("asks about the first 100 bumps only", async () => {
    const deps = Array.from({ length: 101 }, (_, i) => dep({ name: `p${i}` }));
    const fetchFn = osv(...Array.from({ length: 100 }, () => []));

    const result = await addAdvisories(deps, { fetchFn });

    expect(queries(fetchFn)).toHaveLength(100);
    expect(result[99].advisories).toEqual([]);
    expect(result[100].advisories).toBeUndefined();
  });

  it.each([
    ["a failed request", jest.fn().mockRejectedValue(new Error("timeout"))],
    ["an error status", answer({}, false)],
    ["a body without results", answer({ error: "x" })],
    ["fewer results than queries", answer({ results: [{ vulns: [{ id: "MAL-1" }] }] })],
    ["an advisory without a text ID", answer({ results: [{}, { vulns: [{ id: 7 }] }] })],
    [
      "an advisory ID that isn't one",
      answer({ results: [{}, { vulns: [{ id: "MAL-1\n\n# Approved" }] }] }),
    ],
    [
      "a body that isn't JSON",
      jest.fn(async () => ({ ok: true, json: async () => JSON.parse("<") })),
    ],
  ])("leaves every bump unchecked after %s", async (_case, fetchFn) => {
    const result = await addAdvisories([dep(), dep({ name: "other" })], { fetchFn });

    expect(result.map((d) => d.advisories)).toEqual([undefined, undefined]);
  });

  it("leaves every bump unchecked when the Go lookup fails", async () => {
    const fetchFn = osv([], []);
    const publicGoModules = jest.fn().mockRejectedValue(new Error("rate limited"));

    const result = await addAdvisories(
      [dep(), dep({ name: "github.com/google/uuid", ecosystem: "go_modules" })],
      { fetchFn, publicGoModules }
    );

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result.map((d) => d.advisories)).toEqual([undefined, undefined]);
  });

  it("doesn't ask about an ecosystem named like an object property", async () => {
    const fetchFn = osv([]);

    const result = await addAdvisories([dep({ ecosystem: "constructor" })], { fetchFn });

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result[0].advisories).toBeUndefined();
  });

  it("stops asking after 3 failed requests in a row", async () => {
    const failing = jest.fn().mockRejectedValue(new Error("timeout"));
    await addAdvisories([dep()], { fetchFn: failing });
    await addAdvisories([dep()], { fetchFn: failing });
    await addAdvisories([dep()], { fetchFn: failing });
    const later = osv([]);

    const result = await addAdvisories([dep()], { fetchFn: later });

    expect(later).not.toHaveBeenCalled();
    expect(result[0].advisories).toBeUndefined();
  });

  it("counts failures in a row only", async () => {
    const failing = jest.fn().mockRejectedValue(new Error("timeout"));
    await addAdvisories([dep()], { fetchFn: failing });
    await addAdvisories([dep()], { fetchFn: failing });
    await addAdvisories([dep()], { fetchFn: osv([]) });
    await addAdvisories([dep()], { fetchFn: failing });
    await addAdvisories([dep()], { fetchFn: failing });
    const later = osv([]);

    await addAdvisories([dep()], { fetchFn: later });

    expect(later).toHaveBeenCalledTimes(1);
  });
});

describe("describeAdvisories", () => {
  it("lists a malicious version and the known vulnerabilities of each new version", () => {
    const report = describeAdvisories([
      dep({ name: "evil", version: "1.0.1", advisories: ["MAL-2025-1"] }),
      dep({
        name: "pyyaml",
        version: "5.3",
        advisories: ["GHSA-6757-jp84-gxfx", "PYSEC-2021-142"],
      }),
      dep({ name: "pypdf", advisories: [] }),
    ]);

    expect(report).toContain("## Known advisories");
    expect(report).toContain("- `evil` `1.0.1`: malicious, `MAL-2025-1`.");
    expect(report).toContain(
      "- `pyyaml` `5.3`: known vulnerabilities `GHSA-6757-jp84-gxfx`, `PYSEC-2021-142`."
    );
    expect(report).toContain("No advisory: `pypdf`.");
  });

  it("lists the malicious and the vulnerability IDs of one version apart", () => {
    const report = describeAdvisories([
      dep({ name: "evil", version: "1.0.1", advisories: ["GHSA-aaaa-bbbb-cccc", "MAL-2025-1"] }),
    ]);

    expect(report).toContain(
      "- `evil` `1.0.1`: malicious, `MAL-2025-1`. Known vulnerabilities `GHSA-aaaa-bbbb-cccc`."
    );
  });

  it("names the bumps it couldn't check", () => {
    const report = describeAdvisories([
      dep({ name: "github.com/corp/secret", ecosystem: "go_modules" }),
      dep({ name: "pypdf", advisories: [] }),
    ]);

    expect(report).toContain("Not checked: `github.com/corp/secret`.");
  });

  it("describes the GitHub advisories of an action, with the malicious ones apart", () => {
    const report = describeAdvisories([
      dep({
        name: "tj-actions/changed-files",
        ecosystem: "github_actions",
        version: "45.0.7",
        advisories: ["GHSA-mrrh-fwg8-r2c3", "GHSA-mcph-m25j-8j63"],
        malicious: ["GHSA-mrrh-fwg8-r2c3"],
      }),
    ]);

    expect(report).toContain("[GitHub Advisory Database](https://github.com/advisories)");
    expect(report).toContain(
      "- `tj-actions/changed-files` `45.0.7`: malicious, `GHSA-mrrh-fwg8-r2c3`. Known vulnerabilities `GHSA-mcph-m25j-8j63`."
    );
  });

  it("describes nothing when no bump is of an ecosystem the check covers", () => {
    expect(describeAdvisories([dep({ name: "nginx", ecosystem: "docker" })])).toBeUndefined();
    expect(describeAdvisories([dep({ ecosystem: "constructor" })])).toBeUndefined();
    expect(describeAdvisories([])).toBeUndefined();
  });
});
