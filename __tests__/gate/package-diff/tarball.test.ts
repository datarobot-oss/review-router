import { gunzipSync, gzipSync } from "zlib";
import { readTarball, TARBALL_LIMITS, TarballError } from "../../../src/gate/package-diff/tarball";
import { buildTarball } from "../../fixtures/tarball";

const limits = { maxEntries: 100, maxFileBytes: 1_000, maxTotalBytes: 5_000 };

describe("readTarball", () => {
  it("reads the files without the top folder", () => {
    const archive = buildTarball([
      { path: "package/index.js", content: "a;" },
      { path: "package/lib/a.cjs", content: "b;" },
      { path: "package/README.md", content: "# pkg" },
    ]);

    const tarball = readTarball(archive, limits);

    expect(tarball.paths).toEqual(["index.js", "lib/a.cjs", "README.md"]);
    expect([...tarball.sources.keys()]).toEqual(["index.js", "lib/a.cjs"]);
  });

  it("reads the text of .js, .cjs and .mjs files only", () => {
    const archive = buildTarball([
      { path: "package/a.js", content: "one" },
      { path: "package/b.cjs", content: "two" },
      { path: "package/c.mjs", content: "three" },
      { path: "package/d.json", content: "{}" },
      { path: "package/e.ts", content: "four" },
    ]);

    const tarball = readTarball(archive, limits);

    expect(Object.fromEntries(tarball.sources)).toEqual({
      "a.js": "one",
      "b.cjs": "two",
      "c.mjs": "three",
    });
  });

  it("reads script files whose extension is in uppercase", () => {
    const archive = buildTarball([
      { path: "package/payload.JS", content: "one" },
      { path: "package/lib/b.Mjs", content: "two" },
    ]);

    const tarball = readTarball(archive, limits);

    expect(Object.fromEntries(tarball.sources)).toEqual({
      "payload.JS": "one",
      "lib/b.Mjs": "two",
    });
  });

  it("strips a top folder that isn't named package", () => {
    const archive = buildTarball([{ path: "node-foo/index.js", content: "a;" }]);

    expect(readTarball(archive, limits).paths).toEqual(["index.js"]);
  });

  it("reads a long path from a PAX header", () => {
    const path = `${"d".repeat(70)}/${"f".repeat(70)}.js`;
    const archive = buildTarball([{ path: `package/${path}`, content: "a;", pax: true }]);

    const tarball = readTarball(archive, limits);

    expect(tarball.paths).toEqual([path]);
    expect(tarball.sources.get(path)).toBe("a;");
  });

  it("reads a long path from the ustar prefix field", () => {
    const path = `${"d".repeat(70)}/${"f".repeat(70)}.js`;
    const archive = buildTarball([{ path: `package/${path}`, content: "a;" }]);

    expect(readTarball(archive, limits).paths).toEqual([path]);
  });

  it("lists regular files only", () => {
    const archive = buildTarball([
      { path: "package/lib", content: "", type: "5" },
      { path: "package/link.js", content: "", type: "2" },
      { path: "package/index.js", content: "a;" },
    ]);

    expect(readTarball(archive, limits).paths).toEqual(["index.js"]);
  });

  it("reads a file with the type flag of the old tar format", () => {
    const archive = buildTarball([{ path: "package/index.js", content: "a;", type: "\0" }]);

    expect(readTarball(archive, limits).sources.get("index.js")).toBe("a;");
  });

  it("skips a file over the file limit and names it", () => {
    const archive = buildTarball([
      { path: "package/index.js", content: "x".repeat(11) },
      { path: "package/small.js", content: "a;" },
    ]);

    const tarball = readTarball(archive, { ...TARBALL_LIMITS, maxFileBytes: 10 });

    expect(tarball.skipped).toEqual(["index.js"]);
    expect([...tarball.sources.keys()]).toEqual(["small.js"]);
  });

  it("refuses an archive over the entry limit", () => {
    const archive = buildTarball([
      { path: "package/a.txt", content: "" },
      { path: "package/b.txt", content: "" },
      { path: "package/c.txt", content: "" },
    ]);

    expect(() => readTarball(archive, { ...limits, maxEntries: 2 })).toThrow(
      new TarballError("The archive has more than 2 entries.")
    );
  });

  it("refuses an archive over the total size limit", () => {
    const archive = buildTarball([
      { path: "package/a.bin", content: "x".repeat(15) },
      { path: "package/b.bin", content: "x".repeat(15) },
    ]);

    expect(() => readTarball(archive, { ...limits, maxTotalBytes: 20 })).toThrow(
      new TarballError("The files hold more than 20 bytes in total.")
    );
  });

  it("refuses an archive that inflates past the output cap", () => {
    const archive = buildTarball([{ path: "package/a.bin", content: "0".repeat(20_000) }]);

    expect(() => readTarball(archive, { ...limits, maxEntries: 1, maxTotalBytes: 1_000 })).toThrow(
      new TarballError("The archive inflates to more than 5096 bytes.")
    );
  });

  it("refuses data that isn't gzip", () => {
    expect(() => readTarball(Buffer.from("<html>not found</html>"), limits)).toThrow(
      new TarballError("The archive is not gzip data.")
    );
  });

  it("refuses gzip data that isn't a tar archive", () => {
    const archive = gzipSync(Buffer.from("x".repeat(2_048)));

    expect(() => readTarball(archive, limits)).toThrow(
      new TarballError("The archive is not a tar archive.")
    );
  });

  it("refuses an archive that ends inside a file", () => {
    const whole = buildTarball([{ path: "package/index.js", content: "a".repeat(600) }]);
    const cut = gzipSync(gunzipSync(whole).subarray(0, 700));

    expect(() => readTarball(cut, limits)).toThrow(
      new TarballError("The archive is truncated or malformed.")
    );
  });
});
