import { EventEmitter } from "node:events";
import { describe, expect, spyOn, test } from "bun:test";
import { createThoonClient } from "@thoon-sdk/core";
import { createThoonElectronUpdater, type ThoonElectronOptions } from "./index";

/** Like electron-updater: emits its events before `checkForUpdates` resolves, and `error` before it rejects. */
class FakeUpdater extends EventEmitter {
  feeds: { provider: string; url: string; useMultipleRangeRequest: boolean }[] = [];
  requestHeaders: Record<string, string | string[] | number | undefined> | null = null;
  allowDowngrade = true;
  checks = 0;
  downloads = 0;
  outcomes: (string | null | Error)[] = [null];
  firstDownload: (() => Promise<unknown>) | null = null;
  laterDownload: () => Promise<unknown> = async () => ["file"];

  setFeedURL(feed: { provider: "generic"; url: string; useMultipleRangeRequest: boolean }) {
    this.feeds.push(feed);
  }

  async checkForUpdates() {
    this.checks++;
    const outcome = this.outcomes.length > 1 ? this.outcomes.shift() : this.outcomes[0];
    if (outcome instanceof Error) {
      this.emit("error", outcome);
      throw outcome;
    }
    if (outcome) this.emit("update-available", { version: outcome });
    return { updateInfo: { version: outcome ?? "1.3.0" }, downloadPromise: outcome ? this.firstDownload?.() : null };
  }

  downloadUpdate() {
    this.downloads++;
    return this.laterDownload();
  }
}

class FakeApp extends EventEmitter {
  readonly isPackaged: boolean;

  constructor(isPackaged = true) {
    super();
    this.isPackaged = isPackaged;
  }

  openWindow() {
    const webContents = new EventEmitter();
    this.emit("browser-window-created", {}, { webContents });
    return () => webContents.emit("did-finish-load");
  }
}

function setup(options: Partial<ThoonElectronOptions> = {}, app = new FakeApp()) {
  const autoUpdater = new FakeUpdater();
  const target = new EventEmitter();
  const reports: { path: string; body: Record<string, unknown> }[] = [];
  const errors: unknown[] = [];
  const sleeps: number[] = [];
  const client = createThoonClient({
    org: "acme",
    project: "desktop",
    channel: "stable",
    currentVersion: "1.3.0",
    platform: "darwin",
    deviceId: "device-1",
    licenseKey: "lic_1",
    fetchImpl: async (url, init) => {
      if (init?.method === "HEAD") {
        reports.push({ path: new URL(url).pathname, body: {} });
        return new Response(null, { headers: { "X-Thoon-Min-Version": "1.2.0", "X-Thoon-Skew-Status": "behind" } });
      }
      reports.push({ path: new URL(url).pathname, body: JSON.parse(String(init?.body)) });
      return Response.json({ accepted: true }, { status: 202 });
    },
  });
  const updater = createThoonElectronUpdater({
    autoUpdater,
    app,
    client,
    process: target,
    random: () => 1,
    sleep: async (ms) => void sleeps.push(ms),
    onError: (error) => errors.push(error),
    ...options,
  });
  return { updater, autoUpdater, app, target, reports, errors, sleeps };
}

const settle = () => Bun.sleep(5);
const network = () => new Error("net::ERR_INTERNET_DISCONNECTED");

