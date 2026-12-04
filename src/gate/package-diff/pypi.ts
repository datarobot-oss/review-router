import { createHash } from "crypto";

const PYPI_JSON = "https://pypi.org/pypi";
const WHEEL_HOST = "files.pythonhosted.org";
const MAX_WHEEL_MIB = 50;
const MAX_WHEEL_BYTES = MAX_WHEEL_MIB * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const PURE_WHEEL = /-none-any\.whl$/;
const LINUX_WHEEL = /manylinux\S*x86_64\.whl$/;

export type FetchFn = (
  url: string,
  init: { signal: AbortSignal; redirect: "error" }
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  arrayBuffer: () => Promise<ArrayBuffer>;
}>;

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
 * Picks the wheel to read: a pure Python wheel, else the Linux x86-64 wheel of the newest
 * Python. Both versions of a bump go through the same rule, so they compare like for like.
 */
export function pickWheel(files: ReleaseFile[]): ReleaseFile | undefined {
  const wheels = files
    .filter((file) => file.packagetype === "bdist_wheel")
    .sort((a, b) => b.filename.localeCompare(a.filename));
  return (
    wheels.find((file) => PURE_WHEEL.test(file.filename)) ??
    wheels.find((file) => LINUX_WHEEL.test(file.filename))
  );
}

/**
 * Downloads the wheel of one release from PyPI and checks it against the hash PyPI lists.
 * Follows no redirect and reads wheels only from files.pythonhosted.org. Throws with a reason
 * a person can act on.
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
