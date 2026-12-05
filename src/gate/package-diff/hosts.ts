// A host is a run of name characters or a bracketed IPv6 literal. A loop over one character class
// reads a run of millions of characters. A repeated group overflows the regular expression stack.
const URL_HOST = /https?:\/\/(?:[^\s/?#@"'`\\]*@)?(\[[0-9a-f:.]+\]|[a-z0-9-][a-z0-9.-]*)/gi;
// What may not follow a host: more of a name, `$`, `{` or a further label, which mean a template
// builds the rest of the host at run time.
const NOT_AFTER_HOST = /[\w${-]|\.[\w$]/y;
// Hosts that are reserved for examples and tests, with their subdomains.
const RESERVED_HOSTS = [
  "localhost",
  "example",
  "test",
  "invalid",
  "example.com",
  "example.net",
  "example.org",
];

/** The labels of a run of name characters before its first empty label. */
function labelsOf(run: string): string {
  const empty = run.indexOf("..");
  const labels = empty === -1 ? run : run.slice(0, empty);
  return labels.endsWith(".") ? labels.slice(0, -1) : labels;
}

function isReserved(host: string): boolean {
  return RESERVED_HOSTS.some((reserved) => host === reserved || host.endsWith(`.${reserved}`));
}

/**
 * Adds the hosts of the `http` and `https` URLs in `text` to `into`, in lower case, without the
 * hosts that are reserved for examples and tests. An IPv6 host keeps its brackets. Skips a host
 * that a template or a further label continues.
 */
export function addHosts(text: string, into: Set<string>): void {
  for (const match of text.matchAll(URL_HOST)) {
    const [matched, run] = match;
    const host = run.startsWith("[") ? run : labelsOf(run);
    NOT_AFTER_HOST.lastIndex = match.index + matched.length - run.length + host.length;
    if (NOT_AFTER_HOST.test(text)) continue;
    const lowerCase = host.toLowerCase();
    if (!isReserved(lowerCase)) into.add(lowerCase);
  }
}
