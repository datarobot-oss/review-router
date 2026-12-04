import { inflateRawSync } from "zlib";

const END_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const END_SIZE = 22;
const CENTRAL_SIZE = 46;
const LOCAL_SIZE = 30;
const MAX_COMMENT = 0xffff;
const ZIP64_COUNT = 0xffff;
const ZIP64_OFFSET = 0xffffffff;
const ENCRYPTED = 0x1;
const STORED = 0;
const DEFLATED = 8;

export interface WheelLimits {
  maxEntries: number;
  /** A Python file larger than this is skipped, not read. */
  maxFileBytes: number;
  /** The most bytes the Python files it reads may hold together. Over this, readWheel throws. */
  maxTotalBytes: number;
}

export const WHEEL_LIMITS: WheelLimits = {
  maxEntries: 20_000,
  maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
};

export interface WheelContents {
  /** Every entry of the archive, in archive order. */
  paths: string[];
  /** The text of each Python file, by path. */
  sources: Map<string, string>;
  /** Python files over the size limit, which were not read. */
  skipped: string[];
}

/** Thrown when readWheel can't read an archive. */
export class WheelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WheelError";
  }
}

function within(archive: Buffer, start: number, length: number): void {
  if (start < 0 || length < 0 || start + length > archive.length) {
    throw new WheelError("The archive is truncated or malformed.");
  }
}

function findEnd(archive: Buffer): number {
  const last = archive.length - END_SIZE;
  for (let at = last; at >= Math.max(0, last - MAX_COMMENT); at--) {
    if (archive.readUInt32LE(at) === END_SIGNATURE) return at;
  }
  throw new WheelError("The archive is not a zip file.");
}

interface Entry {
  path: string;
  flags: number;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

function readEntry(archive: Buffer, entry: Entry): Buffer {
  if (entry.flags & ENCRYPTED) throw new WheelError(`${entry.path} is encrypted.`);
  within(archive, entry.localOffset, LOCAL_SIZE);
  if (archive.readUInt32LE(entry.localOffset) !== LOCAL_SIGNATURE) {
    throw new WheelError("The archive is truncated or malformed.");
  }
  const dataStart =
    entry.localOffset +
    LOCAL_SIZE +
    archive.readUInt16LE(entry.localOffset + 26) +
    archive.readUInt16LE(entry.localOffset + 28);
  within(archive, dataStart, entry.compressedSize);
  const data = archive.subarray(dataStart, dataStart + entry.compressedSize);

  const mismatch = new WheelError(`${entry.path} does not match its declared size.`);
  if (entry.method === STORED) {
    if (data.length !== entry.size) throw mismatch;
    return data;
  }
  if (entry.method !== DEFLATED) {
    throw new WheelError(`${entry.path} uses compression method ${entry.method}.`);
  }
  let inflated: Buffer;
  try {
    // The cap stops a small entry from inflating into gigabytes.
    inflated = inflateRawSync(data, { maxOutputLength: Math.max(entry.size, 1) });
  } catch {
    throw mismatch;
  }
  if (inflated.length !== entry.size) throw mismatch;
  return inflated;
}

/**
 * Lists the entries of a wheel, which is a zip archive, and reads the text of its Python files.
 * Skips a Python file larger than `limits.maxFileBytes`. Throws a WheelError when the archive
 * isn't a zip, is truncated or ZIP64, has more than `limits.maxEntries` entries, or its Python
 * files hold more than `limits.maxTotalBytes` together. Also throws when a Python file is
 * encrypted, uses a method other than stored or deflate, or doesn't match its declared size.
 */
export function readWheel(archive: Buffer, limits: WheelLimits = WHEEL_LIMITS): WheelContents {
  const end = findEnd(archive);
  const count = archive.readUInt16LE(end + 10);
  const directorySize = archive.readUInt32LE(end + 12);
  const directoryStart = archive.readUInt32LE(end + 16);
  if (count === ZIP64_COUNT || directoryStart === ZIP64_OFFSET) {
    throw new WheelError("ZIP64 archives are not supported.");
  }
  if (count > limits.maxEntries) {
    throw new WheelError(`The archive has more than ${limits.maxEntries} entries.`);
  }
  within(archive, directoryStart, directorySize);

  const contents: WheelContents = { paths: [], sources: new Map(), skipped: [] };
  let total = 0;
  let at = directoryStart;
  for (let index = 0; index < count; index++) {
    within(archive, at, CENTRAL_SIZE);
    if (archive.readUInt32LE(at) !== CENTRAL_SIGNATURE) {
      throw new WheelError("The archive is truncated or malformed.");
    }
    const nameLength = archive.readUInt16LE(at + 28);
    within(archive, at + CENTRAL_SIZE, nameLength);
    const entry: Entry = {
      path: archive.toString("utf8", at + CENTRAL_SIZE, at + CENTRAL_SIZE + nameLength),
      flags: archive.readUInt16LE(at + 8),
      method: archive.readUInt16LE(at + 10),
      compressedSize: archive.readUInt32LE(at + 20),
      size: archive.readUInt32LE(at + 24),
      localOffset: archive.readUInt32LE(at + 42),
    };
    at += CENTRAL_SIZE + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);

    contents.paths.push(entry.path);
    if (!entry.path.endsWith(".py")) continue;
    if (entry.size > limits.maxFileBytes) {
      contents.skipped.push(entry.path);
      continue;
    }
    total += entry.size;
    if (total > limits.maxTotalBytes) {
      throw new WheelError(
        `The Python files hold more than ${limits.maxTotalBytes} bytes in total.`
      );
    }
    contents.sources.set(entry.path, readEntry(archive, entry).toString("utf8"));
  }
  return contents;
}
