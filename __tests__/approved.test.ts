import {
  approvalOf,
  fetchOpenPulls,
  handleApprovedNudges,
  nudgeText,
  PullSnapshot,
} from "../src/approved";
import * as auth from "../src/auth";
import { COMMENT_MARKER, embedSlackRefsInDescription } from "../src/comment";
import * as slack from "../src/slack";

jest.mock("@actions/core");
jest.mock("@slack/web-api");
jest.mock("../src/auth");
jest.mock("../src/slack");

const pull = (overrides: Partial<PullSnapshot> = {}): PullSnapshot => ({
  number: 1,
  body: "",
  isDraft: false,
  mergeStateStatus: "CLEAN",
  author: "bob",
  authorIsBot: false,
  inMergeQueue: false,
  autoMergeEnabled: false,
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
    ["a PR in the merge queue", { inMergeQueue: true }, null],
    ["a PR with auto-merge on", { autoMergeEnabled: true }, null],
    [
      "a PR with auto-merge on that is behind its base",
      { autoMergeEnabled: true, mergeStateStatus: "BEHIND" },
      { approvedAt: "2026-11-01T10:00:00Z", approvers: ["alice"] },
    ],
    [
      "a PR with auto-merge on that has conflicts",
      { autoMergeEnabled: true, mergeStateStatus: "DIRTY" },
      { approvedAt: "2026-11-01T10:00:00Z", approvers: ["alice"] },
    ],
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

const node = (number: number, overrides: object = {}) => ({
  number,
  body: "description",
  isDraft: false,
  mergeStateStatus: "CLEAN",
  author: { login: "bob", __typename: "User" },
  isInMergeQueue: false,
  autoMergeRequest: null,
  labels: { nodes: [{ name: "Ready for Review" }] },
  latestOpinionatedReviews: {
    nodes: [{ state: "APPROVED", submittedAt: "2026-11-01T10:00:00Z", author: { login: "alice" } }],
  },
  ...overrides,
});
const page = (nodes: object[], endCursor: string | null) => ({
  repository: {
    pullRequests: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes },
  },
});

describe("fetchOpenPulls", () => {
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
        body: "description",
        isDraft: false,
        mergeStateStatus: "CLEAN",
        author: "bob",
        authorIsBot: false,
        inMergeQueue: false,
        autoMergeEnabled: false,
        labels: ["Ready for Review"],
        reviews: [{ login: "alice", state: "APPROVED", submittedAt: "2026-11-01T10:00:00Z" }],
      },
    ]);
  });

  it("marks a PR in the merge queue", async () => {
    octokit.graphql.mockResolvedValueOnce(page([node(1, { isInMergeQueue: true })], null));

    const [snapshot] = await fetch();

    expect(snapshot.inMergeQueue).toBe(true);
  });

  it("marks a PR with auto-merge enabled", async () => {
    octokit.graphql.mockResolvedValueOnce(
      page([node(1, { autoMergeRequest: { enabledAt: "2026-11-02T10:00:00Z" } })], null)
    );

    const [snapshot] = await fetch();

    expect(snapshot.autoMergeEnabled).toBe(true);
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

describe("nudgeText", () => {
  it.each([
    ["CLEAN", "It is ready to merge."],
    ["UNSTABLE", "It is ready to merge."],
    ["HAS_HOOKS", "It is ready to merge."],
    ["BEHIND", "It is behind its base branch."],
    ["DIRTY", "It has conflicts with its base branch."],
    ["BLOCKED", "Branch rules still block the merge, such as a required review or check."],
  ])("describes a %s PR for an author who can merge", (state, status) => {
    expect(nudgeText(state, "<@U_BOB>", true)).toBe(`<@U_BOB>, this PR is approved. ${status}`);
  });

  it("asks the approvers when the author can't merge", () => {
    expect(nudgeText("CLEAN", "<@U_ALICE>", false)).toBe(
      "<@U_ALICE>, you approved this PR, and its author can't merge it. It is ready to merge."
    );
  });

  it("says nothing while GitHub still computes the merge state", () => {
    expect(nudgeText("UNKNOWN", "<@U_BOB>", true)).toBeNull();
  });
});

describe("handleApprovedNudges", () => {
  const NOW = new Date("2026-11-10T12:00:00Z");
  const HOUR = 60 * 60 * 1000;
  const approvedHoursAgo = (hours: number) =>
    new Date(NOW.getTime() - hours * HOUR).toISOString().replace(".000Z", "Z");
  const REFS = [
    { channel: "C_TEAM", ts: "1700000000.000100" },
    { channel: "C_OTHER", ts: "1700000000.000200" },
  ];
  const COMMENT = { id: 900, body: `${COMMENT_MARKER}\n## Code Ownership` };
  const inputs = {
    githubToken: "token",
    slackToken: "xoxb-slack-token",
    configRepo: "",
    configToken: "",
    configPath: "config.yml",
    configS3: "",
    readyLabel: "Ready for Review",
    needsReviewPrefix: "Needs Review",
    needsReviewLabelColor: "fbca04",
    jiraToken: "",
    aiToken: "",
  };
  const orgConfig = (reminders: object = { enabled: true, stale_hours: 24 }) => ({
    reminders,
    users: { bob: "U_BOB", alice: "U_ALICE" },
    teams: {},
  });
  const withInterval = orgConfig({ enabled: true, stale_hours: 24, interval_hours: 6 });
  const octokit = {
    graphql: jest.fn(),
    paginate: jest.fn(),
    rest: { issues: { listComments: jest.fn(), updateComment: jest.fn() } },
  };

  /** A routed PR by bob that alice approved `hours` ago. */
  const approvedPull = (number: number, hours: number, overrides: object = {}) =>
    node(number, {
      body: embedSlackRefsInDescription("", REFS),
      labels: { nodes: [] },
      latestOpinionatedReviews: {
        nodes: [
          { state: "APPROVED", submittedAt: approvedHoursAgo(hours), author: { login: "alice" } },
        ],
      },
      ...overrides,
    });
  const serve = (...nodes: object[]) => octokit.graphql.mockResolvedValue(page(nodes, null));
  const withRecordedNudge = (approvedAt: string, number: number) =>
    octokit.paginate.mockResolvedValue([
      { ...COMMENT, body: `${COMMENT.body}\n<!-- rr:merge-nudge:${approvedAt}:${number} -->` },
    ]);
  const run = (config: object = orgConfig(), overrides: object = {}) =>
    handleApprovedNudges(octokit as any, {
      owner: "org",
      repo: "repo",
      inputs,
      teamsConfig: config as any,
      ...overrides,
    });
  const replies = () => (slack.postSlackThreadReply as jest.Mock).mock.calls;
  const markers = () =>
    octokit.rest.issues.updateComment.mock.calls.map(([call]) => call.body.split("\n").pop());

  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(Date, "now").mockReturnValue(NOW.getTime());
    octokit.paginate.mockResolvedValue([COMMENT]);
    octokit.rest.issues.updateComment.mockResolvedValue(undefined);
    (auth.isRepoMaintainer as jest.Mock).mockResolvedValue(true);
    (slack.isSlackMessageMuted as jest.Mock).mockResolvedValue(false);
    (slack.postSlackThreadReply as jest.Mock).mockResolvedValue(undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it("replies in each Slack thread, mentioning an author who can merge", async () => {
    serve(approvedPull(1, 48));

    await run();

    expect(replies()).toEqual([
      [
        expect.anything(),
        "C_TEAM",
        "1700000000.000100",
        "<@U_BOB>, this PR is approved. It is ready to merge.",
      ],
      [
        expect.anything(),
        "C_OTHER",
        "1700000000.000200",
        "<@U_BOB>, this PR is approved. It is ready to merge.",
      ],
    ]);
  });

  it("records the nudge number in the ownership comment before it posts", async () => {
    serve(approvedPull(1, 48));

    await run();

    expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith({
      owner: "org",
      repo: "repo",
      comment_id: 900,
      body: `${COMMENT.body}\n<!-- rr:merge-nudge:2026-11-08T12:00:00Z:0 -->`,
    });
    expect(octokit.rest.issues.updateComment.mock.invocationCallOrder[0]).toBeLessThan(
      (slack.postSlackThreadReply as jest.Mock).mock.invocationCallOrder[0]
    );
  });

  it("mentions the approvers when the author can't merge, and links one without a Slack user", async () => {
    (auth.isRepoMaintainer as jest.Mock).mockResolvedValue(false);
    serve(
      approvedPull(1, 48, {
        latestOpinionatedReviews: {
          nodes: [
            { state: "APPROVED", submittedAt: approvedHoursAgo(48), author: { login: "alice" } },
            { state: "APPROVED", submittedAt: approvedHoursAgo(50), author: { login: "carol" } },
          ],
        },
      })
    );

    await run();

    expect(replies()[0][3]).toBe(
      "<@U_ALICE> and <https://github.com/carol|carol>, you approved this PR, and its author can't merge it. It is ready to merge."
    );
  });

  it.each([
    ["the approval is younger than stale_hours", { hours: 12 }],
    ["reminders are off", { config: orgConfig({ enabled: false }) }],
    ["there is no Slack token", { overrides: { inputs: { ...inputs, slackToken: "" } } }],
    ["the PR has no Slack thread", { pull: { body: "" } }],
    ["GitHub has not computed the merge state", { pull: { mergeStateStatus: "UNKNOWN" } }],
  ] as [string, { hours?: number; config?: object; overrides?: object; pull?: object }][])(
    "sends nothing when %s",
    async (_case, { hours = 48, config, overrides, pull }) => {
      serve(approvedPull(1, hours, pull));

      await run(config, overrides);

      expect(replies()).toEqual([]);
      expect(octokit.rest.issues.updateComment).not.toHaveBeenCalled();
    }
  );

  it("sends nothing when the PR has no ownership comment to record the nudge in", async () => {
    serve(approvedPull(1, 48));
    octokit.paginate.mockResolvedValue([]);

    await run();

    expect(replies()).toEqual([]);
  });

  describe("with a reminder interval of 6 hours", () => {
    it("sends the second nudge 6 hours after the first falls due", async () => {
      serve(approvedPull(1, 30.5));
      withRecordedNudge("2026-11-09T05:30:00Z", 0);

      await run(withInterval);

      expect(replies()).toHaveLength(2);
      expect(markers()).toEqual(["<!-- rr:merge-nudge:2026-11-09T05:30:00Z:1 -->"]);
    });

    it("sends nothing while the recorded number is current", async () => {
      serve(approvedPull(1, 30.5));
      withRecordedNudge("2026-11-09T05:30:00Z", 1);

      await run(withInterval);

      expect(replies()).toEqual([]);
    });

    it("stops after the third interval once nudges went out", async () => {
      serve(approvedPull(1, 42.5));
      withRecordedNudge("2026-11-08T17:30:00Z", 2);

      await run(withInterval);

      expect(replies()).toEqual([]);
    });

    it("sends the next nudge when missed runs left fewer than three sent", async () => {
      serve(approvedPull(1, 42.5));
      withRecordedNudge("2026-11-08T17:30:00Z", 0);

      await run(withInterval);

      expect(replies()).toHaveLength(2);
      expect(markers()).toEqual(["<!-- rr:merge-nudge:2026-11-08T17:30:00Z:3 -->"]);
    });

    it("sends one nudge for an approval long past the third interval that has none yet", async () => {
      serve(approvedPull(1, 100));

      await run(withInterval);

      expect(replies()).toHaveLength(2);
      expect(markers()).toEqual(["<!-- rr:merge-nudge:2026-11-06T08:00:00Z:12 -->"]);
    });

    it("sends no second nudge for that approval", async () => {
      serve(approvedPull(1, 106));
      withRecordedNudge("2026-11-06T02:00:00Z", 12);

      await run(withInterval);

      expect(replies()).toEqual([]);
    });

    it("starts over when the PR was approved again after the recorded nudge", async () => {
      serve(approvedPull(1, 25));
      withRecordedNudge("2026-11-01T10:00:00Z", 2);

      await run(withInterval);

      expect(replies()).toHaveLength(2);
      expect(markers()).toEqual(["<!-- rr:merge-nudge:2026-11-09T11:00:00Z:0 -->"]);
    });
  });

  it("sends one nudge per approval when no interval is set", async () => {
    serve(approvedPull(1, 48));
    withRecordedNudge("2026-11-08T12:00:00Z", 0);

    await run();

    expect(replies()).toEqual([]);
  });

  it("skips a muted thread and replies in the other", async () => {
    serve(approvedPull(1, 48));
    (slack.isSlackMessageMuted as jest.Mock).mockResolvedValueOnce(true);

    await run();

    expect(replies().map((call) => call[1])).toEqual(["C_OTHER"]);
  });

  it("keeps posting after a reply fails", async () => {
    serve(approvedPull(1, 48), approvedPull(2, 48));
    (slack.postSlackThreadReply as jest.Mock).mockRejectedValueOnce(new Error("slack down"));

    await run();

    expect(replies()).toHaveLength(4);
  });

  it("sends nothing when the nudge number can't be recorded", async () => {
    serve(approvedPull(1, 48));
    octokit.rest.issues.updateComment.mockRejectedValue(new Error("403"));

    await run();

    expect(replies()).toEqual([]);
  });

  it("sends nothing and doesn't throw when the PRs can't be read", async () => {
    octokit.graphql.mockRejectedValue(new Error("502"));

    await expect(run()).resolves.toBeUndefined();

    expect(replies()).toEqual([]);
  });
});
