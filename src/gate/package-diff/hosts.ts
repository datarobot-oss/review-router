// A host is a name or a bracketed IPv6 literal. A name ends at the first character that can't
// belong to it, but not before `${` or a further label, which mean the template builds the rest
// of the host at run time.
const URL_HOST =
  /https?:\/\/(?:[^\s/?#@"'`\\]*@)?(\[[0-9a-f:.]+\]|[a-z0-9-]+(?:\.[a-z0-9-]+)*)(?![\w${-]|\.[\w$])/gi;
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

function isReserved(host: string): boolean {
  return RESERVED_HOSTS.some((reserved) => host === reserved || host.endsWith(`.${reserved}`));
}

/**
 * Adds the hosts of the `http` and `https` URLs in `text` to `into`, in lower case, without the
 * hosts that are reserved for examples and tests. An IPv6 host keeps its brackets.
 */
export function addHosts(text: string, into: Set<string>): void {
  for (const match of text.matchAll(URL_HOST)) {
    const host = match[1].toLowerCase();
    if (!isReserved(host)) into.add(host);
  }
}
