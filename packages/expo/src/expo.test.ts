import { describe, expect, test } from "bun:test";
import { createThoonClient } from "@thoon-sdk/core";
import { createThoonExpoUpdater, type ExpoUpdatesLike, expoUpdatesConfig } from "./index";

function makeClient(onFetch?: (path: string) => Response) {
  const seen: string[] = [];
  const client = createThoonClient({
    org: "acme",
    project: "mobile",
    channel: "stable",
    currentVersion: "1.0.0",
    platform: "any",
    arch: "universal",
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      seen.push(path);
      if (onFetch) return onFetch(path);
      return Response.json({ accepted: true }, { status: 202 });
    },
  });
  return { client, seen };
}

describe("@thoon-sdk/expo", () => {
  test("expoUpdatesConfig builds the channel manifest URL", () => {
    expect(expoUpdatesConfig({ org: "acme", project: "mobile", channel: "beta" })).toEqual({
      url: "https://api.thoon.dev/u/acme/mobile/ch/beta/expo.json",
    });
    expect(
      expoUpdatesConfig({ org: "acme", project: "mobile", feedBaseUrl: "https://dl.example.com" }),
    ).toEqual({
      url: "https://dl.example.com/expo.json",
    });
  });

  test("checks, fetches, and reloads through ExpoUpdatesLike", async () => {
    const calls: string[] = [];
    const updates: ExpoUpdatesLike = {
      checkForUpdateAsync: async () => {
        calls.push("check");
        return { isAvailable: true, manifest: { id: "upd_140" } };
      },
      fetchUpdateAsync: async () => {
        calls.push("fetch");
        return { isNew: true, manifest: { id: "upd_140" } };
      },
      reloadAsync: async () => {
        calls.push("reload");
      },
    };
    const { client, seen } = makeClient();
    const updater = createThoonExpoUpdater({ updates, client });
    expect(updater.manifestUrl).toBe("https://api.thoon.dev/u/acme/mobile/ch/stable/expo.json");

    const check = await updater.checkNow();
    expect(check.status).toBe("available");
    if (check.status === "available") {
      expect(check.manifestId).toBe("upd_140");
      expect(await check.install({ when: "next" })).toEqual({ status: "installed", manifestId: "upd_140" });
      expect(await check.install({ when: "reload" })).toEqual({ status: "installed", manifestId: "upd_140" });
    }
    expect(await updater.reportStart()).toEqual({ status: "accepted" });
    expect(await updater.reportCrash({ error: new Error("boom") })).toEqual({ status: "accepted" });
    expect(calls).toEqual(["check", "fetch", "fetch", "reload"]);
    expect(seen).toEqual(["/c/mobile/boot-ok", "/c/mobile"]);
  });

  test("returns current when unavailable or not new, and managed when installSource is set", async () => {
    let checkCount = 0;
    const updates: ExpoUpdatesLike = {
      checkForUpdateAsync: async () => {
        checkCount++;
        return { isAvailable: false };
      },
      fetchUpdateAsync: async () => ({ isNew: false }),
      reloadAsync: async () => {},
    };
    const { client } = makeClient();
    expect(await createThoonExpoUpdater({ updates, client }).checkNow()).toEqual({ status: "current" });
    expect(checkCount).toBe(1);

    expect(
      await createThoonExpoUpdater({ updates, client, installSource: "app-store" }).checkNow(),
    ).toEqual({ status: "managed", source: "app-store" });
    expect(checkCount).toBe(1);
  });

  test("never rejects when checkForUpdateAsync, fetchUpdateAsync, or reloadAsync throw", async () => {
    const checkErr = new Error("offline");
    const fetchErr = new Error("disk full");
    const reloadErr = new Error("cannot reload");

    const { client } = makeClient();
    const failCheck = createThoonExpoUpdater({
      client,
      updates: {
        checkForUpdateAsync: async () => {
          throw checkErr;
        },
        fetchUpdateAsync: async () => ({ isNew: false }),
        reloadAsync: async () => {},
      },
    });
    expect(await failCheck.checkNow()).toEqual({ status: "failed", error: checkErr });

    const failFetch = createThoonExpoUpdater({
      client,
      updates: {
        checkForUpdateAsync: async () => ({ isAvailable: true, manifest: { id: "u1" } }),
        fetchUpdateAsync: async () => {
          throw fetchErr;
        },
        reloadAsync: async () => {},
      },
    });
    const fetchRes = await failFetch.checkNow();
    expect(fetchRes.status).toBe("available");
    if (fetchRes.status === "available") {
      expect(await fetchRes.install()).toEqual({ status: "failed", stage: "fetch", error: fetchErr });
    }

    const failReload = createThoonExpoUpdater({
      client,
      updates: {
        checkForUpdateAsync: async () => ({ isAvailable: true, manifest: { id: "u2" } }),
        fetchUpdateAsync: async () => ({ isNew: true, manifest: { id: "u2" } }),
        reloadAsync: async () => {
          throw reloadErr;
        },
      },
    });
    const reloadRes = await failReload.checkNow();
    expect(reloadRes.status).toBe("available");
    if (reloadRes.status === "available") {
      expect(await reloadRes.install({ when: "reload" })).toEqual({
        status: "failed",
        stage: "reload",
        error: reloadErr,
      });
    }
  });

  test("shares concurrent checkNow calls", async () => {
    let calls = 0;
    const { client } = makeClient();
    const updater = createThoonExpoUpdater({
      client,
      updates: {
        checkForUpdateAsync: async () => {
          calls++;
          await Promise.resolve();
          return { isAvailable: false };
        },
        fetchUpdateAsync: async () => ({ isNew: false }),
        reloadAsync: async () => {},
      },
    });
    const [a, b] = await Promise.all([updater.checkNow(), updater.checkNow()]);
    expect([a, b]).toEqual([{ status: "current" }, { status: "current" }]);
    expect(calls).toBe(1);
  });

  test("returns current when fetchUpdateAsync reports isNew: false and deduplicates concurrent install", async () => {
    const { client } = makeClient();
    const notNew = await createThoonExpoUpdater({
      client,
      updates: {
        checkForUpdateAsync: async () => ({ isAvailable: true, manifest: { id: "u1" } }),
        fetchUpdateAsync: async () => ({ isNew: false }),
        reloadAsync: async () => {},
      },
    }).checkNow();
    expect(notNew.status).toBe("available");
    if (notNew.status === "available") {
      expect(await notNew.install()).toEqual({ status: "current" });
    }

    let fetchCalls = 0;
    const concurrent = await createThoonExpoUpdater({
      client,
      updates: {
        checkForUpdateAsync: async () => ({ isAvailable: true, manifest: { id: "u2" } }),
        fetchUpdateAsync: async () => {
          fetchCalls++;
          await Promise.resolve();
          return { isNew: true, manifest: { id: "u2" } };
        },
        reloadAsync: async () => {},
      },
    }).checkNow();
    expect(concurrent.status).toBe("available");
    if (concurrent.status === "available") {
      const [a, b] = await Promise.all([concurrent.install(), concurrent.install()]);
      expect([a, b]).toEqual([
        { status: "installed", manifestId: "u2" },
        { status: "installed", manifestId: "u2" },
      ]);
      expect(fetchCalls).toBe(1);
    }
  });
});
