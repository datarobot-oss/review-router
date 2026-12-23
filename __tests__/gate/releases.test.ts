import { addReleaseFacts, resetReleaseBreakers } from "../../src/gate/releases";
import { DependencyFacts } from "../../src/gate/dependabot";

jest.mock("@actions/core");

const dep = (over: Partial<DependencyFacts> = {}): DependencyFacts => ({
  name: "sigstore",
  ecosystem: "pip",
  dependencyType: "direct:production",
  version: "4.6.0",
  previous: "4.5.0",
  ...over,
});

type Init = { signal: AbortSignal; redirect: string };

const attested = (repository: string) => ({
  attestations: [
    {
      type: "https://docs.pypi.org/attestations/publish/v1",
      verified: true,
      sourceRepository: repository,
    },
  ],
});

/**
 * A fake of deps.dev and the npm registry that answers each URL from `answers`: an object as JSON,
 * an error as a failed request, and a 404 for a URL it doesn't list.
 */
function fake(answers: Record<string, object | Error>) {
  return jest.fn(async (url: string, _init: Init) => {
    const answer = answers[url];
    if (answer instanceof Error) throw answer;
    return {
      ok: answer !== undefined,
      status: answer === undefined ? 404 : 200,
      json: async () => answer,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  });
}

const DEPS_DEV = "https://api.deps.dev/v3/systems";

const PARSER = "@typescript-eslint/parser";
const PARSER_URL = "https://registry.npmjs.org/@typescript-eslint%2Fparser/8.73.0";
const PARSER_ATTESTATIONS =
  "https://registry.npmjs.org/-/npm/v1/attestations/@typescript-eslint%2Fparser@8.73.0";

const parserManifest = (attestations?: object) => ({
  name: PARSER,
  version: "8.73.0",
  _npmUser: { name: "GitHub Actions" },
  dist: { attestations },
});

/** The registry's attestations of a version: a SLSA provenance statement for `subject`. */
const registryProvenance = (subject: string, repository: string) => ({
  attestations: [
    {
      predicateType: "https://slsa.dev/provenance/v1",
      bundle: {
        dsseEnvelope: {
          payloadType: "application/vnd.in-toto+json",
          payload: Buffer.from(
            JSON.stringify({
              _type: "https://in-toto.io/Statement/v1",
              subject: [{ name: subject, digest: { sha512: "00" } }],
              predicateType: "https://slsa.dev/provenance/v1",
              predicate: {
                buildDefinition: {
                  externalParameters: {
                    workflow: {
                      repository,
                      ref: "refs/heads/main",
                      path: ".github/workflows/release.yml",
                    },
                  },
                },
              },
            })
          ).toString("base64"),
        },
      },
    },
  ],
});

const parserDep = () =>
  dep({ name: PARSER, ecosystem: "npm_and_yarn", version: "8.73.0", previous: undefined });

const LISTED = { provenance: { predicateType: "https://slsa.dev/provenance/v1" } };

beforeEach(() => resetReleaseBreakers());

describe("addReleaseFacts", () => {
  it("reads the publish time and provenance of both versions from deps.dev", async () => {
    const fetchFn = fake({
      [`${DEPS_DEV}/pypi/packages/sigstore/versions/4.6.0`]: {
        publishedAt: "2026-11-22T20:19:34Z",
        ...attested("https://github.com/sigstore/sigstore-python"),
      },
      [`${DEPS_DEV}/pypi/packages/sigstore/versions/4.5.0`]: {
        publishedAt: "2026-10-01T00:00:00Z",
        attestations: [],
      },
    });

    const [result] = await addReleaseFacts([dep()], { fetchFn });

    expect(result.released).toEqual({
      publishedAt: Date.parse("2026-11-22T20:19:34Z"),
      provenance: true,
      sourceRepository: "github.com/sigstore/sigstore-python",
    });
    expect(result.previousRelease).toEqual({
      publishedAt: Date.parse("2026-10-01T00:00:00Z"),
      provenance: false,
    });
    expect(fetchFn.mock.calls[0][1]).toMatchObject({ redirect: "error" });
  });

  it("counts a verified SLSA provenance record", async () => {
    const fetchFn = fake({
      [`${DEPS_DEV}/pypi/packages/sigstore/versions/4.6.0`]: {
        publishedAt: "2026-11-22T20:19:34Z",
        slsaProvenances: [
          { verified: true, sourceRepository: "https://github.com/sigstore/sigstore-python" },
        ],
      },
    });

    const [result] = await addReleaseFacts([dep({ previous: undefined })], { fetchFn });

    expect(result.released).toMatchObject({
      provenance: true,
      sourceRepository: "github.com/sigstore/sigstore-python",
    });
  });

  it("counts only a verified attestation as provenance", async () => {
    const fetchFn = fake({
      [`${DEPS_DEV}/pypi/packages/sigstore/versions/4.6.0`]: {
        publishedAt: "2026-11-22T20:19:34Z",
        attestations: [{ verified: false, sourceRepository: "https://github.com/evil/fork" }],
      },
    });

    const [result] = await addReleaseFacts([dep({ previous: undefined })], { fetchFn });

    expect(result.released).toEqual({
      publishedAt: Date.parse("2026-11-22T20:19:34Z"),
      provenance: false,
    });
  });

  it("asks under the deps.dev system, the bare Python name and the Go version with its v", async () => {
    const fetchFn = fake({});

    await addReleaseFacts(
      [
        dep({
          name: "fastapi[standard]",
          ecosystem: "uv",
          version: "0.165.0",
          previous: undefined,
        }),
        dep({
          name: "@aws-sdk/client-s3",
          ecosystem: "npm_and_yarn",
          version: "3.1.0",
          previous: undefined,
        }),
        dep({
          name: "github.com/google/uuid",
          ecosystem: "go_modules",
          version: "1.6.0",
          previous: "1.5.0",
        }),
      ],
      { fetchFn, publicGoModules: async (paths) => new Set(paths) }
    );

    const urls = fetchFn.mock.calls.map(([url]) => url);
    expect(urls).toContain(`${DEPS_DEV}/pypi/packages/fastapi/versions/0.165.0`);
    expect(urls).toContain(`${DEPS_DEV}/npm/packages/%40aws-sdk%2Fclient-s3/versions/3.1.0`);
    expect(urls).toContain(`${DEPS_DEV}/go/packages/github.com%2Fgoogle%2Fuuid/versions/v1.6.0`);
    expect(urls.filter((url) => url.includes("/go/"))).toHaveLength(1);
  });

  it("reads the npm user that published each version from the registry", async () => {
    const manifest = (version: string, user: string) => ({
      name: "left-pad",
      version,
      _npmUser: { name: user },
      dist: { tarball: `https://registry.npmjs.org/left-pad/-/left-pad-${version}.tgz` },
    });
    const fetchFn = fake({
      [`${DEPS_DEV}/npm/packages/left-pad/versions/1.3.1`]: { publishedAt: "2026-12-01T00:00:00Z" },
      [`${DEPS_DEV}/npm/packages/left-pad/versions/1.3.0`]: { publishedAt: "2026-01-01T00:00:00Z" },
      "https://registry.npmjs.org/left-pad/1.3.1": manifest("1.3.1", "mallory"),
      "https://registry.npmjs.org/left-pad/1.3.0": manifest("1.3.0", "alice"),
    });

    const [result] = await addReleaseFacts(
      [dep({ name: "left-pad", ecosystem: "npm_and_yarn", version: "1.3.1", previous: "1.3.0" })],
      { fetchFn }
    );

    expect(result.released?.publisher).toBe("mallory");
    expect(result.previousRelease?.publisher).toBe("alice");
  });

  it("never sends a Go module that isn't known to be public", async () => {
    const fetchFn = fake({});

    const [result] = await addReleaseFacts(
      [dep({ name: "github.com/corp/secret", ecosystem: "go_modules" })],
      { fetchFn, publicGoModules: async () => new Set<string>() }
    );

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result.released).toBeUndefined();
  });

  it("looks up the repositories of the first 100 Go modules only", async () => {
    const goDeps = Array.from({ length: 150 }, (_, i) =>
      dep({ name: `github.com/o/m${i}`, ecosystem: "go_modules" })
    );
    const publicGoModules = jest.fn(async (_paths: string[]) => new Set<string>());

    await addReleaseFacts(goDeps, { fetchFn: fake({}), publicGoModules });

    expect(publicGoModules.mock.calls[0][0]).toHaveLength(100);
    expect(publicGoModules.mock.calls[0][0][99]).toBe("github.com/o/m99");
  });

  it("leaves the facts of a version unset when deps.dev doesn't know it or fails", async () => {
    const fetchFn = fake({
      [`${DEPS_DEV}/pypi/packages/sigstore/versions/4.5.0`]: new Error("timeout"),
    });

    const [result] = await addReleaseFacts([dep()], { fetchFn });

    expect(result.released).toBeUndefined();
    expect(result.previousRelease).toBeUndefined();
  });

  it("leaves the publish time unset when deps.dev gives none it can read", async () => {
    const fetchFn = fake({
      [`${DEPS_DEV}/pypi/packages/sigstore/versions/4.6.0`]: { publishedAt: "soon" },
    });

    const [result] = await addReleaseFacts([dep({ previous: undefined })], { fetchFn });

    expect(result.released).toEqual({ provenance: false });
  });

  it("doesn't ask about another ecosystem or a bump without a new version", async () => {
    const fetchFn = fake({});

    await addReleaseFacts(
      [
        dep({ ecosystem: "github_actions" }),
        dep({ ecosystem: "constructor" }),
        dep({ version: undefined }),
      ],
      { fetchFn }
    );

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("looks up the first 50 bumps only", async () => {
    const deps = Array.from({ length: 51 }, (_, i) => dep({ name: `p${i}`, previous: undefined }));
    const fetchFn = fake({});

    await addReleaseFacts(deps, { fetchFn });

    expect(fetchFn).toHaveBeenCalledTimes(50);
    expect(fetchFn.mock.calls.some(([url]) => url.includes("/p50/"))).toBe(false);
  });

  it("stops asking a host after 3 failed requests in a row", async () => {
    const fetchFn = jest.fn().mockRejectedValue(new Error("timeout"));
    const deps = Array.from({ length: 5 }, (_, i) => dep({ name: `p${i}`, previous: undefined }));

    await addReleaseFacts(deps.slice(0, 3), { fetchFn });
    await addReleaseFacts(deps.slice(3), { fetchFn });

    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("doesn't count an npm version the registry doesn't know as a failed request", async () => {
    const npmDeps = Array.from({ length: 4 }, (_, i) =>
      dep({ name: `corp-${i}`, ecosystem: "npm_and_yarn", version: "1.0.1", previous: undefined })
    );
    const fetchFn = fake({
      [`${DEPS_DEV}/npm/packages/left-pad/versions/1.3.1`]: { publishedAt: "2026-12-01T00:00:00Z" },
      "https://registry.npmjs.org/left-pad/1.3.1": {
        name: "left-pad",
        version: "1.3.1",
        _npmUser: { name: "alice" },
        dist: { tarball: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.1.tgz" },
      },
    });

    await addReleaseFacts(npmDeps, { fetchFn });
    const [result] = await addReleaseFacts(
      [dep({ name: "left-pad", ecosystem: "npm_and_yarn", version: "1.3.1", previous: undefined })],
      { fetchFn }
    );

    expect(result.released?.publisher).toBe("alice");
  });

  it("keeps asking deps.dev after the npm registry stops answering", async () => {
    const fetchFn = jest.fn(async (url: string, _init: Init) => {
      if (url.startsWith("https://registry.npmjs.org/")) throw new Error("timeout");
      return {
        ok: true,
        status: 200,
        json: async () => ({ publishedAt: "2026-12-01T00:00:00Z" }),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    });
    const npmDeps = Array.from({ length: 3 }, (_, i) =>
      dep({ name: `p${i}`, ecosystem: "npm_and_yarn", version: "1.0.1", previous: undefined })
    );
    await addReleaseFacts(npmDeps, { fetchFn });

    const [result] = await addReleaseFacts([dep({ previous: undefined })], { fetchFn });

    expect(result.released?.publishedAt).toBe(Date.parse("2026-12-01T00:00:00Z"));
  });

  it("asks the npm registry nothing for a name or version npm doesn't allow", async () => {
    const fetchFn = fake({});

    await addReleaseFacts(
      [dep({ name: "Not A Name", ecosystem: "npm_and_yarn", version: "1.0", previous: undefined })],
      { fetchFn }
    );

    expect(fetchFn.mock.calls.map(([url]) => url).filter((url) => url.includes("npmjs"))).toEqual(
      []
    );
  });

  it.each([
    [
      "a source repository with markup",
      {
        attestations: [{ verified: true, sourceRepository: "https://github.com/a/b\n# Approved" }],
      },
      { provenance: true },
    ],
    ["an npm user with markup", {}, { provenance: false }],
  ])("drops %s", async (_case, body, expected) => {
    const fetchFn = fake({
      [`${DEPS_DEV}/npm/packages/left-pad/versions/1.3.1`]: {
        publishedAt: "2026-12-01T00:00:00Z",
        ...body,
      },
      "https://registry.npmjs.org/left-pad/1.3.1": {
        name: "left-pad",
        version: "1.3.1",
        _npmUser: { name: "alice`\n# Approved" },
        dist: { tarball: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.1.tgz" },
      },
    });

    const [result] = await addReleaseFacts(
      [dep({ name: "left-pad", ecosystem: "npm_and_yarn", version: "1.3.1", previous: undefined })],
      { fetchFn }
    );

    expect(result.released).toEqual({
      publishedAt: Date.parse("2026-12-01T00:00:00Z"),
      ...expected,
    });
  });

  it("leaves a bump without facts when its name can't be put in a URL", async () => {
    const fetchFn = fake({});

    const [result] = await addReleaseFacts([dep({ name: "bad\ud800", previous: undefined })], {
      fetchFn,
    });

    expect(result.released).toBeUndefined();
  });

  it("leaves every bump without facts when the Go lookup fails", async () => {
    const fetchFn = fake({});

    const result = await addReleaseFacts(
      [
        dep({ previous: undefined }),
        dep({ name: "github.com/google/uuid", ecosystem: "go_modules" }),
      ],
      { fetchFn, publicGoModules: jest.fn().mockRejectedValue(new Error("rate limited")) }
    );

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result.map((d) => d.released)).toEqual([undefined, undefined]);
  });

  it("reads npm provenance from the registry when deps.dev lists none", async () => {
    const fetchFn = fake({
      [`${DEPS_DEV}/npm/packages/%40typescript-eslint%2Fparser/versions/8.73.0`]: {
        publishedAt: "2026-11-16T17:08:01Z",
        attestations: [],
        slsaProvenances: [],
      },
      [PARSER_URL]: parserManifest(LISTED),
      [PARSER_ATTESTATIONS]: registryProvenance(
        "pkg:npm/%40typescript-eslint/parser@8.73.0",
        "https://github.com/typescript-eslint/typescript-eslint"
      ),
    });

    const [result] = await addReleaseFacts([parserDep()], { fetchFn });

    expect(result.released).toEqual({
      publishedAt: Date.parse("2026-11-16T17:08:01Z"),
      provenance: true,
      sourceRepository: "github.com/typescript-eslint/typescript-eslint",
      publisher: "GitHub Actions",
    });
  });

  it("ignores a registry attestation that names another package version", async () => {
    const fetchFn = fake({
      [`${DEPS_DEV}/npm/packages/%40typescript-eslint%2Fparser/versions/8.73.0`]: {
        publishedAt: "2026-11-16T17:08:01Z",
      },
      [PARSER_URL]: parserManifest(LISTED),
      [PARSER_ATTESTATIONS]: registryProvenance(
        "pkg:npm/%40typescript-eslint/parser@8.72.2",
        "https://github.com/typescript-eslint/typescript-eslint"
      ),
    });

    const [result] = await addReleaseFacts([parserDep()], { fetchFn });

    expect(result.released?.provenance).toBe(false);
    expect(result.released?.sourceRepository).toBeUndefined();
  });

  it("keeps no provenance when the registry's attestations can't be read", async () => {
    const fetchFn = fake({
      [`${DEPS_DEV}/npm/packages/%40typescript-eslint%2Fparser/versions/8.73.0`]: {
        publishedAt: "2026-11-16T17:08:01Z",
      },
      [PARSER_URL]: parserManifest(LISTED),
      [PARSER_ATTESTATIONS]: new Error("Unexpected token 'O', \"OK\" is not valid JSON"),
    });

    const [result] = await addReleaseFacts([parserDep()], { fetchFn });

    expect(result.released?.provenance).toBe(false);
    expect(result.released?.sourceRepository).toBeUndefined();
  });

  it("asks for the registry's attestations only when deps.dev lists no provenance and the registry lists one", async () => {
    const fetchFn = fake({
      [`${DEPS_DEV}/npm/packages/%40typescript-eslint%2Fparser/versions/8.73.0`]: {
        publishedAt: "2026-11-16T17:08:01Z",
        ...attested("https://github.com/typescript-eslint/typescript-eslint"),
      },
      [PARSER_URL]: parserManifest(LISTED),
      [`${DEPS_DEV}/npm/packages/left-pad/versions/1.3.1`]: { publishedAt: "2026-12-01T00:00:00Z" },
      "https://registry.npmjs.org/left-pad/1.3.1": {
        name: "left-pad",
        version: "1.3.1",
        dist: {},
      },
    });

    await addReleaseFacts(
      [
        parserDep(),
        dep({ name: "left-pad", ecosystem: "npm_and_yarn", version: "1.3.1", previous: undefined }),
      ],
      { fetchFn }
    );

    expect(fetchFn.mock.calls.map(([url]) => url)).not.toContainEqual(
      expect.stringContaining("/-/npm/v1/attestations/")
    );
  });

  it("leaves the input dependencies as they are", async () => {
    const input = [dep({ previous: undefined })];
    const fetchFn = fake({
      [`${DEPS_DEV}/pypi/packages/sigstore/versions/4.6.0`]: {
        publishedAt: "2026-11-22T20:19:34Z",
      },
    });

    await addReleaseFacts(input, { fetchFn });

    expect(input[0].released).toBeUndefined();
  });
});
