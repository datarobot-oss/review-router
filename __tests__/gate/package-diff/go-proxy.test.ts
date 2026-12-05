import {
  escapeModulePath,
  fetchModuleZip,
  isModulePath,
  isModuleVersion,
} from "../../../src/gate/package-diff/go-proxy";

const ZIP = Buffer.from("zip bytes");
const MAX_BYTES = 100 * 1024 * 1024;
const STORAGE_URL = "https://storage.googleapis.com/proxy-golang-org-prod/x.zip";
const SIGNED_URL =
  "https://storage.googleapis.com/proxy-golang-org-prod/x.zip?X-Goog-Signature=abc";

interface FetchInit {
  signal: AbortSignal;
  redirect: "error" | "manual";
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
}

/** A stream of `total` zero bytes that hands out one shared 1 MiB chunk per pull. */
function zeroStream(total: number): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      const size = Math.min(chunk.length, total - sent);
      controller.enqueue(size === chunk.length ? chunk : chunk.subarray(0, size));
      sent += size;
    },
  });
}

function reply(
  status: number,
  options: { location?: string; contentLength?: number; body?: Buffer } = {}
) {
  const { location, contentLength, body = Buffer.alloc(0) } = options;
  const headers = new Map<string, string>();
  if (location !== undefined) headers.set("location", location);
  if (contentLength !== undefined) headers.set("content-length", String(contentLength));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    body: streamOf(body),
    json: async () => ({}),
    arrayBuffer: async () => new Uint8Array(body).buffer,
  };
}

type FakeResponse = Omit<ReturnType<typeof reply>, "body"> & {
  body?: ReadableStream<Uint8Array>;
};

function fakeFetch(...responses: FakeResponse[]) {
  const queue = [...responses];
  return jest.fn(async (_url: string, _init: FetchInit) => {
    const next = queue.shift();
    if (!next) throw new Error("The fake received more requests than it has responses.");
    return next;
  });
}

function calls(fetchFn: ReturnType<typeof fakeFetch>) {
  return fetchFn.mock.calls.map(([url, init]) => [url, init.redirect]);
}

describe("isModulePath", () => {
  it.each([
    "golang.org/x/net",
    "github.com/Azure/x",
    "gopkg.in/yaml.v3",
    "k8s.io/api",
    "github.com/a_b/c~d-e",
  ])("accepts %j", (path) => {
    expect(isModulePath(path)).toBe(true);
  });

  it.each([
    "../x",
    "a\nb",
    "nodot/x",
    "a.io/x/",
    "a.io//x",
    "",
    "github.com/x\n",
    "a.io/x.",
    "A.io/x",
    "a.io/.x",
    "a.io/../x",
    "a.io/x y",
    "a.io/x?y=",
    "a.io/x#y",
    "a.io/x%2F",
    "a.io/!x",
    "a..io/x",
  ])("rejects %j", (path) => {
    expect(isModulePath(path)).toBe(false);
  });
});

describe("isModuleVersion", () => {
  it.each([
    "v1.0.0",
    "v0.0.0-20240101000000-abcdef123456",
    "v2.0.0+incompatible",
    "v1.2.3-rc.1+build.5",
    "v10.20.30",
    "v1.0.0-RC1",
  ])("accepts %j", (version) => {
    expect(isModuleVersion(version)).toBe(true);
  });

  it.each([
    "1.0.0",
    "v1.0",
    "v1.0.0/go.mod",
    "v1.0.0\n",
    "v1.0.0-",
    "v1.0.0 x",
    "v1.0.0?x=",
    "latest",
    "",
  ])("rejects %j", (version) => {
    expect(isModuleVersion(version)).toBe(false);
  });
});

describe("escapeModulePath", () => {
  it.each([
    ["github.com/Azure/x", "github.com/!azure/x"],
    ["v1.0.0-RC1", "v1.0.0-!r!c1"],
    ["golang.org/x/net", "golang.org/x/net"],
    ["", ""],
  ])("turns %j into %j", (text, escaped) => {
    expect(escapeModulePath(text)).toBe(escaped);
  });
});

