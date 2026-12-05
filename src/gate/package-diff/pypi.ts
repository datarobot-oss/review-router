import { createHash } from "crypto";

const PYPI_JSON = "https://pypi.org/pypi";
const WHEEL_HOST = "files.pythonhosted.org";
const MAX_WHEEL_MIB = 50;
const MAX_WHEEL_BYTES = MAX_WHEEL_MIB * 1024 * 1024;
const TIMEOUT_MS = 30_000;
// A pure wheel for Python 3: a `py3` or `py3X` tag, alone or in a set such as `py2.py3`.
const PURE_PY3_WHEEL = /-(?:[a-z0-9]+\.)*py3\d*(?:\.[a-z0-9]+)*-none-any\.whl$/;
const LINUX_WHEEL = /manylinux\S*x86_64\.whl$/;
// A Python 3 wheel with no ABI tag, such as a packaged binary: `-py3-none-manylinux...whl`.
const PY3_NO_ABI_WHEEL = /-(?:[a-z0-9]+\.)*py3\d*(?:\.[a-z0-9]+)*-none-[^-]+\.whl$/;
// The Python, ABI and platform tags that end a wheel name: `-cp312-cp312-manylinux...whl`.
const CPYTHON_TAGS = /-cp(\d)(\d+)-[^-]+-[^-]+\.whl$/;

// A method signature, because TypeScript checks the parameters of a method in both directions.
// A fake that accepts only `redirect: "error"` stays assignable to FetchFn.
export type FetchFn = {
  fetch(
    url: string,
    init: { signal: AbortSignal; redirect: "error" | "manual" }
  ): Promise<{
    ok: boolean;
    status: number;
    /** Present on a real response. A fake may leave it out. */
    headers?: { get(name: string): string | null };
    /** Present on a real response. A reader that finds it can stop a download part way. */
    body?: ReadableStream<Uint8Array> | null;
    json: () => Promise<unknown>;
    arrayBuffer: () => Promise<ArrayBuffer>;
  }>;
}["fetch"];

/** One file of a release, as the PyPI JSON API lists it. */
export interface ReleaseFile {
  packagetype: string;
  filename: string;
  url: string;
  size: number;
  digests: { sha256: string };
}

function isReleaseFile(value: unknown): value is ReleaseFile {
  const file = value as Partial<ReleaseFile> | null;
  return (
    typeof file === "object" &&
    file !== null &&
    typeof file.packagetype === "string" &&
    typeof file.filename === "string" &&
    typeof file.url === "string" &&
    typeof file.size === "number" &&
    typeof file.digests?.sha256 === "string"
  );
}

/**
 * The rank of a manylinux x86-64 wheel: its Python version as one number for a CPython wheel, 0
 * for a Python 3 wheel with no ABI tag, undefined for other wheels.
 */
function linuxRank(filename: string): number | undefined {
  if (!LINUX_WHEEL.test(filename)) return undefined;
  const tags = CPYTHON_TAGS.exec(filename);
  if (tags) return Number(tags[1]) * 1000 + Number(tags[2]);
  return PY3_NO_ABI_WHEEL.test(filename) ? 0 : undefined;
}

/**
 * Picks the wheel to read: a pure Python 3 wheel, else the manylinux x86-64 CPython wheel of the
 * highest Python version, a regular build over a free-threaded one, else a manylinux x86-64
 * Python 3 wheel with no ABI tag. Returns undefined when the release has none of these.
 */
export function pickWheel(files: ReleaseFile[]): ReleaseFile | undefined {
  const wheels = files
    .filter((file) => file.packagetype === "bdist_wheel")
    .sort((a, b) => a.filename.localeCompare(b.filename));
  const pure = wheels.find((file) => PURE_PY3_WHEEL.test(file.filename));
  if (pure) return pure;
  // On a tie the first name wins, and `-cp313-cp313-` sorts before free-threaded `-cp313-cp313t-`.
  let best: ReleaseFile | undefined;
  let bestRank = -1;
  for (const wheel of wheels) {
    const rank = linuxRank(wheel.filename);
    if (rank !== undefined && rank > bestRank) {
      best = wheel;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Downloads the wheel that pickWheel picks for one release on PyPI and checks it against the
 * SHA-256 that PyPI lists. Follows no redirect, downloads only over HTTPS from
 * files.pythonhosted.org, and gives each request TIMEOUT_MS. Throws when PyPI has no such
 * release or no suitable wheel, the wheel is over MAX_WHEEL_BYTES, a request fails or times
 * out, or the hash doesn't match.
 */
export async function fetchWheel(
  name: string,
  version: string,
  fetchFn: FetchFn = fetch as unknown as FetchFn
): Promise<Buffer> {
  const init = () => ({ signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" as const });
  const release = await fetchFn(
    `${PYPI_JSON}/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`,
    init()
  );
  if (!release.ok)
    throw new Error(`PyPI has no release ${name} ${version} (HTTP ${release.status}).`);
  const body = (await release.json()) as { urls?: unknown };
  const files = Array.isArray(body?.urls) ? body.urls.filter(isReleaseFile) : [];

  const wheel = pickWheel(files);
  if (!wheel)
    throw new Error(`${name} ${version} has no pure Python or Linux x86-64 wheel on PyPI.`);
  if (wheel.size > MAX_WHEEL_BYTES) {
    throw new Error(`${wheel.filename} is larger than ${MAX_WHEEL_MIB} MiB.`);
  }
  const url = new URL(wheel.url);
  if (url.protocol !== "https:" || url.host !== WHEEL_HOST) {
    throw new Error(`${wheel.filename} is not hosted on ${WHEEL_HOST}.`);
  }

  const download = await fetchFn(url.toString(), init());
  if (!download.ok)
    throw new Error(`Downloading ${wheel.filename} failed (HTTP ${download.status}).`);
  const bytes = Buffer.from(await download.arrayBuffer());
  if (bytes.length > MAX_WHEEL_BYTES) {
    throw new Error(`${wheel.filename} is larger than ${MAX_WHEEL_MIB} MiB.`);
  }
  if (createHash("sha256").update(bytes).digest("hex") !== wheel.digests.sha256.toLowerCase()) {
    throw new Error(`${wheel.filename} does not match the hash PyPI lists.`);
  }
  return bytes;
}
