import { extractMentions, notifiesAnyone } from "../src/mentions";

describe("notifiesAnyone", () => {
  it("is true for a comment from someone other than the author", () => {
    expect(
      notifiesAnyone({ commenter: "bob", author: "alice", body: "looks off", isBot: false })
    ).toBe(true);
  });

  it("is false for the author's own comment that mentions nobody", () => {
    expect(
      notifiesAnyone({ commenter: "alice", author: "alice", body: "pushed a fix", isBot: false })
    ).toBe(false);
  });

  it("is true for the author's own comment that mentions someone", () => {
    expect(
      notifiesAnyone({ commenter: "alice", author: "alice", body: "@bob fixed", isBot: false })
    ).toBe(true);
  });

  it("is false for a bot, even when it mentions someone", () => {
    expect(
      notifiesAnyone({ commenter: "bugbot", author: "alice", body: "@alice", isBot: true })
    ).toBe(false);
  });

  it("is false for the author's own comment with no body", () => {
    expect(notifiesAnyone({ commenter: "alice", author: "alice", body: null, isBot: false })).toBe(
      false
    );
  });
});

describe("extractMentions", () => {
  it("returns the logins mentioned in the text, in order", () => {
    expect(extractMentions("@alice can you check this? cc @bob-smith")).toEqual([
      "alice",
      "bob-smith",
    ]);
  });

  it("returns each login once, whatever its case", () => {
    expect(extractMentions("@Alice, @alice and @ALICE")).toEqual(["Alice"]);
  });

  it("ignores a mention at the end of a sentence's punctuation", () => {
    expect(extractMentions("Thanks, @alice.")).toEqual(["alice"]);
  });

  it("returns nothing for an empty or missing body", () => {
    expect(extractMentions("")).toEqual([]);
    expect(extractMentions(undefined)).toEqual([]);
    expect(extractMentions(null)).toEqual([]);
  });

  it("ignores an email address", () => {
    expect(extractMentions("write to dev@example.com")).toEqual([]);
  });

  it("ignores a team mention", () => {
    expect(extractMentions("@datarobot/labs please look")).toEqual([]);
  });

  it("ignores mentions in inline code and fenced code blocks", () => {
    const body = "Use `@alice` here\n```\n@bob\n```\nbut ask @carol";

    expect(extractMentions(body)).toEqual(["carol"]);
  });

  it("ignores a mention in the middle of inline code", () => {
    expect(extractMentions("Run `gh pr view @alice --web` first, @bob")).toEqual(["bob"]);
  });

  it("ignores mentions in a fenced block that has an info string", () => {
    expect(extractMentions("```ts\n@alice\n```\n@bob")).toEqual(["bob"]);
  });

  it("keeps a fenced block open past backticks in the middle of a line", () => {
    expect(extractMentions("```\nuse ``` here @alice\n```\n@bob")).toEqual(["bob"]);
  });

  it("keeps a fenced block open past a shorter run of backticks than its opener", () => {
    expect(extractMentions("````\n```\n@alice\n````\n@bob")).toEqual(["bob"]);
  });

  it("treats a fenced block with no closing fence as running to the end of the text", () => {
    expect(extractMentions("@alice\n```\n@bob\n@carol")).toEqual(["alice"]);
  });

  it("scans a body of many unclosed fence openers in linear time", () => {
    const started = Date.now();

    extractMentions("```a\n".repeat(13000));

    expect(Date.now() - started).toBeLessThan(500);
  });

  it("ignores mentions in quoted lines", () => {
    expect(extractMentions("> @alice said so\n@bob agrees")).toEqual(["bob"]);
  });

  it("ignores mentions inside HTML comments", () => {
    expect(extractMentions("<!-- @alice -->\n@bob")).toEqual(["bob"]);
  });

  it("keeps a mention that follows a comment opener the removal left behind", () => {
    expect(extractMentions("<!<!-- hidden -->-- @alice")).toEqual(["alice"]);
  });

  it("ignores an at sign with no login after it", () => {
    expect(extractMentions("look @ this, and @-bad")).toEqual([]);
  });
});
