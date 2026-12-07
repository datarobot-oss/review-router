/** The Dependabot ecosystem of GitHub Actions, by the name in its branch. */
export const ACTIONS_ECOSYSTEM = "github_actions";

/** A changed file under `.github/`, as the pull request files endpoint lists it. */
export interface WorkflowChange {
  path: string;
  /** `added`, `removed`, `modified`, `renamed` and so on. */
  status: string;
  /** The unified diff. GitHub leaves it out for a large file. */
  patch?: string;
}

// The ref and the comment take plain characters only, so a line of a `run:` script that looks like
// a `uses:` line can't gain shell syntax through a swap.
const USES_LINE =
  /^([ \t]*(?:-[ \t]+)?uses:[ \t]+)(["']?)([A-Za-z0-9._/-]+)@([A-Za-z0-9._/-]+)\2(?:[ \t]+#[\w .,:=/()+@-]*)?$/;

interface UsesLine {
  prefix: string;
  name: string;
  ref: string;
}

/** One `uses:` line whose ref a patch replaces in place. */
export interface RefSwap {
  /** The action as the line names it, with a subdirectory if it has one. */
  name: string;
  before: string;
  after: string;
}

function readUses(line: string): UsesLine | undefined {
  const match = USES_LINE.exec(line.trimEnd());
  return match ? { prefix: match[1], name: match[3], ref: match[4] } : undefined;
}

/** True when `name` is one of `actions` or an action in a subdirectory of one. */
export function isUpdated(name: string, actions: string[]): boolean {
  const lower = name.toLowerCase();
  return actions.some((action) => {
    const updated = action.toLowerCase();
    return lower === updated || lower.startsWith(`${updated}/`);
  });
}

/**
 * The swaps of a file's patch when every change in it replaces a `uses:` line of one of `actions`
 * in place, with the same indentation and action, so only the ref and its comment differ.
 * Undefined for any other change, and empty for a patch with no change.
 */
export function refSwaps(patch: string, actions: string[]): RefSwap[] | undefined {
  const swaps: RefSwap[] = [];
  let removed: string[] = [];
  let added: string[] = [];

  const closeBlock = (): boolean => {
    if (removed.length !== added.length) return false;
    for (let i = 0; i < removed.length; i++) {
      const before = readUses(removed[i]);
      const after = readUses(added[i]);
      if (
        !before ||
        !after ||
        before.prefix !== after.prefix ||
        before.name !== after.name ||
        !isUpdated(after.name, actions)
      ) {
        return false;
      }
      swaps.push({ name: after.name, before: before.ref, after: after.ref });
    }
    removed = [];
    added = [];
    return true;
  };

  for (const line of patch.split("\n")) {
    if (line.startsWith("\\")) continue;
    if (line.startsWith("-")) {
      removed.push(line.slice(1));
    } else if (line.startsWith("+")) {
      added.push(line.slice(1));
    } else if (!closeBlock()) {
      return undefined;
    }
  }
  return closeBlock() ? swaps : undefined;
}

/** True when the patch changes something and every change is a ref swap of `actions`. */
export function swapsOnlyRefs(patch: string, actions: string[]): boolean {
  return (refSwaps(patch, actions)?.length ?? 0) > 0;
}
