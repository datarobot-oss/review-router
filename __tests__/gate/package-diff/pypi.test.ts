import { createHash } from "crypto";
import { fetchWheel, pickWheel, ReleaseFile } from "../../../src/gate/package-diff/pypi";

const WHEEL = Buffer.from("wheel bytes");

const file = (filename: string, over: Partial<ReleaseFile> = {}): ReleaseFile => ({
  packagetype: filename.endsWith(".whl") ? "bdist_wheel" : "sdist",
  filename,
  url: `https://files.pythonhosted.org/packages/ab/cd/${filename}`,
  size: WHEEL.length,
  digests: { sha256: createHash("sha256").update(WHEEL).digest("hex") },
  ...over,
});

function fakePyPI(files: ReleaseFile[], status = 200) {
  return jest.fn(async (url: string, _init: { signal: AbortSignal; redirect: "error" }) =>
    url.startsWith("https://pypi.org/")
      ? {
          ok: status === 200,
          status,
          json: async () => ({ urls: files }),
          arrayBuffer: async () => new ArrayBuffer(0),
        }
      : {
          ok: true,
          status: 200,
          json: async () => ({}),
          arrayBuffer: async () =>
            WHEEL.buffer.slice(WHEEL.byteOffset, WHEEL.byteOffset + WHEEL.length),
        }
  );
}

describe("pickWheel", () => {
  it("prefers a pure Python wheel", () => {
    const files = [
      file("pkg-1.0-cp312-cp312-manylinux_2_17_x86_64.whl"),
      file("pkg-1.0-py3-none-any.whl"),
      file("pkg-1.0.tar.gz"),
    ];

    expect(pickWheel(files)?.filename).toBe("pkg-1.0-py3-none-any.whl");
  });

  it("falls back to the Linux x86-64 wheel of the newest Python", () => {
    const files = [
      file("pkg-1.0-cp311-cp311-manylinux_2_17_x86_64.manylinux2014_x86_64.whl"),
      file("pkg-1.0-cp312-cp312-manylinux_2_17_x86_64.manylinux2014_x86_64.whl"),
      file("pkg-1.0-cp312-cp312-macosx_11_0_arm64.whl"),
    ];

    expect(pickWheel(files)?.filename).toBe(
      "pkg-1.0-cp312-cp312-manylinux_2_17_x86_64.manylinux2014_x86_64.whl"
    );
  });

  it("picks nothing from a release with only a source archive and other platforms", () => {
    const files = [file("pkg-1.0.tar.gz"), file("pkg-1.0-cp312-cp312-win_amd64.whl")];

    expect(pickWheel(files)).toBeUndefined();
  });
});

describe("fetchWheel", () => {
  it("downloads the picked wheel of the release, refusing redirects", async () => {
    const fetchFn = fakePyPI([file("pkg-1.0-py3-none-any.whl")]);

    const wheel = await fetchWheel("pkg", "1.0", fetchFn);

    expect(wheel.equals(WHEEL)).toBe(true);
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
      "https://pypi.org/pypi/pkg/1.0/json",
      "https://files.pythonhosted.org/packages/ab/cd/pkg-1.0-py3-none-any.whl",
    ]);
    expect(fetchFn.mock.calls.map(([, init]) => init.redirect)).toEqual(["error", "error"]);
  });

  it("keeps a crafted name inside the PyPI path", async () => {
    const fetchFn = fakePyPI([file("pkg-1.0-py3-none-any.whl")]);

    await fetchWheel("../../evil?x=", "1.0", fetchFn);

    expect(fetchFn.mock.calls[0][0]).toBe("https://pypi.org/pypi/..%2F..%2Fevil%3Fx%3D/1.0/json");
  });

  it("fails when PyPI has no such release", async () => {
    await expect(fetchWheel("pkg", "9.9", fakePyPI([], 404))).rejects.toThrow(
      "PyPI has no release pkg 9.9 (HTTP 404)."
    );
  });

  it("fails when the release has no wheel it can read", async () => {
    await expect(fetchWheel("pkg", "1.0", fakePyPI([file("pkg-1.0.tar.gz")]))).rejects.toThrow(
      "pkg 1.0 has no pure Python or Linux x86-64 wheel on PyPI."
    );
  });

  it("fails without downloading a wheel over the size limit", async () => {
    const fetchFn = fakePyPI([file("pkg-1.0-py3-none-any.whl", { size: 60 * 1024 * 1024 })]);

    await expect(fetchWheel("pkg", "1.0", fetchFn)).rejects.toThrow(
      "pkg-1.0-py3-none-any.whl is larger than 50 MiB."
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("fails for a wheel hosted outside files.pythonhosted.org", async () => {
    const fetchFn = fakePyPI([
      file("pkg-1.0-py3-none-any.whl", { url: "https://evil.example/pkg-1.0-py3-none-any.whl" }),
    ]);

    await expect(fetchWheel("pkg", "1.0", fetchFn)).rejects.toThrow(
      "pkg-1.0-py3-none-any.whl is not hosted on files.pythonhosted.org."
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("fails when the download does not match the hash PyPI lists", async () => {
    const fetchFn = fakePyPI([
      file("pkg-1.0-py3-none-any.whl", { digests: { sha256: "0".repeat(64) } }),
    ]);

    await expect(fetchWheel("pkg", "1.0", fetchFn)).rejects.toThrow(
      "pkg-1.0-py3-none-any.whl does not match the hash PyPI lists."
    );
  });
});
