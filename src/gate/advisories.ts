import * as core from "@actions/core";
import { ACTIONS_ECOSYSTEM } from "./actions";
import { DependencyFacts } from "./dependabot";
import { code, listed } from "./package-diff/format";

const OSV_URL = "https://api.osv.dev/v1/querybatch";
const TIMEOUT_MS = 10_000;
/** The most bumps of one pull request that the OSV check asks about. */
export const MAX_ADVISORY_QUERIES = 100;
const MAX_NAMES = 10;
const MALICIOUS_PREFIX = "MAL-";
const GO_ECOSYSTEM = "go_modules";
// Dependabot ecosystems and the OSV ecosystems that hold their packages.
const OSV_ECOSYSTEMS = new Map([
  ["pip", "PyPI"],
  ["uv", "PyPI"],
  ["npm_and_yarn", "npm"],
  ["go_modules", "Go"],
]);
// An OSV ID: a database prefix, then the ID within the database, such as GHSA-6757-jp84-gxfx.
const ADVISORY_ID = /^[A-Za-z][A-Za-z0-9]*-[A-Za-z0-9._:-]{1,100}$/;

// The extras Dependabot puts after a Python package name, such as `[standard]` in
// `fastapi[standard]`. OSV knows the package by the bare name only.
const PYTHON_EXTRAS = /\[[^\]]*\]$/;

// After this many failed requests in a row, the gate stops asking for the rest of the run, so a
// black hole costs seconds on a sweep of many pull requests, not minutes.
const MAX_CONSECUTIVE_FAILURES = 3;
let consecutiveFailures = 0;

/** Forgets earlier failures. Only tests need it: a run is one process. */
export function resetAdvisoryBreaker(): void {
  consecutiveFailures = 0;
}

type FetchFn = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
    redirect: "error";
  }
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

export interface AdvisoryOptions {
  /** The Go module paths that may leave the gate. Without it, no Go module is sent. */
  publicGoModules?: (paths: string[]) => Promise<Set<string>>;
  fetchFn?: FetchFn;
}

/** The OSV ecosystem of a Dependabot ecosystem, or undefined for one OSV doesn't cover. */
export function osvEcosystem(ecosystem: string): string | undefined {
  return OSV_ECOSYSTEMS.get(ecosystem);
}

/** The name the registries know the package by: a Python name without its extras. */
export function bareName(dep: DependencyFacts): string {
  return OSV_ECOSYSTEMS.get(dep.ecosystem) === "PyPI"
    ? dep.name.replace(PYTHON_EXTRAS, "")
    : dep.name;
}

/**
 * A version as the registries store it. A Go module version starts with `v`, which Dependabot
 * drops.
 */
export function canonicalVersion(
  ecosystem: string,
  version: string | undefined
): string | undefined {
  return ecosystem === GO_ECOSYSTEM && version && !version.startsWith("v")
    ? `v${version}`
    : version;
}

/** True for an OpenSSF malicious package ID, which OSV gives the `MAL-` prefix. */
export function isMalicious(id: string): boolean {
  return id.startsWith(MALICIOUS_PREFIX);
}

/** The advisory IDs of each result, or undefined when the body isn't a full answer. */
export function readIds(body: unknown, expected: number): string[][] | undefined {
  const results = (body as { results?: unknown } | null)?.results;
  if (!Array.isArray(results) || results.length !== expected) return undefined;
  const ids: string[][] = [];
  for (const result of results) {
    const vulns = (result as { vulns?: unknown } | null)?.vulns ?? [];
    if (!Array.isArray(vulns)) return undefined;
    const list = vulns.map((vuln) => (vuln as { id?: unknown } | null)?.id);
    const valid = (id: unknown): id is string => typeof id === "string" && ADVISORY_ID.test(id);
    if (!list.every(valid)) return undefined;
    ids.push(list);
  }
  return ids;
}

/**
 * Returns copies of the dependencies with `advisories` set to the OSV advisory IDs of the new
 * version, an empty list when OSV lists none. Asks OSV once, for at most the first 100 bumps of
 * pip, uv, npm and Go with a new version that it may send. Sends a Go module only when
 * `publicGoModules` names its path, and its version with the `v` prefix. A bump that isn't asked
 * about, and every bump after a failed Go lookup or a failed request, keeps `advisories` unset. An
 * answer with an ID that isn't an OSV ID counts as a failed request. Doesn't modify `dependencies`
 * and never throws.
 */
