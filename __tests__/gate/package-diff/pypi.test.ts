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

function fakePyPI(files: ReleaseFile[], status = 200, download = { status: 200, body: WHEEL }) {
  return jest.fn(async (url: string, _init: { signal: AbortSignal; redirect: "error" }) =>
    url.startsWith("https://pypi.org/")
      ? {
          ok: status === 200,
          status,
          json: async () => ({ urls: files }),
          arrayBuffer: async () => new ArrayBuffer(0),
        }
      : {
          ok: download.status === 200,
          status: download.status,
          json: async () => ({}),
          arrayBuffer: async () => new Uint8Array(download.body).buffer,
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

  it("picks the Python 3 pure wheel over the Python 2 one", () => {
    const files = [file("pkg-1.0-py2-none-any.whl"), file("pkg-1.0-py3-none-any.whl")];

    expect(pickWheel(files)?.filename).toBe("pkg-1.0-py3-none-any.whl");
  });

  it("picks a pure wheel tagged for both Python 2 and 3", () => {
    const files = [
      file("pkg-1.0-cp312-cp312-manylinux_2_17_x86_64.whl"),
      file("pkg-1.0-py2.py3-none-any.whl"),
    ];

    expect(pickWheel(files)?.filename).toBe("pkg-1.0-py2.py3-none-any.whl");
  });

  it("skips a pure wheel only for Python 2", () => {
    const files = [
      file("pkg-1.0-py2-none-any.whl"),
      file("pkg-1.0-cp312-cp312-manylinux_2_17_x86_64.whl"),
    ];

    expect(pickWheel(files)?.filename).toBe("pkg-1.0-cp312-cp312-manylinux_2_17_x86_64.whl");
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

  it("picks the CPython wheel of the highest Python version over PyPy and free-threaded builds", () => {
    const files = [
      file("pkg-1.0-pp39-pypy39_pp73-manylinux_2_17_x86_64.manylinux2014_x86_64.whl"),
      file("pkg-1.0-cp39-cp39-manylinux_2_17_x86_64.manylinux2014_x86_64.whl"),
      file("pkg-1.0-cp313-cp313t-manylinux_2_17_x86_64.manylinux2014_x86_64.whl"),
      file("pkg-1.0-cp313-cp313-manylinux_2_17_x86_64.manylinux2014_x86_64.whl"),
      file("pkg-1.0-cp312-cp312-manylinux_2_17_x86_64.manylinux2014_x86_64.whl"),
    ];

    expect(pickWheel(files)?.filename).toBe(
      "pkg-1.0-cp313-cp313-manylinux_2_17_x86_64.manylinux2014_x86_64.whl"
    );
  });

  it("picks a stable ABI wheel", () => {
    const files = [file("pkg-1.0-cp39-abi3-manylinux_2_17_x86_64.whl")];

    expect(pickWheel(files)?.filename).toBe("pkg-1.0-cp39-abi3-manylinux_2_17_x86_64.whl");
  });

  it("picks the manylinux x86-64 wheel of a Python 3 binary that needs no CPython ABI", () => {
    const files = [
      file("ruff-0.17.6-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.whl"),
      file("ruff-0.17.6-py3-none-musllinux_1_2_x86_64.whl"),
      file("ruff-0.17.6-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl"),
      file("ruff-0.17.6-py3-none-macosx_11_0_arm64.whl"),
    ];

    expect(pickWheel(files)?.filename).toBe(
      "ruff-0.17.6-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl"
    );
  });

  it("picks a CPython wheel over a Python 3 binary wheel", () => {
    const files = [
      file("pkg-1.0-py3-none-manylinux_2_17_x86_64.whl"),
      file("pkg-1.0-cp312-cp312-manylinux_2_17_x86_64.whl"),
    ];

    expect(pickWheel(files)?.filename).toBe("pkg-1.0-cp312-cp312-manylinux_2_17_x86_64.whl");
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

  it("fails when the wheel download fails", async () => {
    const fetchFn = fakePyPI([file("pkg-1.0-py3-none-any.whl")], 200, { status: 503, body: WHEEL });

    await expect(fetchWheel("pkg", "1.0", fetchFn)).rejects.toThrow(
      "Downloading pkg-1.0-py3-none-any.whl failed (HTTP 503)."
    );
  });

  it("fails when the download is larger than the limit whatever size PyPI lists", async () => {
    const body = Buffer.alloc(50 * 1024 * 1024 + 1);
    const fetchFn = fakePyPI([file("pkg-1.0-py3-none-any.whl")], 200, { status: 200, body });

    await expect(fetchWheel("pkg", "1.0", fetchFn)).rejects.toThrow(
      "pkg-1.0-py3-none-any.whl is larger than 50 MiB."
    );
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
