import * as core from "@actions/core";
import { bareName, canonicalVersion, MAX_ADVISORY_QUERIES } from "./advisories";
import { DependencyFacts, VersionRelease } from "./dependabot";
import { isPackageName, isPackageVersion } from "./package-diff/npm-registry";
import { FetchFn } from "./package-diff/pypi";

const DEPS_DEV_URL = "https://api.deps.dev/v3/systems";
const DEPS_DEV = "deps.dev";
const NPM_REGISTRY = "the npm registry";
const NPM_REGISTRY_URL = "https://registry.npmjs.org";
// What the gate accepts from a registry before it goes into a check summary.
const SOURCE_REPOSITORY = /^[a-z0-9.-]+(\/[a-z0-9._-]+)+$/;
const NPM_USER = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/;
const TIMEOUT_MS = 10_000;
const MAX_LOOKUPS = 50;
const BATCH_SIZE = 10;
const NPM_ECOSYSTEM = "npm_and_yarn";
const GO_ECOSYSTEM = "go_modules";
// Dependabot ecosystems and the deps.dev systems that hold their packages.
const SYSTEMS = new Map([
  ["pip", "pypi"],
  ["uv", "pypi"],
  ["npm_and_yarn", "npm"],
  ["go_modules", "go"],
]);

// A host that fails this many requests in a row is skipped for the rest of the run, so a black
// hole costs seconds on a sweep of many pull requests, not minutes.
const MAX_CONSECUTIVE_FAILURES = 3;
const failures = new Map<string, number>();

/** Forgets earlier failures. Only tests need it: a run is one process. */
export function resetReleaseBreakers(): void {
  failures.clear();
}

export interface ReleaseOptions {
  /** The Go module paths that may leave the gate. Without it, no Go module is sent. */
  publicGoModules?: (paths: string[]) => Promise<Set<string>>;
  fetchFn?: FetchFn;
}

/** Runs `request` unless its host is skipped. Returns undefined for a failure. */
async function ask<T>(
  host: string,
  what: string,
  request: () => Promise<T>
): Promise<T | undefined> {
  if ((failures.get(host) ?? 0) >= MAX_CONSECUTIVE_FAILURES) return undefined;
  try {
    const result = await request();
    failures.set(host, 0);
    return result;
  } catch (error) {
    failures.set(host, (failures.get(host) ?? 0) + 1);
    core.info(
      `No release facts for ${what}: ${error instanceof Error ? error.message : String(error)}`
    );
    return undefined;
  }
}

