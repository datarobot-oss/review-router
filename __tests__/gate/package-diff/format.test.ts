import { resetPackageDiffClock, startClock } from "../../../src/gate/package-diff/format";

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
