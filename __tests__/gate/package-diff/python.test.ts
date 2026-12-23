import { capabilityOf, moduleName, scanModule } from "../../../src/gate/package-diff/python";

describe("moduleName", () => {
  it.each([
    ["pkg/mod.py", "pkg.mod"],
    ["pkg/sub/__init__.py", "pkg.sub"],
    ["top.py", "top"],
  ])("names %s as %s", (path, expected) => {
    expect(moduleName(path)).toBe(expected);
  });
});

describe("capabilityOf", () => {
  it.each([
    ["subprocess", "process"],
    ["pty", "process"],
    ["multiprocessing", "process"],
    ["os.system", "process"],
    ["os.execvpe", "process"],
    ["os.posix_spawn", "process"],
    ["os.spawnvp", "process"],
    ["urllib.request", "network"],
    ["urllib3", "network"],
    ["socket", "network"],
    ["http.server", "network"],
    ["httpx", "network"],
    ["aiohttp", "network"],
    ["ftplib", "network"],
    ["smtplib", "network"],
    ["ctypes", "native code"],
    ["cffi", "native code"],
    ["pickle", "deserialization"],
    ["marshal", "deserialization"],
    ["shelve", "deserialization"],
    ["dill", "deserialization"],
    ["eval", "dynamic code"],
    ["compile", "dynamic code"],
    ["__import__", "dynamic code"],
  ])("files %s under %s", (use, capability) => {
    expect(capabilityOf(use)).toBe(capability);
  });

  it.each(["os", "os.path", "urllib.parse", "re.compile", "shutil"])(
    "files %s under no capability",
    (use) => {
      expect(capabilityOf(use)).toBeUndefined();
    }
  );
});

describe("scanModule definitions", () => {
  it("records public functions, classes and their public methods with parameter lists", () => {
    const source = [
      "def load(path, *, strict=True): ...",
      "async def fetch(url): ...",
      "class Client(Base):",
      "    def __init__(self, token): ...",
      "    def get(self, key): ...",
      "    async def close(self): ...",
      "    def _retry(self): ...",
      "def _helper(): ...",
      "class _Hidden: ...",
    ].join("\n");

    const scan = scanModule("pkg/api.py", source);

    expect(Object.fromEntries(scan.definitions)).toEqual({
      "pkg.api.load": "(path,*,strict=True)",
      "pkg.api.fetch": "(url)",
      "pkg.api.Client": "class",
      "pkg.api.Client.__init__": "(self,token)",
      "pkg.api.Client.get": "(self,key)",
      "pkg.api.Client.close": "(self)",
    });
  });

  it("records decorated functions, classes and methods", () => {
    const source = [
      "@cache",
      "def lookup(key): ...",
      "@dataclass",
      "class Point:",
      "    @property",
      "    def norm(self): ...",
    ].join("\n");

    const scan = scanModule("pkg/geo.py", source);

    expect([...scan.definitions.keys()]).toEqual([
      "pkg.geo.lookup",
      "pkg.geo.Point",
      "pkg.geo.Point.norm",
    ]);
  });

  it("ignores nested functions and definitions inside statements", () => {
    const source = [
      "def outer():",
      "    def inner(): ...",
      "if TYPE_CHECKING:",
      "    def typed(): ...",
    ].join("\n");

    const scan = scanModule("pkg/mod.py", source);

    expect([...scan.definitions.keys()]).toEqual(["pkg.mod.outer"]);
  });

  it("records no definitions for a private module", () => {
    const scan = scanModule("pkg/_vendor/lib.py", "def run(cmd): ...\n");

    expect(scan.definitions.size).toBe(0);
  });

  it("gives the same parameter list despite whitespace, comments and a trailing comma", () => {
    const compact = scanModule("pkg/m.py", 'def f(a, b=1, sep=" "): ...\n');
    const spread = scanModule(
      "pkg/m.py",
      'def f(\n    a,  # first\n    b = 1,\n    sep = " ",\n): ...\n'
    );

    expect(spread.definitions.get("pkg.m.f")).toBe(compact.definitions.get("pkg.m.f"));
  });

  it("gives a different parameter list when a default changes", () => {
    const before = scanModule("pkg/m.py", "def f(a, b=1): ...\n");
    const after = scanModule("pkg/m.py", "def f(a, b=2): ...\n");

    expect(after.definitions.get("pkg.m.f")).not.toBe(before.definitions.get("pkg.m.f"));
  });

  it("keeps an f-string default as written", () => {
    const scan = scanModule("pkg/m.py", "def f(x = f\"{'a b'} c\"): ...\n");

    expect(scan.definitions.get("pkg.m.f")).toBe("(x=f\"{'a b'} c\")");
  });

  it("gives a different parameter list when only the spaces inside a string default change", () => {
    const before = scanModule("pkg/m.py", 'def f(sep=""): ...\n');
    const after = scanModule("pkg/m.py", 'def f(sep=" "): ...\n');

    expect(after.definitions.get("pkg.m.f")).not.toBe(before.definitions.get("pkg.m.f"));
  });
});

describe("scanModule uses", () => {
  it.each([
    ["import subprocess", ["subprocess"]],
    ["import os, socket as s", ["socket"]],
    ["import ctypes.util", ["ctypes"]],
    ["from urllib.request import urlopen", ["urllib.request"]],
    ["from urllib import request", ["urllib.request"]],
    ["from os import system, path", ["os.system"]],
    ["from http.client import (HTTPConnection,)", ["http.client"]],
    ["from urllib import parse", []],
    ["from .subprocess import run", []],
    ["from ...subprocess import run", []],
    ["import os", []],
    ["import compile", []],
    ["def f():\n    import pickle", ["pickle"]],
  ])("finds the uses of `%s`", (source, expected) => {
    expect([...scanModule("pkg/m.py", source).uses]).toEqual(expected);
  });

  it.each([
    ["eval(text)", ["eval"]],
    ["exec(code, scope)", ["exec"]],
    ["os.system('ls')", ["os.system"]],
    ["os.popen(cmd).read()", ["os.popen"]],
    ["re.compile(pattern)", []],
    ["platform.system()", []],
    ["self.eval(x)", []],
  ])("finds the uses of the call `%s`", (source, expected) => {
    expect([...scanModule("pkg/m.py", source).uses]).toEqual(expected);
  });

  it("finds a use in a private module", () => {
    expect([...scanModule("pkg/_vendor/run.py", "import subprocess\n").uses]).toEqual([
      "subprocess",
    ]);
  });
});

describe("scanModule parse errors", () => {
  it("marks a file that parses cleanly", () => {
    expect(scanModule("pkg/m.py", "x = 1\n").parsed).toBe(true);
  });

  it.each([
    "def f():\n    yield\n    x = 1\n",
    "def f():\n    x = yield\n",
    "def f():\n    yield  # type: ignore[unreachable]\n",
  ])("marks a file with a bare yield as parsed: %j", (source) => {
    expect(scanModule("pkg/m.py", source).parsed).toBe(true);
  });

  it("marks a file with a syntax error inside an import statement", () => {
    expect(scanModule("pkg/m.py", "from os import\ndef f(): pass\n").parsed).toBe(false);
  });

  it("marks a file with a syntax error and still finds the uses after it", () => {
    const scan = scanModule("pkg/m.py", "def broken(:\n    exec(code)\n");

    expect(scan.parsed).toBe(false);
    expect([...scan.uses]).toEqual(["exec"]);
  });
});
