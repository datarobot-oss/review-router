import { readCapped } from "./download";
import { FetchFn } from "./pypi";

const PROXY_URL = "https://proxy.golang.org";
const STORAGE_HOST = "storage.googleapis.com";
const MAX_ZIP_MIB = 100;
const MAX_ZIP_BYTES = MAX_ZIP_MIB * 1024 * 1024;
const TIMEOUT_MS = 60_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// The URL-safe characters of one path element of a Go module.
const PATH_ELEMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/;
// The first element is a lower case domain name with at least one dot.
const PATH_DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
// A semver version with the `v` prefix that Go requires. Pseudo-versions and `+incompatible` match.
const VERSION = /^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/**
 * True when the path is safe to put in a proxy URL: a lower case domain with a dot as the first
 * element, then URL-safe elements, none ending in a dot. Not the same check as Go's own.
 */
export function isModulePath(path: string): boolean {
  const elements = path.split("/");
  return (
    PATH_DOMAIN.test(elements[0]) &&
    elements.every((element) => PATH_ELEMENT.test(element) && !element.endsWith("."))
  );
}

/** True when the text is a semver version with a `v` prefix, as Go versions are. */
export function isModuleVersion(version: string): boolean {
  return VERSION.test(version);
}

/** Escapes a path or version as the proxy does: each capital becomes `!` and its lower case. */
export function escapeModulePath(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => `!${letter.toLowerCase()}`);
}

/**
 * Throws, with a message that holds neither value, when `isModulePath` rejects the path or
 * `isModuleVersion` rejects the version.
 */
export function assertProxyRequest(path: string, version: string): void {
  if (!isModulePath(path)) throw new Error("The module path is not valid on the Go module proxy.");
  if (!isModuleVersion(version)) throw new Error("The version is not a valid Go module version.");
}

function request(fetchFn: FetchFn, url: string) {
  return fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
}

/**
 * The redirect target as a URL string when it is an HTTPS URL on STORAGE_HOST without user info,
 * else undefined.
 */
function storageLocation(location: string | null | undefined): string | undefined {
  if (!location) return undefined;
  try {
    const url = new URL(location);
    // A URL with user info makes fetch throw, with the whole URL in the message.
    const accepted =
      url.protocol === "https:" &&
      url.host === STORAGE_HOST &&
      url.username === "" &&
      url.password === "";
    return accepted ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Downloads the zip of one version of a module from proxy.golang.org. Throws, before any request,
 * what `assertProxyRequest` throws for the path and the version. Sends every request with
 * `redirect: "manual"` and gives it TIMEOUT_MS. Follows one redirect (status 301, 302, 303, 307 or
 * 308), only when `Location` is an absolute HTTPS URL on storage.googleapis.com without user info.
 * Throws for any other redirect and for a second redirect. Throws when a response has a status
 * other than 2xx or a redirect. Throws when the zip is over MAX_ZIP_BYTES. Checks that limit in
 * the `content-length` of the response that carries the body, before it reads the body, and again
 * on the body itself. Reads a streamed body chunk by chunk and stops at the limit. Errors from
 * `fetchFn` pass through. The messages built here never include the redirect URL.
 */
export async function fetchModuleZip(
  path: string,
  version: string,
  fetchFn: FetchFn = fetch as unknown as FetchFn
): Promise<Buffer> {
  assertProxyRequest(path, version);
  const label = `${path} ${version}`;

  let response = await request(
    fetchFn,
    `${PROXY_URL}/${escapeModulePath(path)}/@v/${escapeModulePath(version)}.zip`
  );
  if (REDIRECT_STATUSES.has(response.status)) {
    const target = storageLocation(response.headers?.get("location"));
    if (!target) {
      throw new Error(
        `The Go module proxy redirected ${label} to somewhere other than ${STORAGE_HOST}.`
      );
    }
    response = await request(fetchFn, target);
    if (REDIRECT_STATUSES.has(response.status)) {
      throw new Error(`The download of ${label} was redirected a second time.`);
    }
    if (!response.ok) {
      throw new Error(`Downloading the zip of ${label} failed (HTTP ${response.status}).`);
    }
  } else if (!response.ok) {
    throw new Error(`The Go module proxy has no version ${label} (HTTP ${response.status}).`);
  }

  const tooLarge = () => new Error(`The zip of ${label} is larger than ${MAX_ZIP_MIB} MiB.`);
  if (Number(response.headers?.get("content-length")) > MAX_ZIP_BYTES) throw tooLarge();
  const bytes = response.body
    ? await readCapped(response.body, MAX_ZIP_BYTES, tooLarge)
    : Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_ZIP_BYTES) throw tooLarge();
  return bytes;
}
