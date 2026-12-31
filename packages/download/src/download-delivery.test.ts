import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { decodeFilenameAttribution, readAttributionFromFilename } from "@thoon-sdk/core/attribution";
import { partAttrs, partPresent } from "@ui-sdk/core/testing";
import { downloadWithAttribution } from "./download";
import { downloadWidgetPrimitive } from "./primitives";
import {
  readAttributionFromCertificateTail,
  readAttributionFromZipTail,
  readInstallerAttribution,
} from "./reader";
import {
  encodeAttributionToken,
  encodeFilenameAttribution,
  sanitizeAttributionPayload,
  sanitizeDownloadFileName,
} from "./stream-metadata";
import { collect, installPage, makePe, makeZip, split } from "./test-fixtures";
import type { AttributionMode, DownloadProgress, FetchLike } from "./types";

const ASSET_URL = "https://api.thoon.dev/r/ast_1?token=t.a.b";
const FOREIGN_URL = "https://cdn.example.net/App.exe";
const CAMPAIGN = { campaign: "hn" };

let page: ReturnType<typeof installPage>;
beforeEach(() => {
  page = installPage();
});
afterEach(() => page.restore());

function serve(bytes: Uint8Array, init: ResponseInit = {}): FetchLike {
  return async () => new Response(split(bytes, 1000), init);
}

const failingFetch: FetchLike = async () => {
  throw new TypeError("Failed to fetch");
};

const forbiddenFetch = async (): Promise<Response> => {
  throw new Error("must not fetch");
};

async function savedBytes(): Promise<Uint8Array> {
  expect(page.clicks).toHaveLength(1);
  const href = page.clicks[0]?.href ?? "";
  expect(href).toStartWith("blob:");
  return new Uint8Array(await (await fetch(href)).arrayBuffer());
}

function makePickedFile(name: string) {
  const chunks: Uint8Array[] = [];
  const state = { aborted: false, closed: false };
  const handle = {
    name,
    createWritable: async () =>
      new WritableStream<Uint8Array>({
        write: (chunk) => void chunks.push(chunk),
        close: () => void (state.closed = true),
        abort: () => void (state.aborted = true),
      }),
  };
  return { handle, chunks, state };
}

describe("filename mode", () => {
  test("lets Thoon name the file and never reads the body", async () => {
    const result = await downloadWithAttribution(ASSET_URL, {
      attribution: CAMPAIGN,
      fileName: "App.exe",
      onProgress: () => {},
      fetchImpl: forbiddenFetch,
    });
    expect(result.delivery).toBe("direct");
    expect(result.attribution).toEqual({ status: "requested", method: "filename", reason: null });
    const link = new URL(page.clicks[0]?.href ?? "");
    expect(link.searchParams.get("token")).toBe("t.a.b");
    expect(link.searchParams.get("thn")).toBe(encodeAttributionToken(CAMPAIGN));
    expect(readAttributionFromFilename(result.fileName)).toEqual(CAMPAIGN);
  });

  test("reports skipped attribution on other origins instead of claiming it", async () => {
    const result = await downloadWithAttribution(FOREIGN_URL, { attribution: CAMPAIGN });
    expect(result.fileName).toBe("App.exe");
    expect(result.attribution).toEqual({ status: "skipped", method: null, reason: "cross-origin-name" });
    expect(page.clicks[0]?.href).toBe(FOREIGN_URL);
  });

  test("leaves the URL alone without attribution, and tags same-origin links", async () => {
    await downloadWithAttribution(ASSET_URL);
    expect(page.clicks[0]?.href).toBe(ASSET_URL);
    const local = await downloadWithAttribution("/files/App.exe", { attribution: CAMPAIGN });
    expect(local.attribution.status).toBe("requested");
    expect(page.clicks[1]).toEqual({
      href: "https://customer.example/files/App.exe",
      download: local.fileName,
    });
  });
});

