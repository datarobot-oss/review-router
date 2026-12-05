import {
  byteSize,
  code,
  notChecked,
  plain,
  resetPackageDiffClock,
  startClock,
  startTimer,
} from "../../../src/gate/package-diff/format";

beforeEach(() => resetPackageDiffClock());

describe("startClock", () => {
  it("passes before the time limit and throws after it", () => {
    let time = 0;
    const check = startClock(() => time);

    time = 300_000;
    expect(() => check()).not.toThrow();
    time = 300_001;

    expect(() => check()).toThrow("the time limit for package diffs in this run ran out");
  });

  it("keeps the deadline of the first call for later clocks", () => {
    startClock(() => 0);

    const later = startClock(() => 400_000);

    expect(() => later()).toThrow("the time limit for package diffs in this run ran out");
  });
});

describe("startTimer", () => {
  it("says the time is up only after the time limit", () => {
    let time = 0;
    const timeIsUp = startTimer(() => time);

    time = 300_000;
    expect(timeIsUp()).toBe(false);
    time = 300_001;

    expect(timeIsUp()).toBe(true);
  });

  it("shares the deadline of the first call with startClock", () => {
    startClock(() => 0);

    const timeIsUp = startTimer(() => 400_000);

    expect(timeIsUp()).toBe(true);
  });
});

describe("byteSize", () => {
  it.each([
    [0, "1 KiB"],
    [1_536, "2 KiB"],
    [10_240, "10 KiB"],
    [1_048_576, "1.0 MiB"],
    [52_848_230, "50.4 MiB"],
  ])("writes %d bytes as %s", (bytes, text) => {
    expect(byteSize(bytes)).toBe(text);
  });
});

describe("plain", () => {
  it.each([
    ["a line feed", "a\nb", "a b"],
    ["a null character", "a\u0000b", "a b"],
    ["a delete character", "a\u007fb", "a b"],
    ["a C1 control character", "a\u0085b", "a b"],
    ["a right-to-left override", "a\u202eb", "a b"],
    ["a zero-width space", "a\u200bb", "a b"],
    ["a byte order mark", "a\ufeffb", "a b"],
    ["a line separator", "a\u2028b", "a b"],
    ["a paragraph separator", "a\u2029b", "a b"],
  ])("replaces %s with a space", (_label, text, expected) => {
    expect(plain(text)).toBe(expected);
  });

  it("replaces a backtick with a quote", () => {
    expect(plain("a`b``c")).toBe("a'b''c");
  });

  it.each(["", "plain text", "naïve — 日本語", "😀"])("keeps %j as it is", (text) => {
    expect(plain(text)).toBe(text);
  });

  it("keeps text of exactly 300 code points", () => {
    expect(plain("x".repeat(300))).toBe("x".repeat(300));
  });

  it("cuts text of more than 300 code points to 300 and ends it with an ellipsis", () => {
    expect(plain("x".repeat(301))).toBe(`${"x".repeat(300)}…`);
  });

  it("cuts by code point, never inside a surrogate pair", () => {
    expect(plain("😀".repeat(400))).toBe(`${"😀".repeat(300)}…`);
  });

  it("keeps 300 emoji whole, though they take 600 UTF-16 units", () => {
    expect(plain("😀".repeat(300))).toBe("😀".repeat(300));
  });
});

describe("code", () => {
  it("wraps one-line text in a code span", () => {
    expect(code("a`\nb")).toBe("`a' b`");
  });
});

describe("notChecked", () => {
  it("puts the message of an error in a code span with no full stop after it", () => {
    expect(notChecked(new Error("No such version (HTTP 404)."))).toBe(
      "Not checked: `No such version (HTTP 404).`"
    );
  });

  it("uses the text of a thrown value that is not an error", () => {
    expect(notChecked("timed out")).toBe("Not checked: `timed out`");
  });

  it.each(["", "  "])("gives no reason for an error with the message %j", (message) => {
    expect(notChecked(new Error(message))).toBe("Not checked.");
  });
});
