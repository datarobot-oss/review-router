import { createHash } from "crypto";
import {
  fetchManifest,
  fetchTarball,
  isPackageName,
  NpmManifest,
} from "../../../src/gate/package-diff/npm-registry";

const TARBALL = Buffer.from("tarball bytes");
const INTEGRITY = `sha512-${createHash("sha512").update(TARBALL).digest("base64")}`;

const manifest = (dist: Partial<NpmManifest["dist"]> = {}): NpmManifest => ({
  name: "pkg",
  version: "1.0.0",
  dist: {
    tarball: "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz",
    integrity: INTEGRITY,
    ...dist,
  },
});

function fakeRegistry(body: unknown, status = 200) {
  return jest.fn(async (_url: string, _init: { signal: AbortSignal; redirect: "error" }) => ({
    ok: status === 200,
    status,
    json: async () => body,
    arrayBuffer: async () => new ArrayBuffer(0),
  }));
}

function fakeDownload(body: Buffer, status = 200) {
  return jest.fn(async (_url: string, _init: { signal: AbortSignal; redirect: "error" }) => ({
    ok: status === 200,
    status,
    json: async () => ({}),
    arrayBuffer: async () => new Uint8Array(body).buffer,
  }));
}

describe("isPackageName", () => {
  it.each(["left-pad", "@scope/pkg", "a.b_c~d", "9lives"])("accepts %j", (name) => {
    expect(isPackageName(name)).toBe(true);
  });

  it.each([
    "../x",
    "a\nb",
    "pkg\n",
    "UPPER",
    "",
    "@scope",
    "@scope/",
    "a/b",
    "node_modules/x",
    ".x",
  ])("rejects %j", (name) => {
    expect(isPackageName(name)).toBe(false);
  });

  it("rejects a name over 214 characters", () => {
    expect(isPackageName("a".repeat(214))).toBe(true);
    expect(isPackageName("a".repeat(215))).toBe(false);
  });
});

