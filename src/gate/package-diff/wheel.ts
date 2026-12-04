import { listZipEntries, readZipEntry, ZipError } from "./zip";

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

export { ZipError as WheelError };

/**
 * Lists the entries of a wheel, which is a zip archive, and reads the text of its Python files.
 * Skips a Python file larger than `limits.maxFileBytes`. Throws a ZipError when the archive
 * isn't a zip, is truncated or ZIP64, has more than `limits.maxEntries` entries, or its Python
 * files hold more than `limits.maxTotalBytes` together. Also throws when a Python file is
 * encrypted, uses a method other than stored or deflate, or doesn't match its declared size.
 */
export function readWheel(archive: Buffer, limits: WheelLimits = WHEEL_LIMITS): WheelContents {
  const contents: WheelContents = { paths: [], sources: new Map(), skipped: [] };
  let total = 0;
  for (const entry of listZipEntries(archive, limits.maxEntries)) {
    contents.paths.push(entry.path);
    if (!entry.path.endsWith(".py")) continue;
    if (entry.size > limits.maxFileBytes) {
      contents.skipped.push(entry.path);
      continue;
    }
    total += entry.size;
    if (total > limits.maxTotalBytes) {
      throw new ZipError(`The Python files hold more than ${limits.maxTotalBytes} bytes in total.`);
    }
    contents.sources.set(entry.path, readZipEntry(archive, entry).toString("utf8"));
  }
  return contents;
}
