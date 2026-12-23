import { scanScript, scriptCapability } from "../../../src/gate/package-diff/javascript";

describe("scriptCapability", () => {
  it.each([
    ["child_process", "process"],
    ["cluster", "process"],
    ["worker_threads", "process"],
    ["net", "network"],
    ["http", "network"],
    ["https", "network"],
    ["http2", "network"],
    ["dgram", "network"],
    ["tls", "network"],
    ["dns", "network"],
    ["vm", "dynamic code"],
    ["eval", "dynamic code"],
    ["new Function", "dynamic code"],
  ])("files %s under %s", (use, capability) => {
    expect(scriptCapability(use)).toBe(capability);
  });

  it.each(["lodash", "fs", "path", "node:net", "function"])(
    "files %s under no capability",
    (use) => {
      expect(scriptCapability(use)).toBeUndefined();
    }
  );
});

describe("scanScript uses", () => {
  it.each([
    ['require("child_process")', ["child_process"]],
    ["require('node:net')", ["net"]],
    ["require(`node:net`)", ["net"]],
    ['const { spawn } = require("node:child_process")', ["child_process"]],
    ['import cp from "child_process"', ["child_process"]],
    ['import { request } from "node:https"', ["https"]],
    ['import * as dns from "dns"', ["dns"]],
    ['import "net"', ["net"]],
    ['await import("dns")', ["dns"]],
    ['import("net").then((net) => net)', ["net"]],
    ['export * from "worker_threads"', ["worker_threads"]],
    ['export { Worker } from "worker_threads"', ["worker_threads"]],
    ['require("dns/promises")', ["dns"]],
    ['require("vm")', ["vm"]],
    ["eval(code)", ["eval"]],
    ['new Function("a", "return a")', ["new Function"]],
    ['require("net"); require("net"); eval(a); eval(b)', ["net", "eval"]],
    ['require(/* webpackIgnore: true */ "child_process")', ["child_process"]],
    ['require(/* a */ /* b */ "net")', ["net"]],
    ['require(// c\n"net")', ["net"]],
    ['import /* c */ "net"', ["net"]],
    ['import x from /* c */ "net"', ["net"]],
    ['import x from // c\n"net"', ["net"]],
    ['export * from /* c */ "net"', ["net"]],
  ])("finds the uses of `%s`", (source, expected) => {
    expect([...scanScript(source).uses]).toEqual(expected);
  });

  it.each([
    "require(name)",
    'require("lodash")',
    'require("fs")',
    'require("./net")',
    'require("@scope/net")',
    'require(/* "net" */ name)',
    'import x from /* "net" */ "./x"',
    'x.require("net")',
    'require.resolve("net")',
    "obj.eval(x)",
    '"child_process"',
    'const name = "net"',
    'export const net = "net"',
    'import net from "./net"',
    "Function.prototype.call",
    "const eval1 = 1",
  ])("finds no use in `%s`", (source) => {
    expect([...scanScript(source).uses]).toEqual([]);
  });
});

describe("scanScript hosts", () => {
  it.each([
    ['fetch("https://api.evil.io/x")', ["api.evil.io"]],
    ["`https://cdn.site.dev/${p}`", ["cdn.site.dev"]],
    ["'http://Mixed.Case.dev:8080/a?b=c'", ["mixed.case.dev"]],
    ['"https://user:secret@evil.io/x"', ["evil.io"]],
    ['"https://203.0.113.9/x"', ["203.0.113.9"]],
    ['"see https://docs.site.dev."', ["docs.site.dev"]],
    ['"https://a.dev/x https://b.dev/y"', ["a.dev", "b.dev"]],
    ['"https://[2606:4700::1111]/x"', ["[2606:4700::1111]"]],
    ['"http://[2606:4700::ABCD]:8080/x"', ["[2606:4700::abcd]"]],
    ['"https://user@[2606:4700::1111]/x"', ["[2606:4700::1111]"]],
    ['"https://api.site.dev?to=a@mail.site.dev"', ["api.site.dev"]],
    ['"https://api.site.dev#a@mail.site.dev"', ["api.site.dev"]],
  ])("finds the hosts in `%s`", (source, expected) => {
    expect([...scanScript(source).hosts]).toEqual(expected);
  });

  it.each([
    '"https://example.com"',
    '"https://www.example.com/docs"',
    '"https://example.net/a"',
    '"https://example.org"',
    '"http://foo.test"',
    '"http://app.example/x"',
    '"http://bad.invalid"',
    '"http://localhost:3000/x"',
    '"http://api.localhost/x"',
    "`https://api.${domain}/x`",
    "`https://${host}/x`",
    '"https://"',
    "`https://[${host}]/x`",
    '"https://[2606:4700::1111/x"',
    '"https://[not an address]/x"',
    '"ftp://files.site.dev"',
    "// https://comment.site.dev",
    "const url = 1",
  ])("finds no host in `%s`", (source) => {
    expect([...scanScript(source).hosts]).toEqual([]);
  });
});

describe("scanScript obfuscation", () => {
  it.each([
    "var _0x3f2a = 1",
    "function _0xabcdef() {}",
    "o._0x1234 = 1",
    "const f = (_0x5e1c) => _0x5e1c",
    "_0x3f2a()",
    "f({ _0x3f2a: 1 })",
  ])("flags `%s` as obfuscated", (source) => {
    expect(scanScript(source).obfuscated).toBe(true);
  });

  it.each(["var x0 = 1", "var _0x12 = 1", "var _0xZZZZ = 1", "var a_0x3f2a = 1", '"_0x3f2a"'])(
    "does not flag `%s`",
    (source) => {
      expect(scanScript(source).obfuscated).toBe(false);
    }
  );
});

describe("scanScript parse errors", () => {
  it.each([
    'require("net");\nmodule.exports = { a: 1 };\n',
    "#!/usr/bin/env node\nconsole.log(1);\n",
    "return 1;",
  ])("marks a file that parses cleanly: %j", (source) => {
    expect(scanScript(source).parsed).toBe(true);
  });

  it("marks a file that doesn't fully parse", () => {
    expect(scanScript("let = = ;").parsed).toBe(false);
  });

  it("marks a file with a syntax error and still finds the uses after it", () => {
    const scan = scanScript("let = = ;\nrequire('net');\n");

    expect(scan.parsed).toBe(false);
    expect([...scan.uses]).toEqual(["net"]);
  });

  it("parses a minified one-line file", () => {
    const scan = scanScript("a=1;".repeat(250_000));

    expect(scan.parsed).toBe(true);
  }, 30_000);
});
