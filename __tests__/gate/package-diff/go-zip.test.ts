import { openModuleZip } from "../../../src/gate/package-diff/go-zip";
import { ZipError } from "../../../src/gate/package-diff/zip";
import { buildWheel } from "../../fixtures/wheel";

const PREFIX = "example.com/m@v1.0.0/";
const limits = { maxEntries: 100, maxTotalBytes: 1_000 };
const sources = {
  a: { path: `${PREFIX}a.go`, content: "package m\n" },
  mod: { path: `${PREFIX}go.mod`, content: "module example.com/m\n" },
};

describe("openModuleZip", () => {
  it.each([
    ["a.go first", [sources.a, sources.mod]],
    ["go.mod first", [sources.mod, sources.a]],
  ])("computes the h1 hash of a module zip with %s", (_order, entries) => {
    const module = openModuleZip(buildWheel(entries), "example.com/m", "v1.0.0", limits);

    expect(module.h1).toBe("h1:SXy42eQ/QbleX7vtuAPFnaM3tNuQnfeo7rulG/p7iOw=");
  });

  it("sorts the h1 lines by UTF-8 bytes, not by UTF-16 code units", () => {
    const archive = buildWheel([
      { path: `${PREFIX}\u{1F600}.go`, content: "package m\n" },
      { path: `${PREFIX}～.go`, content: "package m\n" },
    ]);

    const module = openModuleZip(archive, "example.com/m", "v1.0.0", limits);

    expect(module.h1).toBe("h1:89KiyVwAiSDXYlTnALdDaEH7N0zLQmShn7UJmfDNnrM=");
  });

  it("hashes a directory entry like any other entry", () => {
    const archive = buildWheel([sources.a, sources.mod, { path: `${PREFIX}sub/`, content: "" }]);

    const module = openModuleZip(archive, "example.com/m", "v1.0.0", limits);

    expect(module.h1).toBe("h1:g38ZS7jlt4Mmofh2IOUw1Rw5JLDZHl6MJAnc9BOnzKs=");
  });

  it("lists files without the module prefix", () => {
    const archive = buildWheel([sources.mod, sources.a]);

    const module = openModuleZip(archive, "example.com/m", "v1.0.0", limits);

    expect([...module.files.keys()]).toEqual(["go.mod", "a.go"]);
    expect(module.text("a.go")).toBe("package m\n");
  });

  it("reports the sha256 and size of each file and the size of the archive", () => {
    const archive = buildWheel([sources.a]);

    const module = openModuleZip(archive, "example.com/m", "v1.0.0", limits);

    expect(module.files.get("a.go")).toEqual({
      sha256: "4aa8b7c674470695884aab61a414c5a11c9e2e283df176cad2013bd4a059a7b5",
      size: 10,
    });
    expect(module.size).toBe(archive.length);
  });

  it("keeps the original case of the module path", () => {
    const archive = buildWheel([
      { path: "github.com/Azure/x@v1.0.0/a.go", content: "package x\n" },
    ]);

    const module = openModuleZip(archive, "github.com/Azure/x", "v1.0.0", limits);

    expect([...module.files.keys()]).toEqual(["a.go"]);
  });

  it("reads a stored file as well as a deflated one", () => {
    const archive = buildWheel([{ ...sources.a, stored: true }]);

    const module = openModuleZip(archive, "example.com/m", "v1.0.0", limits);

    expect(module.text("a.go")).toBe("package m\n");
  });

  it("refuses to read a file that is not in the module", () => {
    const module = openModuleZip(buildWheel([sources.a]), "example.com/m", "v1.0.0", limits);

    expect(() => module.text("missing.go")).toThrow(ZipError);
  });

  it("refuses an entry outside the module prefix", () => {
    const archive = buildWheel([sources.a, { path: "example.com/other@v1.0.0/b.go", content: "" }]);

    expect(() => openModuleZip(archive, "example.com/m", "v1.0.0", limits)).toThrow(ZipError);
  });

  it("refuses an entry of another version of the module", () => {
    const archive = buildWheel([{ path: "example.com/m@v1.0.1/a.go", content: "" }]);

    expect(() => openModuleZip(archive, "example.com/m", "v1.0.0", limits)).toThrow(ZipError);
  });

  it("refuses a .. element", () => {
    const archive = buildWheel([sources.a, { path: `${PREFIX}../escape.go`, content: "" }]);

    expect(() => openModuleZip(archive, "example.com/m", "v1.0.0", limits)).toThrow(ZipError);
  });

  it("refuses a newline in a name", () => {
    const archive = buildWheel([sources.a, { path: `${PREFIX}a\nb.go`, content: "" }]);

    expect(() => openModuleZip(archive, "example.com/m", "v1.0.0", limits)).toThrow(ZipError);
  });

  it("accepts a name that only contains two dots", () => {
    const archive = buildWheel([{ path: `${PREFIX}a..b.go`, content: "package m\n" }]);

    const module = openModuleZip(archive, "example.com/m", "v1.0.0", limits);

    expect([...module.files.keys()]).toEqual(["a..b.go"]);
  });

  it("refuses two entries with the same name", () => {
    const archive = buildWheel([sources.a, sources.mod, sources.a]);

    expect(() => openModuleZip(archive, "example.com/m", "v1.0.0", limits)).toThrow(
      `${PREFIX}a.go appears twice.`
    );
  });

  it("refuses more entries than the limit", () => {
    const archive = buildWheel([sources.a, sources.mod]);

    expect(() =>
      openModuleZip(archive, "example.com/m", "v1.0.0", { ...limits, maxEntries: 1 })
    ).toThrow("The archive has more than 1 entries.");
  });

  it("refuses files over the limit in total", () => {
    const archive = buildWheel([
      { path: `${PREFIX}a.go`, content: "#".repeat(600) },
      { path: `${PREFIX}b.go`, content: "#".repeat(600) },
    ]);

    expect(() => openModuleZip(archive, "example.com/m", "v1.0.0", limits)).toThrow(
      "The files hold more than 1000 bytes in total."
    );
  });

  it("accepts files that total exactly the limit", () => {
    const archive = buildWheel([
      { path: `${PREFIX}a.go`, content: "#".repeat(500) },
      { path: `${PREFIX}b.go`, content: "#".repeat(500) },
    ]);

    const module = openModuleZip(archive, "example.com/m", "v1.0.0", limits);

    expect([...module.files.keys()]).toEqual(["a.go", "b.go"]);
  });

  it("checks the total from the declared sizes before inflating any entry", () => {
    const archive = buildWheel([{ path: `${PREFIX}a.go`, content: "x", declaredSize: 2_000 }]);

    expect(() => openModuleZip(archive, "example.com/m", "v1.0.0", limits)).toThrow(
      "The files hold more than 1000 bytes in total."
    );
  });

  it("refuses an entry that doesn't match its declared size", () => {
    const archive = buildWheel([
      { path: `${PREFIX}a.go`, content: "0".repeat(900), declaredSize: 10 },
    ]);

    expect(() => openModuleZip(archive, "example.com/m", "v1.0.0", limits)).toThrow(
      `${PREFIX}a.go does not match its declared size.`
    );
  });

  it("refuses bytes that are not a zip archive", () => {
    expect(() =>
      openModuleZip(Buffer.from("<html>not found</html>"), "example.com/m", "v1.0.0", limits)
    ).toThrow("The archive is not a zip file.");
  });
});
