import { SyntaxNode } from "@lezer/common";
import { parser } from "@lezer/python";

export type Capability =
  "process" | "network" | "native code" | "deserialization" | "dynamic code" | "unsafe memory";

// A module counts as a use when it or a dotted prefix of it is listed, so `ctypes.util` is
// `ctypes`. `urllib` and `http` themselves are left out: `urllib.parse` reaches no network.
const MODULE_CAPABILITIES = new Map<string, Capability>([
  ["subprocess", "process"],
  ["pty", "process"],
  ["multiprocessing", "process"],
  ["socket", "network"],
  ["http.client", "network"],
  ["http.server", "network"],
  ["urllib.request", "network"],
  ["urllib3", "network"],
  ["requests", "network"],
  ["httpx", "network"],
  ["aiohttp", "network"],
  ["ftplib", "network"],
  ["smtplib", "network"],
  ["ctypes", "native code"],
  ["cffi", "native code"],
  ["pickle", "deserialization"],
  ["marshal", "deserialization"],
  ["shelve", "deserialization"],
  ["dill", "deserialization"],
]);
const DYNAMIC_BUILTINS = new Set(["eval", "exec", "compile", "__import__"]);
const STRING_LITERALS = new Set(["String", "FormatString"]);
const OS_PROCESS_FUNCTIONS = /^(system|popen|exec[lv]p?e?|spawn[lv]p?e?|posix_spawnp?)$/;
// `from . import x` and `from ... import x` start with these tokens.
const RELATIVE_MARKERS = new Set([".", "Ellipsis"]);
// The Lezer Python grammar (1.1.21 and earlier) has no rule for a bare `yield`. It leaves an
// empty error node after the keyword, or after a comment on that line, and parses the rest of
// the file correctly.
const BARE_YIELD = /(^|[^\w.])yield[ \t]*(#[^\n]*)?$/;

/** What a module scan finds in one Python file. */
export interface ModuleScan {
  /**
   * Public functions, classes and methods by qualified name. A callable maps to its parameter
   * list without whitespace or comments, a class to "class".
   */
  definitions: Map<string, string>;
  /** Capability uses, such as `subprocess` or `os.system`. */
  uses: Set<string>;
  /** False when part of the file did not parse, so its facts may be incomplete. */
  parsed: boolean;
}

function isCallUse(name: string): boolean {
  return (
    DYNAMIC_BUILTINS.has(name) ||
    (name.startsWith("os.") && OS_PROCESS_FUNCTIONS.test(name.slice(3)))
  );
}

/** The capability a use stands for, or undefined for a name that is not a capability. */
export function capabilityOf(use: string): Capability | undefined {
  if (DYNAMIC_BUILTINS.has(use)) return "dynamic code";
  if (isCallUse(use)) return "process";
  return MODULE_CAPABILITIES.get(use);
}

/** The dotted module name of a file path in a wheel. */
export function moduleName(path: string): string {
  return path
    .replace(/\.py$/, "")
    .split("/")
    .join(".")
    .replace(/\.__init__$/, "");
}

function isPrivate(module: string): boolean {
  return module.split(".").some((part) => part.startsWith("_") && part !== "__init__");
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  return children;
}

/** The shortest dotted prefix of a module that stands for a capability. */
function capabilityPrefix(module: string): string | undefined {
  const parts = module.split(".");
  for (let length = 1; length <= parts.length; length++) {
    const prefix = parts.slice(0, length).join(".");
    if (MODULE_CAPABILITIES.has(prefix) || (prefix.startsWith("os.") && isCallUse(prefix))) {
      return prefix;
    }
  }
  return undefined;
}

/**
 * The modules an import statement names. `from a import b` names `a` and `a.b`. Relative
 * imports name nothing.
 */
function importedModules(node: SyntaxNode, text: (node: SyntaxNode) => string): string[] {
  const tokens = childrenOf(node);
  const dotted = (list: SyntaxNode[]) =>
    list
      .filter((token) => token.name === "VariableName" || token.name === ".")
      .map(text)
      .join("");

  if (tokens[0]?.name === "from") {
    if (RELATIVE_MARKERS.has(tokens[1]?.name ?? "")) return [];
    const importAt = tokens.findIndex((token) => token.name === "import");
    if (importAt < 0) return [];
    const module = dotted(tokens.slice(1, importAt));
    const names = tokens
      .slice(importAt + 1)
      .filter(
        (token, index, all) => token.name === "VariableName" && all[index - 1]?.name !== "as"
      );
    // `b` can be a submodule, or a function such as `os.system`.
    return [module, ...names.map((name) => `${module}.${text(name)}`)];
  }

  const modules: string[] = [];
  let current: SyntaxNode[] = [];
  let aliased = false;
  for (const token of tokens.slice(1)) {
    if (token.name === ",") {
      modules.push(dotted(current));
      current = [];
      aliased = false;
    } else if (token.name === "as") {
      aliased = true;
    } else if (!aliased) {
      current.push(token);
    }
  }
  modules.push(dotted(current));
  return modules;
}

/** `eval` for `eval(x)`, `os.system` for `os.system(x)`, undefined for any other callee. */
function calledName(call: SyntaxNode, text: (node: SyntaxNode) => string): string | undefined {
  const callee = call.firstChild;
  if (callee?.name === "VariableName") return text(callee);
  if (callee?.name !== "MemberExpression") return undefined;
  const [object, dot, property] = childrenOf(callee);
  if (object?.name !== "VariableName" || dot?.name !== "." || property?.name !== "PropertyName") {
    return undefined;
  }
  return `${text(object)}.${text(property)}`;
}

/**
 * The parameter list of a definition without comments, a trailing comma, or whitespace outside
 * string literals.
 */
function parameters(definition: SyntaxNode, source: string): string {
  const list = definition.getChild("ParamList");
  if (!list) return "()";
  const squeezed = (from: number, to: number) => source.slice(from, to).replace(/\s+/g, "");
  let kept = "";
  let at = list.from;
  const cursor = list.cursor();
  let enter = true;
  while (cursor.next(enter) && cursor.from < list.to) {
    const literal = STRING_LITERALS.has(cursor.name);
    enter = !literal;
    if (literal || cursor.name === "Comment") {
      kept += squeezed(at, cursor.from) + (literal ? source.slice(cursor.from, cursor.to) : "");
      at = cursor.to;
    }
  }
  kept += squeezed(at, list.to);
  return kept.replace(/,\)$/, ")");
}

