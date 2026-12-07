import * as yaml from "js-yaml";

const COMMIT_PIN = /@[0-9a-f]{40}$/;
const DIGEST_PIN = /@sha256:[0-9a-f]{64}$/;
const DOCKER_IMAGE = "docker://";
const WORKFLOW_TOKEN = /\bgithub\.token\b/;
// Code that runs before or after the main step of the job, with the same secrets.
const ENTRY_POINTS = ["pre", "post", "pre-entrypoint", "post-entrypoint"];

/** What an `action.yml` says about the code the action runs. */
export interface ActionManifest {
  using: string | undefined;
  /** The `pre` and `post` entry points, by key, with their file or command. */
  entryPoints: Record<string, string>;
  image: string | undefined;
  /** The `uses:` of the steps of a composite action. */
  uses: string[];
  /** The inputs whose default is the workflow token. */
  tokenInputs: string[];
}

/** What changed between two versions of an `action.yml`. Unchanged facts are left out. */
export interface ManifestDiff {
  using?: { before?: string; after?: string };
  newEntryPoints: { name: string; path: string }[];
  /** The image when it changed or isn't pinned to a digest. */
  image?: { before?: string; after: string; pinned: boolean };
  newUses: string[];
  /** Every nested action of the new version that isn't pinned to a commit, new or not. */
  unpinnedUses: string[];
  newTokenInputs: string[];
}

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * True when `use` names one fixed version: a commit SHA, a Docker image digest or a path in the
 * same repository, which ships with the commit of the action.
 */
export function isPinned(use: string): boolean {
  if (use.startsWith("./")) return true;
  if (use.startsWith(DOCKER_IMAGE)) return DIGEST_PIN.test(use);
  return COMMIT_PIN.test(use);
}

/** Reads an `action.yml`. Throws when it isn't YAML or has no `runs` map. */
export function readManifest(source: string): ActionManifest {
  const doc = yaml.load(source, { schema: yaml.FAILSAFE_SCHEMA });
  const runs = isMap(doc) ? doc.runs : undefined;
  if (!isMap(runs)) throw new Error("no runs section");
  const entryPoints: Record<string, string> = {};
  for (const name of ENTRY_POINTS) {
    const path = text(runs[name]);
    if (path !== undefined) entryPoints[name] = path;
  }
  const steps = Array.isArray(runs.steps) ? runs.steps : [];
  const inputs = isMap(doc) && isMap(doc.inputs) ? doc.inputs : {};
  return {
    using: text(runs.using),
    entryPoints,
    image: text(runs.image),
    uses: [
      ...new Set(
        steps.map((step) => (isMap(step) ? text(step.uses) : undefined)).filter(isDefined)
      ),
    ],
    tokenInputs: Object.entries(inputs)
      .filter(([, input]) => isMap(input) && WORKFLOW_TOKEN.test(text(input.default) ?? ""))
      .map(([name]) => name),
  };
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

/** Compares two versions of an `action.yml`. Without `before`, every fact of `after` is new. */
export function diffManifests(
  before: ActionManifest | undefined,
  after: ActionManifest
): ManifestDiff {
  const diff: ManifestDiff = {
    newEntryPoints: Object.entries(after.entryPoints)
      .filter(([name]) => before?.entryPoints[name] === undefined)
      .map(([name, path]) => ({ name, path })),
    newUses: after.uses.filter((use) => !before?.uses.includes(use)),
    unpinnedUses: after.uses.filter((use) => !isPinned(use)),
    newTokenInputs: after.tokenInputs.filter((name) => !before?.tokenInputs.includes(name)),
  };
  if (before?.using !== after.using) {
    diff.using = {
      ...(before?.using === undefined ? {} : { before: before.using }),
      ...(after.using === undefined ? {} : { after: after.using }),
    };
  }
  if (after.image !== undefined) {
    // A Dockerfile in the repository ships with the commit of the action.
    const pinned = !after.image.startsWith(DOCKER_IMAGE) || isPinned(after.image);
    if (before?.image !== after.image || !pinned) {
      diff.image = {
        ...(before?.image === undefined || before.image === after.image
          ? {}
          : { before: before.image }),
        after: after.image,
        pinned,
      };
    }
  }
  return diff;
}