describe("fetchManifest", () => {
  it("reads a manifest from the version URL, refusing redirects", async () => {
    const fetchFn = fakeRegistry({
      name: "@scope/pkg",
      version: "1.2.0",
      scripts: { postinstall: "node install.js" },
      dependencies: { a: "^1.0.0" },
      optionalDependencies: { b: "^2.0.0" },
      _npmUser: { name: "GitHub Actions" },
      dist: {
        tarball: "https://registry.npmjs.org/@scope/pkg/-/pkg-1.2.0.tgz",
        integrity: INTEGRITY,
        attestations: {
          url: "https://registry.npmjs.org/-/npm/v1/attestations/@scope%2fpkg@1.2.0",
        },
        unpackedSize: 1234,
      },
    });

    const result = await fetchManifest("@scope/pkg", "1.2.0", fetchFn);

    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
      "https://registry.npmjs.org/@scope%2Fpkg/1.2.0",
    ]);
    expect(fetchFn.mock.calls[0][1].redirect).toBe("error");
    expect(result).toEqual({
      name: "@scope/pkg",
      version: "1.2.0",
      scripts: { postinstall: "node install.js" },
      dependencies: { a: "^1.0.0" },
      optionalDependencies: { b: "^2.0.0" },
      _npmUser: { name: "GitHub Actions" },
      dist: {
        tarball: "https://registry.npmjs.org/@scope/pkg/-/pkg-1.2.0.tgz",
        integrity: INTEGRITY,
        attestations: {
          url: "https://registry.npmjs.org/-/npm/v1/attestations/@scope%2fpkg@1.2.0",
        },
        unpackedSize: 1234,
      },
    });
  });

  it("keeps a crafted version inside the registry path", async () => {
    const fetchFn = fakeRegistry(manifest());

    await fetchManifest("pkg", "1.0.0/../../x?y=", fetchFn);

    expect(fetchFn.mock.calls[0][0]).toBe(
      "https://registry.npmjs.org/pkg/1.0.0%2F..%2F..%2Fx%3Fy%3D"
    );
  });

  it("drops scripts and dependencies that aren't strings", async () => {
    const fetchFn = fakeRegistry({
      ...manifest(),
      scripts: { postinstall: "node install.js", test: 7 },
      dependencies: ["a"],
    });

    const result = await fetchManifest("pkg", "1.0.0", fetchFn);

    expect(result.scripts).toEqual({ postinstall: "node install.js" });
    expect(result.dependencies).toBeUndefined();
  });

  it("refuses a name that npm doesn't allow", async () => {
    const fetchFn = fakeRegistry(manifest());

    await expect(fetchManifest("../x", "1.0.0", fetchFn)).rejects.toThrow(
      "The package name is not valid on the npm registry."
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("fails when the registry has no such version", async () => {
    await expect(fetchManifest("pkg", "9.9.9", fakeRegistry({}, 404))).rejects.toThrow(
      "The npm registry has no version pkg 9.9.9 (HTTP 404)."
    );
  });

  it("fails when the registry returns no manifest", async () => {
    await expect(fetchManifest("pkg", "1.0.0", fakeRegistry({ name: "pkg" }))).rejects.toThrow(
      "The npm registry returned no manifest for pkg 1.0.0."
    );
  });
});

describe("fetchTarball", () => {
  it("downloads the tarball and checks its sha512", async () => {
    const fetchFn = fakeDownload(TARBALL);

    const bytes = await fetchTarball(manifest(), fetchFn);

    expect(bytes.equals(TARBALL)).toBe(true);
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
      "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz",
    ]);
    expect(fetchFn.mock.calls[0][1].redirect).toBe("error");
  });

  it("finds the sha512 among other hashes", async () => {
    const integrity = `sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA= ${INTEGRITY}`;

    const bytes = await fetchTarball(manifest({ integrity }), fakeDownload(TARBALL));

    expect(bytes.equals(TARBALL)).toBe(true);
  });

  it("fails when the tarball doesn't match its integrity", async () => {
    await expect(
      fetchTarball(manifest(), fakeDownload(Buffer.from("other bytes")))
    ).rejects.toThrow("pkg 1.0.0 does not match the integrity hash the npm registry lists.");
  });

  it("fails for a tarball hosted outside registry.npmjs.org", async () => {
    const fetchFn = fakeDownload(TARBALL);
    const outside = manifest({ tarball: "https://evil.example/pkg-1.0.0.tgz" });

    await expect(fetchTarball(outside, fetchFn)).rejects.toThrow(
      "The tarball of pkg 1.0.0 is not hosted on registry.npmjs.org."
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("fails for a tarball over plain HTTP", async () => {
    const fetchFn = fakeDownload(TARBALL);
    const plain = manifest({ tarball: "http://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz" });

    await expect(fetchTarball(plain, fetchFn)).rejects.toThrow(
      "The tarball of pkg 1.0.0 is not hosted on registry.npmjs.org."
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("fails when the download is over 50 MiB", async () => {
    const body = Buffer.alloc(50 * 1024 * 1024 + 1);
    const integrity = `sha512-${createHash("sha512").update(body).digest("base64")}`;

    await expect(fetchTarball(manifest({ integrity }), fakeDownload(body))).rejects.toThrow(
      "The tarball of pkg 1.0.0 is larger than 50 MiB."
    );
  });

  it("refuses a tarball whose content-length is over 50 MiB without reading the body", async () => {
    const arrayBuffer = jest.fn(async () => new ArrayBuffer(0));
    const fetchFn = jest.fn(
      async (_url: string, _init: { signal: AbortSignal; redirect: "error" }) => ({
        ok: true,
        status: 200,
        headers: {
          get: (name: string) => (name === "content-length" ? String(50 * 1024 * 1024 + 1) : null),
        },
        json: async () => ({}),
        arrayBuffer,
      })
    );

    await expect(fetchTarball(manifest(), fetchFn)).rejects.toThrow(
      "The tarball of pkg 1.0.0 is larger than 50 MiB."
    );
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it("reads the body when the content-length is within the limit", async () => {
    const fetchFn = jest.fn(
      async (_url: string, _init: { signal: AbortSignal; redirect: "error" }) => ({
        ok: true,
        status: 200,
        headers: {
          get: (name: string) => (name === "content-length" ? String(TARBALL.length) : null),
        },
        json: async () => ({}),
        arrayBuffer: async () => new Uint8Array(TARBALL).buffer,
      })
    );

    const bytes = await fetchTarball(manifest(), fetchFn);

    expect(bytes.equals(TARBALL)).toBe(true);
  });

  it("checks the size of the body when the response has no content-length", async () => {
    const body = Buffer.alloc(50 * 1024 * 1024 + 1);
    const integrity = `sha512-${createHash("sha512").update(body).digest("base64")}`;
    const fetchFn = jest.fn(
      async (_url: string, _init: { signal: AbortSignal; redirect: "error" }) => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({}),
        arrayBuffer: async () => new Uint8Array(body).buffer,
      })
    );

    await expect(fetchTarball(manifest({ integrity }), fetchFn)).rejects.toThrow(
      "The tarball of pkg 1.0.0 is larger than 50 MiB."
    );
  });

  it("fails when the manifest has no sha512 integrity", async () => {
    const fetchFn = fakeDownload(TARBALL);

    await expect(
      fetchTarball(manifest({ integrity: "sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=" }), fetchFn)
    ).rejects.toThrow("pkg 1.0.0 lists no sha512 integrity hash.");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("fails when the download fails", async () => {
    await expect(fetchTarball(manifest(), fakeDownload(TARBALL, 503))).rejects.toThrow(
      "Downloading the tarball of pkg 1.0.0 failed (HTTP 503)."
    );
  });
});
