import * as yaml from "js-yaml";
import { ACTIONS_ECOSYSTEM } from "./actions";
import { isMalicious, MAX_ADVISORY_QUERIES } from "./advisories";
import {
  DependabotPolicy,
  DependencyRule,
  DependencySettings,
  matchesDependency,
  matchesName,
  UpdateType,
} from "./policy";

const METADATA_BLOCK = /(?:^|\n)---\nupdated-dependencies:[\s\S]*?\n\.\.\./;
const UPDATE_TYPE = /^version-update:semver-(patch|minor|major)$/;
const SINGLE_BUMP = /Bumps \[([^\]]+)\]\([^)]*\) from (\S+) to (\S+)/g;
const GROUP_BUMP = /Updates `([^`]+)` from (\S+) to (\S+)/g;
// A hyphen after the numeric core (1.0.0-M1, 21-ea, v0.0.0-2024...) or a PEP 440 suffix
// (2.0.0b1, 3.14.0rc1-slim) marks a prerelease, and so do the usual words after a dot.
const PRERELEASE = [
  /^v?\d+(\.\d+)*-/,
  /\d(a|b|c|rc)\d+/i,
  /\.(alpha|beta|rc|pre|preview|dev|snapshot|canary|next)/i,
];
const MAX_REASONS = 5;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// The ecosystems whose publish time and provenance the policy checks. A publish time the gate
// can't look up follows `unknown_release_age`.
const RELEASE_ECOSYSTEMS = new Set(["pip", "uv", "npm_and_yarn", "go_modules", "github_actions"]);

/** What GitHub says about the commit that one version of an action runs. */
export interface ActionCommit {
  /** True when GitHub verified the signature of the commit. */
  signed: boolean;
  /** True when the version has an immutable release whose tag names the commit. */
  immutable: boolean;
  /** True when the commit is in the history of the default branch of the action's repository. */
  onDefaultBranch: boolean;
  /** False when the pull request pins another commit than the version's tag names. */
  matchesTag?: boolean;
}

/**
 * What deps.dev and the npm registry say about one version of a package, or GitHub about one
 * version of an action.
 */
export interface VersionRelease {
  /** Publish time in milliseconds since the epoch. Missing when it is unknown. */
  publishedAt?: number;
  /** True when the version has a verified provenance attestation. */
  provenance: boolean;
  /** The repository the provenance names, such as `github.com/org/repo`. */
  sourceRepository?: string;
  /** The npm user that published the version. */
  publisher?: string;
  /** The commit of a GitHub Actions version. `provenance` is false for an action. */
  action?: ActionCommit;
}

/** A known vulnerability of the previous version that the new version no longer has. */
export interface VulnerabilityFix {
  /** The OSV advisory ID. */
  id: string;
  /** The version that fixed it in the release line of the previous version. */
  fixedVersion: string;
  /** When that version was published, in milliseconds since the epoch. */
  fixedAt: number;
}

/** One updated dependency of a Dependabot pull request. */
export interface DependencyFacts {
  name: string;
  ecosystem: string;
  /** From the metadata. An empty string when Dependabot gave none. */
  dependencyType: string;
  /** From the metadata. Missing for indirect dependencies and some security updates. */
  updateType?: UpdateType;
  group?: string;
  version?: string;
  previous?: string;
  /** Dependabot compatibility score. Missing when it is unknown. */
  compatibility?: number;
  /** Advisory IDs of the new version, from OSV or for an action from GitHub. Missing when they weren't checked. */
  advisories?: string[];
  /** The advisories among `advisories` that mark embedded malicious code, besides OSV's `MAL-` IDs. */
  malicious?: string[];
  /** The new version. Missing when it wasn't looked up or is unknown. */
  released?: VersionRelease;
  /** The previous version. Missing when it wasn't looked up or is unknown. */
  previousRelease?: VersionRelease;
  /** The vulnerabilities this bump fixes whose fix the gate could date. Missing when none. */
  fixes?: VulnerabilityFix[];
}

/**
 * The decision on the dependencies of a pull request. `waitUntil`, in milliseconds since the
 * epoch, is set when the only thing in the way is a new version that is too young: from then on
 * the same facts pass.
 */
export type DependencyVerdict =
  { ok: true; summary: string } | { ok: false; why: string; waitUntil?: number };

function trimPunctuation(version: string): string {
  return version.replace(/[.,]$/, "");
}

interface Bump {
  from: string;
  to: string;
}

/** The bumps the commit message states in words, by package name. */
function bumpsByName(message: string): Map<string, Bump[]> {
  const found = new Map<string, Bump[]>();
  for (const pattern of [SINGLE_BUMP, GROUP_BUMP]) {
    for (const [, name, from, to] of message.matchAll(pattern)) {
      found.set(name, [
        ...(found.get(name) ?? []),
        { from: trimPunctuation(from), to: trimPunctuation(to) },
      ]);
    }
  }
  return found;
}

/**
 * Picks the bump of one dependency. The metadata version can differ from the message (a real
 * commit lists 6.21.1 beside "to 6.21.2"), so the version only narrows several bumps of one name.
 * Returns undefined when two different bumps remain.
 */
function pickBump(bumps: Bump[] | undefined, version: string | undefined): Bump | undefined {
  if (!bumps?.length) return undefined;
  const narrowed = bumps.filter((bump) => bump.to === version);
  const candidates = narrowed.length > 0 ? narrowed : bumps;
  const [first] = candidates;
  return candidates.every((bump) => bump.from === first.from && bump.to === first.to)
    ? first
    : undefined;
}

/**
 * Reads the entries of the metadata block of one commit message. Every scalar is read as text,
 * so a version such as 1.10 stays 1.10. Returns undefined when the block is missing, does not
 * parse, is empty, or holds an entry without a text name: the caller then trusts none of it.
 */
function readBlock(message: string): Record<string, unknown>[] | undefined {
  const block = METADATA_BLOCK.exec(message);
  if (!block) return undefined;
  try {
    const doc = yaml.load(block[0].replace(/^\n?---\n/, "").replace(/\n\.\.\.$/, ""), {
      schema: yaml.FAILSAFE_SCHEMA,
    });
    const list = (doc as Record<string, unknown> | undefined)?.["updated-dependencies"];
    if (!Array.isArray(list) || list.length === 0) return undefined;
    const valid = list.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        !Array.isArray(entry) &&
        typeof (entry as Record<string, unknown>)["dependency-name"] === "string"
    );
    return valid ? (list as Record<string, unknown>[]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the dependencies Dependabot lists in its commit messages. A commit with no metadata
 * block, or one that is not fully readable, makes the result empty, which the gate reads as
 * "send to a person".
 */
export function parseDependencies(messages: string[], ecosystem: string): DependencyFacts[] {
  const dependencies: DependencyFacts[] = [];
  for (const message of messages) {
    const entries = readBlock(message);
    // One unreadable commit makes the whole list untrustworthy, not just that commit.
    if (!entries) return [];
    const bumps = bumpsByName(message);
    for (const entry of entries) {
      const name = entry["dependency-name"] as string;
      const metadataVersion =
        entry["dependency-version"] === undefined ? undefined : String(entry["dependency-version"]);
      const bump = pickBump(bumps.get(name), metadataVersion);
      const type = UPDATE_TYPE.exec(String(entry["update-type"] ?? ""))?.[1] as
        UpdateType | undefined;
      dependencies.push({
        name,
        ecosystem,
        dependencyType: String(entry["dependency-type"] ?? ""),
        updateType: type,
        group:
          entry["dependency-group"] === undefined ? undefined : String(entry["dependency-group"]),
        version: bump?.to ?? metadataVersion,
        previous: bump?.from,
      });
    }
  }
  return dependencies;
}

function numericParts(version: string): number[] | undefined {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version);
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : undefined;
}

/** The size of a bump from two versions, or undefined when they can't be compared. */
export function deriveUpdateType(previous?: string, version?: string): UpdateType | undefined {
  const from = previous === undefined ? undefined : numericParts(previous);
  const to = version === undefined ? undefined : numericParts(version);
  if (!from || !to) return undefined;
  const names: UpdateType[] = ["major", "minor", "patch"];
  const index = from.findIndex((part, i) => part !== to[i]);
  if (index === -1 || to[index] < from[index]) return undefined;
  return names[index];
}

/** True for versions such as 1.0.0-rc.1, 2.0.0b1 or 1.2.3.dev4. Build metadata does not count. */
export function isPrerelease(version?: string): boolean {
  if (!version) return false;
  const core = version.split("+")[0];
  return PRERELEASE.some((pattern) => pattern.test(core));
}

function ruleMatches(
  rule: DependencyRule,
  dep: DependencyFacts,
  type: UpdateType | undefined
): boolean {
  const { match } = rule;
  return (
    (match.dependency === undefined ||
      matchesDependency(dep.name, match.dependency, dep.ecosystem)) &&
    (match.ecosystem === undefined || match.ecosystem === dep.ecosystem) &&
    (match.dependencyType === undefined || match.dependencyType === dep.dependencyType) &&
    (match.updateType === undefined || match.updateType === type) &&
    (match.group === undefined || (dep.group !== undefined && matchesName(dep.group, match.group)))
  );
}

/**
 * The update type the policy enforces: the metadata type, else the one derived from the versions
 * when `unknown_update_type` allows it, and a minor bump to a 0.x version counted as major.
 * The major part comes from the new version, which is known even when the previous one is not.
 */
function effectiveType(dep: DependencyFacts, settings: DependencySettings): UpdateType | undefined {
  let type =
    dep.updateType ??
    (settings.unknownUpdateType === "derive"
      ? deriveUpdateType(dep.previous, dep.version)
      : undefined);
  if (type === "minor" && settings.zeroMinorIsMajor) {
    const major = numericParts(dep.version ?? dep.previous ?? "")?.[0];
    if (major === undefined || major === 0) type = "major";
  }
  return type;
}

interface DependencyResult {
  reason?: string;
  note: string;
  /** Set with `reason` when the version only has to get older, in milliseconds since the epoch. */
  waitUntil?: number;
}

/** A duration as whole hours under 2 days, else as whole days, and under an hour as such. */
function elapsed(ms: number): string {
  const hours = Math.floor(ms / HOUR_MS);
  // A clock behind the registry's makes the age negative.
  if (hours < 1) return "less than an hour";
  if (hours < 48) return hours === 1 ? "1 hour" : `${hours} hours`;
  return `${Math.floor(ms / DAY_MS)} days`;
}

/** Why the commit of the new version of an action lost a trait the previous one had, if it did. */
function actionChange(dep: DependencyFacts): string | undefined {
  const before = dep.previousRelease?.action;
  const after = dep.released?.action;
  if (!before || !after) return undefined;
  if (before.signed && !after.signed) {
    return `${dep.version} has an unsigned commit, ${dep.previous} had a signed one`;
  }
  if (before.immutable && !after.immutable) {
    return `${dep.version} has no immutable release, ${dep.previous} had one`;
  }
  if (before.onDefaultBranch && !after.onDefaultBranch) {
    return `${dep.version} is not on the default branch, ${dep.previous} was`;
  }
  return undefined;
}

/**
 * Why the new version lost the provenance or the source repository of the previous one, if it
 * did. For an action, also a pinned commit that the version's tag doesn't name.
 */
function provenanceChange(dep: DependencyFacts): string | undefined {
  if (dep.released?.action?.matchesTag === false) {
    return `the pinned commit of ${dep.version} isn't the commit its tag names`;
  }
  const action = actionChange(dep);
  if (action) return action;
  const before = dep.previousRelease;
  const after = dep.released;
  if (!before || !after) return undefined;
  if (before.provenance && !after.provenance) {
    return `${dep.version} has no provenance, ${dep.previous} had it`;
  }
  if (before.sourceRepository && before.sourceRepository !== after.sourceRepository) {
    const repository = after.sourceRepository ?? "an unknown repository";
    return `${dep.version} was built from ${repository}, ${dep.previous} from ${before.sourceRepository}`;
  }
  return undefined;
}

