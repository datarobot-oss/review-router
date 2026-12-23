import { diffSnapshots, snapshotWheel } from "../../../src/gate/package-diff/diff";
import { buildWheel, WheelEntry } from "../../fixtures/wheel";

const snapshot = (entries: WheelEntry[]) => snapshotWheel(buildWheel(entries));

describe("snapshotWheel", () => {
  it("records definitions, uses, startup hooks and files that did not parse", () => {
    const wheel = snapshot([
      { path: "pkg/__init__.py", content: "def run(cmd): ...\n" },
      { path: "pkg/_net.py", content: "import socket\n" },
      { path: "pkg/broken.py", content: "x = (:\n" },
      { path: "pkg.pth", content: "import pkg\n" },
      { path: "pkg-1.0.dist-info/METADATA", content: "Name: pkg\n" },
    ]);

    expect(wheel.pythonFiles).toBe(3);
    expect(Object.fromEntries(wheel.definitions)).toEqual({
      "pkg.run": { file: "pkg/__init__.py", signature: "(cmd)" },
    });
    expect(Object.fromEntries([...wheel.uses].map(([use, files]) => [use, [...files]]))).toEqual({
      socket: ["pkg/_net.py"],
    });
    expect([...wheel.startupHooks]).toEqual(["pkg.pth"]);
    expect([...wheel.unparsed]).toEqual(["pkg/broken.py"]);
  });

  it("stops before a later file when the caller throws", () => {
    const archive = buildWheel([
      { path: "pkg/a.py", content: "x = 1\n" },
      { path: "pkg/b.py", content: "y = 2\n" },
    ]);
    const beforeEachFile = jest
      .fn()
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error("out of time");
      });

    expect(() => snapshotWheel(archive, beforeEachFile)).toThrow("out of time");
  });
});

describe("snapshotWheel startup hooks", () => {
  it("counts only .pth files that install at the top of site-packages", () => {
    const wheel = snapshot([
      { path: "top.pth", content: "import pkg\n" },
      { path: "pkg/nested.pth", content: "import pkg\n" },
      { path: "pkg-1.0.data/purelib/data.pth", content: "import pkg\n" },
      { path: "pkg-1.0.data/platlib/data.pth", content: "import pkg\n" },
    ]);

    expect([...wheel.startupHooks]).toEqual([
      "top.pth",
      "pkg-1.0.data/purelib/data.pth",
      "pkg-1.0.data/platlib/data.pth",
    ]);
  });
});

