import {
  goCapability,
  RUNS_COMMANDS,
  scanGoFile,
  scanGoImports,
} from "../../../src/gate/package-diff/golang";

describe("goCapability", () => {
  it.each([
    ["os/exec", "process"],
    ["syscall", "process"],
    ["golang.org/x/sys/unix", "process"],
    ["golang.org/x/sys/windows", "process"],
    ["plugin", "dynamic code"],
    ["unsafe", "unsafe memory"],
    ["C", "native code"],
    ["net", "network"],
    ["net/http", "network"],
    ["net/rpc", "network"],
    ["net/smtp", "network"],
    ["crypto/tls", "network"],
  ])("files %s under %s", (importPath, capability) => {
    expect(goCapability(importPath)).toBe(capability);
  });

  it.each(["fmt", "os", "net/url", "github.com/acme/exec"])(
    "files %s under no capability",
    (importPath) => {
      expect(goCapability(importPath)).toBeUndefined();
    }
  );
});

describe("RUNS_COMMANDS", () => {
  it("holds the imports that let a package run commands", () => {
    expect([...RUNS_COMMANDS]).toEqual([
      "os/exec",
      "syscall",
      "golang.org/x/sys/unix",
      "golang.org/x/sys/windows",
      "plugin",
    ]);
  });
});

describe("scanGoFile imports", () => {
  it.each([
    ['package p\nimport "os/exec"\n', ["os/exec"]],
    [
      'package p\nimport (\n\t"net"\n\tx "net/http"\n\t_ "unsafe"\n)\n',
      ["net", "net/http", "unsafe"],
    ],
    ['package p\nimport ( "net"; x "net/http"; _ "unsafe" )\n', ["net", "net/http", "unsafe"]],
    ["package p\nimport `plugin`\n", ["plugin"]],
    ['package p\nimport "C"\n', ["C"]],
    ['package p\nimport . "os/exec"\n', ["os/exec"]],
    ['package p\nimport "net"\nimport "net"\nimport "syscall"\n', ["net", "syscall"]],
  ])("finds the imports in %j", (source, expected) => {
    expect([...scanGoFile(source).imports]).toEqual(expected);
  });

  it.each([
    'package p\nfunc f() { _ = "os/exec" }\n',
    'package p\n// import "os/exec"\n',
    'package p\n/*\nimport "os/exec"\n*/\n',
    'package p\nvar s = "import \\"os/exec\\""\n',
    "package p\n",
  ])("finds no import in %j", (source) => {
    expect([...scanGoFile(source).imports]).toEqual([]);
  });
});

describe("scanGoFile init", () => {
  it.each([
    "package p\nfunc init() {}\n",
    "package p\nfunc init() {\n\tprintln(1)\n}\nfunc other() {}\n",
    "package p\nfunc f() {}\nfunc init() {}\n",
  ])("finds the top-level init in %j", (source) => {
    expect(scanGoFile(source).init).toBe(true);
  });

  it.each([
    "package p\nfunc (t T) init() {}\n",
    "package p\nfunc (t *T) init() {}\n",
    "package p\nfunc initialize() {}\n",
    "package p\nfunc Init() {}\n",
    "package p\nfunc f() {}\n",
    "package p\nvar s = `\nfunc init() {}\n`\n",
    "package p\n// func init() {}\n",
  ])("finds no init in %j", (source) => {
    expect(scanGoFile(source).init).toBe(false);
  });

  it("finds an init after a parse error", () => {
    expect(scanGoFile("package p\nvar x = true\nfunc init() {}\n").init).toBe(true);
  });

  it.each([
    "package p\nfunc broken( {\nfunc init() {}\n",
    "package p\nvar x = map[string]int{\nfunc init() {}\n",
  ])("finds an init that the parser nests inside a broken declaration in %j", (source) => {
    expect(scanGoFile(source).init).toBe(true);
  });

  it("finds no method named init after a parse error", () => {
    expect(scanGoFile("package p\nvar x = true\nfunc (t T) init() {}\n").init).toBe(false);
  });
});