describe("updates", () => {
  test("points electron-updater at the project and sends one ID with every request", async () => {
    const { updater, autoUpdater } = setup();
    autoUpdater.requestHeaders = { "X-Own": "1" };
    expect(autoUpdater.feeds).toEqual([
      { provider: "generic", url: "https://api.thoon.dev/u/acme/desktop/ch/stable", useMultipleRangeRequest: false },
    ]);
    expect(await updater.checkNow()).toEqual({ status: "current" });
    expect(autoUpdater.requestHeaders).toEqual({
      "X-Own": "1",
      "X-Device-Id": "device-1",
      "X-License-Key": "lic_1",
      "X-Thoon-Version": "1.3.0",
      "X-Thoon-Client-Version": "1.3.0",
    });
  });

  test("passes on what was found and downloaded", async () => {
    const seen: string[] = [];
    const { updater, autoUpdater } = setup({
      onUpdateAvailable: ({ version }) => seen.push(`available ${version}`),
      onUpdateDownloaded: ({ version }) => seen.push(`downloaded ${version}`),
    });
    autoUpdater.outcomes = ["1.4.0"];
    expect(await updater.checkNow()).toEqual({ status: "available", version: "1.4.0" });
    autoUpdater.emit("update-downloaded", { version: "1.4.0" });
    expect(seen).toEqual(["available 1.4.0", "downloaded 1.4.0"]);
  });

  test("calls at the same time share one check", async () => {
    const { updater, autoUpdater } = setup();
    await Promise.all([updater.checkNow(), updater.checkNow()]);
    expect(autoUpdater.checks).toBe(1);
  });

  test("repeats a failed connection, and reports an error only once it gives up", async () => {
    const recovers = setup();
    recovers.autoUpdater.outcomes = [network(), "1.4.0"];
    expect((await recovers.updater.checkNow()).status).toBe("available");
    expect([recovers.errors, recovers.sleeps]).toEqual([[], [1000]]);

    const fails = setup();
    fails.autoUpdater.outcomes = [network()];
    expect((await fails.updater.checkNow()).status).toBe("failed");
    expect([fails.autoUpdater.checks, fails.errors.length, fails.sleeps]).toEqual([3, 1, [1000, 2000]]);
  });

  test.each([
    [Object.assign(new Error("404"), { statusCode: 404 }), 1],
    [Object.assign(new Error("429"), { statusCode: 429 }), 1],
    [Object.assign(new Error("501"), { statusCode: 501 }), 1],
    [Object.assign(new Error("503"), { statusCode: 503 }), 3],
    [Object.assign(new Error("not signed by the application owner"), { code: "ERR_UPDATER_INVALID_SIGNATURE" }), 1],
  ])("%s is tried %d times", async (error, attempts) => {
    const { updater, autoUpdater } = setup();
    autoUpdater.outcomes = [error];
    expect(await updater.checkNow()).toEqual({ status: "failed", error });
    expect(autoUpdater.checks).toBe(attempts);
  });

  test("repeats an automatic download, and never leaves its rejection unhandled", async () => {
    const recovers = setup();
    recovers.autoUpdater.outcomes = ["1.4.0"];
    recovers.autoUpdater.firstDownload = () => Promise.reject(network());
    await recovers.updater.checkNow();
    await settle();
    expect([recovers.autoUpdater.downloads, recovers.errors]).toEqual([1, []]);

    const refused = setup();
    refused.autoUpdater.outcomes = ["1.4.0"];
    refused.autoUpdater.firstDownload = () => Promise.reject(new Error("sha512 checksum mismatch"));
    await refused.updater.checkNow();
    await settle();
    expect([refused.autoUpdater.downloads, refused.errors.length]).toEqual([0, 1]);
  });

  test("reports a download once when two checks share it", async () => {
    const { updater, autoUpdater, errors } = setup();
    const download = Promise.withResolvers<unknown>();
    autoUpdater.outcomes = ["1.4.0"];
    autoUpdater.firstDownload = () => download.promise;
    await updater.checkNow();
    await updater.checkNow();
    download.reject(new Error("sha512 checksum mismatch"));
    await settle();
    expect([autoUpdater.checks, errors.length]).toEqual([2, 1]);

    autoUpdater.firstDownload = () => Promise.reject(new Error("sha512 checksum mismatch"));
    await updater.checkNow();
    await settle();
    expect(errors).toHaveLength(2);
  });

  test("dispose ends a check or download that waits to be repeated, without an error", async () => {
    const checking = setup({ sleep: async () => checking.updater.dispose() });
    checking.autoUpdater.outcomes = [network()];
    expect(await checking.updater.checkNow()).toEqual({ status: "inactive" });
    expect([checking.autoUpdater.checks, checking.errors]).toEqual([1, []]);

    const downloading = setup({ sleep: async () => downloading.updater.dispose() });
    downloading.autoUpdater.outcomes = ["1.4.0"];
    downloading.autoUpdater.firstDownload = () => Promise.reject(network());
    await downloading.updater.checkNow();
    await settle();
    expect([downloading.autoUpdater.downloads, downloading.errors]).toEqual([0, []]);
  });

  test("dispose before the headers are ready starts no check", async () => {
    const { updater, autoUpdater } = setup();
    const check = updater.checkNow();
    updater.dispose();
    expect(await check).toEqual({ status: "inactive" });
    expect([autoUpdater.checks, autoUpdater.requestHeaders]).toEqual([0, null]);
  });

  test("an error of the updater is not a crash of the app", async () => {
    const { autoUpdater, errors, reports } = setup();
    autoUpdater.emit("error", new Error("from a check that the app started itself"));
    await settle();
    expect([errors.length, reports]).toEqual([1, []]);
  });

  test("a store or package manager keeps its updates", async () => {
    const { updater, autoUpdater, app, reports } = setup({ installSource: "homebrew" });
    expect(await updater.checkNow()).toEqual({ status: "managed", source: "homebrew" });
    updater.switchChannel("beta");
    expect([autoUpdater.feeds, autoUpdater.checks]).toEqual([[], 0]);
    app.openWindow()();
    await settle();
    expect(reports.map(({ path }) => path)).toEqual(["/c/desktop/boot-ok"]);
  });
});

