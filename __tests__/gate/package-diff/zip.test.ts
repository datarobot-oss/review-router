import { listZipEntries, readZipEntry, ZipError } from "../../../src/gate/package-diff/zip";
import { buildWheel } from "../../fixtures/wheel";

describe("listZipEntries", () => {
  it("lists every entry in archive order", () => {
    const archive = buildWheel([
      { path: "a.go", content: "package a\n" },
      { path: "b/c.go", content: "package c\n\nvar x = 1\n" },
    ]);

    const entries = listZipEntries(archive, 10);

    expect(entries.map((entry) => [entry.path, entry.size])).toEqual([
      ["a.go", 10],
      ["b/c.go", 21],
    ]);
  });

  it("refuses an archive over the entry limit", () => {
    const archive = buildWheel([
      { path: "a.go", content: "" },
      { path: "b.go", content: "" },
      { path: "c.go", content: "" },
    ]);

    expect(() => listZipEntries(archive, 2)).toThrow(ZipError);
    expect(() => listZipEntries(archive, 2)).toThrow("The archive has more than 2 entries.");
  });
});

describe("readZipEntry", () => {
  it("reads a deflated and a stored entry byte for byte", () => {
    const archive = buildWheel([
      { path: "deflated.go", content: "package deflated\n" },
      { path: "stored.go", content: "package stored\n", stored: true },
    ]);

    const [deflated, stored] = listZipEntries(archive, 10);

    expect(readZipEntry(archive, deflated).toString("utf8")).toBe("package deflated\n");
    expect(readZipEntry(archive, stored).toString("utf8")).toBe("package stored\n");
  });
});