describe("scanGoFile linkname", () => {
  it.each([
    "package p\n//go:linkname f runtime.f\nfunc f()\n",
    "package p\nfunc f()\n//go:linkname f runtime.f\n",
    "package p\n//go:linkname f\n",
  ])("finds a go:linkname comment in %j", (source) => {
    expect(scanGoFile(source).linkname).toBe(true);
  });

  it.each([
    "package p\n// go:linkname f runtime.f\n",
    "package p\n//go:noinline\nfunc f() {}\n",
    "package p\n//go:linknamed f runtime.f\n",
    "package p\n/*\n//go:linkname f runtime.f\n*/\n",
    'package p\nvar s = "//go:linkname f runtime.f"\n',
  ])("finds no go:linkname comment in %j", (source) => {
    expect(scanGoFile(source).linkname).toBe(false);
  });
});

describe("scanGoFile hosts", () => {
  it.each([
    ['package p\nvar u = "https://api.evil.io/x"\n', ["api.evil.io"]],
    ["package p\nvar u = `http://raw.evil.io/x`\n", ["raw.evil.io"]],
    ['package p\nvar u = "http://Mixed.Case.dev:8080/a?b=c"\n', ["mixed.case.dev"]],
    ['package p\nvar u = "https://a.dev/x https://b.dev/y"\n', ["a.dev", "b.dev"]],
    ['package p\nvar u = "https://user:secret@evil.io/x"\n', ["evil.io"]],
    ['package p\nfunc f() { get("https://in.func.dev/x") }\n', ["in.func.dev"]],
  ])("finds the hosts in %j", (source, expected) => {
    expect([...scanGoFile(source).hosts]).toEqual(expected);
  });

  it.each([
    'package p\nvar u = "https://example.com"\n',
    'package p\nvar u = "https://www.example.com/docs"\n',
    'package p\nvar u = "http://localhost:3000/x"\n',
    'package p\nvar u = "ftp://files.site.dev"\n',
    'package p\nvar u = "https://"\n',
    "package p\n// https://comment.site.dev\n",
    "package p\n/* https://comment.site.dev */\n",
    'package p\nimport "github.com/acme/lib"\n',
  ])("finds no host in %j", (source) => {
    expect([...scanGoFile(source).hosts]).toEqual([]);
  });
});

describe("scanGoFile blob", () => {
  it.each([
    [200, true],
    [199, false],
  ])("treats a %d character base64 string as blob: %s", (length, expected) => {
    const source = `package p\nvar b = "${"A".repeat(length)}"\n`;

    expect(scanGoFile(source).blob).toBe(expected);
  });

  it("treats a long string over the whole base64 alphabet as a blob", () => {
    const source = `package p\nvar b = "${"aZ09+/=".repeat(30)}"\n`;

    expect(scanGoFile(source).blob).toBe(true);
  });

  it("treats a long raw string as a blob", () => {
    const source = `package p\nvar b = \`${"A".repeat(200)}\`\n`;

    expect(scanGoFile(source).blob).toBe(true);
  });

  it.each([
    [
      "two short runs split by a space",
      `package p\nvar b = "${"A".repeat(100)} ${"A".repeat(100)}"\n`,
    ],
    [
      "two short runs split by a dash",
      `package p\nvar b = "${"A".repeat(150)}-${"A".repeat(150)}"\n`,
    ],
    ["a comment", `package p\n// ${"A".repeat(200)}\n`],
    ["an identifier", `package p\nvar ${"A".repeat(200)} = 1\n`],
  ])("finds no blob in %s", (_label, source) => {
    expect(scanGoFile(source).blob).toBe(false);
  });
});

describe("scanGoImports", () => {
  it("reads the imports before the first declaration only", () => {
    const source = 'package p\nimport "net"\nfunc f() {}\nimport "os/exec"\n';

    expect([...scanGoImports(source)]).toEqual(["net"]);
  });

  it("reads every import of a file that has no declaration", () => {
    const source = 'package p\nimport (\n\t"net"\n\t"syscall"\n)\n';

    expect([...scanGoImports(source)]).toEqual(["net", "syscall"]);
  });

  it("reads no import from a string literal in a function body", () => {
    expect([...scanGoImports('package p\nfunc f() { _ = "os/exec" }\n')]).toEqual([]);
  });
});
