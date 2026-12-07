import {
  buildGateReason,
  buildOwnershipComment,
  upsertComment,
  embedSlackRefs,
  extractSlackRefs,
  embedSlackRefsInDescription,
  extractSlackRefsFromDescription,
  extractDmCursor,
  embedDmCursor,
  removeDmCursor,
  extractReminderMarker,
  extractNudgeMarker,
  isRouterComment,
  embedReminderMarker,
  embedNudgeMarker,
  postExternalComment,
  COMMENT_MARKER,
  EXTERNAL_COMMENT_MARKER,
} from "../src/comment";
import { JIRA_COMMENT_MARKER, WELCOME_MARKER } from "../src/welcome";

jest.mock("@actions/core");

/** Returns an octokit whose paginate yields firstPage from listComments, then the rest. */
function commentsOctokit(firstPage: object[], rest: object[] = []) {
  const listComments = jest.fn(async () => ({ data: firstPage }));
  return {
    rest: { issues: { listComments, createComment: jest.fn(), updateComment: jest.fn() } },
    paginate: jest.fn(async () => [...firstPage, ...rest]),
  };
}

const chatter = Array.from({ length: 30 }, (_, i) => ({ id: i, body: "chatter" }));

describe("buildOwnershipComment", () => {
  it("builds a comment with team ownership list", () => {
    const teamFiles = new Map<string, string[]>();
    teamFiles.set("customer-engineering", ["src/app.py", "src/utils.py"]);
    teamFiles.set("platform-team", ["infra/main.tf"]);
    const comment = buildOwnershipComment(
      { teamFiles, unownedFiles: [], defaultedFiles: new Map() },
      true
    );
    expect(comment).toContain(COMMENT_MARKER);
    expect(comment).toContain("## Code Ownership");
    expect(comment).toContain("**Customer Engineering**");
    expect(comment).toContain("- `src/app.py`");
    expect(comment).toContain("- `src/utils.py`");
    expect(comment).toContain("**Platform Team**");
    expect(comment).toContain("- `infra/main.tf`");
    expect(comment).not.toContain("Unowned files");
  });

  it("collapses a team's files past 10, keeping the team and count visible", () => {
    const teamFiles = new Map<string, string[]>();
    const many = Array.from({ length: 11 }, (_, i) => `src/f${i}.py`);
    teamFiles.set("platform-team", many);
    teamFiles.set("customer-engineering", ["src/app.py"]);
    const comment = buildOwnershipComment(
      { teamFiles, unownedFiles: [], defaultedFiles: new Map() },
      true
    );
    expect(comment).toContain(
      "<details><summary><b>Platform Team</b> · 11 files</summary>\n\n- `src/f0.py`"
    );
    expect(comment).toContain("- `src/f10.py`\n\n</details>");
    expect(comment).toContain("**Customer Engineering**\n- `src/app.py`");
  });

  it("keeps a team with exactly 10 files expanded", () => {
    const teamFiles = new Map<string, string[]>();
    teamFiles.set(
      "platform-team",
      Array.from({ length: 10 }, (_, i) => `src/f${i}.py`)
    );
    const comment = buildOwnershipComment(
      { teamFiles, unownedFiles: [], defaultedFiles: new Map() },
      true
    );
    expect(comment).not.toContain("<details>");
    expect(comment).toContain("**Platform Team**");
  });

  it("includes unowned files section when present", () => {
    const teamFiles = new Map<string, string[]>();
    teamFiles.set("customer-engineering", ["src/app.py"]);
    const comment = buildOwnershipComment(
      {
        teamFiles,
        unownedFiles: ["docs/README.md", "scripts/setup.sh"],
        defaultedFiles: new Map(),
      },
      true
    );
    expect(comment).toContain("Unowned files");
    expect(comment).toContain("docs/README.md");
    expect(comment).toContain("scripts/setup.sh");
  });

  it("handles empty ownership map", () => {
    const comment = buildOwnershipComment(
      { teamFiles: new Map(), unownedFiles: ["file.txt"], defaultedFiles: new Map() },
      true
    );
    expect(comment).toContain(COMMENT_MARKER);
    expect(comment).toContain("file.txt");
  });

  it("includes auto-removal note when hasOrgAccess is true", () => {
    const comment = buildOwnershipComment(
      { teamFiles: new Map(), unownedFiles: [], defaultedFiles: new Map() },
      true
    );
    expect(comment).toContain("Labels will be removed automatically upon approval");
  });

  it("annotates defaulted files with original owners", () => {
    const teamFiles = new Map<string, string[]>();
    teamFiles.set("customer-engineering", ["src/app.py", "docs/readme.md"]);
    const defaultedFiles = new Map<string, string[]>();
    defaultedFiles.set("docs/readme.md", ["@johndoe"]);
    const comment = buildOwnershipComment({ teamFiles, unownedFiles: [], defaultedFiles }, true);
    expect(comment).toContain("- `src/app.py`");
    expect(comment).toContain("- `docs/readme.md` _(default — owned by @johndoe)_");
  });

  it("omits auto-removal note when hasOrgAccess is false", () => {
    const comment = buildOwnershipComment(
      { teamFiles: new Map(), unownedFiles: [], defaultedFiles: new Map() },
      false
    );
    expect(comment).not.toContain("Labels will be removed automatically");
    expect(comment).toContain("Review requested from the teams above.");
  });
});

