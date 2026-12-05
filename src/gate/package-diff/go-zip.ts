import { createHash } from "crypto";
import { listZipEntries, readZipEntry, ZipEntry, ZipError } from "./zip";

export interface GoZipLimits {
  maxEntries: number;
  /** The most bytes the files may hold together, by their declared sizes. */
  maxTotalBytes: number;
}

/** The most entries the gate reads, and Go's own limit on the total size of the files. */
export const GO_ZIP_LIMITS: GoZipLimits = {
  maxEntries: 100_000,
  maxTotalBytes: 500 * 1024 * 1024,
};

export interface ModuleZip {
  /** The `h1:` hash of the zip, as `go.sum` records it. */
  h1: string;
  /** The sha256 hex and the uncompressed size of each entry, by path relative to the module. */
  files: Map<string, { sha256: string; size: number }>;
  /** The length of the archive in bytes. */
  size: number;
  /** Reads one file again and returns it as UTF-8 text. Throws a ZipError for an unknown path. */
  text(path: string): string;
}

/** Returns the entries by path relative to the module, after checking their names and sizes. */
function checkEntries(
  entries: ZipEntry[],
  prefix: string,
  limits: GoZipLimits
): Map<string, ZipEntry> {
  const byPath = new Map<string, ZipEntry>();
  let total = 0;
  for (const entry of entries) {
    if (!entry.path.startsWith(prefix)) throw new ZipError(`${entry.path} is outside ${prefix}.`);
    if (entry.path.includes("\n")) throw new ZipError(`${entry.path} has a newline in its name.`);
    const relative = entry.path.slice(prefix.length);
    if (relative.split("/").includes("..")) throw new ZipError(`${entry.path} has a .. element.`);
    if (byPath.has(relative)) throw new ZipError(`${entry.path} appears twice.`);
    byPath.set(relative, entry);
    total += entry.size;
    if (total > limits.maxTotalBytes) {
      throw new ZipError(`The files hold more than ${limits.maxTotalBytes} bytes in total.`);
    }
  }
  return byPath;
}

/**
 * Opens a Go module zip, which `<path>@<version>` names, and computes its `h1:` hash over every
 * entry, in the way Go's `dirhash.HashZip` does. Inflates one entry at a time and keeps only its
 * hash and size. Throws a ZipError when the archive isn't a zip, is truncated or ZIP64, has more
 * than `limits.maxEntries` entries, or holds more than `limits.maxTotalBytes` in declared sizes,
 * which it checks before it inflates anything. Also throws when an entry name lies outside
 * `<path>@<version>/`, has a `..` element or a newline, or appears twice, or when an entry is
 * encrypted, uses a method other than stored or deflate, or doesn't match its declared size.
 */
export function openModuleZip(
  archive: Buffer,
  path: string,
  version: string,
  limits: GoZipLimits = GO_ZIP_LIMITS
): ModuleZip {
  const prefix = `${path}@${version}/`;
  const entries = checkEntries(listZipEntries(archive, limits.maxEntries), prefix, limits);

  const files = new Map<string, { sha256: string; size: number }>();
  const lines: { name: Buffer; line: string }[] = [];
  for (const [relative, entry] of entries) {
    const content = readZipEntry(archive, entry);
    const sha256 = createHash("sha256").update(content).digest("hex");
    files.set(relative, { sha256, size: content.length });
    lines.push({ name: Buffer.from(entry.path), line: `${sha256}  ${entry.path}\n` });
  }
  lines.sort((a, b) => Buffer.compare(a.name, b.name));
  const summary = createHash("sha256");
  for (const { line } of lines) summary.update(line);

  return {
    h1: `h1:${summary.digest("base64")}`,
    files,
    size: archive.length,
    text(file: string): string {
      const entry = entries.get(file);
      if (!entry) throw new ZipError(`${file} is not in the module zip.`);
      return readZipEntry(archive, entry).toString("utf8");
    },
  };
}
