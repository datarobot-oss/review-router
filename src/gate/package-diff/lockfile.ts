const PUBLIC_REGISTRY = "https://registry.npmjs.org/";
const NODE_MODULES = "/node_modules/";

/** One package that a lockfile adds or moves to another version. */
export interface LockChange {
  name: string;
  /** The version before, or undefined when the package is new to the lockfile. */
  previous?: string;
  version: string;
  /** True when the lockfile resolves the package from the public npm registry. */
  fromPublicRegistry: boolean;
  /**
   * Set when the base copy that gave `previous` has a `resolved` URL that is not on the public
   * registry.
   */
  previousElsewhere?: true;
}

interface LockEntry {
  name: string;
  version: string;
  fromPublicRegistry: boolean;
  /** True when the entry has a `resolved` URL that is not on the public registry. */
  resolvedElsewhere: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `packages` map of a lockfile, or undefined for a lockfile without one. */
function readPackages(text: string, side: "base" | "head"): Record<string, unknown> | undefined {
  let lockfile: unknown;
  try {
    lockfile = JSON.parse(text);
  } catch {
    throw new Error(`The ${side} package-lock.json is not valid JSON.`);
  }
  const packages = isObject(lockfile) ? lockfile.packages : undefined;
  return isObject(packages) ? packages : undefined;
}

/**
 * The installed packages of a `packages` map by lockfile key. Leaves out the root, links, which
 * have no version, and entries outside `node_modules`, such as workspace folders. Takes the name
 * from the `name` field of an aliased package, else from the key after its last `node_modules/`.
 */
function installedPackages(packages: Record<string, unknown> | undefined): Map<string, LockEntry> {
  const installed = new Map<string, LockEntry>();
  for (const [key, entry] of Object.entries(packages ?? {})) {
    // The leading slash lets a key that starts with `node_modules/` match too.
    const padded = `/${key}`;
    const folder = padded.lastIndexOf(NODE_MODULES);
    if (folder < 0 || !isObject(entry) || typeof entry.version !== "string") continue;
    installed.set(key, {
      name:
        typeof entry.name === "string" ? entry.name : padded.slice(folder + NODE_MODULES.length),
      version: entry.version,
      fromPublicRegistry:
        typeof entry.resolved === "string" && entry.resolved.startsWith(PUBLIC_REGISTRY),
      resolvedElsewhere:
        typeof entry.resolved === "string" && !entry.resolved.startsWith(PUBLIC_REGISTRY),
    });
  }
  return installed;
}

/**
 * Lists the packages that `head` adds or moves to another version, compared with `base`. A
 * version that `base` has for the package anywhere in its tree counts as unchanged. The previous
 * version is the one at the same place in the tree. Else, when `base` has the package anywhere,
 * it is the hoisted copy at `node_modules/<name>`, or the first copy in key order. Only a name
 * that `base` lacks entirely is new. Sets `previousElsewhere` on a change whose previous version
 * comes from a base copy that resolves from another registry. Treats a missing `base`, or one
 * without a `packages` map, as empty. Returns undefined when `head` has no `packages` map, as in
 * lockfile version 1, so the caller can fall back. Throws an Error when a lockfile isn't JSON.
 */
export function changedPackages(base: string | undefined, head: string): LockChange[] | undefined {
  const headPackages = readPackages(head, "head");
  if (!headPackages) return undefined;
  const before = installedPackages(base === undefined ? undefined : readPackages(base, "base"));
  const keysBefore = new Map<string, string[]>();
  for (const key of [...before.keys()].sort()) {
    const name = before.get(key)!.name;
    keysBefore.set(name, [...(keysBefore.get(name) ?? []), key]);
  }

  const changes: LockChange[] = [];
  for (const [key, { name, version, fromPublicRegistry }] of installedPackages(headPackages)) {
    const copies = (keysBefore.get(name) ?? []).map((copy) => before.get(copy)!);
    if (copies.some((copy) => copy.version === version)) continue;
    const samePlace = before.get(key);
    const hoisted = before.get(`node_modules/${name}`);
    const previous =
      (samePlace?.name === name ? samePlace : undefined) ??
      (hoisted?.name === name ? hoisted : undefined) ??
      copies[0];
    const change: LockChange = { name, previous: previous?.version, version, fromPublicRegistry };
    if (previous?.resolvedElsewhere) change.previousElsewhere = true;
    changes.push(change);
  }
  return mergeChanges([changes]);
}

/** The `@scope/` of a scoped package name, or undefined for an unscoped one. */
export function packageScope(name: string): string | undefined {
  return /^@[^/]+\//.exec(name)?.[0];
}

/**
 * The names that the installed packages of `head` have when they resolve from another registry
 * than the public npm registry, each with its `@scope/` when scoped. Counts only an entry whose
 * `resolved` is a string. Returns an empty set when `head` has no `packages` map. Throws an
 * Error when `head` isn't JSON.
 */
export function resolvedElsewhere(head: string): Set<string> {
  const names = new Set<string>();
  for (const { name, resolvedElsewhere: elsewhere } of installedPackages(
    readPackages(head, "head")
  ).values()) {
    if (!elsewhere) continue;
    names.add(name);
    const scope = packageScope(name);
    if (scope) names.add(scope);
  }
  return names;
}

/** Joins lists of changes into one, keeping the first of each name and version pair once. */
export function mergeChanges(lists: LockChange[][]): LockChange[] {
  const seen = new Set<string>();
  const merged: LockChange[] = [];
  for (const change of lists.flat()) {
    const key = JSON.stringify([change.name, change.previous, change.version]);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(change);
  }
  return merged;
}
