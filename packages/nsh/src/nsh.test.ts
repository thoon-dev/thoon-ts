import { describe, expect, test } from "bun:test";
import { createThoonClient } from "@thoon-sdk/core";
import { createThoonNshUpdater, type NshUpdate, nshUpdaterConfig, type ThoonNshOptions } from "./index";

const update: NshUpdate = {
  version: "1.4.0",
  notes: "Faster",
  url: "https://api.thoon.dev/r/ast_1/App.zip",
  canInstall: true,
  shell: false,
};

function setup(outcomes: (NshUpdate | null | Error)[], options: Partial<ThoonNshOptions> = {}) {
  const calls: unknown[][] = [];
  const failures = new Set<string>();
  const step = async (...call: unknown[]) => {
    calls.push(call);
    if (failures.has(String(call[0]))) throw new Error(`${call[0]} failed`);
  };
  const sleeps: number[] = [];
  const reports: { path: string; body: Record<string, unknown> }[] = [];
  const client = createThoonClient({
    org: "acme",
    project: "desktop",
    currentVersion: "1.3.0",
    fetchImpl: async (url, init) => {
      reports.push({ path: new URL(url).pathname, body: JSON.parse(String(init?.body)) });
      return Response.json({ accepted: true }, { status: 202 });
    },
  });
  const updater = createThoonNshUpdater({
    client,
    random: () => 0.5,
    sleep: async (ms) => void sleeps.push(ms),
    updater: {
      async checkForUpdate(request) {
        calls.push(["check", request]);
        const outcome = outcomes.length > 1 ? outcomes.shift() : outcomes[0];
        if (outcome instanceof Error) throw outcome;
        return outcome ?? null;
      },
      async downloadUpdate(onProgress, given) {
        onProgress?.({ received: 5, total: 10 });
        await step("download");
        given?.signal?.throwIfAborted();
      },
      installAndRestart: () => step("restart"),
      installOnQuit: () => step("quit"),
    },
    ...options,
  });
  return { updater, calls, failures, sleeps, reports };
}

async function available(options: Partial<ThoonNshOptions> = {}) {
  const context = setup([update], options);
  const check = await context.updater.checkNow();
  if (check.status !== "available") throw new Error(`expected an update, got ${check.status}`);
  context.calls.length = 0;
  return { ...context, check };
}

describe("checkNow", () => {
  test("asks for the manifest that the customer signed, with url and never with channel", async () => {
    const { updater, calls } = setup([null], { channel: "beta", locale: "zh-TW" });
    expect(await updater.checkNow()).toEqual({ status: "current" });
    const url = "https://api.thoon.dev/u/acme/desktop/nsh/beta/latest.json";
    expect(updater.manifestUrl).toBe(url);
    expect(calls).toEqual([["check", { url, locale: "zh-TW" }]]);
    expect(setup([null]).updater.manifestUrl).toBe("https://api.thoon.dev/u/acme/desktop/nsh/latest.json");
  });

  test("gives a link where the app cannot replace itself", async () => {
    const store = { ...update, notes: undefined, canInstall: false, url: "https://apps.apple.com/app/id1" };
    expect(await setup([store]).updater.checkNow()).toEqual({
      status: "open_link",
      version: "1.4.0",
      notes: null,
      shellOnly: false,
      url: "https://apps.apple.com/app/id1",
    });
  });

  test("says when only the installed app is behind", async () => {
    expect(await setup([{ ...update, shell: true }]).updater.checkNow()).toMatchObject({
      status: "available",
      shellOnly: true,
    });
  });

  test("asks once more if the feed changed between manifest and signature", async () => {
    const changed = new Error("the manifest's signature does not match");
    const { updater, calls, sleeps } = setup([changed, update]);
    expect((await updater.checkNow()).status).toBe("available");
    expect([calls.length, sleeps]).toEqual([2, [1500]]);
  });

  test("never gets around a signature that stays wrong", async () => {
    const wrong = new Error("the manifest's signature does not match");
    const { updater, calls } = setup([wrong]);
    const checks = await Promise.all([updater.checkNow(), updater.checkNow()]);
    expect(checks).toEqual([
      { status: "failed", error: wrong },
      { status: "failed", error: wrong },
    ]);
    expect(calls).toHaveLength(2);
  });

  test("leaves updates to the store that installed the app", async () => {
    const { updater, calls } = setup([update], { installSource: "mac-app-store" });
    expect(await updater.checkNow()).toEqual({ status: "managed", source: "mac-app-store" });
    expect(calls).toEqual([]);
  });
});

