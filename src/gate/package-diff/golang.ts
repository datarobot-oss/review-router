import { SyntaxNode } from "@lezer/common";
import { parser } from "@lezer/go";
import { addHosts } from "./hosts";
import { Capability } from "./python";

const IMPORT_CAPABILITIES = new Map<string, Capability>([
  ["os/exec", "process"],
  ["syscall", "process"],
  ["golang.org/x/sys/unix", "process"],
  ["golang.org/x/sys/windows", "process"],
  ["plugin", "dynamic code"],
  ["unsafe", "unsafe memory"],
  ["C", "native code"],
  ["net", "network"],
  ["net/http", "network"],
  ["net/rpc", "network"],
  ["net/smtp", "network"],
  ["crypto/tls", "network"],
]);
const BASE64_BLOB = /[A-Za-z0-9+/=]{200,}/;
const LINKNAME_DIRECTIVE = /^\/\/go:linkname(?:\s|$)/;
// The parser may nest or drop a declaration that follows a syntax error, so a file with an
// error node is searched by text as well.
const INIT_DECLARATION = /^func\s+init\s*\(/m;
// Imports come first in a Go file, so the text from the first declaration on holds none.
const FIRST_DECLARATION = /^(?:func|type|var|const)\b/m;

/**
 * Imports that make a package able to run commands. A package with an `init()` function and one
 * of these imports can run a command as soon as it loads.
 */
export const RUNS_COMMANDS: ReadonlySet<string> = new Set([
  "os/exec",
  "syscall",
  "golang.org/x/sys/unix",
  "golang.org/x/sys/windows",
  "plugin",
]);

/** What a scan finds in one Go source file. */
export interface GoFileScan {
  /** Import paths, such as `os/exec`, `unsafe` or `C`. */
  imports: Set<string>;
  /** True when the file declares a top-level function named `init`. */
  init: boolean;
  /** True when the file has a `//go:linkname` directive. */
  linkname: boolean;
  /**
   * Hosts of `http` and `https` URLs in string literals, in lower case. An IPv6 host keeps its
   * brackets.
   */
  hosts: Set<string>;
  /** True when a string literal holds a run of 200 or more base64 characters. */
  blob: boolean;
}

/** The capability an import path stands for, or undefined for a path that is not a capability. */
export function goCapability(importPath: string): Capability | undefined {
  return IMPORT_CAPABILITIES.get(importPath);
}

/** The import path of an `ImportSpec`, without its quotes, or undefined when it has none. */
function importPath(spec: SyntaxNode, source: string): string | undefined {
  const literal = spec.getChild("String");
  return literal ? source.slice(literal.from + 1, literal.to - 1) : undefined;
}

/**
 * Scans one Go source file without building or running it: its imports, whether it declares a
 * top-level `init()`, whether it has a `//go:linkname` directive, the hosts of URLs in its string
 * literals, and whether a string literal holds a long base64 run. A syntax error never becomes a
 * fact. The scan reports what it still finds around the error.
 */
export function scanGoFile(source: string): GoFileScan {
  const scan: GoFileScan = {
    imports: new Set(),
    init: false,
    linkname: false,
    hosts: new Set(),
    blob: false,
  };
  let hasError = false;

  parser.parse(source).iterate({
    enter: (ref) => {
      if (ref.type.isError) {
        hasError = true;
      } else if (ref.name === "ImportSpec") {
        const path = importPath(ref.node, source);
        if (path !== undefined) scan.imports.add(path);
      } else if (ref.name === "FunctionDecl") {
        const name = ref.node.getChild("DefName");
        if (ref.node.parent?.name === "SourceFile" && name) {
          scan.init ||= source.slice(name.from, name.to) === "init";
        }
      } else if (ref.name === "LineComment") {
        scan.linkname ||= LINKNAME_DIRECTIVE.test(source.slice(ref.from, ref.to));
      } else if (ref.name === "String") {
        const text = source.slice(ref.from, ref.to);
        addHosts(text, scan.hosts);
        scan.blob ||= BASE64_BLOB.test(text);
      }
      return undefined;
    },
  });
  if (hasError && INIT_DECLARATION.test(source)) scan.init = true;
  return scan;
}

/** The import paths of one Go source file, read from the text before its first declaration. */
export function scanGoImports(source: string): Set<string> {
  const end = source.search(FIRST_DECLARATION);
  return scanGoFile(end === -1 ? source : source.slice(0, end)).imports;
}
