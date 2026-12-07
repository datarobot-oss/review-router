import * as core from "@actions/core";
import { bareName, canonicalVersion, isMalicious, osvEcosystem, readIds } from "./advisories";
import { DependencyFacts, VulnerabilityFix } from "./dependabot";
import { FetchFn } from "./package-diff/pypi";
import { depsDevVersion } from "./releases";

const OSV_BATCH_URL = "https://api.osv.dev/v1/querybatch";
const OSV_VULN_URL = "https://api.osv.dev/v1/vulns";
const TIMEOUT_MS = 10_000;
/** The most advisories of one pull request whose fix the gate looks up. */
const MAX_FIX_LOOKUPS = 10;
// A plain release version, such as 7.1.1 or v1.2. Anything else can't be placed in a range.
const PLAIN_VERSION = /^v?\d+(\.\d+)*$/;

// After this many failed requests in a row, the gate stops asking for the rest of the run.
const MAX_CONSECUTIVE_FAILURES = 3;
let consecutiveFailures = 0;

/** Forgets earlier failures. Only tests need it: a run is one process. */
export function resetFixBreaker(): void {
  consecutiveFailures = 0;
}

type OsvFetchFn = (
  url: string,
  init: {
    method?: "POST";
    headers?: Record<string, string>;
    body?: string;
    signal: AbortSignal;
    redirect: "error";
  }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface FixOptions {
  fetchFn?: OsvFetchFn;
}

async function osv<T>(request: () => Promise<T>): Promise<T | undefined> {
  if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) return undefined;
  try {
    const result = await request();
    consecutiveFailures = 0;
    return result;
  } catch (error) {
    consecutiveFailures += 1;
    core.info(`No vulnerability fixes: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** Negative, zero or positive like a comparator, or undefined when a version isn't plain. */
function compare(a: string, b: string): number | undefined {
  if (!PLAIN_VERSION.test(a) || !PLAIN_VERSION.test(b)) return undefined;
  const parts = (version: string) => version.replace(/^v/, "").split(".").map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Compares names like the ecosystem: PyPI ignores case and treats `-`, `_` and `.` alike. */
function sameName(a: string, b: string, ecosystem: string): boolean {
  if (ecosystem !== "PyPI") return a === b;
  const normal = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");
  return normal(a) === normal(b);
}

/**
 * The version that fixed an advisory in the range that holds `previous`, from the advisory's
 * ranges for the package. When several ranges hold it, the oldest of their fixes, so that
 * inconsistent data never makes a fix look fresher than it is. Undefined when no range holds it
 * or a version can't be compared.
 */
function fixedVersion(
  advisory: unknown,
  dep: DependencyFacts,
  previous: string
): string | undefined {
  const ecosystem = osvEcosystem(dep.ecosystem) as string;
  const name = bareName(dep);
  const affected = (advisory as { affected?: unknown } | null)?.affected;
  let oldest: string | undefined;
  for (const entry of Array.isArray(affected) ? affected : []) {
    const pkg = (entry as { package?: { name?: unknown; ecosystem?: unknown } })?.package;
    if (pkg?.ecosystem !== ecosystem || typeof pkg.name !== "string") continue;
    if (!sameName(pkg.name, name, ecosystem)) continue;
    const ranges = (entry as { ranges?: unknown }).ranges;
    for (const range of Array.isArray(ranges) ? ranges : []) {
      const events = (range as { events?: unknown })?.events;
      let introduced: string | undefined;
      for (const event of Array.isArray(events) ? events : []) {
        const { introduced: start, fixed } = (event ?? {}) as {
          introduced?: unknown;
          fixed?: unknown;
        };
        if (typeof start === "string") introduced = start;
        if (typeof fixed !== "string" || introduced === undefined) continue;
        const fromStart = compare(introduced, previous);
        const beforeFix = compare(previous, fixed);
        if (fromStart !== undefined && beforeFix !== undefined && fromStart <= 0 && beforeFix < 0) {
          if (oldest === undefined || (compare(fixed, oldest) as number) < 0) oldest = fixed;
        }
      }
    }
  }
  return oldest;
}

/**
 * Returns copies of the dependencies with `fixes` set to the vulnerabilities of the previous
 * version that the new version no longer has, each with the version that fixed it in the release
 * line of the previous version and when that version was published. Asks OSV once about the
 * previous version of each bump whose new version the OSV check covered, then reads at most 10
 * advisories, and asks deps.dev when each fix was published. A fix the gate can't place or date is
 * left out. A malicious advisory never counts. Doesn't modify `dependencies` and never throws.
 */
export async function addFixFacts(
  dependencies: DependencyFacts[],
  options: FixOptions = {}
): Promise<DependencyFacts[]> {
  const fetchFn = options.fetchFn ?? (fetch as unknown as OsvFetchFn);
  const result = dependencies.map((dep) => ({ ...dep }));
  // The OSV check sent these, so they may leave the gate: a Go module among them is public.
  // An action's advisories come from GitHub, and OSV can't place an action version in a range.
  const asked = result.filter(
    (dep) => dep.advisories !== undefined && dep.previous && osvEcosystem(dep.ecosystem)
  );
  if (asked.length === 0) return result;

  const previousIds = await osv(async () => {
    const response = await fetchFn(OSV_BATCH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        queries: asked.map((dep) => ({
          package: { name: bareName(dep), ecosystem: osvEcosystem(dep.ecosystem) },
          version: canonicalVersion(dep.ecosystem, dep.previous),
        })),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error",
    });
    if (!response.ok) throw new Error("OSV answered with an error status.");
    const ids = readIds(await response.json(), asked.length);
    if (!ids) throw new Error("OSV answered with an unexpected body.");
    return ids;
  });
  if (!previousIds) return result;

  let lookups = 0;
  for (const [index, dep] of asked.entries()) {
    const fixedIds = previousIds[index].filter(
      (id) => !isMalicious(id) && !(dep.advisories as string[]).includes(id)
    );
    const fixes: VulnerabilityFix[] = [];
    for (const id of fixedIds) {
      if (lookups >= MAX_FIX_LOOKUPS) break;
      lookups += 1;
      const advisory = await osv(async () => {
        const response = await fetchFn(`${OSV_VULN_URL}/${encodeURIComponent(id)}`, {
          signal: AbortSignal.timeout(TIMEOUT_MS),
          redirect: "error",
        });
        // An ID OSV doesn't know says nothing about the host.
        if (response.status === 404) return undefined;
        if (!response.ok) throw new Error(`OSV answered with HTTP ${response.status}.`);
        return response.json();
      });
      const version =
        advisory === undefined ? undefined : fixedVersion(advisory, dep, dep.previous as string);
      if (!version) continue;
      const published = (await depsDevVersion(dep, version, fetchFn as unknown as FetchFn))
        ?.publishedAt;
      if (published !== undefined) fixes.push({ id, fixedVersion: version, fixedAt: published });
    }
    if (fixes.length > 0) dep.fixes = fixes;
  }
  return result;
}