function evaluateOne(
  dep: DependencyFacts,
  policy: DependabotPolicy,
  now: number
): DependencyResult {
  // A known malicious version waits for a person whatever the rules say.
  const malicious = [...(dep.advisories?.filter(isMalicious) ?? []), ...(dep.malicious ?? [])];
  if (malicious.length > 0) {
    const source = dep.ecosystem === ACTIONS_ECOSYSTEM ? "GitHub" : "OSV";
    return {
      reason: `${source} lists ${dep.version} as malicious (${malicious.join(", ")})`,
      note: "",
    };
  }

  // Rules match on the type under the defaults, so a rule can't change what it is matched on.
  const matchType = effectiveType(dep, policy.defaults);
  const matching = policy.rules
    .map((rule, index) => ({ rule, number: index + 1 }))
    .filter(({ rule }) => ruleMatches(rule, dep, matchType));

  // A rule that sends a dependency to a person beats every other rule, wherever it sits.
  const human = matching.find(({ rule }) => rule.action === "human");
  if (human) return { reason: `rule ${human.number} sends it to a person`, note: "" };

  const first = matching[0];
  const via = first ? `, rule ${first.number}` : "";
  if (first?.rule.action === "pass") return { note: `rule ${first.number}: pass` };

  const settings = { ...policy.defaults, ...first?.rule.settings };
  const fail = (reason: string): DependencyResult => ({ reason: `${reason}${via}`, note: "" });

  if (!settings.ecosystems.includes(dep.ecosystem)) {
    return fail(`the ecosystem ${dep.ecosystem || "(none)"} is not allowed`);
  }
  if (!settings.dependencyTypes.includes(dep.dependencyType as never)) {
    return fail(`the dependency type ${dep.dependencyType || "(none)"} is not allowed`);
  }
  if (!settings.allowPrerelease && isPrerelease(dep.version)) {
    return fail(`${dep.version} is a prerelease`);
  }

  const type = effectiveType(dep, settings);
  if (!type) return fail("the update type is unknown");
  if (!settings.updateTypes.includes(type)) return fail(`the update type ${type} is not allowed`);

  if (settings.minCompatibility > 0) {
    if (dep.compatibility === undefined) {
      if (settings.unknownCompatibility === "human")
        return fail("the compatibility score is unknown");
    } else if (dep.compatibility < settings.minCompatibility) {
      return fail(
        `the compatibility score ${dep.compatibility}% is below ${settings.minCompatibility}%`
      );
    }
  }
  const tracked = RELEASE_ECOSYSTEMS.has(dep.ecosystem);
  if (tracked && settings.provenanceChange === "human") {
    const change = provenanceChange(dep);
    if (change) return fail(change);
  }
  // Last, so a version that waits for its age passes once it is old enough.
  if (tracked && settings.minReleaseAge > 0) {
    const published = dep.released?.publishedAt;
    if (published === undefined) {
      if (settings.unknownReleaseAge === "human") {
        return fail(`the publish time of ${dep.version} is unknown`);
      }
    } else if (now - published < settings.minReleaseAge * DAY_MS) {
      // A fix younger than the minimum couldn't have been taken any sooner, so it doesn't wait.
      const fresh = dep.fixes?.find((fix) => now - fix.fixedAt < settings.minReleaseAge * DAY_MS);
      if (fresh) return { note: `${noteOf(dep, type, via)}, fixes ${fresh.id}` };
      return {
        ...fail(
          `${dep.version} was published ${elapsed(now - published)} ago, ` +
            `under the ${settings.minReleaseAge}-day minimum`
        ),
        waitUntil: published + settings.minReleaseAge * DAY_MS,
      };
    }
  }
  return { note: noteOf(dep, type, via) };
}

