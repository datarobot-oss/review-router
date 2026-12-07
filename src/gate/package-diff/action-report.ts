import { Octokit } from "../../types";
import { onlyRefs, repositoryOf, Repository } from "../action-facts";
import { ACTIONS_ECOSYSTEM, WorkflowChange } from "../actions";
import { WORKFLOW_DIRECTORY } from "../decide";
import { DependencyFacts } from "../dependabot";
import { ActionManifest, diffManifests, ManifestDiff, readManifest } from "./action-manifest";
import {
  API_TIMEOUT_MS,
  code,
  count,
  heading,
  listed,
  moreNotChecked,
  plural,
  startClock,
} from "./format";

const MAX_ACTIONS = 10;
// One action.yml per subdirectory that the workflows use. Each costs two or four reads.
const MAX_MANIFESTS = 3;
const MAX_NAMES = 10;
// GitHub lists at most this many files of a comparison.
const MAX_COMPARE_FILES = 300;
// Comparison statuses where the new ref has every commit of the old one.
const IN_ORDER = new Set(["ahead", "identical"]);
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MANIFEST_NAMES = ["action.yml", "action.yaml"];
const FULL_SHA = /^[0-9a-f]{40}$/;
// A version without `_`, which markdown can read as emphasis.
const PLAIN_VERSION = /^v?\d[0-9A-Za-z.+-]{0,63}$/;
// A reusable workflow, which a job calls by the path of its file and which has no action.yml.
const WORKFLOW_FILE = /\.ya?ml$/;
const NOTHING_TO_REPORT =
  "No change to the runtime, entry points, image, nested actions or token inputs.";

const request = () => ({ request: { signal: AbortSignal.timeout(API_TIMEOUT_MS) } });

/** A ref as the report names it: a commit SHA by its first 7 characters. */
function refText(ref: string): string {
  return code(FULL_SHA.test(ref) ? ref.slice(0, 7) : ref);
}

/** The line for `subject` that couldn't be checked, with the reason when there is one. */
function notCheckedLine(subject: string, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return reason.trim() === ""
    ? `- ${subject} not checked.`
    : `- ${subject} not checked: ${code(reason)}`;
}

/** A file at a ref, or undefined when GitHub has none. Throws any other failure. */
async function readText(
  octokit: Octokit,
  at: Repository,
  path: string,
  ref: string
): Promise<string | undefined> {
  try {
    const { data } = await octokit.rest.repos.getContent({
      ...at,
      path,
      ref,
      mediaType: { format: "raw" },
      ...request(),
    });
    return typeof data === "string" ? data : undefined;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw error;
  }
}

/** A failure to read or parse the manifest at `path`. */
class ManifestError extends Error {
  constructor(
    readonly path: string,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

/**
 * The `action.yml` or `action.yaml` of `directory` at `ref` with its path, or undefined when it
 * has neither. Throws a ManifestError that names the file.
 */
async function readActionManifest(
  octokit: Octokit,
  at: Repository,
  directory: string,
  ref: string
): Promise<{ path: string; manifest: ActionManifest } | undefined> {
  for (const name of MANIFEST_NAMES) {
    const path = `${directory}${name}`;
    try {
      const source = await readText(octokit, at, path, ref);
      if (source === undefined) continue;
      if (Buffer.byteLength(source) > MAX_MANIFEST_BYTES) throw new Error("over the 1 MiB limit");
      return { path, manifest: readManifest(source) };
    } catch (error) {
      throw new ManifestError(path, error);
    }
  }
  return undefined;
}

function manifestLines(diff: ManifestDiff, isNew: boolean): string[] {
  const lines: string[] = [];
  const { using, image } = diff;
  if (using) {
    lines.push(
      using.before === undefined
        ? `Runtime: ${code(using.after ?? "none")}.`
        : `Runtime changed: ${code(using.before)} → ${code(using.after ?? "none")}.`
    );
  }
  for (const entry of diff.newEntryPoints) {
    const label = isNew ? "Entry point" : "New";
    lines.push(`${label} ${code(entry.name)} entry point: ${code(entry.path)}.`);
  }
  if (image) {
    const pin = image.pinned ? "." : ", not pinned to a digest.";
    lines.push(
      image.before === undefined
        ? `Docker image ${code(image.after)}${pin}`
        : `Docker image changed: ${code(image.before)} → ${code(image.after)}${pin}`
    );
  }
  if (diff.newUses.length > 0) {
    lines.push(`${isNew ? "Nested" : "New nested"} actions: ${listed(diff.newUses, MAX_NAMES)}.`);
  }
  if (diff.unpinnedUses.length > 0) {
    lines.push(
      `Nested actions not pinned to a commit SHA: ${listed(diff.unpinnedUses, MAX_NAMES)}.`
    );
  }
  if (diff.newTokenInputs.length > 0) {
    const label = isNew ? "Inputs" : "New inputs";
    lines.push(
      `${label} that default to the workflow token: ${listed(diff.newTokenInputs, MAX_NAMES)}.`
    );
  }
  return lines.length > 0 ? lines : [NOTHING_TO_REPORT];
}

/** The lines for the `action.yml` of one directory, each prefixed with its path in a subdirectory. */
async function describeManifest(
  octokit: Octokit,
  at: Repository,
  directory: string,
  refs: { before: string; after: string },
  checkTime: () => void
): Promise<string[]> {
  try {
    checkTime();
    const [before, after] = await Promise.all([
      readActionManifest(octokit, at, directory, refs.before),
      readActionManifest(octokit, at, directory, refs.after),
    ]);
    if (!after) {
      const names = MANIFEST_NAMES.map((name) => code(`${directory}${name}`)).join(" or ");
      return [`- No ${names} at ${refText(refs.after)}.`];
    }
    const prefix = directory === "" ? "" : `${code(after.path)}: `;
    return manifestLines(diffManifests(before?.manifest, after.manifest), !before).map(
      (line) => `- ${prefix}${line}`
    );
  } catch (error) {
    const path = error instanceof ManifestError ? error.path : `${directory}${MANIFEST_NAMES[0]}`;
    return [notCheckedLine(code(path), error)];
  }
}

/** The files that a comparison from `base` to `head` changes, and its status. */
async function compareFiles(
  octokit: Octokit,
  at: Repository,
  base: string,
  head: string
): Promise<{ status: string; files: string[] }> {
  const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
    ...at,
    basehead: `${base}...${head}`,
    per_page: 1,
    ...request(),
  });
  return { status: data.status, files: (data.files ?? []).map((file) => file.filename) };
}

