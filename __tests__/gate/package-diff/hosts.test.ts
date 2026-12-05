import { addHosts } from "../../../src/gate/package-diff/hosts";

const MI = 1024 * 1024;

const hostsOf = (text: string): string[] => {
  const hosts = new Set<string>();
  addHosts(text, hosts);
  return [...hosts];
};

describe("addHosts", () => {
  it("returns for a URL with 4 Mi labels without throwing, in under 2 seconds", () => {
    const text = `http://${"a.".repeat(4 * MI)}`;

    const start = performance.now();
    const hosts = hostsOf(text);
    const elapsed = performance.now() - start;

    expect(hosts).toHaveLength(1);
    expect(elapsed).toBeLessThan(2000);
  });

  it("returns for a host of 8 Mi characters without a dot", () => {
    expect(hostsOf(`http://${"a".repeat(8 * MI)}`)).toHaveLength(1);
  });

  it.each([
    ["an empty label", "http://a.b..c/x", ["a.b"]],
    ["a trailing dot", "see http://a.b.", ["a.b"]],
    ["a trailing dot before a slash", "http://a.b./x", ["a.b"]],
  ])("cuts the host at %s", (_label, text, expected) => {
    expect(hostsOf(text)).toEqual(expected);
  });

  it.each([
    ["a name character that is not a host character", "http://a.b_c/x"],
    ["a dot before a name character that is not a host character", "http://a.b._c/x"],
    ["a dot before a template", "http://a.${d}/x"],
    ["a template", "http://a$/x"],
    ["a hyphen and a name character that is not a host character", "http://a.-b_"],
    ["user info and a name character that is not a host character", "http://x@a.b_"],
  ])("finds no host before %s", (_label, text) => {
    expect(hostsOf(text)).toEqual([]);
  });
});
