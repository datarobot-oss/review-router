import { approvalOf, fetchOpenPulls, PullSnapshot } from "../src/approved";

const pull = (overrides: Partial<PullSnapshot> = {}): PullSnapshot => ({
  number: 1,
  title: "Add a feature",
  url: "https://github.com/org/repo/pull/1",
  body: "",
  isDraft: false,
  mergeStateStatus: "CLEAN",
  author: "bob",
  authorIsBot: false,
  labels: ["Ready for Review"],
  reviews: [{ login: "alice", state: "APPROVED", submittedAt: "2026-11-01T10:00:00Z" }],
  ...overrides,
});

describe("approvalOf", () => {
  it.each([
    ["one approval", {}, { approvedAt: "2026-11-01T10:00:00Z", approvers: ["alice"] }],
    [
      "two approvals",
      {
        reviews: [
          { login: "alice", state: "APPROVED", submittedAt: "2026-11-01T10:00:00Z" },
          { login: "carol", state: "APPROVED", submittedAt: "2026-11-02T09:00:00Z" },
        ],
      },
      { approvedAt: "2026-11-02T09:00:00Z", approvers: ["alice", "carol"] },
    ],
    ["a draft", { isDraft: true }, null],
    ["a bot author", { author: "dependabot[bot]", authorIsBot: true }, null],
    [
      "a Needs Review label of another team",
      { labels: ["Ready for Review", "Needs Review: Backend"] },
      null,
    ],
    ["no reviews", { reviews: [] }, null],
    [
      "an approval next to a request for changes from another writer",
      {
        reviews: [
          { login: "alice", state: "APPROVED", submittedAt: "2026-11-01T10:00:00Z" },
          { login: "dave", state: "CHANGES_REQUESTED", submittedAt: "2026-11-01T11:00:00Z" },
        ],
      },
      null,
    ],
  ])("returns the approval for %s", (_case, overrides, expected) => {
    expect(approvalOf(pull(overrides), "Needs Review")).toEqual(expected);
  });
});

describe("fetchOpenPulls", () => {
  const node = (number: number, overrides: object = {}) => ({
    number,
    title: `PR ${number}`,
    url: `https://github.com/org/repo/pull/${number}`,
    body: "description",
    isDraft: false,
    mergeStateStatus: "CLEAN",
    author: { login: "bob", __typename: "User" },
    labels: { nodes: [{ name: "Ready for Review" }] },
    latestOpinionatedReviews: {
      nodes: [
        { state: "APPROVED", submittedAt: "2026-11-01T10:00:00Z", author: { login: "alice" } },
      ],
    },
    ...overrides,
  });
  const page = (nodes: object[], endCursor: string | null) => ({
    repository: {
      pullRequests: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes },
    },
  });
  const octokit = { graphql: jest.fn() };
  const fetch = () => fetchOpenPulls(octokit as any, "org", "repo");

  beforeEach(() => octokit.graphql.mockReset());

  it("returns the pulls of every page in order, passing the cursor on", async () => {
    octokit.graphql
      .mockResolvedValueOnce(page([node(1)], "cursor-1"))
      .mockResolvedValueOnce(page([node(2)], null));

    const pulls = await fetch();

    expect(pulls.map((p) => p.number)).toEqual([1, 2]);
    expect(octokit.graphql).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      expect.objectContaining({ owner: "org", repo: "repo", after: null })
    );
    expect(octokit.graphql).toHaveBeenNthCalledWith(
      2,
      expect.any(String),
      expect.objectContaining({ owner: "org", repo: "repo", after: "cursor-1" })
    );
  });

  it("maps a node to a snapshot", async () => {
    octokit.graphql.mockResolvedValueOnce(page([node(7)], null));

    expect(await fetch()).toEqual([
      {
        number: 7,
        title: "PR 7",
        url: "https://github.com/org/repo/pull/7",
        body: "description",
        isDraft: false,
        mergeStateStatus: "CLEAN",
        author: "bob",
        authorIsBot: false,
        labels: ["Ready for Review"],
        reviews: [{ login: "alice", state: "APPROVED", submittedAt: "2026-11-01T10:00:00Z" }],
      },
    ]);
  });

  it("marks a bot author", async () => {
    octokit.graphql.mockResolvedValueOnce(
      page([node(1, { author: { login: "dependabot", __typename: "Bot" } })], null)
    );

    const [snapshot] = await fetch();

    expect(snapshot.authorIsBot).toBe(true);
  });

  it("reads a deleted author as ghost and drops a review by a deleted user", async () => {
    octokit.graphql.mockResolvedValueOnce(
      page(
        [
          node(1, {
            author: null,
            latestOpinionatedReviews: {
              nodes: [{ state: "APPROVED", submittedAt: "2026-11-01T10:00:00Z", author: null }],
            },
          }),
        ],
        null
      )
    );

    const [snapshot] = await fetch();

    expect(snapshot.author).toBe("ghost");
    expect(snapshot.reviews).toEqual([]);
  });

  it("rejects when the query fails", async () => {
    octokit.graphql.mockRejectedValueOnce(new Error("boom"));

    await expect(fetch()).rejects.toThrow("boom");
  });
});