/** How a passing dependency appears in the summary: its update type, score and rule. */
function noteOf(dep: DependencyFacts, type: UpdateType, via: string): string {
  const score = dep.compatibility === undefined ? "" : `, ${dep.compatibility}%`;
  return `${type}${score}${via}`;
}

/**
 * Decides every dependency of a pull request on its own. The pull request passes only when all
 * of them pass. A pull request with more dependencies than the OSV check covers fails. A new
 * version that OSV lists as malicious, or that a GitHub advisory marks as embedded malicious code,
 * fails whatever the rules say. A rule with the action
 * `human` beats every other rule. Otherwise the first matching rule decides, and a dependency no
 * rule matches follows the defaults. The release age counts to `now` and is checked last, so a
 * verdict with `waitUntil` means every failing dependency is only too young.
 */
export function evaluateDependencies(
  dependencies: DependencyFacts[],
  policy: DependabotPolicy,
  now: number = Date.now()
): DependencyVerdict {
  if (dependencies.length === 0) {
    return { ok: false, why: "The commit lists no dependency metadata." };
  }
  // The OSV check asks about this many at most, and an unchecked malicious version must not pass.
  if (dependencies.length > MAX_ADVISORY_QUERIES) {
    return {
      ok: false,
      why: `It updates ${dependencies.length} dependencies, more than the ${MAX_ADVISORY_QUERIES} that the OSV check covers.`,
    };
  }
  const results = dependencies.map((dep) => ({ dep, result: evaluateOne(dep, policy, now) }));
  const failures = results.filter(({ result }) => result.reason);
  if (failures.length > 0) {
    const shown = failures
      .slice(0, MAX_REASONS)
      .map(({ dep, result }) => `\`${dep.name}\`: ${result.reason}.`);
    const more = failures.length > MAX_REASONS ? ` And ${failures.length - MAX_REASONS} more.` : "";
    const why = `${shown.join(" ")}${more}`;
    const waits = failures.map(({ result }) => result.waitUntil);
    return waits.every((time) => time !== undefined)
      ? { ok: false, why, waitUntil: Math.max(...waits) }
      : { ok: false, why };
  }
  const list = results.map(({ dep, result }) => `\`${dep.name}\` (${result.note})`).join(", ");
  return { ok: true, summary: `Dependabot updates inside the policy: ${list}.` };
}