async function filesLine(
  octokit: Octokit,
  at: Repository,
  refs: { before: string; after: string },
  checkTime: () => void
): Promise<string> {
  const between = `between ${refText(refs.before)} and ${refText(refs.after)}`;
  try {
    checkTime();
    const forward = await compareFiles(octokit, at, refs.before, refs.after);
    // A comparison starts at the merge base, so it misses what changed on the old ref's side.
    let reverse: string[] = [];
    if (!IN_ORDER.has(forward.status)) {
      checkTime();
      reverse = (await compareFiles(octokit, at, refs.after, refs.before)).files;
    }
    const cut = Math.max(forward.files.length, reverse.length) >= MAX_COMPARE_FILES;
    const files = [...new Set([...forward.files, ...reverse])].sort();
    if (files.length === 0) return `- No file changed ${between}.`;
    const shipped = files.filter((file) => !file.startsWith(WORKFLOW_DIRECTORY));
    const workflows = files.length - shipped.length;
    const counted = cut
      ? `${count(files.length)} or more files`
      : plural(files.length, "file", "files");
    const under =
      workflows > 0 ? `, ${count(workflows)} of them under ${code(WORKFLOW_DIRECTORY)}` : "";
    const list = shipped.length > 0 ? `: ${listed(shipped, MAX_NAMES)}` : "";
    return `- ${counted} changed ${between}${under}${list}.`;
  } catch (error) {
    return notCheckedLine("Changed files", error);
  }
}

/** The directories of the `action.yml` files that `names` use, as `""` or `path/`, sorted. */
function directoriesOf(names: string[]): string[] {
  const directories = names
    .map((name) => name.split("/").slice(2).join("/"))
    .filter((path) => !WORKFLOW_FILE.test(path))
    .map((path) => (path === "" ? "" : `${path}/`));
  return [...new Set(directories)].sort();
}

/**
 * Describes what changed in each GitHub Action that a Dependabot pull request bumps: the files
 * changed between the two refs that the workflow changes pin, and what changed in the
 * `action.yml` of each subdirectory the workflows use, at most MAX_MANIFESTS of them. Checks at
 * most MAX_ACTIONS actions. Stops before the next action, or the next read, once the time limit
 * shared with the other diffs has passed. Returns markdown for the check details, or undefined
 * when no dependency is an action. Never throws: what can't be checked gets its reason instead.
 */
export async function describeActionDiffs(
  octokit: Octokit,
  dependencies: DependencyFacts[],
  changes: WorkflowChange[],
  options: { now?: () => number } = {}
): Promise<string | undefined> {
  const updated = dependencies.filter((dep) => dep.ecosystem === ACTIONS_ECOSYSTEM);
  const actions = updated.filter((dep) => dep.version);
  if (actions.length === 0) return undefined;
  const checkTime = startClock(options.now ?? Date.now);
  const names = updated.map((dep) => dep.name);

  const sections: string[] = [];
  const withoutRefs: string[] = [];
  for (const dep of actions.slice(0, MAX_ACTIONS)) {
    const refs = onlyRefs(changes, names, dep);
    const at = repositoryOf(dep.name);
    if (!refs || !at) {
      withoutRefs.push(dep.name);
      continue;
    }
    const title = heading(dep.name, dep.previous, dep.version as string, (version) =>
      PLAIN_VERSION.test(version)
    );
    const body = [await filesLine(octokit, at, refs, checkTime)];
    const directories = directoriesOf(refs.names);
    for (const directory of directories.slice(0, MAX_MANIFESTS)) {
      body.push(...(await describeManifest(octokit, at, directory, refs, checkTime)));
    }
    const skipped = directories.slice(MAX_MANIFESTS);
    if (skipped.length > 0) {
      body.push(
        `- Not checked, past the limit of ${MAX_MANIFESTS} directories: ` +
          `${listed(skipped, MAX_NAMES)}.`
      );
    }
    sections.push([title, "", ...body].join("\n"));
  }

  const parts = [...sections];
  if (withoutRefs.length > 0) {
    parts.push(
      "Not checked, the workflows don't move the action from one ref to one other: " +
        `${listed(withoutRefs, MAX_NAMES)}.`
    );
  }
  const rest = actions.length - MAX_ACTIONS;
  if (rest > 0) parts.push(moreNotChecked(rest, "action", "actions"));

  return [
    "## GitHub Actions diff",
    "",
    "Report only: the diff does not change the decision. The gate reads `action.yml` at both refs and the files changed between them, and runs no action code.",
    "",
    parts.join("\n\n"),
  ].join("\n");
}