function unwrapDecorators(node: SyntaxNode): SyntaxNode | null {
  return node.name === "DecoratedStatement" ? node.lastChild : node;
}

function addDefinitions(
  scan: ModuleScan,
  module: string,
  top: SyntaxNode,
  source: string,
  text: (node: SyntaxNode) => string
): void {
  for (let statement = top.firstChild; statement; statement = statement.nextSibling) {
    const definition = unwrapDecorators(statement);
    const nameNode = definition?.getChild("VariableName");
    if (!definition || !nameNode) continue;
    const name = text(nameNode);
    if (name.startsWith("_")) continue;
    const qualified = `${module}.${name}`;
    if (definition.name === "FunctionDefinition") {
      scan.definitions.set(qualified, parameters(definition, source));
    } else if (definition.name === "ClassDefinition") {
      scan.definitions.set(qualified, "class");
      const body = definition.getChild("Body");
      for (let member = body?.firstChild ?? null; member; member = member.nextSibling) {
        const method = unwrapDecorators(member);
        const methodName = method?.getChild("VariableName");
        if (method?.name !== "FunctionDefinition" || !methodName) continue;
        const methodText = text(methodName);
        if (methodText.startsWith("_") && methodText !== "__init__") continue;
        scan.definitions.set(`${qualified}.${methodText}`, parameters(method, source));
      }
    }
  }
}

/**
 * Scans one Python file without running it: its public definitions, the capability modules it
 * imports, and the dynamic code and `os` process calls it makes. A private module (any part
 * starting with `_`) has no public definitions, but its uses still count.
 */
export function scanModule(path: string, source: string): ModuleScan {
  const tree = parser.parse(source);
  const text = (node: SyntaxNode) => source.slice(node.from, node.to);
  const scan: ModuleScan = { definitions: new Map(), uses: new Set(), parsed: true };

  const module = moduleName(path);
  if (!isPrivate(module)) addDefinitions(scan, module, tree.topNode, source, text);

  tree.iterate({
    enter: (ref) => {
      if (ref.type.isError) {
        const lineStart = source.lastIndexOf("\n", ref.from - 1) + 1;
        const bareYield = ref.from === ref.to && BARE_YIELD.test(source.slice(lineStart, ref.from));
        if (!bareYield) scan.parsed = false;
      } else if (ref.name === "ImportStatement") {
        for (const imported of importedModules(ref.node, text)) {
          const use = capabilityPrefix(imported);
          if (use) scan.uses.add(use);
        }
      } else if (ref.name === "CallExpression") {
        const name = calledName(ref.node, text);
        if (name && isCallUse(name)) scan.uses.add(name);
      }
      return undefined;
    },
  });
  return scan;
}