describe("install", () => {
  test("downloads, then restarts, or waits until the app quits", async () => {
    const received: number[] = [];
    const { check, calls } = await available();
    expect(await check.install({ onProgress: (now) => received.push(now.received) })).toEqual({ status: "installed" });
    expect(await check.install({ when: "quit" })).toEqual({ status: "installed" });
    expect(calls).toEqual([["download"], ["restart"], ["download"], ["quit"]]);
    expect(received).toEqual([5]);
  });

  test("installs nothing after a failed or cancelled download", async () => {
    const { check, calls, failures } = await available();
    failures.add("download");
    expect(await check.install()).toMatchObject({ status: "failed", stage: "download" });
    expect(await check.install({ signal: AbortSignal.abort() })).toEqual({ status: "cancelled" });
    expect(calls).toEqual([["download"]]);
  });

  test("installs nothing when it is cancelled as the download ends", async () => {
    for (const when of ["restart", "quit"] as const) {
      const calls: string[] = [];
      const controller = new AbortController();
      const { check } = await available({
        updater: {
          checkForUpdate: async () => update,
          downloadUpdate: async () => {
            calls.push("download");
            controller.abort();
          },
          installAndRestart: async () => void calls.push("restart"),
          installOnQuit: async () => void calls.push("quit"),
        },
      });
      expect(await check.install({ when, signal: controller.signal })).toEqual({ status: "cancelled" });
      expect(calls).toEqual(["download"]);
    }
  });

  test("says when the app could not be replaced", async () => {
    const { check, failures } = await available();
    failures.add("restart");
    expect(await check.install()).toMatchObject({ status: "failed", stage: "install" });
  });
});

test("reports go to Crash Guard, with the version of a running package if it is given", async () => {
  const { updater, reports } = setup([null]);
  expect(await updater.reportStart({ version: "1.3.2" })).toEqual({ status: "accepted" });
  expect(await updater.reportCrash({ error: new Error("x") })).toEqual({ status: "accepted" });
  expect(reports).toMatchObject([
    { path: "/c/desktop/boot-ok", body: { version: "1.3.2" } },
    { path: "/c/desktop", body: { version: "1.3.0", message: "x" } },
  ]);
});

test("nshUpdaterConfig lets the app choose the address, and pins the key", () => {
  expect(nshUpdaterConfig({ org: "acme", project: "desktop", channel: "beta", publicKey: "a2V5\n" })).toEqual({
    source: "runtime",
    url: "https://api.thoon.dev/u/acme/desktop/nsh/beta/latest.json",
    publicKey: "a2V5",
  });
  expect(
    nshUpdaterConfig({
      org: "acme",
      project: "desktop",
      channels: ["beta", "nightly"],
      feedBaseUrl: "https://dl.example.com",
      publicKey: "a2V5\n",
    }),
  ).toEqual({
    source: "runtime",
    url: "https://dl.example.com/nsh/latest.json",
    channels: {
      beta: "https://dl.example.com/nsh/beta/latest.json",
      nightly: "https://dl.example.com/nsh/nightly/latest.json",
    },
    publicKey: "a2V5",
  });
});

test("checkPackageNow and confirmAndReportStart support nsh 0.9+ OTA package APIs", async () => {
  const calls: string[] = [];
  const reports: string[] = [];
  const client = createThoonClient({
    org: "acme",
    project: "desktop",
    currentVersion: "1.3.0",
    fetchImpl: async (url) => {
      reports.push(new URL(url).pathname);
      return Response.json({ accepted: true }, { status: 202 });
    },
  });
  const updater = createThoonNshUpdater({
    client,
    random: () => 0.5,
    sleep: async () => {},
    updater: {
      checkForUpdate: async () => null,
      downloadUpdate: async () => {},
      installAndRestart: async () => {},
      installOnQuit: async () => {},
      checkForPackage: async () => {
        calls.push("checkPackage");
        return update;
      },
      downloadPackage: async () => void calls.push("downloadPackage"),
      applyPackage: async ({ when } = {}) => void calls.push(`applyPackage:${when}`),
      confirmPackage: async () => void calls.push("confirmPackage"),
    },
  });

  const check = await updater.checkPackageNow();
  expect(check.status).toBe("available");
  if (check.status === "available") {
    expect(await check.install({ when: "quit" })).toEqual({ status: "installed" });
  }
  expect(await updater.confirmAndReportStart()).toEqual({ status: "accepted" });
  expect(calls).toEqual(["checkPackage", "downloadPackage", "applyPackage:quit", "confirmPackage"]);
  expect(reports).toEqual(["/c/desktop/boot-ok"]);
});