export async function addAdvisories(
  dependencies: DependencyFacts[],
  options: AdvisoryOptions = {}
): Promise<DependencyFacts[]> {
  const result = dependencies.map((dep) => ({ ...dep }));
  if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) return result;
  const supported = result.filter((dep) => dep.version && OSV_ECOSYSTEMS.has(dep.ecosystem));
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
    core.info(`No OSV advisories: ${error instanceof Error ? error.message : String(error)}`);
    return result;
  }
  const asked = supported
    .filter((dep) => dep.ecosystem !== GO_ECOSYSTEM || publicGo.has(dep.name))
    .slice(0, MAX_ADVISORY_QUERIES);
  if (asked.length === 0) return result;

  const fetchFn = options.fetchFn ?? (fetch as unknown as FetchFn);
  const queries = asked.map((dep) => ({
    package: { name: bareName(dep), ecosystem: OSV_ECOSYSTEMS.get(dep.ecosystem) },
    version: canonicalVersion(dep.ecosystem, dep.version),
  }));
  try {
    const response = await fetchFn(OSV_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ queries }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      // The answer must come from OSV and nowhere else.
      redirect: "error",
    });
    if (!response.ok) throw new Error("OSV answered with an error status.");
    const ids = readIds(await response.json(), asked.length);
    if (!ids) throw new Error("OSV answered with an unexpected body.");
    consecutiveFailures = 0;
    asked.forEach((dep, index) => {
      dep.advisories = ids[index];
    });
  } catch (error) {
    consecutiveFailures += 1;
    core.info(`No OSV advisories: ${error instanceof Error ? error.message : String(error)}`);
  }
  return result;
}

/**
 * Describes the OSV advisories of the bumps of pip, uv, npm and Go, and the GitHub advisories of
 * the bumps of GitHub Actions: a line for each new version listed as malicious or vulnerable,
 * then the bumps with no advisory and the bumps not checked. Returns markdown, or undefined when
 * no bump is of those ecosystems.
 */
export function describeAdvisories(dependencies: DependencyFacts[]): string | undefined {
  const covered = dependencies.filter(
    (dep) => OSV_ECOSYSTEMS.has(dep.ecosystem) || dep.ecosystem === ACTIONS_ECOSYSTEM
  );
  if (covered.length === 0) return undefined;
  const lines: string[] = [];
  const clean: string[] = [];
  const notChecked: string[] = [];
  for (const dep of covered) {
    const { advisories } = dep;
    if (advisories === undefined) {
      notChecked.push(dep.name);
      continue;
    }
    if (advisories.length === 0) {
      clean.push(dep.name);
      continue;
    }
    const marked = new Set(dep.malicious ?? []);
    const malicious = advisories.filter((id) => isMalicious(id) || marked.has(id));
    const vulnerabilities = advisories.filter((id) => !malicious.includes(id));
    const parts: string[] = [];
    if (malicious.length > 0) parts.push(`malicious, ${listed(malicious, MAX_NAMES)}.`);
    if (vulnerabilities.length > 0) {
      const label = malicious.length > 0 ? "Known vulnerabilities" : "known vulnerabilities";
      parts.push(`${label} ${listed(vulnerabilities, MAX_NAMES)}.`);
    }
    lines.push(`- ${code(dep.name)} ${code(dep.version ?? "")}: ${parts.join(" ")}`);
  }

  const parts = lines.length > 0 ? [lines.join("\n")] : [];
  if (clean.length > 0) parts.push(`No advisory: ${listed(clean, MAX_NAMES)}.`);
  if (notChecked.length > 0) parts.push(`Not checked: ${listed(notChecked, MAX_NAMES)}.`);
  return [
    "## Known advisories",
    "",
    "From [OSV](https://osv.dev), and for GitHub Actions from the [GitHub Advisory Database](https://github.com/advisories), for the new version of each bump. A malicious version waits for a person. Known vulnerabilities are report only.",
    "",
    parts.join("\n\n"),
  ].join("\n");
}
