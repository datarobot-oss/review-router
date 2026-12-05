import { readWheel } from "../../../src/gate/package-diff/wheel";
import { ZipError } from "../../../src/gate/package-diff/zip";
import { buildWheel } from "../../fixtures/wheel";

const limits = { maxEntries: 100, maxFileBytes: 1_000, maxTotalBytes: 5_000 };

describe("readWheel", () => {
  it("reads the text of deflated and stored Python files", () => {
    const archive = buildWheel([
      { path: "pkg/__init__.py", content: "import os\n" },
      { path: "pkg/plain.py", content: "x = 1\n", stored: true },
    ]);

    const wheel = readWheel(archive, limits);

    expect(Object.fromEntries(wheel.sources)).toEqual({
      "pkg/__init__.py": "import os\n",
      "pkg/plain.py": "x = 1\n",
    });
  });

  it("lists every entry but reads only Python files", () => {
    const archive = buildWheel([
      { path: "pkg/mod.py", content: "x = 1\n" },
      { path: "pkg/lib.so", content: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) },
      { path: "pkg-1.0.dist-info/METADATA", content: "Name: pkg\n" },
    ]);

    const wheel = readWheel(archive, limits);

    expect(wheel.paths).toEqual(["pkg/mod.py", "pkg/lib.so", "pkg-1.0.dist-info/METADATA"]);
    expect([...wheel.sources.keys()]).toEqual(["pkg/mod.py"]);
  });

  it("skips a Python file over the size limit and names it", () => {
    const archive = buildWheel([
      { path: "pkg/big.py", content: "#".repeat(1_001) },
      { path: "pkg/small.py", content: "x = 1\n" },
    ]);

    const wheel = readWheel(archive, limits);

    expect(wheel.skipped).toEqual(["pkg/big.py"]);
    expect([...wheel.sources.keys()]).toEqual(["pkg/small.py"]);
  });

  it("rejects bytes that are not a zip archive", () => {
    expect(() => readWheel(Buffer.from("<html>not found</html>"), limits)).toThrow(
      new ZipError("The archive is not a zip file.")
    );
  });

  it("rejects a file that inflates past its declared size", () => {
    const archive = buildWheel([
      { path: "pkg/bomb.py", content: "0".repeat(900), declaredSize: 10 },
    ]);

    expect(() => readWheel(archive, limits)).toThrow(
      "pkg/bomb.py does not match its declared size."
    );
  });

  it("rejects an archive whose Python files exceed the total limit", () => {
    const archive = buildWheel(
      ["a", "b", "c", "d", "e", "f"].map((name) => ({
        path: `pkg/${name}.py`,
        content: "#".repeat(900),
      }))
    );

    expect(() => readWheel(archive, limits)).toThrow(
      "The Python files hold more than 5000 bytes in total."
    );
  });

  it("rejects an archive with more entries than the limit", () => {
    const archive = buildWheel([
      { path: "a.txt", content: "" },
      { path: "b.txt", content: "" },
    ]);

    expect(() => readWheel(archive, { ...limits, maxEntries: 1 })).toThrow(
      "The archive has more than 1 entries."
    );
  });

  it("rejects an encrypted Python file", () => {
    const archive = buildWheel([{ path: "pkg/secret.py", content: "x = 1\n", flags: 0x0801 }]);

    expect(() => readWheel(archive, limits)).toThrow("pkg/secret.py is encrypted.");
  });

  it("rejects a compression method other than stored and deflated", () => {
    const archive = buildWheel([{ path: "pkg/mod.py", content: "x = 1\n", method: 12 }]);

    expect(() => readWheel(archive, limits)).toThrow("pkg/mod.py uses compression method 12.");
  });

  it("rejects a ZIP64 archive", () => {
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0xffff, 10);

    expect(() => readWheel(end, limits)).toThrow("ZIP64 archives are not supported.");
  });

  it("rejects a central directory that points outside the archive", () => {
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(46, 12);
    end.writeUInt32LE(500, 16);

    expect(() => readWheel(end, limits)).toThrow("The archive is truncated or malformed.");
  });
});