describe("buildGateReason", () => {
  const FOOTER =
    "For the known advisories and the package diff, see the details of the `Bouncer` check.";

  it("asks for a review when the gate waits for a person", () => {
    const reason = buildGateReason({
      conclusion: "action_required",
      reason: "needs-approval",
      title: "Waiting for an approval",
      summary: "`uuid`: the compatibility score 69% is below 70%.\n\nTo merge it, approve it.",
    });

    expect(reason).toBe(
      "**This Dependabot update needs your review**\n\n" +
        "`uuid`: the compatibility score 69% is below 70%.\n\nTo merge it, approve it.\n\n" +
        FOOTER
    );
  });

  it("says that an update waits for its new versions to age", () => {
    const reason = buildGateReason({
      conclusion: "action_required",
      reason: "cooling-down",
      title: "Waiting for new versions to age",
      summary: "`boto3`: 1.44.19 was published at 2026-12-05 07:00 UTC, under the 3-day minimum.",
    });

    expect(reason).toBe(
      "**This Dependabot update waits for its new versions to age**\n\n" +
        "`boto3`: 1.44.19 was published at 2026-12-05 07:00 UTC, under the 3-day minimum.\n\n" +
        FOOTER
    );
  });

  it("says that the gate passed the update", () => {
    const reason = buildGateReason({
      conclusion: "success",
      reason: "dependabot",
      title: "Dependabot update",
      summary: "Dependabot updates inside the policy: `boto3` (patch).",
    });

    expect(reason).toBe(
      "**The gate passed this Dependabot update**\n\n" +
        "Dependabot updates inside the policy: `boto3` (patch).\n\n" +
        FOOTER
    );
  });
});

describe("paginated comment lookups", () => {
  it("updates the ownership comment when it's past the first page", async () => {
    const octokit = commentsOctokit(chatter, [{ id: 42, body: `${COMMENT_MARKER}\nold` }]);
    await upsertComment(octokit as any, "owner", "repo", 1, "new");
    expect(octokit.paginate).toHaveBeenCalledWith(octokit.rest.issues.listComments, {
      owner: "owner",
      repo: "repo",
      issue_number: 1,
      per_page: 100,
    });
    expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 42 })
    );
    expect(octokit.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it("skips the external contributor comment when it's past the first page", async () => {
    const octokit = commentsOctokit(chatter, [{ id: 7, body: `${EXTERNAL_COMMENT_MARKER}\nhi` }]);
    await postExternalComment(octokit as any, "owner", "repo", 1, "hi");
    expect(octokit.rest.issues.createComment).not.toHaveBeenCalled();
  });
});

