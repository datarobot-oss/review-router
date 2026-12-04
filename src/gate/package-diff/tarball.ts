import { gunzipSync } from "zlib";

const BLOCK = 512;
// Entry headers, PAX records and padding come on top of the file bytes in the inflated archive.
const OVERHEAD_PER_ENTRY = 4096;
const SCRIPT_FILE = /\.(js|cjs|mjs)$/i;
const REGULAR_FILE = new Set(["0", "\0"]);
const PAX_HEADER = "x";
const PAX_GLOBAL_HEADER = "g";
const USTAR_MAGIC = "ustar\0";

export interface TarballLimits {
  maxEntries: number;
  /** A script larger than this is skipped, not read. */
  maxFileBytes: number;
  /** The most bytes the files may hold together. Over this, readTarball throws. */
  maxTotalBytes: number;
}

export const TARBALL_LIMITS: TarballLimits = {
  maxEntries: 20_000,
  maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
};

export interface TarballContents {
  /** Every regular file of the archive without its top folder, in archive order. */
  paths: string[];
  /** The text of each `.js`, `.cjs` and `.mjs` file, by path. */
  sources: Map<string, string>;
  /** Scripts over the size limit, which were not read. */
  skipped: string[];
}

/** Thrown when readTarball can't read an archive. */
export class TarballError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TarballError";
  }
}

function truncated(): TarballError {
  return new TarballError("The archive is truncated or malformed.");
}

function text(block: Buffer, from: number, to: number): string {
  const field = block.subarray(from, to);
  const end = field.indexOf(0);
  return field.toString("utf8", 0, end < 0 ? field.length : end);
}

function octal(block: Buffer, from: number, to: number): number {
  const digits = text(block, from, to).trim();
  return /^[0-7]+$/.test(digits) ? parseInt(digits, 8) : NaN;
}

function checksumMatches(block: Buffer): boolean {
  let sum = 0;
  for (let at = 0; at < BLOCK; at++) sum += at >= 148 && at < 156 ? 0x20 : block[at];
  return sum === octal(block, 148, 156);
}

/** The `path` record of a PAX header body, or undefined when it has none. */
function paxPath(body: Buffer): string | undefined {
  let path: string | undefined;
  let at = 0;
  while (at < body.length) {
    const space = body.indexOf(0x20, at);
    const length = Number(body.toString("utf8", at, space < 0 ? at : space));
    if (
      space < 0 ||
      !Number.isInteger(length) ||
      length <= space - at ||
      at + length > body.length
    ) {
      throw truncated();
    }
    const record = body.toString("utf8", space + 1, at + length - 1);
    if (record.startsWith("path=")) path = record.slice("path=".length);
    at += length;
  }
  return path;
}

function inflate(archive: Buffer, limits: TarballLimits): Buffer {
  const cap = limits.maxTotalBytes + limits.maxEntries * OVERHEAD_PER_ENTRY;
  try {
    return gunzipSync(archive, { maxOutputLength: cap });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
      throw new TarballError(`The archive inflates to more than ${cap} bytes.`);
    }
    throw new TarballError("The archive is not gzip data.");
  }
}

/**
 * Lists the regular files of an npm package tarball, a gzipped tar archive, and reads the text
 * of its `.js`, `.cjs` and `.mjs` files. Drops the top folder of each path, as npm does, and
 * reads long paths from PAX headers and the ustar prefix field. Skips a script larger than
 * `limits.maxFileBytes`. Throws a TarballError when the data isn't gzip, isn't a tar archive or
 * is truncated, has more than `limits.maxEntries` entries, inflates to more than
 * `limits.maxTotalBytes` plus the header room for `limits.maxEntries` entries, or its files hold
 * more than `limits.maxTotalBytes` together.
 */
export function readTarball(
  archive: Buffer,
  limits: TarballLimits = TARBALL_LIMITS
): TarballContents {
  const data = inflate(archive, limits);
  const contents: TarballContents = { paths: [], sources: new Map(), skipped: [] };
  let entries = 0;
  let total = 0;
  let paxName: string | undefined;
  let at = 0;
  while (at < data.length) {
    if (at + BLOCK > data.length) throw truncated();
    const block = data.subarray(at, at + BLOCK);
    if (block.every((byte) => byte === 0)) break;
    if (!checksumMatches(block)) throw new TarballError("The archive is not a tar archive.");
    const type = String.fromCharCode(block[156]);
    const size = octal(block, 124, 136);
    if (Number.isNaN(size)) throw new TarballError("The archive is not a tar archive.");
    const bodyStart = at + BLOCK;
    if (bodyStart + size > data.length) throw truncated();
    at = bodyStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === PAX_HEADER) {
      paxName = paxPath(data.subarray(bodyStart, bodyStart + size));
      continue;
    }
    if (type === PAX_GLOBAL_HEADER) continue;

    entries++;
    if (entries > limits.maxEntries) {
      throw new TarballError(`The archive has more than ${limits.maxEntries} entries.`);
    }
    const prefix = block.toString("latin1", 257, 263) === USTAR_MAGIC ? text(block, 345, 500) : "";
    const name = paxName ?? (prefix ? `${prefix}/${text(block, 0, 100)}` : text(block, 0, 100));
    paxName = undefined;
    if (!REGULAR_FILE.has(type)) continue;

    total += size;
    if (total > limits.maxTotalBytes) {
      throw new TarballError(`The files hold more than ${limits.maxTotalBytes} bytes in total.`);
    }
    const slash = name.indexOf("/");
    if (slash < 0) continue;
    const path = name.slice(slash + 1);
    contents.paths.push(path);
    if (!SCRIPT_FILE.test(path)) continue;
    if (size > limits.maxFileBytes) contents.skipped.push(path);
    else contents.sources.set(path, data.toString("utf8", bodyStart, bodyStart + size));
  }
  return contents;
}