describe("fetchModuleZip", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("requests the escaped zip URL without following redirects", async () => {
    const fetchFn = fakeFetch(reply(200, { body: ZIP }));

    const bytes = await fetchModuleZip("github.com/Azure/x", "v1.0.0", fetchFn);

    expect(calls(fetchFn)).toEqual([
      ["https://proxy.golang.org/github.com/!azure/x/@v/v1.0.0.zip", "manual"],
    ]);
    expect(bytes.equals(ZIP)).toBe(true);
  });

  it("escapes upper case in the version", async () => {
    const fetchFn = fakeFetch(reply(200, { body: ZIP }));

    await fetchModuleZip("golang.org/x/net", "v1.0.0-RC1", fetchFn);

    expect(calls(fetchFn)).toEqual([
      ["https://proxy.golang.org/golang.org/x/net/@v/v1.0.0-!r!c1.zip", "manual"],
    ]);
  });

  it.each([301, 302, 303, 307, 308])(
    "follows one %i redirect to storage.googleapis.com",
    async (status) => {
      const fetchFn = fakeFetch(
        reply(status, { location: STORAGE_URL }),
        reply(200, { body: ZIP })
      );

      const bytes = await fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn);

      expect(calls(fetchFn)).toEqual([
        ["https://proxy.golang.org/golang.org/x/net/@v/v1.0.0.zip", "manual"],
        [STORAGE_URL, "manual"],
      ]);
      expect(bytes.equals(ZIP)).toBe(true);
    }
  );

  it("follows a redirect with a signed query string", async () => {
    const fetchFn = fakeFetch(reply(302, { location: SIGNED_URL }), reply(200, { body: ZIP }));

    await fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn);

    expect(fetchFn.mock.calls[1][0]).toBe(SIGNED_URL);
  });

  it.each([
    ["another host", "https://evil.example/x.zip"],
    [
      "a host that only starts with storage.googleapis.com",
      "https://storage.googleapis.com.evil.example/x.zip",
    ],
    [
      "a host with storage.googleapis.com as user info",
      "https://storage.googleapis.com@evil.example/x.zip",
    ],
    ["user info", "https://user:pw@storage.googleapis.com/x.zip"],
    ["a user name without a password", "https://user@storage.googleapis.com/x.zip"],
    ["another port", "https://storage.googleapis.com:8443/x.zip"],
    ["plain http", "http://storage.googleapis.com/x.zip"],
    ["a relative URL", "/proxy-golang-org-prod/x.zip"],
    ["a protocol-relative URL", "//storage.googleapis.com/x.zip"],
    ["a signed URL on another host", "https://evil.example/x.zip?X-Goog-Signature=secret"],
    ["an empty URL", ""],
  ])("refuses a redirect to %s", async (_case, location) => {
    const fetchFn = fakeFetch(reply(302, { location }), reply(200, { body: ZIP }));

    await expect(fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn)).rejects.toThrow(
      new Error(
        "The Go module proxy redirected golang.org/x/net v1.0.0 to somewhere other than storage.googleapis.com."
      )
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("refuses a redirect without a Location header", async () => {
    const fetchFn = fakeFetch(reply(302), reply(200, { body: ZIP }));

    await expect(fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn)).rejects.toThrow(
      "The Go module proxy redirected golang.org/x/net v1.0.0 to somewhere other than storage.googleapis.com."
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["to storage.googleapis.com", STORAGE_URL],
    ["to another host", "https://evil.example/x.zip"],
  ])("refuses a second redirect %s", async (_case, location) => {
    const fetchFn = fakeFetch(
      reply(302, { location: STORAGE_URL }),
      reply(302, { location }),
      reply(200, { body: ZIP })
    );

    await expect(fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn)).rejects.toThrow(
      new Error("The download of golang.org/x/net v1.0.0 was redirected a second time.")
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("names the module and version when the proxy has no such version", async () => {
    await expect(
      fetchModuleZip("golang.org/x/net", "v9.9.9", fakeFetch(reply(404)))
    ).rejects.toThrow(
      new Error("The Go module proxy has no version golang.org/x/net v9.9.9 (HTTP 404).")
    );
  });

  it("names the module and version when the storage download fails", async () => {
    const fetchFn = fakeFetch(reply(302, { location: STORAGE_URL }), reply(403));

    await expect(fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn)).rejects.toThrow(
      new Error("Downloading the zip of golang.org/x/net v1.0.0 failed (HTTP 403).")
    );
  });

  it("fails when the content-length is over 100 MiB without reading the body", async () => {
    const response = reply(200, { contentLength: MAX_BYTES + 1 });
    const arrayBuffer = jest.spyOn(response, "arrayBuffer");

    await expect(fetchModuleZip("golang.org/x/net", "v1.0.0", fakeFetch(response))).rejects.toThrow(
      new Error("The zip of golang.org/x/net v1.0.0 is larger than 100 MiB.")
    );
    expect(response.body.locked).toBe(false);
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it("fails when the content-length of the redirect target is over 100 MiB", async () => {
    const fetchFn = fakeFetch(
      reply(302, { location: STORAGE_URL }),
      reply(200, { contentLength: MAX_BYTES + 1 })
    );

    await expect(fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn)).rejects.toThrow(
      new Error("The zip of golang.org/x/net v1.0.0 is larger than 100 MiB.")
    );
  });

  it("returns a zip of exactly 100 MiB", async () => {
    const fetchFn = fakeFetch({
      ...reply(200, { contentLength: MAX_BYTES }),
      body: zeroStream(MAX_BYTES),
    });

    const bytes = await fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn);

    expect(bytes.length).toBe(MAX_BYTES);
  });

  it("stops reading a body without content-length once it passes 100 MiB", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled <= 110) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchFn = fakeFetch({ ...reply(200), body });

    await expect(fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn)).rejects.toThrow(
      new Error("The zip of golang.org/x/net v1.0.0 is larger than 100 MiB.")
    );
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(110);
  });

  it("stops reading the body of the redirect target once it passes 100 MiB", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled <= 110) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const fetchFn = fakeFetch(reply(302, { location: STORAGE_URL }), { ...reply(200), body });

    await expect(fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn)).rejects.toThrow(
      new Error("The zip of golang.org/x/net v1.0.0 is larger than 100 MiB.")
    );
    expect(pulled).toBeLessThan(110);
  });

  it("reads a response without a body stream and checks its size", async () => {
    const small = fakeFetch({ ...reply(200, { body: ZIP }), body: undefined });
    const large = fakeFetch({
      ...reply(200),
      body: undefined,
      arrayBuffer: async () => new ArrayBuffer(MAX_BYTES + 1),
    });

    const bytes = await fetchModuleZip("golang.org/x/net", "v1.0.0", small);

    expect(bytes.equals(ZIP)).toBe(true);
    await expect(fetchModuleZip("golang.org/x/net", "v1.0.0", large)).rejects.toThrow(
      new Error("The zip of golang.org/x/net v1.0.0 is larger than 100 MiB.")
    );
  });

  it("passes on the error that the request to the proxy fails with", async () => {
    const fetchFn = jest.fn(async (_url: string, _init: FetchInit) => {
      throw new Error("socket hang up");
    });

    await expect(fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn)).rejects.toThrow(
      new Error("socket hang up")
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("passes on the error that the request to the redirect target fails with", async () => {
    const fetchFn = jest
      .fn<Promise<ReturnType<typeof reply>>, [string, FetchInit]>()
      .mockResolvedValueOnce(reply(302, { location: STORAGE_URL }))
      .mockRejectedValueOnce(new Error("socket hang up"));

    await expect(fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn)).rejects.toThrow(
      new Error("socket hang up")
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("returns an empty body as an empty buffer without opening it as a zip", async () => {
    const bytes = await fetchModuleZip("golang.org/x/net", "v1.0.0", fakeFetch(reply(200)));

    expect(bytes.length).toBe(0);
  });

  it("gives every request a 60 second timeout", async () => {
    const timeout = jest.spyOn(AbortSignal, "timeout");
    const fetchFn = fakeFetch(reply(302, { location: STORAGE_URL }), reply(200, { body: ZIP }));

    await fetchModuleZip("golang.org/x/net", "v1.0.0", fetchFn);

    expect(timeout.mock.calls).toEqual([[60_000], [60_000]]);
    expect(fetchFn.mock.calls[0][1].signal).toBe(timeout.mock.results[0].value);
    expect(fetchFn.mock.calls[1][1].signal).toBe(timeout.mock.results[1].value);
  });

  it.each(["../x", "a\nb", "nodot/x", "a.io/x/", "a.io//x", ""])(
    "refuses the module path %j before any request",
    async (path) => {
      const fetchFn = fakeFetch(reply(200, { body: ZIP }));

      await expect(fetchModuleZip(path, "v1.0.0", fetchFn)).rejects.toThrow(
        new Error("The module path is not valid on the Go module proxy.")
      );
      expect(fetchFn).not.toHaveBeenCalled();
    }
  );

  it.each(["1.0.0", "v1.0", "v1.0.0/go.mod", "v1.0.0/../../x", "v1.0.0\n", ""])(
    "refuses the version %j before any request",
    async (version) => {
      const fetchFn = fakeFetch(reply(200, { body: ZIP }));

      await expect(fetchModuleZip("golang.org/x/net", version, fetchFn)).rejects.toThrow(
        new Error("The version is not a valid Go module version.")
      );
      expect(fetchFn).not.toHaveBeenCalled();
    }
  );
});