describe("upsertComment", () => {
  const mockOctokit = {
    rest: {
      issues: { listComments: jest.fn(), createComment: jest.fn(), updateComment: jest.fn() },
    },
    // One page: the listComments mock's data.
    paginate: jest.fn(
      async (method: (p: object) => Promise<{ data: unknown[] }>, params: object) =>
        (await method(params)).data
    ),
  };
  beforeEach(() => jest.clearAllMocks());

  it("creates a new comment when none exists", async () => {
    mockOctokit.rest.issues.listComments.mockResolvedValue({ data: [] });
    mockOctokit.rest.issues.createComment.mockResolvedValue({});
    await upsertComment(mockOctokit as any, "owner", "repo", 1, "body");
    expect(mockOctokit.rest.issues.createComment).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      issue_number: 1,
      body: "body",
    });
  });

  it("updates existing comment when marker is found", async () => {
    mockOctokit.rest.issues.listComments.mockResolvedValue({
      data: [{ id: 42, body: `${COMMENT_MARKER}\nold content` }],
    });
    mockOctokit.rest.issues.updateComment.mockResolvedValue({});
    await upsertComment(mockOctokit as any, "owner", "repo", 1, `${COMMENT_MARKER}\nnew`);
    expect(mockOctokit.rest.issues.updateComment).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      comment_id: 42,
      body: `${COMMENT_MARKER}\nnew`,
    });
    expect(mockOctokit.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it("uses pre-fetched comment when provided", async () => {
    mockOctokit.rest.issues.updateComment.mockResolvedValue({});
    await upsertComment(mockOctokit as any, "owner", "repo", 1, "new body", {
      id: 99,
      body: "old body",
    });
    expect(mockOctokit.rest.issues.updateComment).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      comment_id: 99,
      body: "new body",
    });
    expect(mockOctokit.rest.issues.listComments).not.toHaveBeenCalled();
  });

  it("creates comment when pre-fetched is explicitly null", async () => {
    mockOctokit.rest.issues.createComment.mockResolvedValue({});
    await upsertComment(mockOctokit as any, "owner", "repo", 1, "body", null);
    expect(mockOctokit.rest.issues.createComment).toHaveBeenCalled();
    expect(mockOctokit.rest.issues.listComments).not.toHaveBeenCalled();
  });
});

describe("embedSlackRefs", () => {
  it("appends slack ref tags to body", () => {
    const body = "## Code Ownership\ncontent";
    const result = embedSlackRefs(body, [{ channel: "C123", ts: "1234.5678" }]);
    expect(result).toContain("<!-- rr:slack:C123:1234.5678 -->");
    expect(result).toContain("## Code Ownership");
  });

  it("appends multiple refs", () => {
    const result = embedSlackRefs("body", [
      { channel: "C123", ts: "1234.5678" },
      { channel: "C456", ts: "9012.3456" },
    ]);
    expect(result).toContain("<!-- rr:slack:C123:1234.5678 -->");
    expect(result).toContain("<!-- rr:slack:C456:9012.3456 -->");
  });

  it("returns body unchanged when no refs", () => {
    expect(embedSlackRefs("body", [])).toBe("body");
  });
});

describe("extractSlackRefs", () => {
  it("extracts slack refs from comment body", () => {
    const body = "content\n<!-- rr:slack:C123:1234.5678 -->\n<!-- rr:slack:C456:9012.3456 -->";
    const refs = extractSlackRefs(body);
    expect(refs).toEqual([
      { channel: "C123", ts: "1234.5678" },
      { channel: "C456", ts: "9012.3456" },
    ]);
  });

  it("returns empty array when no refs", () => {
    expect(extractSlackRefs("no refs here")).toEqual([]);
  });
});

