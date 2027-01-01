import { describe, expect, spyOn, test } from "bun:test";
import { createThoonClient } from "@thoon-sdk/core";
import {
  createThoonTauriUpdater,
  type TauriCheckLike,
  type TauriDownloadEvent,
  type TauriDownloadProgress,
  tauriUpdaterConfig,
  type ThoonTauriOptions,
} from "./index";

function fakeUpdate(failures: { download?: number; install?: number } = {}) {
  const left = { download: 0, install: 0, ...failures };
  const calls: string[] = [];
  return {
    calls,
    version: "1.4.0",
    body: "Faster",
    async download(onEvent?: (event: TauriDownloadEvent) => void) {
      calls.push("download");
      onEvent?.({ event: "Started", data: { contentLength: 30 } });
      onEvent?.({ event: "Progress", data: { chunkLength: 10 } });
      if (left.download-- > 0) throw "error sending request";
      onEvent?.({ event: "Progress", data: { chunkLength: 20 } });
      onEvent?.({ event: "Finished" });
    },
    async install() {
      calls.push("install");
      if (left.install-- > 0) throw "Permission denied";
    },
    async close() {
      calls.push("close");
      throw new Error("already closed");
    },
  };
}

function setup(check: TauriCheckLike, options: Partial<ThoonTauriOptions> = {}) {
  const requests: { method?: string; path: string; body: string }[] = [];
  const client = createThoonClient({
    org: "acme",
    project: "desktop",
    currentVersion: "1.3.0",
    deviceId: "device-1",
    fetchImpl: async (url, init) => {
      requests.push({ method: init?.method, path: new URL(url).pathname, body: String(init?.body ?? "") });
      return init?.method === "HEAD"
        ? new Response(null, { headers: { "X-Thoon-Min-Version": "1.2.0", "X-Thoon-Skew-Status": "behind" } })
        : Response.json({ accepted: true }, { status: 202 });
    },
  });
  const sleeps: number[] = [];
  const updater = createThoonTauriUpdater({
    check,
    client,
    random: () => 0.5,
    sleep: async (ms) => void sleeps.push(ms),
    ...options,
  });
  return { updater, requests, sleeps };
}

async function available(update: ReturnType<typeof fakeUpdate>, options: Partial<ThoonTauriOptions> = {}) {
  const { updater } = setup(async () => update, options);
  const check = await updater.checkNow();
  if (check.status !== "available") throw new Error(`expected an update, got ${check.status}`);
  return check;
}

describe("checkNow", () => {
  test("sends the device ID, and a time limit", async () => {
    const seen: Parameters<TauriCheckLike>[0][] = [];
    const { updater } = setup(async (options) => {
      seen.push(options);
      return null;
    });
    expect(await updater.checkNow()).toEqual({ status: "current" });
    expect(seen).toEqual([{ headers: { "X-Device-Id": "device-1" }, timeout: 15_000 }]);
  });

  test("tries once more, then says why it failed", async () => {
    let checks = 0;
    const { updater, sleeps } = setup(async () => {
      checks++;
      throw "Could not fetch a valid release JSON from the remote";
    });
    const [a, b] = await Promise.all([updater.checkNow(), updater.checkNow()]);
    expect(a).toEqual({ status: "failed", error: "Could not fetch a valid release JSON from the remote" });
    expect(b).toBe(a);
    expect([checks, sleeps]).toEqual([2, [1500]]);
  });

  test.each([
    ["Download request failed with status: 404 Not Found", 1],
    ["HTTP status client error (403 Forbidden) for url (https://api.thoon.dev/)", 1],
    [new Error("Download request failed with status: 501 Not Implemented"), 1],
    ["Download request failed with status: 408 Request Timeout", 2],
    ["Download request failed with status: 429 Too Many Requests", 2],
    ["HTTP status server error (503 Service Unavailable) for url (https://api.thoon.dev/)", 2],
    ["error sending request for url (https://api.thoon.dev/)", 2],
  ])("%s is tried %d times", async (error, attempts) => {
    let checks = 0;
    const { updater } = setup(async () => {
      checks++;
      throw error;
    });
    expect(await updater.checkNow()).toEqual({ status: "failed", error });
    expect(checks).toBe(attempts);
  });

  test("leaves updates to the store that installed the app", async () => {
    const { updater } = setup(() => Promise.reject(new Error("must not be called")), { installSource: "flatpak" });
    expect(await updater.checkNow()).toEqual({ status: "managed", source: "flatpak" });
  });
});