/** `https://github.com/Org/Repo.git` as `github.com/org/repo`, so two spellings compare equal. */
function repositoryKey(url: string): string {
  return url
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

/** The publish time and the first verified source repository of a deps.dev version body. */
function readVersion(body: unknown): VersionRelease {
  const version = (body ?? {}) as {
    publishedAt?: unknown;
    attestations?: unknown;
    slsaProvenances?: unknown;
  };
  const published = typeof version.publishedAt === "string" ? Date.parse(version.publishedAt) : NaN;
  const claims = [version.attestations, version.slsaProvenances]
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .filter((claim) => (claim as { verified?: unknown } | null)?.verified === true);
  const repository = claims
    .map((claim) => (claim as { sourceRepository?: unknown }).sourceRepository)
    .filter((value): value is string => typeof value === "string")
    .map(repositoryKey)
    .find((key) => SOURCE_REPOSITORY.test(key));
  return {
    ...(Number.isFinite(published) ? { publishedAt: published } : {}),
    provenance: claims.length > 0,
    ...(repository ? { sourceRepository: repository } : {}),
  };
}

/**
 * What deps.dev says about one version of a dependency. Undefined for a version deps.dev doesn't
 * know and for a failed request.
 */
export async function depsDevVersion(
  dep: DependencyFacts,
  version: string,
  fetchFn: FetchFn
): Promise<VersionRelease | undefined> {
  const system = SYSTEMS.get(dep.ecosystem) as string;
  return ask(DEPS_DEV, `${dep.name} ${version}`, async () => {
    // Inside `ask`: a name with a lone surrogate makes the encoding throw.
    const name = encodeURIComponent(bareName(dep));
    const key = encodeURIComponent(canonicalVersion(dep.ecosystem, version) as string);
    const response = await fetchFn(`${DEPS_DEV_URL}/${system}/packages/${name}/versions/${key}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      // The answer must come from deps.dev and nowhere else.
      redirect: "error",
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`deps.dev answered with HTTP ${response.status}.`);
    return readVersion(await response.json());
  });
}

/** What the registry manifest of an npm version says about its publish. */
interface NpmManifest {
  publisher?: string;
  /** The registry lists a provenance attestation for the version. */
  listsProvenance: boolean;
}

/**
 * The registry manifest of an npm version. Undefined, without a request, for a name or version
 * npm doesn't allow, and for a version the registry doesn't know or a failure. A publisher that
 * isn't a user name is left out.
 */
async function npmManifest(
  name: string,
  version: string,
  fetchFn: FetchFn
): Promise<NpmManifest | undefined> {
  if (!isPackageName(name) || !isPackageVersion(version)) return undefined;
  return ask(NPM_REGISTRY, `${name} ${version}`, async () => {
    const url = `${NPM_REGISTRY_URL}/${name.replaceAll("/", "%2F")}/${encodeURIComponent(version)}`;
    const response = await fetchFn(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error",
    });
    // A package from another registry isn't on npm. That says nothing about the host.
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`The npm registry answered with HTTP ${response.status}.`);
    const body = (await response.json()) as {
      name?: unknown;
      version?: unknown;
      _npmUser?: unknown;
      dist?: { attestations?: { provenance?: unknown } | null } | null;
    };
    if (body?.name !== name || body?.version !== version) {
      throw new Error("The npm registry returned another package.");
    }
    const user = (body._npmUser as { name?: unknown } | null | undefined)?.name;
    return {
      ...(typeof user === "string" && NPM_USER.test(user) ? { publisher: user } : {}),
      listsProvenance: Boolean(body.dist?.attestations?.provenance),
    };
  });
}

/**
 * The source repository in the SLSA provenance statement that the npm registry holds for a
 * version. Undefined when no statement names exactly this package version, it names no GitHub
 * workflow repository, or the request fails. The registry checks the statement's signature and
 * subject before it accepts the publish.
 */
async function npmProvenanceRepository(
  name: string,
  version: string,
  fetchFn: FetchFn
): Promise<string | undefined> {
  const subject = `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;
  return ask(NPM_REGISTRY, `${name} ${version}`, async () => {
    const encoded = `${name.replaceAll("/", "%2F")}@${encodeURIComponent(version)}`;
    const response = await fetchFn(`${NPM_REGISTRY_URL}/-/npm/v1/attestations/${encoded}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error",
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`The npm registry answered with HTTP ${response.status}.`);
    const body = (await response.json()) as { attestations?: unknown };
    const attestations = Array.isArray(body?.attestations) ? body.attestations : [];
    for (const attestation of attestations) {
      const payload = (attestation as { bundle?: { dsseEnvelope?: { payload?: unknown } } })?.bundle
        ?.dsseEnvelope?.payload;
      if (typeof payload !== "string") continue;
      const statement = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as {
        subject?: Array<{ name?: unknown }>;
        predicateType?: unknown;
        predicate?: {
          buildDefinition?: { externalParameters?: { workflow?: { repository?: unknown } } };
        };
      };
      if (
        typeof statement?.predicateType !== "string" ||
        !statement.predicateType.startsWith("https://slsa.dev/provenance/") ||
        !statement.subject?.some((entry) => entry?.name === subject)
      ) {
        continue;
      }
      const repository =
        statement.predicate?.buildDefinition?.externalParameters?.workflow?.repository;
      const key = typeof repository === "string" ? repositoryKey(repository) : undefined;
      if (key && SOURCE_REPOSITORY.test(key)) return key;
    }
    return undefined;
  });
}

async function versionFacts(
  dep: DependencyFacts,
  version: string,
  fetchFn: FetchFn
): Promise<VersionRelease | undefined> {
  const [release, manifest] = await Promise.all([
    depsDevVersion(dep, version, fetchFn),
    dep.ecosystem === NPM_ECOSYSTEM ? npmManifest(dep.name, version, fetchFn) : undefined,
  ]);
  if (!release) return undefined;
  let facts = release;
  // deps.dev misses some npm provenance that the registry holds, so ask the registry before
  // reporting none.
  if (!release.provenance && manifest?.listsProvenance) {
    const repository = await npmProvenanceRepository(dep.name, version, fetchFn);
    if (repository) facts = { ...facts, provenance: true, sourceRepository: repository };
  }
  return manifest?.publisher ? { ...facts, publisher: manifest.publisher } : facts;
}

/**
 * Returns copies of the dependencies with `released` set to what deps.dev says about the new
 * version, and `previousRelease` about the previous one: the publish time and the verified
 * provenance with its source repository. For npm, adds the npm user that published each version,
 * from the npm registry. Looks up at most the first 50 bumps of pip, uv, npm and Go with a new
 * version that it may send, in batches of 10. Sends a Go module only when `publicGoModules` names
 * its path, and asks only about its new version, since Go modules have no provenance. A version
 * that deps.dev doesn't know, or whose lookup fails, keeps its field unset. After 3 failed requests
 * in a row to one host, asks that host nothing more in the run. Doesn't modify `dependencies` and
 * never throws.
 */
export async function addReleaseFacts(
  dependencies: DependencyFacts[],
  options: ReleaseOptions = {}
): Promise<DependencyFacts[]> {
  const fetchFn = options.fetchFn ?? (fetch as unknown as FetchFn);
  const result = dependencies.map((dep) => ({ ...dep }));
  const supported = result.filter((dep) => dep.version && SYSTEMS.has(dep.ecosystem));
  // The same Go paths as the OSV check, so the repository lookups come from its cache.
  const goPaths = supported
    .filter((dep) => dep.ecosystem === GO_ECOSYSTEM)
    .slice(0, MAX_ADVISORY_QUERIES)
    .map((dep) => dep.name);
  let publicGo = new Set<string>();
  try {
    if (goPaths.length > 0 && options.publicGoModules) {
      publicGo = await options.publicGoModules(goPaths);
    }
  } catch (error) {
    core.info(`No release facts: ${error instanceof Error ? error.message : String(error)}`);
    return result;
  }
  const looked = supported
    .filter((dep) => dep.ecosystem !== GO_ECOSYSTEM || publicGo.has(dep.name))
    .slice(0, MAX_LOOKUPS);

  for (let start = 0; start < looked.length; start += BATCH_SIZE) {
    await Promise.all(
      looked.slice(start, start + BATCH_SIZE).map(async (dep) => {
        const [released, previousRelease] = await Promise.all([
          versionFacts(dep, dep.version as string, fetchFn),
          dep.previous && dep.ecosystem !== GO_ECOSYSTEM
            ? versionFacts(dep, dep.previous, fetchFn)
            : undefined,
        ]);
        if (released) dep.released = released;
        if (previousRelease) dep.previousRelease = previousRelease;
      })
    );
  }
  return result;
}