describe("DM cursor marker", () => {
  const iso = "2026-10-23T10:00:00.000Z";
  const marker = `<!-- rr:dm-cursor:${iso} -->`;

  it("extractDmCursor returns the ISO timestamp", () => {
    expect(extractDmCursor(`body\n${marker}`)).toBe(iso);
  });

  it("extractDmCursor returns null when the marker is absent", () => {
    expect(extractDmCursor("body")).toBeNull();
  });

  it("extractDmCursor returns null for a malformed timestamp", () => {
    expect(extractDmCursor("body\n<!-- rr:dm-cursor:yesterday -->")).toBeNull();
  });

  it("embedDmCursor appends the marker", () => {
    expect(embedDmCursor("body", iso)).toBe(`body\n${marker}`);
  });

  it("embedDmCursor replaces an existing marker instead of adding a second", () => {
    const old = "<!-- rr:dm-cursor:2026-10-22T09:00:00.000Z -->";
    const result = embedDmCursor(`body\n${old}`, iso);
    expect(result).toContain(marker);
    expect(result).not.toContain(old);
    expect(result.match(/rr:dm-cursor/g)).toHaveLength(1);
  });

  it("removeDmCursor drops the marker and the line break before it", () => {
    expect(removeDmCursor(`body\n${marker}`)).toBe("body");
  });

  it("removeDmCursor leaves the Slack refs block and the Cursor summary in place", () => {
    const body = embedSlackRefsInDescription("text", [{ channel: "C1", ts: "1.2" }]);
    const withCursor = embedDmCursor(`${body}\n<!-- CURSOR_SUMMARY -->\nsummary`, iso);
    const result = removeDmCursor(withCursor);
    expect(extractDmCursor(result)).toBeNull();
    expect(extractSlackRefsFromDescription(result)).toEqual([{ channel: "C1", ts: "1.2" }]);
    expect(result).toContain("<!-- CURSOR_SUMMARY -->\nsummary");
  });

  it("removeDmCursor returns a body without a marker unchanged", () => {
    expect(removeDmCursor("body\nmore")).toBe("body\nmore");
  });

  it("embedDmCursor inserts before the Cursor summary block", () => {
    const result = embedDmCursor("text\n<!-- CURSOR_SUMMARY -->\nsummary", iso);
    expect(result.indexOf(marker)).toBeLessThan(result.indexOf("<!-- CURSOR_SUMMARY -->"));
    expect(result).toContain("summary");
  });

  it("embedDmCursor keeps the Slack refs block intact", () => {
    const body = embedSlackRefsInDescription("body", [{ channel: "C1", ts: "1.2" }]);
    const result = embedDmCursor(body, iso);
    expect(extractSlackRefsFromDescription(result)).toEqual([{ channel: "C1", ts: "1.2" }]);
    expect(extractDmCursor(result)).toBe(iso);
  });
});

describe("isRouterComment", () => {
  it.each([
    ["the ownership comment", COMMENT_MARKER],
    ["the welcome comment", WELCOME_MARKER],
    ["a legacy Jira comment", JIRA_COMMENT_MARKER],
    ["a legacy external comment", EXTERNAL_COMMENT_MARKER],
  ])("is true for %s", (_name, marker) => {
    expect(isRouterComment(`${marker}\nbody`)).toBe(true);
  });

  it.each([
    ["a person's comment", "looks good to me"],
    ["an empty body", ""],
    ["no body", null],
    ["a missing body", undefined],
  ])("is false for %s", (_name, body) => {
    expect(isRouterComment(body)).toBe(false);
  });
});

describe("reminder marker", () => {
  const readyAt = "2026-11-05T10:00:00.000Z";

  it("reads back the ready time and number it embeds", () => {
    const body = embedReminderMarker("## Code Ownership", readyAt, 3);
    expect(extractReminderMarker(body)).toEqual({ readyAt, number: 3 });
  });

  it("replaces the stored marker instead of adding a second one", () => {
    const first = embedReminderMarker("body", readyAt, 1);
    const second = embedReminderMarker(first, readyAt, 2);
    expect(second.match(/rr:reminder/g)).toHaveLength(1);
    expect(extractReminderMarker(second)).toEqual({ readyAt, number: 2 });
  });

  it("keeps the Slack refs next to the marker", () => {
    const body = embedReminderMarker(
      embedSlackRefs("body", [{ channel: "C1", ts: "1.2" }]),
      readyAt,
      0
    );
    expect(extractSlackRefs(body)).toEqual([{ channel: "C1", ts: "1.2" }]);
  });

  it.each([
    ["a body with no marker", "## Code Ownership"],
    ["an empty body", ""],
    ["a marker with no number", "<!-- rr:reminder:2026-11-05T10:00:00.000Z -->"],
    ["a marker with a bad time", "<!-- rr:reminder:yesterday:2 -->"],
  ])("returns null for %s", (_name, body) => {
    expect(extractReminderMarker(body)).toBeNull();
  });
});

