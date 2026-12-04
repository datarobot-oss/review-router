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

/** One entry of a zip central directory. */
export interface ZipEntry {
  path: string;
  flags: number;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

/** Thrown when listZipEntries or readZipEntry can't read an archive. */
export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipError";
  }
}

function within(archive: Buffer, start: number, length: number): void {
  if (start < 0 || length < 0 || start + length > archive.length) {
    throw new ZipError("The archive is truncated or malformed.");
  }
}

function findEnd(archive: Buffer): number {
  const last = archive.length - END_SIZE;
  for (let at = last; at >= Math.max(0, last - MAX_COMMENT); at--) {
    if (archive.readUInt32LE(at) === END_SIGNATURE) return at;
  }
  throw new ZipError("The archive is not a zip file.");
}

/**
 * Lists the entries of a zip archive, in archive order, without reading their data. Throws a
 * ZipError when the archive isn't a zip, is truncated or ZIP64, or has more than `maxEntries`
 * entries.
 */
export function listZipEntries(archive: Buffer, maxEntries: number): ZipEntry[] {
  const end = findEnd(archive);
  const count = archive.readUInt16LE(end + 10);
  const directorySize = archive.readUInt32LE(end + 12);
  const directoryStart = archive.readUInt32LE(end + 16);
  if (count === ZIP64_COUNT || directoryStart === ZIP64_OFFSET) {
    throw new ZipError("ZIP64 archives are not supported.");
  }
  if (count > maxEntries) {
    throw new ZipError(`The archive has more than ${maxEntries} entries.`);
  }
  within(archive, directoryStart, directorySize);

  const entries: ZipEntry[] = [];
  let at = directoryStart;
  for (let index = 0; index < count; index++) {
    within(archive, at, CENTRAL_SIZE);
    if (archive.readUInt32LE(at) !== CENTRAL_SIGNATURE) {
      throw new ZipError("The archive is truncated or malformed.");
    }
    const nameLength = archive.readUInt16LE(at + 28);
    within(archive, at + CENTRAL_SIZE, nameLength);
    entries.push({
      path: archive.toString("utf8", at + CENTRAL_SIZE, at + CENTRAL_SIZE + nameLength),
      flags: archive.readUInt16LE(at + 8),
      method: archive.readUInt16LE(at + 10),
      compressedSize: archive.readUInt32LE(at + 20),
      size: archive.readUInt32LE(at + 24),
      localOffset: archive.readUInt32LE(at + 42),
    });
    at += CENTRAL_SIZE + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
  }
  return entries;
}

/**
 * Reads the content of one entry of a zip archive. Throws a ZipError when the entry is
 * encrypted, uses a method other than stored or deflate, lies outside the archive, or doesn't
 * match its declared size. Inflates at most the declared size, so a small entry can't grow
 * into gigabytes.
 */
export function readZipEntry(archive: Buffer, entry: ZipEntry): Buffer {
  if (entry.flags & ENCRYPTED) throw new ZipError(`${entry.path} is encrypted.`);
  within(archive, entry.localOffset, LOCAL_SIZE);
  if (archive.readUInt32LE(entry.localOffset) !== LOCAL_SIGNATURE) {
    throw new ZipError("The archive is truncated or malformed.");
  }
  const dataStart =
    entry.localOffset +
    LOCAL_SIZE +
    archive.readUInt16LE(entry.localOffset + 26) +
    archive.readUInt16LE(entry.localOffset + 28);
  within(archive, dataStart, entry.compressedSize);
  const data = archive.subarray(dataStart, dataStart + entry.compressedSize);

  const mismatch = new ZipError(`${entry.path} does not match its declared size.`);
  if (entry.method === STORED) {
    if (data.length !== entry.size) throw mismatch;
    return data;
  }
  if (entry.method !== DEFLATED) {
    throw new ZipError(`${entry.path} uses compression method ${entry.method}.`);
  }
  let inflated: Buffer;
  try {
    inflated = inflateRawSync(data, { maxOutputLength: Math.max(entry.size, 1) });
  } catch {
    throw mismatch;
  }
  if (inflated.length !== entry.size) throw mismatch;
  return inflated;
}