test("asks only for the tag of this download, not for one that the name already had", async () => {
  const old = encodeFilenameAttribution("App.exe", { ref: "a" });
  const untouched = await downloadWithAttribution(ASSET_URL, { fileName: old });
  expect(untouched).toMatchObject({ fileName: old, attribution: { status: "skipped", reason: "no-attribution" } });
  expect(page.clicks[0]?.href).toBe(ASSET_URL);

  const full = encodeFilenameAttribution(`${"n".repeat(205)}.exe`, { a: "b" });
  expect(decodeFilenameAttribution(full)).toEqual({ a: "b" });
  const tooLong = await downloadWithAttribution(ASSET_URL, { fileName: full, attribution: { campaign: "launch" } });
  expect(tooLong.attribution).toEqual({ status: "skipped", method: null, reason: "name-too-long" });
  expect(page.clicks[1]?.href).toBe(ASSET_URL);

  const replaced = await downloadWithAttribution(ASSET_URL, { fileName: old, attribution: CAMPAIGN });
  expect(readAttributionFromFilename(replaced.fileName)).toEqual(CAMPAIGN);
  expect(new URL(page.clicks[2]?.href ?? "").searchParams.get("thn")).toBe(encodeAttributionToken(CAMPAIGN));
});

test("a ZIP comment of the publisher does not hide the tag in the name", () => {
  const fileName = encodeFilenameAttribution("App.zip", CAMPAIGN);
  expect(readInstallerAttribution({ fileName, tail: makeZip("build=123") })).toEqual(CAMPAIGN);
  expect(readInstallerAttribution({ fileName, tail: makeZip('{"campaign":"zip"}') })).toEqual({ campaign: "zip" });
});

describe("content modes", () => {
  test("auto tags a signed executable through its certificate table and its name", async () => {
    const file = makePe({ certificates: [200] });
    const result = await downloadWithAttribution(FOREIGN_URL, {
      mode: "auto",
      attribution: CAMPAIGN,
      sizeBytes: file.byteLength,
      fetchImpl: serve(file),
    });
    expect(result.attribution).toEqual({ status: "applied", method: "pe-certificate", reason: null });
    expect(result.delivery).toBe("blob");
    const saved = await savedBytes();
    expect(result.bytesWritten).toBe(saved.byteLength);
    expect(readAttributionFromCertificateTail(saved)).toEqual(CAMPAIGN);
    expect(readAttributionFromFilename(page.clicks[0]?.download ?? "")).toEqual(CAMPAIGN);
  });

  test("auto writes the comment of a .zip but not of signed ZIP-based packages", async () => {
    const zip = await downloadWithAttribution("https://cdn.example.net/App.zip", {
      mode: "auto",
      attribution: CAMPAIGN,
      fetchImpl: serve(makeZip("old")),
    });
    expect(zip.attribution.method).toBe("zip-comment");
    expect(readAttributionFromZipTail(await savedBytes())).toEqual(CAMPAIGN);

    page.clicks.length = 0;
    const msix = await downloadWithAttribution("https://cdn.example.net/App.msix", {
      mode: "auto",
      attribution: CAMPAIGN,
      fetchImpl: serve(makeZip()),
    });
    expect(msix.attribution).toEqual({ status: "applied", method: "filename", reason: "unsupported-format" });
    expect(await savedBytes()).toEqual(makeZip());
  });

  test("auto leaves the bytes of unsigned and unsupported files untouched", async () => {
    const cases = [
      { name: "App.exe", bytes: makePe({ certificates: [] }), reason: "unsigned-executable" },
      { name: "App.dmg", bytes: new Uint8Array(9000).fill(7), reason: "unsupported-format" },
      { name: "Empty.pkg", bytes: new Uint8Array(0), reason: "unsupported-format" },
    ] as const;
    for (const { name, bytes, reason } of cases) {
      page.clicks.length = 0;
      const result = await downloadWithAttribution(`https://cdn.example.net/${name}`, {
        mode: "auto",
        attribution: CAMPAIGN,
        fetchImpl: serve(bytes),
      });
      expect(result.attribution).toEqual({ status: "applied", method: "filename", reason });
      expect(await savedBytes()).toEqual(bytes);
    }
  });

  test("explicit modes say when nothing was written", async () => {
    const bytes = new Uint8Array(100).fill(1);
    const run = (mode: AttributionMode, marker?: Uint8Array) =>
      downloadWithAttribution(FOREIGN_URL, { mode, marker, attribution: CAMPAIGN, fetchImpl: serve(bytes) });

    const zip = await run("zip-comment");
    expect(zip.attribution).toEqual({ status: "skipped", method: "zip-comment", reason: "not-a-zip" });
    const marker = await run("marker", new Uint8Array(64).fill(9));
    expect(marker.attribution).toEqual({ status: "skipped", method: "marker", reason: "marker-not-found" });
    const found = await run("marker", new Uint8Array(64).fill(1));
    expect(found.attribution).toEqual({ status: "applied", method: "marker", reason: null });
    const small = await run("marker", new Uint8Array(4));
    expect(small).toMatchObject({ delivery: "direct", attribution: { reason: "marker-too-small" } });
  });

  test("a mistake in onProgress does not stop the download", async () => {
    const print = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await downloadWithAttribution(FOREIGN_URL, {
        mode: "auto",
        attribution: CAMPAIGN,
        fetchImpl: serve(new Uint8Array(10)),
        onProgress: () => {
          throw new Error("ui");
        },
      });
      expect(result).toMatchObject({ delivery: "blob", bytesWritten: 10 });
      expect(print).toHaveBeenCalled();
    } finally {
      print.mockRestore();
    }
  });

  test("throttles progress and always reports the final byte count", async () => {
    const reports: DownloadProgress[] = [];
    const bytes = new Uint8Array(500_000);
    await downloadWithAttribution(FOREIGN_URL, {
      mode: "auto",
      attribution: CAMPAIGN,
      sizeBytes: bytes.byteLength,
      fetchImpl: serve(bytes),
      onProgress: (progress) => reports.push(progress),
    });
    expect(reports.at(-1)).toEqual({ loadedBytes: 500_000, totalBytes: 500_000 });
    expect(reports.length).toBeLessThan(100);
  });
});

