// Far more than a real package needs. With the downloads in flight and one file's parse on top,
// a run still ends well inside the 10-minute job timeout of the setup guide.
const TIME_LIMIT_MS = 300_000;
export const TIME_LIMIT_REASON = "the time limit for package diffs in this run ran out";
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
