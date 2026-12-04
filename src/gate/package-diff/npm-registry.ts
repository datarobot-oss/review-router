import { createHash } from "crypto";
import { FetchFn } from "./pypi";

const REGISTRY_HOST = "registry.npmjs.org";
const MAX_TARBALL_MIB = 50;
const MAX_TARBALL_BYTES = MAX_TARBALL_MIB * 1024 * 1024;
const MAX_NAME_LENGTH = 214;
const TIMEOUT_MS = 30_000;
// The name rules of npm: URL-safe, with an optional lowercase `@scope/` in front. Legacy package
// names, such as `JSONStream`, have capitals. A scope never does.
const PACKAGE_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-zA-Z0-9-~][a-zA-Z0-9-._~]*$/;
// A semver version. Rules out dist-tags such as `latest` and anything that is not a version.
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA512 = /^sha512-([A-Za-z0-9+/]+={0,2})$/;

/** The part of a registry version manifest that the package diff reads. */
export interface NpmManifest {
  name: string;
  version: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  _npmUser?: { name?: string };
  dist: {
    tarball: string;
    /** Subresource Integrity hashes, separated by spaces. */
    integrity?: string;
    /** Present when the version was published with provenance. */
    attestations?: unknown;
    unpackedSize?: number;
  };
}

/** True when the text is a semver version, which holds only letters, digits, `.`, `-` and `+`. */
export function isPackageVersion(version: string): boolean {
  return VERSION.test(version);
}

/** True when npm allows the name, so it can't reach the registry URL as anything but a name. */
export function isPackageName(name: string): boolean {
  return name.length <= MAX_NAME_LENGTH && PACKAGE_NAME.test(name);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isObject(value)) return undefined;
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")
  );
}

function toManifest(body: unknown): NpmManifest | undefined {
  if (!isObject(body) || typeof body.name !== "string" || typeof body.version !== "string") {
    return undefined;
  }
  const dist = body.dist;
  if (!isObject(dist) || typeof dist.tarball !== "string") return undefined;
  const user = isObject(body._npmUser) ? body._npmUser : undefined;
  return {
    name: body.name,
    version: body.version,
    scripts: stringRecord(body.scripts),
    dependencies: stringRecord(body.dependencies),
    optionalDependencies: stringRecord(body.optionalDependencies),
    _npmUser: user && { name: typeof user.name === "string" ? user.name : undefined },
    dist: {
      tarball: dist.tarball,
      integrity: typeof dist.integrity === "string" ? dist.integrity : undefined,
      attestations: dist.attestations,
      unpackedSize: typeof dist.unpackedSize === "number" ? dist.unpackedSize : undefined,
    },
  };
}

function request(fetchFn: FetchFn, url: string) {
  return fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
}

/**
 * Reads the manifest of one version of a package from the npm registry. Follows no redirect and
 * gives the request TIMEOUT_MS. Throws when the name is not a valid npm package name or the
 * version is not a semver version, in which case it sends nothing. Also throws when the registry
 * has no such version, when the answer is not a manifest, or when the manifest is for another
 * name or version than requested.
 */
export async function fetchManifest(
  name: string,
  version: string,
  fetchFn: FetchFn = fetch as unknown as FetchFn
): Promise<NpmManifest> {
  if (!isPackageName(name)) throw new Error("The package name is not valid on the npm registry.");
  if (!isPackageVersion(version)) throw new Error("The version is not a valid npm version.");
  const response = await request(
    fetchFn,
    `https://${REGISTRY_HOST}/${name.replaceAll("/", "%2F")}/${encodeURIComponent(version)}`
  );
  if (!response.ok) {
    throw new Error(
      `The npm registry has no version ${name} ${version} (HTTP ${response.status}).`
    );
  }
  const manifest = toManifest(await response.json());
  if (!manifest) throw new Error(`The npm registry returned no manifest for ${name} ${version}.`);
  if (manifest.name !== name || manifest.version !== version) {
    throw new Error(`The npm registry returned another package than ${name} ${version}.`);
  }
  return manifest;
}

function hostedOnRegistry(tarball: string): boolean {
  try {
    const url = new URL(tarball);
    return url.protocol === "https:" && url.host === REGISTRY_HOST;
  } catch {
    return false;
  }
}

/**
 * Reads a body into one buffer. Cancels the stream and throws `tooLarge()` as soon as the body
 * passes MAX_TARBALL_BYTES, so an oversized body is never held whole.
 */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  tooLarge: () => Error
): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    total += chunk.value.length;
    if (total > MAX_TARBALL_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks);
}

/**
 * Downloads the tarball that a manifest names and checks it against the sha512 in
 * `dist.integrity`. Follows no redirect, downloads only over HTTPS from registry.npmjs.org, and
 * gives the request TIMEOUT_MS. Throws, before any download, when the tarball is hosted
 * elsewhere or the manifest lists no sha512. Also throws when the download fails, doesn't match
 * the hash, or is over MAX_TARBALL_BYTES, which it checks in `content-length` before it reads the
 * body and again on the body. It reads a streamed body chunk by chunk and stops at the limit.
 */
export async function fetchTarball(
  manifest: NpmManifest,
  fetchFn: FetchFn = fetch as unknown as FetchFn
): Promise<Buffer> {
  const label = `${manifest.name} ${manifest.version}`;
  if (!hostedOnRegistry(manifest.dist.tarball)) {
    throw new Error(`The tarball of ${label} is not hosted on ${REGISTRY_HOST}.`);
  }
  const expected = manifest.dist.integrity
    ?.split(/\s+/)
    .map((hash) => SHA512.exec(hash)?.[1])
    .find((hash) => hash !== undefined);
  if (!expected) throw new Error(`${label} lists no sha512 integrity hash.`);

  const download = await request(fetchFn, manifest.dist.tarball);
  if (!download.ok) {
    throw new Error(`Downloading the tarball of ${label} failed (HTTP ${download.status}).`);
  }
  const tooLarge = () =>
    new Error(`The tarball of ${label} is larger than ${MAX_TARBALL_MIB} MiB.`);
  if (Number(download.headers?.get("content-length")) > MAX_TARBALL_BYTES) throw tooLarge();
  const bytes = download.body
    ? await readCapped(download.body, tooLarge)
    : Buffer.from(await download.arrayBuffer());
  if (bytes.length > MAX_TARBALL_BYTES) throw tooLarge();
  if (createHash("sha512").update(bytes).digest("base64") !== expected) {
    throw new Error(`${label} does not match the integrity hash the npm registry lists.`);
  }
  return bytes;
}