describe("merge nudge marker", () => {
  const approvedAt = "2026-11-05T10:00:00Z";

  it("reads back the approval time and number it embeds", () => {
    const body = embedNudgeMarker("## Code Ownership", approvedAt, 2);
    expect(extractNudgeMarker(body)).toEqual({ approvedAt, number: 2 });
  });

  it("replaces the stored marker instead of adding a second one", () => {
    const first = embedNudgeMarker("body", approvedAt, 0);
    const second = embedNudgeMarker(first, approvedAt, 1);
    expect(second.match(/rr:merge-nudge/g)).toHaveLength(1);
    expect(extractNudgeMarker(second)).toEqual({ approvedAt, number: 1 });
  });

  it("leaves the reminder marker alone", () => {
    const readyAt = "2026-11-04T10:00:00.000Z";
    const body = embedNudgeMarker(embedReminderMarker("body", readyAt, 2), approvedAt, 1);
    expect(extractReminderMarker(body)).toEqual({ readyAt, number: 2 });
    expect(extractNudgeMarker(body)).toEqual({ approvedAt, number: 1 });
  });

  it.each([
    ["a body with no marker", "## Code Ownership"],
    ["an empty body", ""],
    ["a marker with no number", "<!-- rr:merge-nudge:2026-11-05T10:00:00Z -->"],
    ["a marker with a bad time", "<!-- rr:merge-nudge:yesterday:2 -->"],
    ["only a reminder marker", "<!-- rr:reminder:2026-11-05T10:00:00.000Z:2 -->"],
  ])("returns null for %s", (_name, body) => {
    expect(extractNudgeMarker(body)).toBeNull();
  });
});

describe("embedSlackRefsInDescription", () => {
  it("appends refs block to empty description", () => {
    const result = embedSlackRefsInDescription("", [{ channel: "C123", ts: "1.2" }]);
    expect(result).toBe(
      "\n<!-- rr:slack:start -->\n<!-- rr:slack:C123:1.2 -->\n<!-- rr:slack:end -->"
    );
  });

  it("appends refs block to description without Cursor summary", () => {
    const result = embedSlackRefsInDescription("Some PR description", [
      { channel: "C123", ts: "1.2" },
    ]);
    expect(result).toBe(
      "Some PR description\n<!-- rr:slack:start -->\n<!-- rr:slack:C123:1.2 -->\n<!-- rr:slack:end -->"
    );
  });

  it("inserts refs before CURSOR_SUMMARY marker", () => {
    const desc = "My PR\n<!-- CURSOR_SUMMARY -->\nAuto-generated summary";
    const result = embedSlackRefsInDescription(desc, [{ channel: "C123", ts: "1.2" }]);
    expect(result).toBe(
      "My PR\n<!-- rr:slack:start -->\n<!-- rr:slack:C123:1.2 -->\n<!-- rr:slack:end -->\n<!-- CURSOR_SUMMARY -->\nAuto-generated summary"
    );
  });

  it("replaces existing refs block", () => {
    const desc =
      "My PR\n<!-- rr:slack:start -->\n<!-- rr:slack:OLD:0.0 -->\n<!-- rr:slack:end -->\nMore text";
    const result = embedSlackRefsInDescription(desc, [{ channel: "C999", ts: "9.9" }]);
    expect(result).toBe(
      "My PR\n<!-- rr:slack:start -->\n<!-- rr:slack:C999:9.9 -->\n<!-- rr:slack:end -->\nMore text"
    );
  });

  it("handles multiple refs", () => {
    const result = embedSlackRefsInDescription("desc", [
      { channel: "C1", ts: "1.0" },
      { channel: "C2", ts: "2.0" },
    ]);
    expect(result).toContain("<!-- rr:slack:C1:1.0 -->");
    expect(result).toContain("<!-- rr:slack:C2:2.0 -->");
  });

  it("returns description unchanged when no refs", () => {
    expect(embedSlackRefsInDescription("desc", [])).toBe("desc");
  });
});

describe("extractSlackRefsFromDescription", () => {
  it("extracts refs from description with block markers", () => {
    const desc =
      "My PR\n<!-- rr:slack:start -->\n<!-- rr:slack:C123:1.2 -->\n<!-- rr:slack:C456:3.4 -->\n<!-- rr:slack:end -->";
    expect(extractSlackRefsFromDescription(desc)).toEqual([
      { channel: "C123", ts: "1.2" },
      { channel: "C456", ts: "3.4" },
    ]);
  });

  it("returns empty when no refs block", () => {
    expect(extractSlackRefsFromDescription("Just a description")).toEqual([]);
  });

  it("returns empty for null/undefined body", () => {
    expect(extractSlackRefsFromDescription(null as any)).toEqual([]);
    expect(extractSlackRefsFromDescription(undefined as any)).toEqual([]);
  });
});
