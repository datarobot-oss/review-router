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
}

function readUses(line: string): UsesLine | undefined {
  const match = USES_LINE.exec(line.trimEnd());
  return match ? { prefix: match[1], name: match[3] } : undefined;
}

function isUpdated(name: string, actions: string[]): boolean {
  const lower = name.toLowerCase();
  return actions.some((action) => {
    const updated = action.toLowerCase();
    return lower === updated || lower.startsWith(`${updated}/`);
  });
}

/**
 * True when every change in a file's patch replaces a `uses:` line of one of `actions` in place,
 * with the same indentation and action, so only the ref and its comment differ. False for
 * a patch with no change.
 */
export function swapsOnlyRefs(patch: string, actions: string[]): boolean {
  let removed: string[] = [];
  let added: string[] = [];
  let swaps = 0;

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
    }
    swaps += removed.length;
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
      return false;
    }
  }
  return closeBlock() && swaps > 0;
}
