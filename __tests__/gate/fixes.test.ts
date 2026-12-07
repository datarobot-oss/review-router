import { addFixFacts, resetFixBreaker } from "../../src/gate/fixes";
import { resetReleaseBreakers } from "../../src/gate/releases";
import { DependencyFacts } from "../../src/gate/dependabot";

jest.mock("@actions/core");

const BATCH = "https://api.osv.dev/v1/querybatch";
const VULNS = "https://api.osv.dev/v1/vulns";
const DEPS_DEV = "https://api.deps.dev/v3/systems";
const GHSA = "GHSA-w3gc-668g-rf8f";

const dep = (over: Partial<DependencyFacts> = {}): DependencyFacts => ({
  name: "cross-spawn",
  ecosystem: "npm_and_yarn",
  dependencyType: "indirect",
  version: "7.1.2",
  previous: "7.0.6",
  advisories: [],
  ...over,
});

/** The cross-spawn advisory as OSV serves it: one range per release line. */
const advisory = (name = "cross-spawn") => ({
  id: GHSA,
  affected: [
    {
      package: { name, ecosystem: "npm" },
      ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "6.0.8" }] }],
    },
    {
      package: { name, ecosystem: "npm" },
      ranges: [{ type: "SEMVER", events: [{ introduced: "7.0.0" }, { fixed: "7.1.1" }] }],
    },
  ],
});

type Init = { method?: string; body?: string; signal: AbortSignal; redirect: string };

/**
 * A fake of OSV and deps.dev. The batch query answers each previous version with `previousIds`,
 * a GET answers from `answers`, and an unlisted URL is a 404.
 */
function fake(previousIds: string[][], answers: Record<string, object | Error> = {}) {
  return jest.fn(async (url: string, init: Init) => {
    const answer =
      url === BATCH
        ? { results: previousIds.map((ids) => ({ vulns: ids.map((id) => ({ id })) })) }
        : answers[url];
    if (answer instanceof Error) throw answer;
    return {
      ok: answer !== undefined,
      status: answer === undefined ? 404 : 200,
      json: async () => answer,
      arrayBuffer: async () => new ArrayBuffer(0),
      init,
    };
  });
}

/** Every answer the cross-spawn fix needs, so only the logic under test can drop it. */
const known = (name = "cross-spawn") => ({
  [`${VULNS}/${GHSA}`]: advisory(name),
  [`${DEPS_DEV}/npm/packages/cross-spawn/versions/7.1.1`]: { publishedAt: "2026-12-04T10:00:00Z" },
  [`${DEPS_DEV}/npm/packages/cross-spawn/versions/6.0.8`]: { publishedAt: "2024-11-18T00:00:00Z" },
});

const urls = (fetchFn: jest.Mock) => fetchFn.mock.calls.map(([url]) => url as string);

beforeEach(() => {
  resetFixBreaker();
  resetReleaseBreakers();
});

