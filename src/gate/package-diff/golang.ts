import { SyntaxNode } from "@lezer/common";
import { parser } from "@lezer/go";
import { addHosts } from "./hosts";
import { Capability } from "./python";

// Added to the imports of a file that imports `os` and uses `StartProcess`. `os.StartProcess`
// runs a command with no other import.
const START_PROCESS = "os.StartProcess";
const START_PROCESS_NAME = "StartProcess";
// The opener of a comment, a string or a rune literal.
const LITERAL_OPENER = /\/\/|\/\*|["`']/g;
// The opener of a comment, a string or a rune literal, or the identifier `StartProcess`.
const OPENER_OR_START_PROCESS = /\/\/|\/\*|["`']|\bStartProcess\b/g;
const DOT_IMPORT = ".";
const BLANK_IMPORT = "_";
const IMPORT_CAPABILITIES = new Map<string, Capability>([
  ["os/exec", "process"],
  ["syscall", "process"],
  ["golang.org/x/sys/unix", "process"],
  ["golang.org/x/sys/windows", "process"],
  ["golang.org/x/sys/plan9", "process"],
  ["golang.org/x/sys/execabs", "process"],
  [START_PROCESS, "process"],
  ["plugin", "dynamic code"],
  ["unsafe", "unsafe memory"],
  ["C", "native code"],
  ["net", "network"],
  ["net/http", "network"],
  ["net/rpc", "network"],
  ["net/smtp", "network"],
  ["crypto/tls", "network"],
]);
const BASE64_RUN = /[A-Za-z0-9+/=]+/g;
const BLOB_LENGTH = 200;
const LINKNAME_DIRECTIVE = /^\/\/go:linkname(?:\s|$)/;
// The parser may nest or drop a declaration that follows a syntax error, so a file with an
// error node is searched by text as well.
const INIT_DECLARATION = /^func\s+init\s*\(/m;
// A line that starts a top-level `var`, and a call on a selector, `pkg.Name(`, that no `.` or
// identifier character precedes.
const VAR_LINE = /^var[ \t][^\n]*/gm;
const SELECTOR_CALL =
  /(?<![\p{L}\p{Nd}_.])([\p{L}_][\p{L}\p{Nd}_]*)\.([\p{L}_][\p{L}\p{Nd}_]*)[ \t]*\(/gu;
const SIMPLE_ESCAPES = new Map([
  ["a", "\x07"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["\\", "\\"],
  ['"', '"'],
]);
// One escape sequence of a Go interpreted string, a run of plain text, or a lone backslash.
const ESCAPE_OR_TEXT =
  /\\(?:x([0-9a-fA-F]{2})|([0-7]{3})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([abfnrtv\\"]))|[^\\]+|\\/g;
// The tokens of the package clause and the import declarations. `TRIVIA` is one run of white space
// or one comment between them.
const TRIVIA = /[ \t\r\n]+|\/\/[^\n]*|\/\*[\s\S]*?\*\//y;
const IDENTIFIER = /[\p{L}_][\p{L}\p{Nd}_]*/uy;
const IMPORT_NAME = /[\p{L}_][\p{L}\p{Nd}_]*|\./uy;
const PACKAGE_KEYWORD = /package(?![\p{L}\p{Nd}_])/uy;
const IMPORT_KEYWORD = /import(?![\p{L}\p{Nd}_])/uy;
const SEMICOLON = /;/y;
const OPEN_PAREN = /\(/y;
const CLOSE_PAREN = /\)/y;
const BYTE_ORDER_MARK = "\uFEFF";

/**
 * Imports that let a package run a command, load a plugin or call native code, and
 * `os.StartProcess`, which stands for a file that imports `os` and uses `StartProcess`. A package
 * with an `init()` function and one of these can run a command as soon as it loads.
 */
export const RUNS_COMMANDS: ReadonlySet<string> = new Set([
  "os/exec",
  "syscall",
  "golang.org/x/sys/unix",
  "golang.org/x/sys/windows",
  "golang.org/x/sys/plan9",
  "golang.org/x/sys/execabs",
  "plugin",
  "C",
  START_PROCESS,
]);

/** What a scan finds in one Go source file. */
export interface GoFileScan {
  /**
   * Import paths as the Go compiler reads them, such as `os/exec`, `unsafe` or `C`. Also
   * `os.StartProcess` when the file imports `os` and holds the identifier `StartProcess` outside
   * comments, strings and rune literals.
   */
  imports: Set<string>;
  /**
   * True when the file declares a top-level function named `init`. In a file with a syntax error,
   * also true when a line starts with `func init(`.
   */
  init: boolean;
  /**
   * True when a top-level `var` is set by a call that runs when the package loads: a call through
   * the name of an import that runs commands, `os.StartProcess`, a function literal called in
   * place, or an unqualified call in a file that dot-imports such a package. In a file with a
   * syntax error, also true when a line starts with `var ` and calls a selector of an import that
   * runs commands, or `os.StartProcess`.
   */
  varCalls: boolean;
  /** True when the file has a `//go:linkname` directive. */
  linkname: boolean;
  /**
   * Hosts of `http` and `https` URLs in string literals, in lower case, without the hosts reserved
   * for examples and tests. An IPv6 host keeps its brackets. Skips a host that a template or a
   * further label continues.
   */
  hosts: Set<string>;
  /** True when a string literal holds a run of 200 or more base64 characters. */
  blob: boolean;
}

/** The capability an import path stands for, or undefined for a path that is not a capability. */
export function goCapability(importPath: string): Capability | undefined {
  return IMPORT_CAPABILITIES.get(importPath);
}

/** True when `text` has a run of 200 or more base64 characters. */
function hasBlob(text: string): boolean {
  // A loop, because a `{200,}` pattern overflows the regular expression stack on a run of millions.
  for (const run of text.matchAll(BASE64_RUN)) {
    if (run[0].length >= BLOB_LENGTH) return true;
  }
  return false;
}

/** The decoded text of an interpreted string body, or undefined when it has an invalid escape. */
function unquote(body: string): string | undefined {
  const chunks: Buffer[] = [];
  for (const match of body.matchAll(ESCAPE_OR_TEXT)) {
    const [text, hex, octal, unicode, wideUnicode, simple] = match;
    if (hex || octal) {
      const byte = parseInt(hex ?? octal, hex ? 16 : 8);
      if (byte > 0xff) return undefined;
      chunks.push(Buffer.from([byte]));
    } else if (unicode || wideUnicode) {
      const codePoint = parseInt(unicode ?? wideUnicode, 16);
      if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return undefined;
      chunks.push(Buffer.from(String.fromCodePoint(codePoint)));
    } else if (simple) {
      chunks.push(Buffer.from(SIMPLE_ESCAPES.get(simple) ?? simple));
    } else if (text === "\\") {
      return undefined;
    } else {
      chunks.push(Buffer.from(text));
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The import path that a string literal names, as the Go compiler reads it: a raw string without
 * its carriage returns and an interpreted string with its escapes decoded. A string with an
 * invalid escape keeps its text. Returns undefined when `literal` has no closing quote.
 */
function importPath(literal: string): string | undefined {
  if (literal.length < 2 || !literal.endsWith(literal[0])) return undefined;
  const body = literal.slice(1, -1);
  return literal.startsWith("`") ? body.replaceAll("\r", "") : (unquote(body) ?? body);
}

/** The import path of an `ImportSpec`, or undefined when it has no complete string. */
function specPath(spec: SyntaxNode, source: string): string | undefined {
  const literal = spec.getChild("String");
  return literal ? importPath(source.slice(literal.from, literal.to)) : undefined;
}

/** An import of a file with the name that the file gives the package. */
interface ImportName {
  path: string;
  /** The alias, `.` for a dot import, else the last element of the path. */
  name: string;
}

/** The name that an `ImportSpec` gives the package it imports. */
function importName(spec: SyntaxNode, path: string, source: string): string {
  const alias = spec.getChild("DefName");
  if (alias) return source.slice(alias.from, alias.to);
  if (spec.getChild(DOT_IMPORT)) return DOT_IMPORT;
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The names that a file gives the packages that can run commands. */
interface CommandNames {
  /** Names of imports in RUNS_COMMANDS, other than `os`. */
  packages: Set<string>;
  /** Names of the `os` import. */
  osNames: Set<string>;
  /** True when a dot import brings in the names of a package in RUNS_COMMANDS. */
  dotPackage: boolean;
  /** True when a dot import brings in the names of `os`. */
  dotOs: boolean;
}

function commandNames(imports: ImportName[]): CommandNames {
  const names: CommandNames = {
    packages: new Set(),
    osNames: new Set(),
    dotPackage: false,
    dotOs: false,
  };
  for (const { path, name } of imports) {
    if (name === BLANK_IMPORT) continue;
    if (path === "os") {
      if (name === DOT_IMPORT) names.dotOs = true;
      else names.osNames.add(name);
    } else if (RUNS_COMMANDS.has(path)) {
      if (name === DOT_IMPORT) names.dotPackage = true;
      else names.packages.add(name);
    }
  }
  return names;
}

/**
 * Returns a test for the callee of a call, true when the call runs a command or code in place:
 * a name from an import in RUNS_COMMANDS, `StartProcess` from `os`, a function literal, or an
 * unqualified name when a dot import brings in the names of such a package.
 */
function runsCommandsWhenCalled(
  { packages, osNames, dotPackage, dotOs }: CommandNames,
  source: string
): (callee: SyntaxNode | null) => boolean {
  const text = (node: SyntaxNode) => source.slice(node.from, node.to);

  return (call) => {
    let callee = call;
    // The expression inside `(` and `)` is the middle child.
    while (callee?.name === "ParenthesizedExpr") callee = callee.firstChild?.nextSibling ?? null;
    if (!callee) return false;
    if (callee.name === "FunctionLiteral") return true;
    if (callee.name === "VariableName") {
      return dotPackage || (dotOs && text(callee) === START_PROCESS_NAME);
    }
    // After a parse error, `pkg.Name(x)` can come back as a conversion to the type `pkg.Name`.
    const member = callee.getChild(callee.name === "QualifiedType" ? "TypeName" : "FieldName");
    const qualifier = callee.firstChild;
    if (!member || qualifier?.name !== "VariableName") return false;
    const name = text(qualifier);
    return packages.has(name) || (osNames.has(name) && text(member) === START_PROCESS_NAME);
  };
}

/**
 * True when a call under `declaration` has a callee that `runsCommands` accepts. Skips the body of
 * a function literal that no call uses as its callee, since it runs nothing at load.
 */
function callsAtLoad(
  declaration: SyntaxNode,
  runsCommands: (callee: SyntaxNode | null) => boolean
): boolean {
  const cursor = declaration.cursor();
  let depth = 0;
  for (;;) {
    const { name } = cursor;
    if ((name === "CallExpr" || name === "Conversion") && runsCommands(cursor.node.firstChild)) {
      return true;
    }
    if (name !== "FunctionLiteral" && cursor.firstChild()) {
      depth++;
      continue;
    }
    for (;;) {
      if (depth === 0) return false;
      if (cursor.nextSibling()) break;
      cursor.parent();
      depth--;
    }
  }
}

/**
 * True when a line that starts a top-level `var` calls a selector of an import that runs commands,
 * or `os.StartProcess`. Reads the text, so it also accepts a call inside a function literal that
 * isn't called, and misses a declaration that spans lines or a var group.
 */
function varCallsInText({ packages, osNames }: CommandNames, source: string): boolean {
  for (const [line] of source.matchAll(VAR_LINE)) {
    for (const [, qualifier, member] of line.matchAll(SELECTOR_CALL)) {
      if (packages.has(qualifier) || (osNames.has(qualifier) && member === START_PROCESS_NAME)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Scans one Go source file without building or running it: its imports, whether it declares a
 * top-level `init()`, whether a top-level `var` is set by a call that runs at load (see
 * `GoFileScan.varCalls`), whether it has a `//go:linkname` directive, the hosts of URLs in its
 * string literals, and whether a string literal holds a long base64 run. A syntax error itself is
 * not reported. The scan reports what it still finds around the error. The imports are those of
 * `scanGoImports` plus any the parser finds.
 */
export function scanGoFile(source: string): GoFileScan {
  const scan: GoFileScan = {
    imports: new Set(),
    init: false,
    varCalls: false,
    linkname: false,
    hosts: new Set(),
    blob: false,
  };
  let hasError = false;
  const importNames: ImportName[] = [];
  const varDeclarations: SyntaxNode[] = [];

  parser.parse(source).iterate({
    enter: (ref) => {
      if (ref.type.isError) {
        hasError = true;
      } else if (ref.name === "ImportSpec") {
        const path = specPath(ref.node, source);
        if (path !== undefined) {
          scan.imports.add(path);
          importNames.push({ path, name: importName(ref.node, path, source) });
        }
      } else if (ref.name === "VarDecl") {
        if (ref.node.parent?.name === "SourceFile") varDeclarations.push(ref.node);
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
        scan.blob ||= hasBlob(text);
      }
      return undefined;
    },
  });
  if (hasError && INIT_DECLARATION.test(source)) scan.init = true;
  const names = commandNames(importNames);
  const runsCommands = runsCommandsWhenCalled(names, source);
  scan.varCalls =
    varDeclarations.some((declaration) => callsAtLoad(declaration, runsCommands)) ||
    (hasError && varCallsInText(names, withoutLiterals(source)));
  for (const path of scanGoImports(source)) scan.imports.add(path);
  return scan;
}

/**
 * The import paths of one Go source file, read like `go/parser` in `ImportsOnly` mode without the
 * Lezer parser: the package clause, then the import declarations, with comments skipped between
 * tokens. Reading stops at the first token that does not belong there and returns the paths read so
 * far. Also returns `os.StartProcess` when the file imports `os` and holds the identifier
 * `StartProcess` outside comments, strings and rune literals.
 */
export function scanGoImports(source: string): Set<string> {
  const imports = readImports(source);
  if (imports.has("os") && hasStartProcess(source)) imports.add(START_PROCESS);
  return imports;
}

/**
 * The index after the comment, string or rune literal that starts at `start` with `opener`. One
 * that has no end stops at the end of its line, or of the text for a block comment and a raw
 * string.
 */
function endOfLiteral(source: string, start: number, opener: string): number {
  if (opener === "//") {
    const end = source.indexOf("\n", start);
    return end < 0 ? source.length : end;
  }
  if (opener === "/*" || opener === "`") {
    const closer = opener === "`" ? "`" : "*/";
    const end = source.indexOf(closer, start + opener.length);
    return end < 0 ? source.length : end + closer.length;
  }
  for (let index = start + 1; index < source.length; index++) {
    const char = source[index];
    if (char === opener) return index + 1;
    if (char === "\n") return index;
    if (char === "\\" && source[index + 1] !== "\n") index++;
  }
  return source.length;
}

/**
 * `source` with every comment, string and rune literal turned into spaces, line breaks kept, so
 * a text search sees only code.
 */
function withoutLiterals(source: string): string {
  let code = "";
  let position = 0;
  LITERAL_OPENER.lastIndex = 0;
  for (let match = LITERAL_OPENER.exec(source); match; match = LITERAL_OPENER.exec(source)) {
    const end = endOfLiteral(source, match.index, match[0]);
    code +=
      source.slice(position, match.index) + source.slice(match.index, end).replace(/[^\n]/g, " ");
    position = end;
    LITERAL_OPENER.lastIndex = end;
  }
  return code + source.slice(position);
}

/**
 * True when `source` holds the identifier `StartProcess` outside comments, strings and rune
 * literals. Reads each character once.
 */
function hasStartProcess(source: string): boolean {
  OPENER_OR_START_PROCESS.lastIndex = 0;
  for (
    let match = OPENER_OR_START_PROCESS.exec(source);
    match;
    match = OPENER_OR_START_PROCESS.exec(source)
  ) {
    if (match[0] === START_PROCESS_NAME) return true;
    OPENER_OR_START_PROCESS.lastIndex = endOfLiteral(source, match.index, match[0]);
  }
  return false;
}

/** Reads the package clause and the import declarations of `source`. */
function readImports(source: string): Set<string> {
  const imports = new Set<string>();
  let position = source.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK.length : 0;

  const skipTrivia = () => {
    TRIVIA.lastIndex = position;
    while (TRIVIA.test(source)) position = TRIVIA.lastIndex;
  };
  // Skips trivia, then takes the token that `pattern` matches at the position, if any.
  const take = (pattern: RegExp): string | undefined => {
    skipTrivia();
    pattern.lastIndex = position;
    const token = pattern.exec(source)?.[0];
    if (token !== undefined) position = pattern.lastIndex;
    return token;
  };
  // A loop, not a pattern: a pattern that repeats a group overflows the regular expression stack
  // on a literal of a few million characters.
  const takeString = (): string | undefined => {
    skipTrivia();
    const quote = source[position];
    if (quote !== '"' && quote !== "`") return undefined;
    for (let end = position + 1; end < source.length; end++) {
      const char = source[end];
      if (char === quote) {
        const literal = source.slice(position, end + 1);
        position = end + 1;
        return literal;
      }
      if (quote === '"' && char === "\n") return undefined;
      if (quote === '"' && char === "\\" && source[++end] === "\n") return undefined;
    }
    return undefined;
  };
  const readSpec = (): boolean => {
    let literal = takeString();
    if (literal === undefined && take(IMPORT_NAME) !== undefined) literal = takeString();
    const path = literal === undefined ? undefined : importPath(literal);
    if (path !== undefined) imports.add(path);
    return path !== undefined;
  };
  const readGroup = (): boolean => {
    while (take(CLOSE_PAREN) === undefined) {
      if (!readSpec()) return false;
      take(SEMICOLON);
    }
    return true;
  };

  if (take(PACKAGE_KEYWORD) === undefined || take(IDENTIFIER) === undefined) return imports;
  take(SEMICOLON);
  while (take(IMPORT_KEYWORD) !== undefined) {
    if (!(take(OPEN_PAREN) === undefined ? readSpec() : readGroup())) break;
    take(SEMICOLON);
  }
  return imports;
}
