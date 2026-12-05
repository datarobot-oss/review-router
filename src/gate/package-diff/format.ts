// Far more than a real package needs. With the downloads in flight and one file's parse on top,
// a run still ends well inside the 10-minute job timeout of the setup guide.
const TIME_LIMIT_MS = 300_000;
const TIME_LIMIT_REASON = "the time limit for package diffs in this run ran out";
const KIB = 1024;
const MIB = 1024 * KIB;
// Names and paths come from package authors. Keeping them on one line inside a code span stops
// them from adding lines to the report, such as a forged "No new ... use".
// eslint-disable-next-line no-control-regex -- matching control characters is the purpose.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;

// One deadline for all calls in the process, so the package diffs of a sweep share one time
// budget.
let runDeadline: number | undefined;

/** Forgets the deadline of earlier calls. Only tests need it: a run is one process. */
export function resetPackageDiffClock(): void {
  runDeadline = undefined;
}

/**
 * Starts the time limit of the run if no call has, and returns a function that throws once the
 * limit has passed. The limit is TIME_LIMIT_MS from the first call in the process.
 */
export function startClock(now: () => number): () => void {
  runDeadline ??= now() + TIME_LIMIT_MS;
  const deadline = runDeadline;
  return () => {
    if (now() > deadline) throw new Error(TIME_LIMIT_REASON);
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

/** Text from a package, safe for a line of markdown: no control characters or backticks. */
export function plain(text: string): string {
  return text.replace(CONTROL_CHARACTERS, " ").replace(/`/g, "'");
}

/** Text from a package as a code span on one line. */
export function code(text: string): string {
  return `\`${plain(text)}\``;
}

/** The first `limit` items as code spans, then a count of the rest. */
export function listed(items: string[], limit: number): string {
  const shown = items.slice(0, limit).map(code).join(", ");
  return items.length > limit ? `${shown} and ${count(items.length - limit)} more` : shown;
}

/** The text with a full stop, unless it ends with sentence punctuation. */
export function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