describe("addFixFacts", () => {
  it("finds the fix of an advisory the new version no longer has, with its publish time", async () => {
    const fetchFn = fake([[GHSA]], {
      [`${VULNS}/${GHSA}`]: advisory(),
      [`${DEPS_DEV}/npm/packages/cross-spawn/versions/7.1.1`]: {
        publishedAt: "2026-12-04T10:00:00Z",
      },
    });

    const [result] = await addFixFacts([dep()], { fetchFn });

    expect(result.fixes).toEqual([
      { id: GHSA, fixedVersion: "7.1.1", fixedAt: Date.parse("2026-12-04T10:00:00Z") },
    ]);
    expect(JSON.parse(fetchFn.mock.calls[0][1].body as string)).toEqual({
      queries: [{ package: { name: "cross-spawn", ecosystem: "npm" }, version: "7.0.6" }],
    });
    expect(fetchFn.mock.calls.every(([, init]) => init.redirect === "error")).toBe(true);
  });

  it("looks up no advisory the new version still has, and no malicious one", async () => {
    const fetchFn = fake([[GHSA, "MAL-2026-1"]]);

    const [result] = await addFixFacts([dep({ advisories: [GHSA] })], { fetchFn });

    expect(result.fixes).toBeUndefined();
    expect(urls(fetchFn)).toEqual([BATCH]);
  });

  it("asks nothing about a bump whose new version OSV didn't check", async () => {
    const fetchFn = fake([]);

    const [result] = await addFixFacts([dep({ advisories: undefined })], { fetchFn });

    expect(result.fixes).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("asks nothing about a bump of an ecosystem OSV doesn't cover", async () => {
    const fetchFn = fake([]);

    const [result] = await addFixFacts(
      [dep({ name: "actions/checkout", ecosystem: "github_actions" })],
      { fetchFn }
    );

    expect(result.fixes).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("finds no fix when the previous version can't be compared with the ranges", async () => {
    const fetchFn = fake([[GHSA]], known());

    const [result] = await addFixFacts([dep({ previous: "7.0.6-beta.1" })], { fetchFn });

    expect(result.fixes).toBeUndefined();
  });

  it("finds no fix when no range holds the previous version", async () => {
    const fetchFn = fake([[GHSA]], known());

    const [result] = await addFixFacts([dep({ previous: "6.9.0" })], { fetchFn });

    expect(result.fixes).toBeUndefined();
  });

  it("takes the oldest fix when several ranges hold the previous version", async () => {
    const overlapping = {
      id: GHSA,
      affected: [
        {
          package: { name: "cross-spawn", ecosystem: "npm" },
          ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "7.1.1" }] }],
        },
        {
          package: { name: "cross-spawn", ecosystem: "npm" },
          ranges: [{ type: "SEMVER", events: [{ introduced: "7.0.0" }, { fixed: "7.0.9" }] }],
        },
      ],
    };
    const fetchFn = fake([[GHSA]], {
      ...known(),
      [`${VULNS}/${GHSA}`]: overlapping,
      [`${DEPS_DEV}/npm/packages/cross-spawn/versions/7.0.9`]: {
        publishedAt: "2026-06-01T00:00:00Z",
      },
    });

    const [result] = await addFixFacts([dep()], { fetchFn });

    expect(result.fixes).toEqual([
      { id: GHSA, fixedVersion: "7.0.9", fixedAt: Date.parse("2026-06-01T00:00:00Z") },
    ]);
  });

  it("reads only the ranges of the bumped package", async () => {
    const fetchFn = fake([[GHSA]], known("cross-spawn-async"));

    const [result] = await addFixFacts([dep()], { fetchFn });

    expect(result.fixes).toBeUndefined();
  });

  it("finds no fix when deps.dev doesn't know when the fixed version was published", async () => {
    const fetchFn = fake([[GHSA]], { [`${VULNS}/${GHSA}`]: advisory() });

    const [result] = await addFixFacts([dep()], { fetchFn });

    expect(result.fixes).toBeUndefined();
  });

  it("reads at most 10 advisories", async () => {
    const ids = Array.from(
      { length: 12 },
      (_, i) => `GHSA-0000-0000-00${String(i).padStart(2, "0")}`
    );
    const fetchFn = fake([ids]);

    await addFixFacts([dep()], { fetchFn });

    expect(urls(fetchFn).filter((url) => url.startsWith(VULNS))).toHaveLength(10);
  });

  it("leaves every bump without fixes when OSV fails, and never throws", async () => {
    const fetchFn = jest.fn(async () => {
      throw new Error("timeout");
    });

    const [result] = await addFixFacts([dep()], { fetchFn });

    expect(result.fixes).toBeUndefined();
  });

  it("leaves the input dependencies as they are", async () => {
    const input = [dep()];
    const fetchFn = fake([[GHSA]], {
      [`${VULNS}/${GHSA}`]: advisory(),
      [`${DEPS_DEV}/npm/packages/cross-spawn/versions/7.1.1`]: {
        publishedAt: "2026-12-04T10:00:00Z",
      },
    });

    await addFixFacts(input, { fetchFn });

    expect(input[0].fixes).toBeUndefined();
  });
});
