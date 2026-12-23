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
    ["golang.org/x/sys/plan9", "process"],
    ["golang.org/x/sys/execabs", "process"],
    ["os.StartProcess", "process"],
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
      "golang.org/x/sys/plan9",
      "golang.org/x/sys/execabs",
      "plugin",
      "C",
      "os.StartProcess",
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
    ['\uFEFFpackage p\nimport "os/exec"\n', ["os/exec"]],
    ['package p/*\n*/import "os/exec"\n', ["os/exec"]],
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

describe.each([
  ["scanGoFile", (source: string) => scanGoFile(source).imports],
  ["scanGoImports", scanGoImports],
])("%s os.StartProcess", (_name, importsOf) => {
  it.each([
    [
      "a call in a function body",
      'package p\nimport "os"\nfunc f() { os.StartProcess("sh", nil, nil) }\n',
    ],
    [
      "a call through an alias",
      'package p\nimport o "os"\nfunc f() { o.StartProcess("sh", nil, nil) }\n',
    ],
    [
      "a call after a line comment that names it",
      'package p\nimport "os"\n// StartProcess runs a command\nfunc f() { os.StartProcess("sh", nil, nil) }\n',
    ],
    [
      "a call after a block comment that holds a quote",
      'package p\nimport "os"\n/* the " in StartProcess */\nfunc f() { os.StartProcess("sh", nil, nil) }\n',
    ],
    [
      "a call after a string that holds a comment opener",
      'package p\nimport "os"\nvar s = "/*"\nfunc f() { os.StartProcess("sh", nil, nil) }\n',
    ],
    [
      "a call after a string that ends in an escaped backslash",
      'package p\nimport "os"\nvar s = "\\\\"; var _, _ = os.StartProcess("sh", nil, nil)\n',
    ],
    [
      "a call after a rune literal that holds a quote",
      'package p\nimport "os"\nvar q = \'"\'; var _, _ = os.StartProcess("sh", nil, nil)\n',
    ],
    [
      "a call after a raw string that holds a comment opener",
      'package p\nimport "os"\nvar s = `//`\nfunc f() { os.StartProcess("sh", nil, nil) }\n',
    ],
  ])("reports it for a file that imports os and has %s", (_label, source) => {
    expect([...importsOf(source)]).toEqual(["os", "os.StartProcess"]);
  });

  it.each([
    [
      "a file that imports os and never mentions StartProcess",
      'package p\nimport "os"\nfunc f() { os.Exit(1) }\n',
    ],
    [
      "a file that mentions StartProcess without importing os",
      'package p\nimport "syscall"\nfunc f() { syscall.StartProcess("sh", nil, nil) }\n',
    ],
    ["a longer identifier", 'package p\nimport "os"\nfunc f() { os.StartProcessLater() }\n'],
    ["a prefixed identifier", 'package p\nimport "os"\nfunc f() { MyStartProcess() }\n'],
    ["a mention in a line comment", 'package p\nimport "os"\n// StartProcess\n'],
    ["a mention in a block comment", 'package p\nimport "os"\n/* StartProcess\nmore */\n'],
    ["a mention in an interpreted string", 'package p\nimport "os"\nvar s = "StartProcess"\n'],
    [
      "a mention after an escaped quote in a string",
      'package p\nimport "os"\nvar s = "a\\"StartProcess"\n',
    ],
    ["a mention in a raw string", 'package p\nimport "os"\nvar s = `a\nStartProcess`\n'],
    [
      "a mention in a line comment after a rune literal",
      "package p\nimport \"os\"\nvar r = 'a' // StartProcess\n",
    ],
  ])("does not report it for %s", (_label, source) => {
    expect([...importsOf(source)]).not.toContain("os.StartProcess");
  });
});

