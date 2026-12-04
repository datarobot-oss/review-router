import { gzipSync } from "zlib";

export interface TarballEntry {
  path: string;
  content: string | Buffer;
  /** Write the full path in a PAX header and a cut-off name in the entry header. */
  pax?: boolean;
  /** The tar type flag. Defaults to `0`, a regular file. */
  type?: string;
}

const BLOCK = 512;
const NAME_BYTES = 100;
const PREFIX_BYTES = 155;

function header(name: string, prefix: string, size: number, type: string): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, NAME_BYTES, "utf8");
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  block.write("00000000000\0", 136);
  block.write("        ", 148);
  block.write(type, 156);
  block.write("ustar\0", 257);
  block.write("00", 263);
  block.write(prefix, 345, PREFIX_BYTES, "utf8");
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

function padded(data: Buffer): Buffer {
  return Buffer.concat([data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK)]);
}

function paxRecord(key: string, value: string): Buffer {
  const rest = Buffer.byteLength(` ${key}=${value}\n`);
  let length = rest + String(rest).length;
  if (String(length).length !== String(rest).length) length = rest + String(length).length;
  return Buffer.from(`${length} ${key}=${value}\n`, "utf8");
}

/** Splits a path longer than the name field into a ustar prefix and a name. */
function splitPath(path: string): [prefix: string, name: string] {
  if (Buffer.byteLength(path) <= NAME_BYTES) return ["", path];
  const slash = path.indexOf("/", path.length - NAME_BYTES);
  return [path.slice(0, slash), path.slice(slash + 1)];
}

/** Builds a gzipped tar archive in memory, the way `npm pack` packs a package. */
export function buildTarball(entries: TarballEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content);
    const type = entry.type ?? "0";
    if (entry.pax) {
      const record = paxRecord("path", entry.path);
      parts.push(header("PaxHeader/entry", "", record.length, "x"), padded(record));
      parts.push(header(entry.path.slice(0, NAME_BYTES), "", data.length, type), padded(data));
    } else {
      const [prefix, name] = splitPath(entry.path);
      parts.push(header(name, prefix, data.length, type), padded(data));
    }
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(parts));
}