describe("a completed download wins over attribution", () => {
  test("falls back to the original URL when CORS blocks the fetch", async () => {
    const foreign = await downloadWithAttribution(FOREIGN_URL, {
      mode: "auto",
      attribution: CAMPAIGN,
      fetchImpl: failingFetch,
    });
    expect(foreign.attribution).toEqual({ status: "skipped", method: null, reason: "fetch-failed" });
    expect(page.clicks[0]?.href).toBe(FOREIGN_URL);

    const thoon = await downloadWithAttribution(ASSET_URL, {
      mode: "auto",
      attribution: CAMPAIGN,
      fetchImpl: failingFetch,
    });
    expect(thoon.attribution).toEqual({ status: "requested", method: "filename", reason: "fetch-failed" });
  });

  test("never buffers past the limit, whether or not the size is known", async () => {
    let produced = 0;
    const endless: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            produced += 1000;
            controller.enqueue(new Uint8Array(1000));
          },
        }),
      );
    const base = { mode: "auto", attribution: CAMPAIGN, fetchImpl: endless, maxBufferedBytes: 50_000 } as const;
    const unknown = await downloadWithAttribution(FOREIGN_URL, base);
    expect(unknown).toMatchObject({ delivery: "direct", attribution: { reason: "too-large" } });
    expect(produced).toBeLessThan(100_000);

    produced = 0;
    const known = await downloadWithAttribution(FOREIGN_URL, { ...base, sizeBytes: 60_000 });
    expect(known.attribution.reason).toBe("too-large");
    expect(produced).toBeLessThan(5_000);
  });

  test("falls back when the connection drops mid-file or a signed file is malformed", async () => {
    const dropping: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new Uint8Array(5000)),
          pull: (controller) => controller.error(new TypeError("network error")),
        }),
      );
    const corrupt = makePe({ certificates: [200] });
    new DataView(corrupt.buffer).setUint32(6000, 3, true);
    for (const fetchImpl of [dropping, serve(corrupt)]) {
      page.clicks.length = 0;
      const result = await downloadWithAttribution(FOREIGN_URL, {
        mode: "auto",
        attribution: CAMPAIGN,
        sizeBytes: corrupt.byteLength,
        fetchImpl,
      });
      expect(result).toMatchObject({ delivery: "direct", attribution: { reason: "stream-failed" } });
      expect(page.clicks.map((click) => click.href)).toEqual([FOREIGN_URL]);
    }
  });

  test("rejects on HTTP errors and aborts without starting another download", async () => {
    const options = { mode: "auto", attribution: CAMPAIGN } as const;
    await expect(
      downloadWithAttribution(FOREIGN_URL, { ...options, fetchImpl: serve(new Uint8Array(1), { status: 404 }) }),
    ).rejects.toThrow("HTTP 404");

    const controller = new AbortController();
    const pending = downloadWithAttribution(FOREIGN_URL, {
      ...options,
      signal: controller.signal,
      fetchImpl: serve(new Uint8Array(1_000_000)),
      onProgress: () => controller.abort(),
    });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(page.clicks).toHaveLength(0);
  });

  test.each([
    "javascript:alert(1)",
    "blob:https://customer.example/x",
    "data:text/html,x",
    "http://cdn.example.net/App.exe",
    "//user:pass@cdn.example.net/App.exe",
    "https://user:pass@cdn.example.net/App.exe",
  ])("rejects %s before touching the page", async (url) => {
    await expect(downloadWithAttribution(url)).rejects.toThrow("must use https://");
    expect(page.clicks).toHaveLength(0);
  });

  test("allows a server on this computer over plain HTTP", async () => {
    await downloadWithAttribution("http://localhost:3000/App.exe");
    expect(page.clicks.map(({ href }) => href)).toEqual(["http://localhost:3000/App.exe"]);
  });
});

