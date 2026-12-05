import {
  byteSize,
  code,
  heading,
  hostsLine,
  moreNotChecked,
  nativeLine,
  notChecked,
  nothingToReport,
  plain,
  resetPackageDiffClock,
  startClock,
  startTimer,
  tooLargeToRead,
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

describe("heading", () => {
  const isSemver = (version: string) => /^v\d+\.\d+\.\d+$/.test(version);

  it("gives the name as a code span and both versions for an upgrade", () => {
    expect(heading("a.io/x", "v1.0.0", "v1.1.0", isSemver)).toBe("### `a.io/x` v1.0.0 → v1.1.0");
  });

  it("gives the version and the word new when there is no previous version", () => {
    expect(heading("a.io/x", undefined, "v1.1.0", isSemver)).toBe("### `a.io/x` v1.1.0, new");
  });

  it("puts a version that isPlain rejects in a code span", () => {
    expect(heading("a.io/x", "v1.0.0 [x](y)", "latest", isSemver)).toBe(
      "### `a.io/x` `v1.0.0 [x](y)` → `latest`"
    );
  });
});

describe("moreNotChecked", () => {
  it("uses the singular for one item", () => {
    expect(moreNotChecked(1, "package", "packages")).toBe("1 more package was not checked.");
  });

  it("uses the plural and thousands separators for several", () => {
    expect(moreNotChecked(1200, "module", "modules")).toBe("1,200 more modules were not checked.");
  });
});

describe("nothingToReport", () => {
  it("names the items without the word more when no section comes first", () => {
    expect(nothingToReport(["a.io/x", "b.io/y"], false, ["module", "modules"], 10)).toBe(
      "2 modules changed with nothing to report: `a.io/x`, `b.io/y`."
    );
  });

  it("says one item in the singular", () => {
    expect(nothingToReport(["a"], false, ["package", "packages"], 10)).toBe(
      "1 package changed with nothing to report: `a`."
    );
  });

  it("says more when a section comes first", () => {
    expect(nothingToReport(["a"], true, ["package", "packages"], 10)).toBe(
      "1 more package changed with nothing to report: `a`."
    );
  });

  it("names at most the limit and counts the rest", () => {
    expect(nothingToReport(["a", "b", "c"], true, ["package", "packages"], 2)).toBe(
      "3 more packages changed with nothing to report: `a`, `b` and 1 more."
    );
  });
});

describe("tooLargeToRead", () => {
  it("says one file in the singular", () => {
    expect(tooLargeToRead(["a.js"], 3)).toBe(
      "- 1 file was too large to read, so its uses were not checked: `a.js`."
    );
  });

  it("says several files in the plural and names at most the limit", () => {
    expect(tooLargeToRead(["a.js", "b.js", "c.js"], 2)).toBe(
      "- 3 files were too large to read, so their uses were not checked: `a.js`, `b.js` and 1 more."
    );
  });
});

describe("hostsLine and nativeLine", () => {
  it("say new for an upgrade", () => {
    expect(hostsLine(["a.dev"], false, 10)).toBe("- New network hosts in the code: `a.dev`.");
    expect(nativeLine(["a.s"], false, 3)).toBe("- New native code: `a.s`.");
  });

  it("leave out new for a new package or module", () => {
    expect(hostsLine(["a.dev"], true, 10)).toBe("- Network hosts in the code: `a.dev`.");
    expect(nativeLine(["a.s"], true, 3)).toBe("- Native code: `a.s`.");
  });

  it("name at most the limit and count the rest", () => {
    expect(hostsLine(["a.dev", "b.dev"], false, 1)).toBe(
      "- New network hosts in the code: `a.dev` and 1 more."
    );
    expect(nativeLine(["a.s", "b.s"], false, 1)).toBe("- New native code: `a.s` and 1 more.");
  });
});
