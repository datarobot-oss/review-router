import { SyntaxNode } from "@lezer/common";
import { parser } from "@lezer/javascript";
import { Capability } from "./python";

// A module counts as a use when it is listed, with or without the `node:` prefix.
const MODULE_CAPABILITIES = new Map<string, Capability>([
  ["child_process", "process"],
  ["cluster", "process"],
  ["worker_threads", "process"],
  ["net", "network"],
  ["http", "network"],
  ["https", "network"],
  ["http2", "network"],
  ["dgram", "network"],
  ["tls", "network"],
  ["dns", "network"],
  ["vm", "dynamic code"],
]);
const CALL_CAPABILITIES = new Map<string, Capability>([
  ["eval", "dynamic code"],
  ["new Function", "dynamic code"],
]);
const IDENTIFIERS = new Set([
  "VariableName",
  "VariableDefinition",
  "PropertyName",
  "PropertyDefinition",
]);
const COMMENTS = new Set(["LineComment", "BlockComment"]);
const OBFUSCATED_NAME = /^_0x[0-9a-f]{4,}$/;
// A host is a name or a bracketed IPv6 literal. A name ends at the first character that can't
// belong to it, but not before `${` or a further label, which mean the template builds the rest
// of the host at run time.
const URL_HOST =
  /https?:\/\/(?:[^\s/?#@"'`\\]*@)?(\[[0-9a-f:.]+\]|[a-z0-9-]+(?:\.[a-z0-9-]+)*)(?![\w${-]|\.[\w$])/gi;
// Hosts that are reserved for examples and tests, with their subdomains.
const RESERVED_HOSTS = [
  "localhost",
  "example",
  "test",
  "invalid",
  "example.com",
  "example.net",
  "example.org",
];

/** What a script scan finds in one JavaScript file. */
export interface ScriptScan {
  /** Capability uses: a module name such as `child_process`, `eval` or `new Function`. */
  uses: Set<string>;
  /**
   * Hosts of `http` and `https` URLs in string and template literals, in lower case. An IPv6
   * host keeps its brackets.
   */
  hosts: Set<string>;
  /** True when the file has an identifier that looks like `_0x3f2a`. */
  obfuscated: boolean;
  /** False when part of the file did not parse, so its facts may be incomplete. */
  parsed: boolean;
}

/** The capability a use stands for, or undefined for a name that is not a capability. */
export function scriptCapability(use: string): Capability | undefined {
  return MODULE_CAPABILITIES.get(use) ?? CALL_CAPABILITIES.get(use);
}

/** The text of a string literal, or of a template literal without interpolation. */
function literalText(node: SyntaxNode | null, source: string): string | undefined {
  const literal =
    node?.name === "String" || (node?.name === "TemplateString" && !node.getChild("Interpolation"));
  if (!node || !literal) return undefined;
  return source.slice(node.from + 1, node.to - 1);
}

/** The capability module that an import specifier names, or undefined. */
function moduleUse(specifier: string | undefined): string | undefined {
  const name = specifier?.replace(/^node:/, "").split("/")[0];
  return name !== undefined && MODULE_CAPABILITIES.has(name) ? name : undefined;
}

function isReserved(host: string): boolean {
  return RESERVED_HOSTS.some((reserved) => host === reserved || host.endsWith(`.${reserved}`));
}

/** The node before `node` among its siblings that is not a comment, or null. */
function previousCode(node: SyntaxNode): SyntaxNode | null {
  let sibling = node.prevSibling;
  while (sibling && COMMENTS.has(sibling.name)) sibling = sibling.prevSibling;
  return sibling;
}

/** The first argument of a call: the first node of its `ArgList` that is no `(` or comment. */
function firstArgument(args: SyntaxNode | null): SyntaxNode | null {
  let argument = args?.firstChild ?? null;
  while (argument && (argument.name === "(" || COMMENTS.has(argument.name))) {
    argument = argument.nextSibling;
  }
  return argument;
}

/** The module that `import ... from "x"`, `import "x"` and `export ... from "x"` name. */
function declaredSpecifier(declaration: SyntaxNode, source: string): string | undefined {
  for (let child = declaration.firstChild; child; child = child.nextSibling) {
    if (child.name === "String" && ["from", "import"].includes(previousCode(child)?.name ?? "")) {
      return literalText(child, source);
    }
  }
  return undefined;
}

/**
 * Scans one JavaScript file without running it: the capability modules it loads with `require`,
 * `import` and `import()`, the `eval` and `new Function` calls it makes, the hosts of URLs in its
 * strings, and whether it has `_0x` identifiers.
 */
export function scanScript(source: string): ScriptScan {
  const scan: ScriptScan = { uses: new Set(), hosts: new Set(), obfuscated: false, parsed: true };
  const addModule = (specifier: string | undefined) => {
    const use = moduleUse(specifier);
    if (use) scan.uses.add(use);
  };

  parser.parse(source).iterate({
    enter: (ref) => {
      if (ref.type.isError) {
        scan.parsed = false;
      } else if (ref.name === "CallExpression") {
        const callee = ref.node.firstChild;
        const name = callee?.name === "VariableName" ? source.slice(callee.from, callee.to) : "";
        if (name === "eval") scan.uses.add("eval");
        if (name === "require") {
          addModule(literalText(firstArgument(ref.node.getChild("ArgList")), source));
        }
      } else if (ref.name === "NewExpression") {
        const callee = ref.node.getChild("VariableName");
        if (callee && source.slice(callee.from, callee.to) === "Function") {
          scan.uses.add("new Function");
        }
      } else if (ref.name === "DynamicImport") {
        addModule(
          literalText(ref.node.getChild("String") ?? ref.node.getChild("TemplateString"), source)
        );
      } else if (ref.name === "ImportDeclaration" || ref.name === "ExportDeclaration") {
        addModule(declaredSpecifier(ref.node, source));
      } else if (ref.name === "String" || ref.name === "TemplateString") {
        for (const match of source.slice(ref.from, ref.to).matchAll(URL_HOST)) {
          const host = match[1].toLowerCase();
          if (!isReserved(host)) scan.hosts.add(host);
        }
      } else if (!scan.obfuscated && IDENTIFIERS.has(ref.name)) {
        scan.obfuscated = OBFUSCATED_NAME.test(source.slice(ref.from, ref.to));
      }
      return undefined;
    },
  });
  return scan;
}