describe("file picker", () => {
  test("opens before fetching and streams without buffering", async () => {
    page.restore();
    const order: string[] = [];
    const picked = makePickedFile(encodeFilenameAttribution("App.exe", CAMPAIGN));
    page = installPage({
      showSaveFilePicker: async (opts) => {
        order.push("picker");
        expect(opts).toEqual({ suggestedName: picked.handle.name });
        return picked.handle;
      },
    });
    const bytes = new Uint8Array(20_000).fill(3);
    const result = await downloadWithAttribution(FOREIGN_URL, {
      attribution: CAMPAIGN,
      useFilePicker: true,
      maxBufferedBytes: 1,
      fetchImpl: async () => {
        order.push("fetch");
        return new Response(split(bytes, 1000));
      },
    });
    expect(order).toEqual(["picker", "fetch"]);
    expect(result).toMatchObject({
      delivery: "file-picker",
      bytesWritten: 20_000,
      attribution: { status: "applied", method: "filename" },
    });
    expect(picked.state.closed).toBe(true);
    expect(picked.chunks.length).toBe(20);
    expect(page.clicks).toHaveLength(0);
  });

  test("reports a renamed file, and does nothing when the picker is dismissed", async () => {
    page.restore();
    page = installPage({ showSaveFilePicker: async () => makePickedFile("mine.exe").handle });
    const options = { attribution: CAMPAIGN, useFilePicker: true, fetchImpl: serve(new Uint8Array(10)) };
    const renamed = await downloadWithAttribution(FOREIGN_URL, options);
    expect(renamed.fileName).toBe("mine.exe");
    expect(renamed.attribution).toEqual({ status: "skipped", method: null, reason: "renamed-by-user" });

    page.restore();
    page = installPage({
      showSaveFilePicker: async () => {
        throw new DOMException("The user aborted a request.", "AbortError");
      },
    });
    await expect(
      downloadWithAttribution(FOREIGN_URL, { ...options, fetchImpl: forbiddenFetch }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(page.clicks).toHaveLength(0);
  });
});

test("an abort while the picker is open starts no transfer", async () => {
  page.restore();
  const controller = new AbortController();
  page = installPage({
    showSaveFilePicker: async () => {
      controller.abort();
      return makePickedFile("App.exe").handle;
    },
  });
  const original = globalThis.Worker;
  let workers = 0;
  class CountingWorker extends EventTarget {
    constructor() {
      super();
      workers += 1;
    }
    postMessage() {}
    terminate() {}
  }
  Object.defineProperty(globalThis, "Worker", { value: CountingWorker, configurable: true, writable: true });
  try {
    await expect(
      downloadWithAttribution(FOREIGN_URL, { useFilePicker: true, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    Object.defineProperty(globalThis, "Worker", { value: original, configurable: true, writable: true });
  }
  expect(workers).toBe(0);
  expect(page.clicks).toHaveLength(0);
});

describe("worker transfer", () => {
  test("fetches, tags and reports progress off the main thread", async () => {
    const file = makePe({ certificates: [200] });
    using server = Bun.serve({ port: 0, fetch: () => new Response(file) });
    const mainFetch = globalThis.fetch;
    const reports: DownloadProgress[] = [];
    // Proves the request came from the worker's own global scope.
    globalThis.fetch = Object.assign(forbiddenFetch, { preconnect: mainFetch.preconnect });
    try {
      const result = await downloadWithAttribution(`${server.url}App.exe`, {
        mode: "auto",
        attribution: CAMPAIGN,
        onProgress: (progress) => reports.push(progress),
      });
      expect(result.attribution.method).toBe("pe-certificate");
    } finally {
      globalThis.fetch = mainFetch;
    }
    const saved = await savedBytes();
    expect(readAttributionFromCertificateTail(saved)).toEqual(CAMPAIGN);
    expect(reports.at(-1)?.loadedBytes).toBe(saved.byteLength);
  });

  test("propagates HTTP errors and aborts", async () => {
    using server = Bun.serve({
      port: 0,
      fetch: (request) =>
        request.url.endsWith("missing.exe")
          ? new Response("no", { status: 404 })
          : new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(5000)) })),
    });
    const options = { mode: "auto", attribution: CAMPAIGN } as const;
    await expect(downloadWithAttribution(`${server.url}missing.exe`, options)).rejects.toThrow("HTTP 404");

    const controller = new AbortController();
    const pending = downloadWithAttribution(`${server.url}slow.exe`, {
      ...options,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(page.clicks).toHaveLength(0);
  });

  test("runs on this thread when the page's CSP blocks workers", async () => {
    const original = globalThis.Worker;
    class BlockedWorker extends EventTarget {
      postMessage() {
        queueMicrotask(() => this.dispatchEvent(new Event("error")));
      }
      terminate() {}
    }
    Object.defineProperty(globalThis, "Worker", { value: BlockedWorker, configurable: true, writable: true });
    using server = Bun.serve({ port: 0, fetch: () => new Response(makeZip()) });
    try {
      const result = await downloadWithAttribution(`${server.url}App.zip`, {
        mode: "auto",
        attribution: CAMPAIGN,
      });
      expect(result.attribution).toEqual({ status: "applied", method: "zip-comment", reason: null });
    } finally {
      Object.defineProperty(globalThis, "Worker", { value: original, configurable: true, writable: true });
    }
  });
});

describe("names", () => {
  test("sanitizes names for every desktop OS", () => {
    const cases: [string, string][] = [
      ["../../evil.dmg", "evil.dmg"],
      ["C:\\temp\\App.exe", "App.exe"],
      ['a<b>:"|?*.exe', "a_b______.exe"],
      ["invoice\u202Egpj.exe", "invoicegpj.exe"],
      ["App\r\n\u0085.exe", "App.exe"],
      ["CON", "_CON"],
      ["nul.exe", "_nul.exe"],
      ["Console.exe", "Console.exe"],
      ["App.exe. . ", "App.exe"],
      ["..", "download"],
      ["", "download"],
      ["x\u2028../../evil.exe", "evil.exe"],
      ["a\u2029b.exe", "ab.exe"],
      ["Приложение 2.dmg", "Приложение 2.dmg"],
    ];
    for (const [input, expected] of cases) expect(sanitizeDownloadFileName(input)).toBe(expected);
  });

  test("keeps tagged names within filesystem limits by dropping the last entries", async () => {
    const payload = { campaign: "a".repeat(100), utm_content: "b".repeat(120) };
    const tagged = encodeFilenameAttribution("App-2.4.1-arm64.dmg", payload);
    expect(new TextEncoder().encode(tagged).byteLength).toBeLessThanOrEqual(240);
    expect(decodeFilenameAttribution(tagged)).toEqual({ campaign: payload.campaign });

    const longName = `${"n".repeat(236)}.dmg`;
    expect(encodeFilenameAttribution(longName, CAMPAIGN)).toBe(longName);
    const result = await downloadWithAttribution(ASSET_URL, { fileName: longName, attribution: CAMPAIGN });
    expect(result.attribution).toEqual({ status: "skipped", method: null, reason: "name-too-long" });
  });

  test("ignores non-string attribution values from untyped callers", () => {
    const fromQuery: Record<string, string> = JSON.parse('{"ref":null,"campaign":"hn","n":4}');
    expect(sanitizeAttributionPayload(fromQuery)).toEqual({ campaign: "hn" });
  });
});

describe("download widget", () => {
  const feed = {
    version: "1.0.0",
    assets: ["ast_1", "ast_2"].map((id) => ({
      id,
      platform: "windows",
      arch: "x64",
      kind: "installer",
      variant: null,
      component: null,
      fileName: "App.exe",
      sizeBytes: 100_000,
      url: `https://api.thoon.dev/r/${id}`,
    })),
  };

  async function makeWidget(
    asset: FetchLike,
    options: { mode?: AttributionMode } = {},
    release: () => Response = () => Response.json(feed),
  ) {
    const widget = downloadWidgetPrimitive({
      id: "w",
      feedUrl: "https://api.thoon.dev/u/a/b/generic.json",
      autoFetch: false,
      attribution: CAMPAIGN,
      // The machine running this test may not match the feed's platform.
      defaultSelectedAssetId: "ast_1",
      ...options,
      fetchImpl: (input, init) =>
        String(input).endsWith("generic.json")
          ? Promise.resolve(release())
          : asset(input, init),
    });
    await widget.api.refresh();
    return widget;
  }

  test("downloads natively by default and ends ready", async () => {
    const widget = await makeWidget(forbiddenFetch);
    const result = await widget.api.download();
    expect(widget.get().status).toBe("ready");
    expect(result?.delivery).toBe("direct");
    expect(page.clicks).toHaveLength(1);
    widget.destroy();
  });

  test("content mode ends ready with one click on an object URL", async () => {
    const widget = await makeWidget(serve(new Uint8Array(100_000)), { mode: "auto" });
    const first = widget.api.download();
    expect(widget.api.download()).toBe(first);
    expect(partPresent(widget.part("progress"))).toBe(true);
    expect(partAttrs(widget.part("trigger"))["aria-busy"]).toBe("true");
    expect(partAttrs(widget.part("progress"))["aria-valuenow"]).toBeUndefined();
    expect((await first)?.delivery).toBe("blob");
    expect(widget.get()).toMatchObject({ status: "ready", loadedBytes: 100_000, error: null });
    expect(partAttrs(widget.part("progress"))["aria-valuenow"]).toBe("100");
    await savedBytes();
    widget.destroy();
  });

  test("cancelling is not an error, and destroying stops the transfer", async () => {
    let cancelled = 0;
    const stalled: FetchLike = async () =>
      new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(10)), cancel: () => void (cancelled += 1) }));
    const widget = await makeWidget(stalled, { mode: "zip-comment" });
    const first = widget.api.download();
    await Bun.sleep(5);
    widget.api.cancelDownload();
    expect(await first).toBeNull();
    expect(widget.get()).toMatchObject({ status: "ready", error: null });

    const second = widget.api.download();
    await Bun.sleep(5);
    widget.destroy();
    expect(await second).toBeNull();
    expect(cancelled).toBe(2);
    expect(page.clicks).toHaveLength(0);
  });

  test("loading the feed again keeps a running download visible", async () => {
    const stalled: FetchLike = async () =>
      new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(10)) }));
    let release = () => Response.json(feed);
    const widget = await makeWidget(stalled, { mode: "zip-comment" }, () => release());
    const running = widget.api.download();
    const seen = new Set<string>();
    const unsubscribe = widget.subscribe(() => seen.add(widget.get().status));
    await widget.api.refresh();
    release = () => new Response(null, { status: 503 });
    await widget.api.refresh();
    unsubscribe();
    expect([...seen].filter((status) => status !== "downloading")).toEqual([]);
    expect(widget.get()).toMatchObject({ status: "downloading", error: null });
    expect(partPresent(widget.part("cancel"))).toBe(true);
    widget.api.cancelDownload();
    expect(await running).toBeNull();
    expect(widget.get().status).toBe("ready");
    widget.destroy();
  });

  test("a 204 takes the earlier release away", async () => {
    let release = () => Response.json(feed);
    const widget = await makeWidget(forbiddenFetch, {}, () => release());
    widget.api.highlightAsset("ast_1");
    release = () => new Response(null, { status: 204 });
    await widget.api.refresh();
    expect(widget.get()).toMatchObject({
      status: "ready",
      release: null,
      selectedAssetId: null,
      highlightedAssetId: null,
      noBuildForDevice: true,
      error: null,
    });
    expect(await widget.api.download()).toBeNull();
    expect(widget.get().error).toBe("No build is available for this device");
    expect(page.clicks).toHaveLength(0);
    widget.destroy();
  });

  test("leaves out files that the feed describes wrongly", async () => {
    const [good] = feed.assets;
    const assets = [null, 5, { kind: "full" }, { ...good, id: "number", platform: 7 }, { ...good, sizeBytes: -1, component: 3 }];
    const widget = await makeWidget(forbiddenFetch, {}, () => Response.json({ version: "1.0.0", assets }));
    expect(widget.get()).toMatchObject({ status: "ready", error: null });
    expect(widget.get().release?.assets).toMatchObject([{ id: "ast_1", sizeBytes: 0, component: null }]);
    widget.destroy();

    const invalid = await makeWidget(forbiddenFetch, {}, () => Response.json({ version: 1, assets: [] }));
    expect(invalid.get()).toMatchObject({ status: "error", error: "The answer is not a Thoon update feed" });
    invalid.destroy();
  });

  test("the picker opens from the keyboard, takes focus, and closes on Tab", async () => {
    const widget = await makeWidget(forbiddenFetch);
    const { pickerTrigger, pickerList } = downloadWidgetPrimitive.slots;
    const press = (slot: typeof pickerTrigger | typeof pickerList, name: "pickerTrigger" | "pickerList", key: string) => {
      const event = Object.assign(new Event("keydown", { cancelable: true }), { key });
      const part = widget.part(name);
      Reflect.apply(slot.on?.keydown ?? (() => {}), undefined, [
        event,
        { el: undefined, id: part.id, key: part.key, props: part.props, store: part.store, api: part.api },
      ]);
      return event;
    };

    expect(press(pickerTrigger, "pickerTrigger", "ArrowDown").defaultPrevented).toBe(true);
    expect(widget.get().open).toBe(true);
    const list = partAttrs(widget.part("pickerList"));
    expect(list.tabindex).toBe("-1");
    expect(list["aria-labelledby"]).toBe(partAttrs(widget.part("pickerTrigger")).id);

    let focused = 0;
    const listEl = { focus: () => void (focused += 1) };
    Reflect.apply(pickerList.bind ?? (() => {}), undefined, [listEl, widget.part("pickerList")]);
    expect(focused).toBe(1);

    expect(press(pickerList, "pickerList", "Tab").defaultPrevented).toBe(false);
    expect(widget.get().open).toBe(false);

    // A picker opened by code must not steal focus.
    widget.api.setOpen(true);
    Reflect.apply(pickerList.bind ?? (() => {}), undefined, [listEl, widget.part("pickerList")]);
    expect(focused).toBe(1);
    widget.destroy();
  });
});

test("fixtures stream round-trips", async () => {
  expect(await collect(split(makeZip("x"), 5))).toEqual(makeZip("x"));
});
