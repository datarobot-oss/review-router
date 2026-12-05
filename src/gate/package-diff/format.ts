// Far more than a real package needs. With the downloads in flight and one file's parse on top,
// a run still ends well inside the 10-minute job timeout of the setup guide.
const TIME_LIMIT_MS = 300_000;
export const TIME_LIMIT_REASON = "the time limit for package diffs in this run ran out";
// For one GitHub API request of the package diffs. A request that hangs must not hold the job
// past its timeout.
export const API_TIMEOUT_MS = 30_000;
const KIB = 1024;
const MIB = 1024 * KIB;
const MAX_TEXT_CODE_POINTS = 300;
// Names, paths and error reasons come from package authors. Keeping them on one line inside a code
// span stops them from adding lines or markup to the report, such as a forged "No new ... use". The
// pattern matches the Unicode categories Cc, Cf, Zl and Zp: controls, format characters such as
// bidirectional controls, zero-width characters and the byte order mark, and the line and
// paragraph separators.
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

// One deadline for all calls in the process, so the package diffs of a sweep share one time
// budget.
let runDeadline: number | undefined;

/** Forgets the deadline of earlier calls. Only tests need it: a run is one process. */
export function resetPackageDiffClock(): void {
  runDeadline = undefined;
}

/**
 * Starts the time limit of the run if no call has, and returns a function that tells whether the
 * limit has passed. The limit is TIME_LIMIT_MS from the first call of this function or of
 * `startClock` in the process.
 */
export function startTimer(now: () => number): () => boolean {
  runDeadline ??= now() + TIME_LIMIT_MS;
  const deadline = runDeadline;
  return () => now() > deadline;
}

/**
 * Starts the time limit of the run like `startTimer`, and returns a function that throws once the
 * limit has passed.
 */
export function startClock(now: () => number): () => void {
  const timeIsUp = startTimer(now);
  return () => {
    if (timeIsUp()) throw new Error(TIME_LIMIT_REASON);
  };
}

/** A number with thousands separators. */
export function count(value: number): string {
  return value.toLocaleString("en-US");
}

/** A size in bytes as KiB, at least 1, or as MiB with one decimal from 1 MiB on. */
export function byteSize(bytes: number): string {
  return bytes < MIB
    ? `${count(Math.max(1, Math.round(bytes / KIB)))} KiB`
    : `${(bytes / MIB).toFixed(1)} MiB`;
}

/** A number with the singular or plural noun that fits it. */
export function plural(value: number, one: string, many: string): string {
  return `${count(value)} ${value === 1 ? one : many}`;
}

/**
 * Text from a package for a code span on one line: control and format characters and line and
 * paragraph separators become spaces, backticks become quotes, and text over 300 code points is cut
 * to 300 and ends with an ellipsis. Leaves other markdown as it is, so the caller puts the result
 * in a code span.
 */
export function plain(text: string): string {
  const oneLine = text.replace(INVISIBLE_CHARACTERS, " ").replace(/`/g, "'");
  if (oneLine.length <= MAX_TEXT_CODE_POINTS) return oneLine;
  let end = 0;
  let points = 0;
  for (const point of oneLine) {
    if (points === MAX_TEXT_CODE_POINTS) return `${oneLine.slice(0, end)}…`;
    end += point.length;
    points++;
  }
  return oneLine;
}

/** Text from a package as a code span on one line. */
export function code(text: string): string {
  return `\`${plain(text)}\``;
}

/**
 * The line for a package that the diff couldn't check: the message of `error` as a code span, or
 * only "Not checked." when the message is blank.
 */
export function notChecked(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return reason.trim() === "" ? "Not checked." : `Not checked: ${code(reason)}`;
}

/** The first `limit` items as code spans, then a count of the rest. */
export function listed(items: string[], limit: number): string {
  const shown = items.slice(0, limit).map(code).join(", ");
  return items.length > limit ? `${shown} and ${count(items.length - limit)} more` : shown;
}

/**
 * A version as it can stand in a line of markdown: as it is when `isPlain` accepts it, else a code
 * span.
 */
function versionText(version: string, isPlain: (version: string) => boolean): string {
  return isPlain(version) ? version : code(version);
}

/**
 * The heading of one package or module section: its name as a code span, then `previous → version`,
 * or `version, new` when there is no previous version. A version that `isPlain` rejects becomes a
 * code span.
 */
export function heading(
  name: string,
  previous: string | undefined,
  version: string,
  isPlain: (version: string) => boolean
): string {
  const versions =
    previous === undefined
      ? `${versionText(version, isPlain)}, new`
      : `${versionText(previous, isPlain)} → ${versionText(version, isPlain)}`;
  return `### ${code(name)} ${versions}`;
}

/**
 * The line for what a report didn't check because it is past the limit of the report: "1 more
 * package was not checked." or "N more packages were not checked."
 */
export function moreNotChecked(rest: number, one: string, many: string): string {
  return rest === 1
    ? `1 more ${one} was not checked.`
    : `${count(rest)} more ${many} were not checked.`;
}

/**
 * The line for the packages or modules that changed with nothing to report, `names` as code spans.
 * Says "more" when `afterSections` is true, since sections for other packages or modules come
 * first.
 */
export function nothingToReport(
  names: string[],
  afterSections: boolean,
  noun: [one: string, many: string],
  limit: number
): string {
  const [one, many] = afterSections ? [`more ${noun[0]}`, `more ${noun[1]}`] : noun;
  return `${plural(names.length, one, many)} changed with nothing to report: ${listed(names, limit)}.`;
}

/** The line for files that were too large to read, so their uses were not checked. */
export function tooLargeToRead(files: string[], limit: number): string {
  const [verb, whose] = files.length === 1 ? ["was", "its"] : ["were", "their"];
  return (
    `- ${plural(files.length, "file", "files")} ${verb} too large to read, so ${whose} ` +
    `uses were not checked: ${listed(files, limit)}.`
  );
}

/** The line for the hosts that URLs in the code name: "New" unless the package or module is new. */
export function hostsLine(hosts: string[], isNew: boolean, limit: number): string {
  const label = isNew ? "Network hosts" : "New network hosts";
  return `- ${label} in the code: ${listed(hosts, limit)}.`;
}

/** The line for native code files: "New" unless the package or module is new. */
export function nativeLine(files: string[], isNew: boolean, limit: number): string {
  const label = isNew ? "Native code" : "New native code";
  return `- ${label}: ${listed(files, limit)}.`;
}