test("switching channels changes the feed, not the channel that reports name", async () => {
  const { updater, autoUpdater, reports } = setup();
  updater.switchChannel("beta");
  expect(autoUpdater.feeds.at(-1)?.url).toBe("https://api.thoon.dev/u/acme/desktop/ch/beta");
  expect(autoUpdater.allowDowngrade).toBe(false);
  expect(await updater.getSkewStatus()).toEqual({ minVersion: "1.2.0", status: "behind" });
  await updater.reportStart();
  expect(reports).toMatchObject([
    { path: "/u/acme/desktop/ch/beta/generic.json" },
    { path: "/c/desktop/boot-ok", body: { version: "1.3.0", channel: "stable" } },
  ]);
  expect(() => updater.switchChannel("../stable")).toThrow("channel");
  expect(autoUpdater.feeds).toHaveLength(2);
});

describe("lifecycle", () => {
  test("reports one start, when the first window has loaded", async () => {
    const { app, reports } = setup();
    const finishLoading = app.openWindow();
    await settle();
    expect(reports).toEqual([]);
    finishLoading();
    app.openWindow()();
    await settle();
    expect(reports.map(({ path }) => path)).toEqual(["/c/desktop/boot-ok"]);
  });

  test("watches uncaught exceptions without keeping the app alive", async () => {
    const { target, reports } = setup();
    target.emit("uncaughtExceptionMonitor", new TypeError("broken"), "uncaughtException");
    await settle();
    expect(reports).toMatchObject([{ path: "/c/desktop", body: { errorType: "TypeError", message: "broken" } }]);
    expect(target.eventNames()).toEqual(["uncaughtExceptionMonitor"]);
  });

  test("unhandled rejections are reported only on request, and still printed", async () => {
    const { target, reports } = setup({ reportUnhandledRejections: true });
    const print = spyOn(console, "error").mockImplementation(() => {});
    try {
      target.emit("unhandledRejection", new Error("forgotten await"));
      await settle();
      expect(print).toHaveBeenCalledTimes(1);
    } finally {
      print.mockRestore();
    }
    expect(reports).toMatchObject([{ body: { message: "forgotten await" } }]);
  });

  test("does nothing in development", async () => {
    const { updater, autoUpdater, app, target, reports } = setup({}, new FakeApp(false));
    app.openWindow()();
    expect(await updater.checkNow()).toEqual({ status: "inactive" });
    expect(await updater.reportStart()).toEqual({ status: "disabled" });
    expect([autoUpdater.feeds, autoUpdater.eventNames(), target.eventNames(), reports]).toEqual([[], [], [], []]);
  });

  test("autoReportLifecycle: false leaves reports to the app", async () => {
    const { updater, app, target, reports } = setup({ autoReportLifecycle: false });
    app.openWindow()();
    await settle();
    expect([app.eventNames(), target.eventNames(), reports]).toEqual([[], [], []]);
    expect(await updater.reportStart()).toEqual({ status: "accepted" });
  });

  test("dispose removes only its own listeners", async () => {
    const { updater, autoUpdater, app, target, reports } = setup();
    const own = () => {};
    for (const emitter of [autoUpdater, app, target]) emitter.on("error", own);
    const finishLoading = app.openWindow();
    updater.dispose();
    finishLoading();
    await settle();
    expect(reports).toEqual([]);
    for (const emitter of [autoUpdater, app, target]) {
      expect(emitter.eventNames()).toEqual(["error"]);
      expect(emitter.listeners("error")).toEqual([own]);
    }
    expect(await updater.checkNow()).toEqual({ status: "inactive" });
  });

  test("sends X-Thoon-Client-Version and forwards reportCrash", async () => {
    const { updater, autoUpdater, reports } = setup();
    await updater.checkNow();
    expect(autoUpdater.requestHeaders).toMatchObject({
      "X-Thoon-Version": "1.3.0",
      "X-Thoon-Client-Version": "1.3.0",
    });
    expect(await updater.reportCrash({ error: new Error("boom") })).toEqual({ status: "accepted" });
    expect(reports.at(-1)?.path).toBe("/c/desktop");
  });
});