describe("scanGoImports os.StartProcess in a large file", () => {
  it("finds a call after many comments and strings in linear time", () => {
    const filler = '/* " StartProcess */ var s = "// StartProcess" // \' StartProcess\n';
    const source = `package p\nimport "os"\n${filler.repeat(70_000)}var _, _ = os.StartProcess("sh", nil, nil)\n`;

    const started = Date.now();
    const imports = scanGoImports(source);

    expect(Date.now() - started).toBeLessThan(2000);
    expect([...imports]).toEqual(["os", "os.StartProcess"]);
  });

  it("finds nothing in a file of unterminated strings and comments in linear time", () => {
    const source = `package p\nimport "os"\n${'var s = "StartProcess\n'.repeat(200_000)}/* StartProcess`;

    const started = Date.now();
    const imports = scanGoImports(source);

    expect(Date.now() - started).toBeLessThan(2000);
    expect([...imports]).toEqual(["os"]);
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

describe("scanGoFile varCalls", () => {
  const execFile = (declarations: string) => `package p\nimport "os/exec"\n${declarations}`;

  it.each([
    ["a call through the import name", execFile('var c = exec.Command("touch", "x")\n')],
    ["a call with one argument", execFile('var c = exec.LookPath("sh")\n')],
    ["a call that a method call follows", execFile('var _ = exec.Command("sh").Run()\n')],
    ["a call inside an argument list", execFile('var s = string(exec.Command("sh").Run())\n')],
    ["a call in a var group", execFile('var (\n\ta = 1\n\tb = exec.Command("sh")\n)\n')],
    ["a call in a later var", execFile('var a = 1\nvar b = exec.Command("sh")\n')],
    ["a call through an alias", 'package p\nimport e "os/exec"\nvar c = e.Command("sh")\n'],
    ["a function literal called in place", "package p\nvar x = func() int { return 1 }()\n"],
    [
      "a function literal called in place with arguments",
      "package p\nvar x = func(a int) int { return a }(1)\n",
    ],
    [
      "an unqualified call after a dot import",
      'package p\nimport . "os/exec"\nvar c = Command("sh")\n',
    ],
    [
      "an unqualified call that a method call follows",
      'package p\nimport . "os/exec"\nvar _ = Command("sh").Run()\n',
    ],
    [
      "os.StartProcess through an os alias",
      'package p\nimport o "os"\nvar _, _ = o.StartProcess("sh", nil, nil)\n',
    ],
    [
      "StartProcess after a dot import of os",
      'package p\nimport . "os"\nvar _, _ = StartProcess("sh", nil, nil)\n',
    ],
    ["a call through syscall", 'package p\nimport "syscall"\nvar pid = syscall.Getpid()\n'],
    [
      "a call through the last element of a unix path",
      'package p\nimport "golang.org/x/sys/unix"\nvar pid = unix.Getpid()\n',
    ],
    ["a call through plugin", 'package p\nimport "plugin"\nvar p, _ = plugin.Open("x.so")\n'],
    ["a call through C", 'package p\nimport "C"\nvar n = C.f()\n'],
    [
      "a parenthesized function literal called in place",
      "package p\nvar x = (func() int { return 1 })()\n",
    ],
    ["a call through a parenthesized selector", execFile('var c = (exec.Command)("sh")\n')],
    ["a call through a selector in two parentheses", execFile('var c = ((exec.Command))("sh")\n')],
    [
      "an unqualified call after a dot import with a comment before the path",
      'package p\nimport . /* c */ "os/exec"\nvar c = Command("sh")\n',
    ],
  ])("finds %s", (_label, source) => {
    expect(scanGoFile(source).varCalls).toBe(true);
  });

  it.each([
    [
      "a function literal that is not called",
      execFile('var h = func() { exec.Command("x").Run() }\n'),
    ],
    [
      "a parenthesized function literal that is not called",
      execFile('var h = (func() { exec.Command("x").Run() })\n'),
    ],
    [
      "a function literal passed as an argument",
      execFile('var h = register(func() { exec.Command("x").Run() })\n'),
    ],
    [
      "a call that is not through a name of an import that runs commands",
      execFile('var e = errors.New("e")\n'),
    ],
    [
      "a call through a name that is not the import name",
      'package p\nimport e "os/exec"\nvar c = exec.Command("sh")\n',
    ],
    ["a call through a blank import", 'package p\nimport _ "os/exec"\nvar c = _.Command("sh")\n'],
    ["a selector that is not called", execFile("var c = exec.Command\n")],
    ["a type from the import", execFile("var c exec.Cmd\n")],
    ["a call through a field with the import name", execFile("var c = a.exec.Command()\n")],
    ["a call in a function body", execFile('func f() { exec.Command("sh").Run() }\n')],
    ["a var in a function body", execFile('func f() { var c = exec.Command("sh") }\n')],
    ["a call in a string", execFile('var s = "exec.Command(x)"\n')],
    ["a call in a comment", execFile("// var c = exec.Command(x)\n")],
    ["a call in a const", execFile('const n = len("sh")\n')],
    ["an os call other than StartProcess", 'package p\nimport "os"\nvar h = os.Getenv("A")\n'],
    [
      "an unqualified call after a dot import of os",
      'package p\nimport . "os"\nvar h = Getenv("A")\n',
    ],
    [
      "an unqualified call after a dot import of another package",
      'package p\nimport . "fmt"\nvar s = Sprint(1)\n',
    ],
    ["an unqualified call without a dot import", "package p\nvar s = Sprint(1)\n"],
    ["a file with no call in a var", execFile("var a = 1\nvar b = []int{1}\n")],
  ])("finds no var call in %s", (_label, source) => {
    expect(scanGoFile(source).varCalls).toBe(false);
  });

  it.each([
    ["a var on its own line", 'var x = true\nvar _ = exec.Command("touch", "x").Run()\n'],
    ["a var with a call after it", 'var x = true\nvar c = exec.Command("sh")\n'],
    ["a for range statement", 'for range x\nvar _ = exec.Command("touch", "x").Run()\n'],
    [
      "a for range statement and a call with one argument",
      'for range x\nvar c = exec.LookPath("sh")\n',
    ],
  ])("finds a var call that follows %s", (_label, declarations) => {
    expect(scanGoFile(`package p\nimport "os/exec"\n${declarations}`).varCalls).toBe(true);
  });

  it.each([
    [
      "an unclosed composite literal in a function",
      execFile('func f() {\n\t_ = []string{"x"\nvar _ = exec.Command("sh").Run()\n'),
    ],
    ["an unclosed function", execFile('func f() {\nvar _ = exec.Command("sh").Run()\n')],
    [
      "an unclosed function and a line comment with a backtick",
      execFile('func f() {\n// `\nvar _ = exec.Command("sh").Run()\n'),
    ],
    ["an unclosed const group", execFile('const (\nvar _ = exec.Command("sh").Run()\n')],
    [
      "an unclosed composite literal, through an alias",
      'package p\nimport e "os/exec"\nfunc f() {\n\t_ = T{\nvar _ = e.Command("sh").Run()\n',
    ],
    [
      "an unclosed composite literal, as os.StartProcess",
      'package p\nimport "os"\nfunc f() {\n\t_ = T{\nvar _, _ = os.StartProcess("sh", nil, nil)\n',
    ],
    [
      "an unclosed composite literal, with a space before the parenthesis",
      execFile('func f() {\n\t_ = T{\nvar _ = exec.Command ("sh")\n'),
    ],
  ])("finds a top-level var call that the parser hides after %s", (_label, source) => {
    expect(scanGoFile(source).varCalls).toBe(true);
  });

  it.each([
    [
      "a var in a complete function",
      execFile('func f() {\n\tvar _ = exec.Command("sh").Run()\n}\nvar x = [\n'),
    ],
    [
      "a call through an import that does not run commands",
      'package p\nimport "strings"\nfunc f() {\nvar s = strings.ToUpper("x")\n',
    ],
    [
      "a call through the path name when the import has an alias",
      'package p\nimport e "os/exec"\nfunc f() {\nvar _ = exec.Command("sh")\n',
    ],
    ["a selector that is not called", execFile("func f() {\nvar _ = exec.Command\n")],
    [
      "a call through a field with the import name",
      execFile('func f() {\nvar _ = a.exec.Command("sh")\n'),
    ],
    [
      "an os call other than StartProcess",
      'package p\nimport "os"\nfunc f() {\nvar _ = os.Getenv("A")\n',
    ],
    [
      "a var line in a block comment",
      execFile('func f() {\n/*\nvar _ = exec.Command("sh").Run()\n*/\n'),
    ],
    [
      "a var line in a raw string",
      execFile('func f() {\n\t_ = `\nvar _ = exec.Command("sh").Run()\n`\n'),
    ],
    ["a var line in a line comment", execFile('func f() {\n// var _ = exec.Command("sh").Run()\n')],
  ])("finds no var call after a parse error in %s", (_label, source) => {
    expect(scanGoFile(source).varCalls).toBe(false);
  });

  it("finds no var call in a var line of 5 million characters after a parse error", () => {
    const source = `package p\nimport "os/exec"\nfunc f() {\nvar _ = "${"a".repeat(5_000_000)}"\n`;

    expect(scanGoFile(source).varCalls).toBe(false);
  });

  it("does not search the text of a file without a parse error", () => {
    const source = execFile('/*\nvar _ = exec.Command("sh").Run()\n*/\n');

    expect(scanGoFile(source).varCalls).toBe(false);
  });

  it("finds no var call after a parse error when the call is not through an import that runs commands", () => {
    expect(
      scanGoFile('package p\nimport "os/exec"\nvar x = true\nvar e = errors.New("e")\n').varCalls
    ).toBe(false);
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

  it("treats a string of 10 MiB as a blob", () => {
    const source = `package p\nvar b = "${"A".repeat(10 * 1024 * 1024)}"\n`;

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

describe("import path escapes", () => {
  describe.each([
    ["scanGoFile", (source: string) => [...scanGoFile(source).imports]],
    ["scanGoImports", (source: string) => [...scanGoImports(source)]],
  ])("%s", (_name, importsOf) => {
    it.each([
      [String.raw`"\x6fs/exec"`, "os/exec"],
      [String.raw`"\157s/exec"`, "os/exec"],
      [String.raw`"\u006fs/exec"`, "os/exec"],
      [String.raw`"\U0000006fs/exec"`, "os/exec"],
      [String.raw`"\xc3\xa9"`, "é"],
      [String.raw`"\a\b\f\n\r\t\v\\\""`, '\x07\b\f\n\r\t\v\\"'],
      [String.raw`"o\x73"`, "os"],
    ])("reads %s as %j", (literal, expected) => {
      expect(importsOf(`package p\nimport ${literal}\n`)).toEqual([expected]);
    });

    it.each([
      [String.raw`"os\/exec"`, String.raw`os\/exec`],
      [String.raw`"\xZZ"`, String.raw`\xZZ`],
      [String.raw`"\400"`, String.raw`\400`],
      [String.raw`"\0"`, String.raw`\0`],
      [String.raw`"\uD800"`, String.raw`\uD800`],
      [String.raw`"\U00110000"`, String.raw`\U00110000`],
      [String.raw`"\'"`, String.raw`\'`],
    ])("keeps the raw text of %s, which has an invalid escape", (literal, expected) => {
      expect(importsOf(`package p\nimport ${literal}\n`)).toEqual([expected]);
    });

    it("drops the carriage returns of a raw string", () => {
      expect(importsOf("package p\nimport `o\rs/exec`\n")).toEqual(["os/exec"]);
    });

    it("keeps the escapes of a raw string as they are", () => {
      expect(importsOf("package p\nimport `os\\x2fexec`\n")).toEqual([String.raw`os\x2fexec`]);
    });
  });
});

describe("scanGoImports", () => {
  it("reads the imports before the first declaration only", () => {
    const source = 'package p\nimport "net"\nfunc f() {}\nimport "os/exec"\n';

    expect([...scanGoImports(source)]).toEqual(["net"]);
  });

  it.each([
    ["type", "type T struct{}"],
    ["var", "var x = 1"],
    ["const", "const x = 1"],
  ])("stops at a %s declaration", (_keyword, declaration) => {
    const source = `package p\nimport "net"\n${declaration}\nimport "os/exec"\n`;

    expect([...scanGoImports(source)]).toEqual(["net"]);
  });

  it.each([
    [
      "a block comment above the package clause with a declaration keyword at a line start",
      '/*\nLicensed under X.\nvar notice = 1\n*/\npackage p\nimport "os/exec"\n',
    ],
    [
      "a block comment between the package clause and the imports",
      'package p\n/*\nfunc x\n*/\nimport "os/exec"\n',
    ],
    ["line comments", '// header\npackage p // name\n// more\nimport "os/exec" // run\n'],
    ["a byte order mark", '\uFEFFpackage p\nimport "os/exec"\n'],
    ["a block comment that counts as a newline", 'package p/*\n*/import "os/exec"\n'],
    ["no space after the import keyword", 'package p\nimport"os/exec"\n'],
    ["a comment after the import keyword", 'package p\nimport /* c */ "os/exec"\n'],
  ])("reads the imports past %s", (_label, source) => {
    expect([...scanGoImports(source)]).toContain("os/exec");
  });

  it("reads a group with comments, a dot name, an underscore name and an alias", () => {
    const source = [
      "package p",
      "",
      "import (",
      "\t// the shell",
      '\t"os/exec" // run',
      '\t. "net"',
      '\t_ "unsafe"',
      '\tsys "syscall"',
      "\t/* raw */ `plugin`",
      ")",
      "",
    ].join("\n");

    expect([...scanGoImports(source)]).toEqual(["os/exec", "net", "unsafe", "syscall", "plugin"]);
  });

  it("reads the imports of a file with semicolons between its tokens", () => {
    const source = 'package p; import "net"; import ( "os/exec"; "syscall" ); import "plugin";';

    expect([...scanGoImports(source)]).toEqual(["net", "os/exec", "syscall", "plugin"]);
  });

  it("reads single imports and groups in sequence", () => {
    const source = 'package p\nimport "net"\nimport (\n\t"os/exec"\n)\nimport x "syscall"\n';

    expect([...scanGoImports(source)]).toEqual(["net", "os/exec", "syscall"]);
  });

  it("reads every import of a file that has no declaration", () => {
    const source = 'package p\nimport (\n\t"net"\n\t"syscall"\n)\n';

    expect([...scanGoImports(source)]).toEqual(["net", "syscall"]);
  });

  it.each([
    ["10 MiB of white space", " ".repeat(10 * 1024 * 1024)],
    ["a million line comments", "//\n".repeat(1_000_000)],
    ["a million empty block comments", "/**/".repeat(1_000_000)],
  ])("reads the imports after %s", (_label, header) => {
    expect([...scanGoImports(`${header}package p\nimport "net"\n`)]).toEqual(["net"]);
  });

  it("reads an import string of 10 MiB", () => {
    const path = "a".repeat(10 * 1024 * 1024);

    expect([...scanGoImports(`package p\nimport "${path}"\n`)]).toEqual([path]);
  });

  it("reads no import from a string literal in a function body", () => {
    expect([...scanGoImports('package p\nfunc f() { _ = "os/exec" }\n')]).toEqual([]);
  });

  it.each([
    ["an import that is not a string", 'package p\nimport "net"\nimport 42\nimport "os/exec"\n'],
    ["a group entry that is not a string", 'package p\nimport (\n"net"\n42\n"os/exec"\n)\n'],
    ["a name without a path", 'package p\nimport (\n"net"\nx\n)\nimport "os/exec"\n'],
    ["an unterminated group", 'package p\nimport (\n"net"\n'],
    ["a string that breaks at a newline", 'package p\nimport "net"\nimport "a\nb"\n'],
    [
      "a string that continues after a backslash and a newline",
      'package p\nimport "net"\nimport "a\\\nb"\n',
    ],
    ["an unterminated string", 'package p\nimport "net"\nimport "os/exec\n'],
    ["an unterminated block comment", 'package p\nimport "net"\n/* import "os/exec"\n'],
  ])("returns the paths read so far at %s", (_label, source) => {
    expect([...scanGoImports(source)]).toEqual(["net"]);
  });

  it.each([
    ["an empty file", ""],
    ["a file without a package clause", 'import "os/exec"\n'],
    ["an identifier that starts with import", 'package p\nimportx "os/exec"\n'],
    ["a package clause without a name", 'package\nimport "os/exec"\n'],
  ])("reads no import from %s", (_label, source) => {
    expect([...scanGoImports(source)]).toEqual([]);
  });
});