describe("diffSnapshots", () => {
  it("lists removed, changed and added public names", () => {
    const before = snapshot([
      { path: "pkg/api.py", content: "def keep(a): ...\ndef gone(): ...\ndef shift(a): ...\n" },
    ]);
    const after = snapshot([
      { path: "pkg/api.py", content: "def keep(a): ...\ndef shift(a, b): ...\ndef fresh(): ...\n" },
    ]);

    const diff = diffSnapshots(before, after);

    expect(diff.definitions).toEqual([3, 3]);
    expect(diff.removed).toEqual(["pkg.api.gone"]);
    expect(diff.changed).toEqual(["pkg.api.shift"]);
    expect(diff.added).toEqual(["pkg.api.fresh"]);
  });

  it("reports a use the old version never had as new to the package", () => {
    const before = snapshot([{ path: "pkg/a.py", content: "import os\n" }]);
    const after = snapshot([
      { path: "pkg/a.py", content: "import os\n" },
      { path: "pkg/_vendor/run.py", content: "import subprocess\n" },
    ]);

    expect(diffSnapshots(before, after).newUses).toEqual([
      {
        use: "subprocess",
        capability: "process",
        files: ["pkg/_vendor/run.py"],
        newToPackage: true,
      },
    ]);
  });

  it("reports a use that spreads to another file as not new to the package", () => {
    const before = snapshot([{ path: "pkg/a.py", content: "import requests\n" }]);
    const after = snapshot([
      { path: "pkg/a.py", content: "import requests\n" },
      { path: "pkg/b.py", content: "import requests\n" },
    ]);

    expect(diffSnapshots(before, after).newUses).toEqual([
      { use: "requests", capability: "network", files: ["pkg/b.py"], newToPackage: false },
    ]);
  });

  it("does not call a use new to the package when the old version had a file too large to read", () => {
    const before = snapshot([
      { path: "pkg/big.py", content: "#".repeat(2 * 1024 * 1024 + 1) },
      { path: "pkg/m.py", content: "x = 1\n" },
    ]);
    const after = snapshot([{ path: "pkg/m.py", content: "import subprocess\n" }]);

    expect(diffSnapshots(before, after).newUses).toEqual([
      { use: "subprocess", capability: "process", files: ["pkg/m.py"], newToPackage: false },
    ]);
  });

  it("leaves out the uses of a file the old version was too large to read and names it", () => {
    const before = snapshot([{ path: "pkg/big.py", content: "#".repeat(2 * 1024 * 1024 + 1) }]);
    const after = snapshot([{ path: "pkg/big.py", content: "import subprocess\n" }]);

    const diff = diffSnapshots(before, after);

    expect(diff.newUses).toEqual([]);
    expect(diff.notRead).toEqual(["pkg/big.py"]);
  });

  it("reports nothing for uses that stay in the same files", () => {
    const entries = [{ path: "pkg/a.py", content: "import pickle\neval(x)\n" }];

    expect(diffSnapshots(snapshot(entries), snapshot(entries)).newUses).toEqual([]);
  });

  it("reports a startup hook only when the new version adds it", () => {
    const before = snapshot([{ path: "old.pth", content: "" }]);
    const after = snapshot([
      { path: "old.pth", content: "" },
      { path: "new.pth", content: "import evil\n" },
    ]);

    expect(diffSnapshots(before, after).newStartupHooks).toEqual(["new.pth"]);
  });

  it("leaves out definitions of a file that did not parse in either version and names it", () => {
    const before = snapshot([{ path: "pkg/m.py", content: "def a(): ...\ndef b(): ...\n" }]);
    const after = snapshot([{ path: "pkg/m.py", content: "def a(): ...\n(:\n" }]);

    const diff = diffSnapshots(before, after);

    expect(diff.removed).toEqual([]);
    expect(diff.notCompared).toEqual(["pkg/m.py"]);
  });

  it("counts no names of a file that parses fully in the old version and not in the new one", () => {
    const before = snapshot([
      { path: "pkg/api.py", content: "def keep(): ...\ndef gone(): ...\n" },
      { path: "pkg/m.py", content: "def a(): ...\ndef b(): ...\ndef c(): ...\n" },
    ]);
    const after = snapshot([
      { path: "pkg/api.py", content: "def keep(): ...\ndef fresh(): ...\ndef extra(): ...\n" },
      { path: "pkg/m.py", content: "def a(): ...\n(:\n" },
    ]);

    const diff = diffSnapshots(before, after);

    expect(diff.definitions).toEqual([2, 3]);
    expect(diff.removed).toEqual(["pkg.api.gone"]);
    expect(diff.added).toEqual(["pkg.api.extra", "pkg.api.fresh"]);
  });

  it("counts no names of a file that is too large to read in the new version", () => {
    const before = snapshot([
      { path: "pkg/api.py", content: "def keep(): ...\n" },
      { path: "pkg/big.py", content: "def a(): ...\ndef b(): ...\n" },
    ]);
    const after = snapshot([
      { path: "pkg/api.py", content: "def keep(): ...\ndef fresh(): ...\n" },
      { path: "pkg/big.py", content: "#".repeat(2 * 1024 * 1024 + 1) },
    ]);

    expect(diffSnapshots(before, after).definitions).toEqual([1, 2]);
  });

  it("counts no name that moves from a compared file into one that did not parse", () => {
    const before = snapshot([
      { path: "pkg/api.py", content: "def stay(): ...\n" },
      { path: "pkg/a.py", content: "def keep(): ...\ndef moved(): ...\n" },
    ]);
    const after = snapshot([
      { path: "pkg/api.py", content: "def stay(): ...\n" },
      { path: "pkg/a.py", content: "def keep(): ...\n" },
      { path: "pkg/a/__init__.py", content: "def moved(): ...\n(:\n" },
    ]);

    const diff = diffSnapshots(before, after);

    expect(diff.definitions).toEqual([2, 2]);
    expect(diff.removed).toEqual([]);
    expect(diff.added).toEqual([]);
  });

  it("names the files of the new version too large to read and leaves them out", () => {
    const before = snapshot([{ path: "pkg/big.py", content: "def a(): ...\n" }]);
    const after = snapshot([{ path: "pkg/big.py", content: "#".repeat(2 * 1024 * 1024 + 1) }]);

    const diff = diffSnapshots(before, after);

    expect(diff.notRead).toEqual(["pkg/big.py"]);
    expect(diff.removed).toEqual([]);
    expect(diff.notCompared).toEqual(["pkg/big.py"]);
  });

  it("counts every definition of a file deleted from the new version as removed", () => {
    const before = snapshot([
      { path: "pkg/m.py", content: "def a(): ...\n" },
      { path: "pkg/old.py", content: "def b(): ...\n" },
    ]);
    const after = snapshot([{ path: "pkg/m.py", content: "def a(): ...\n" }]);

    expect(diffSnapshots(before, after).removed).toEqual(["pkg.old.b"]);
  });
});