describe("install", () => {
  test("reports progress, and a second click does not install twice", async () => {
    const progress: TauriDownloadProgress[] = [];
    const update = fakeUpdate();
    const check = await available(update, { onProgress: (now) => progress.push(now) });
    expect(check).toMatchObject({ version: "1.4.0", notes: "Faster" });
    expect(await Promise.all([check.install(), check.install()])).toEqual([{ status: "installed" }, { status: "installed" }]);
    expect(update.calls).toEqual(["download", "install"]);
    expect(progress).toEqual([
      { downloadedBytes: 0, totalBytes: 30 },
      { downloadedBytes: 10, totalBytes: 30 },
      { downloadedBytes: 30, totalBytes: 30 },
    ]);
  });

  test("repeats a broken download from 0", async () => {
    const bytes: number[] = [];
    const update = fakeUpdate({ download: 1 });
    const check = await available(update, { onProgress: ({ downloadedBytes }) => bytes.push(downloadedBytes) });
    expect(await check.install()).toEqual({ status: "installed" });
    expect(bytes).toEqual([0, 10, 0, 10, 30]);
  });

  test("never installs what could not be downloaded, and can be tried again", async () => {
    const update = fakeUpdate({ download: 2 });
    const check = await available(update);
    expect(await check.install()).toEqual({ status: "failed", stage: "download", error: "error sending request" });
    expect(update.calls).toEqual(["download", "download"]);
    expect(await check.install()).toEqual({ status: "installed" });
  });

  test("does not repeat a failed installation by itself", async () => {
    const update = fakeUpdate({ install: 1 });
    const check = await available(update);
    expect(await check.install()).toEqual({ status: "failed", stage: "install", error: "Permission denied" });
    expect(update.calls).toEqual(["download", "install"]);
  });

  test("a dismissed update is closed once and cannot be installed", async () => {
    const update = fakeUpdate();
    const check = await available(update);
    await Promise.all([check.dismiss(), check.dismiss()]);
    await check.dismiss();
    expect(await check.install()).toMatchObject({ status: "failed", error: { message: "The update was dismissed" } });
    expect(update.calls).toEqual(["close"]);
  });

  test.each([false, true])("dismissing during a download closes it afterwards and installs nothing (fails: %p)", async (fails) => {
    const update = fakeUpdate();
    const transfer = Promise.withResolvers<void>();
    update.download = async () => {
      update.calls.push("download");
      await transfer.promise;
      update.calls.push("downloaded");
    };
    const check = await available(update);
    const installing = check.install();
    await Bun.sleep(1);
    const dismissing = check.dismiss();
    await Bun.sleep(1);
    expect(update.calls).toEqual(["download"]);
    if (fails) transfer.reject(new Error("connection lost"));
    else transfer.resolve();
    expect(await installing).toMatchObject({ status: "failed", error: { message: "The update was dismissed" } });
    await dismissing;
    expect(update.calls).toEqual(fails ? ["download", "close"] : ["download", "downloaded", "close"]);
  });

  test("a dismissal from onProgress installs nothing", async () => {
    const update = fakeUpdate();
    const check = await available(update, { onProgress: () => void check.dismiss() });
    expect(await check.install()).toMatchObject({ status: "failed", error: { message: "The update was dismissed" } });
    await check.dismiss();
    expect(update.calls).toEqual(["download", "close"]);
  });

  test("a mistake in onProgress does not stop the update, nor does closing twice", async () => {
    const print = spyOn(console, "error").mockImplementation(() => {});
    try {
      const check = await available(fakeUpdate(), {
        onProgress: () => {
          throw new Error("no progress bar");
        },
      });
      expect(await check.install()).toEqual({ status: "installed" });
      await check.dismiss();
    } finally {
      print.mockRestore();
    }
  });
});

test("reports go to Crash Guard, and the version policy is read", async () => {
  const { updater, requests } = setup(async () => null);
  expect(await updater.reportStart()).toEqual({ status: "accepted" });
  expect(await updater.reportCrash({ error: new Error("x") })).toEqual({ status: "accepted" });
  expect(await updater.getSkewStatus()).toEqual({ minVersion: "1.2.0", status: "behind" });
  expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
    "POST /c/desktop/boot-ok",
    "POST /c/desktop",
    "HEAD /u/acme/desktop/generic.json",
  ]);
});

test("tauriUpdaterConfig has the address from the Tauri docs page", () => {
  const query = "platform={{target}}&arch={{arch}}&currentVersion={{current_version}}";
  const config = tauriUpdaterConfig({ org: "acme", project: "desktop", pubkey: "KEY" });
  expect(config).toEqual({ pubkey: "KEY", endpoints: [`https://api.thoon.dev/u/acme/desktop/latest.json?${query}`] });
  expect(tauriUpdaterConfig({ org: "acme", project: "desktop", channel: "beta", pubkey: "KEY" }).endpoints).toEqual([
    `https://api.thoon.dev/u/acme/desktop/ch/beta/latest.json?${query}`,
  ]);
  expect(
    tauriUpdaterConfig({
      org: "acme",
      project: "desktop",
      channel: "beta",
      feedBaseUrl: "https://updates.acme.com",
      pubkey: "KEY",
    }).endpoints,
  ).toEqual([`https://updates.acme.com/ch/beta/latest.json?${query}`]);
});
