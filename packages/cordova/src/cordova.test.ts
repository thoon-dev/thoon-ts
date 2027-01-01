import { describe, expect, test } from "bun:test";
import { createThoonClient } from "@thoon-sdk/core";
import { type CodePushLike, codepushConfig, createThoonCordovaUpdater } from "./index";

function makeClient() {
  const seen: string[] = [];
  const client = createThoonClient({
    org: "acme",
    project: "mobile",
    channel: "stable",
    currentVersion: "1.0.0",
    platform: "any",
    arch: "universal",
    fetchImpl: async (url) => {
      seen.push(new URL(url).pathname);
      return Response.json({ accepted: true }, { status: 202 });
    },
  });
  return { client, seen };
}

describe("@thoon-sdk/cordova", () => {
  test("codepushConfig builds the channel base server URL", () => {
    expect(codepushConfig({ org: "acme", project: "mobile", channel: "beta" })).toEqual({
      serverUrl: "https://api.thoon.dev/u/acme/mobile/ch/beta",
    });
    expect(
      codepushConfig({ org: "acme", project: "mobile", feedBaseUrl: "https://dl.example.com" }),
    ).toEqual({
      serverUrl: "https://dl.example.com",
    });
  });

  test("checks, syncs, and notifies application ready before reportStart", async () => {
    const calls: unknown[][] = [];
    const codePush: CodePushLike = {
      checkForUpdate: async () => {
        calls.push(["checkForUpdate"]);
        return {
          appVersion: "1.4.0",
          label: "v42",
          description: "Bug fixes",
          isMandatory: true,
          packageHash: "abc123",
          packageSize: 4096,
        };
      },
      sync: async (opts) => {
        calls.push(["sync", opts]);
        return 1;
      },
      notifyApplicationReady: async () => {
        calls.push(["notifyApplicationReady"]);
      },
    };
    const { client, seen } = makeClient();
    const updater = createThoonCordovaUpdater({ codePush, client });
    expect(updater.manifestUrl).toBe("https://api.thoon.dev/u/acme/mobile/ch/stable/codepush.json");

    const check = await updater.checkNow();
    expect(check.status).toBe("available");
    if (check.status === "available") {
      expect({
        version: check.version,
        label: check.label,
        notes: check.notes,
        mandatory: check.mandatory,
        packageHash: check.packageHash,
        packageSize: check.packageSize,
      }).toEqual({
        version: "1.4.0",
        label: "v42",
        notes: "Bug fixes",
        mandatory: true,
        packageHash: "abc123",
        packageSize: 4096,
      });
      expect(await check.install({ installMode: 2 })).toEqual({ status: "installed", syncStatus: 1 });
    }
    expect(await updater.reportStart()).toEqual({ status: "accepted" });
    expect(await updater.reportCrash({ error: new Error("boom") })).toEqual({ status: "accepted" });
    expect(calls).toEqual([
      ["checkForUpdate"],
      ["sync", { installMode: 2 }],
      ["notifyApplicationReady"],
    ]);
    expect(seen).toEqual(["/c/mobile/boot-ok", "/c/mobile"]);
  });

  test("returns current when null and managed when installSource is set", async () => {
    let checkCount = 0;
    const codePush: CodePushLike = {
      checkForUpdate: async () => {
        checkCount++;
        return null;
      },
      sync: async () => 0,
      notifyApplicationReady: async () => {},
    };
    const { client } = makeClient();
    expect(await createThoonCordovaUpdater({ codePush, client }).checkNow()).toEqual({ status: "current" });
    expect(checkCount).toBe(1);

    expect(
      await createThoonCordovaUpdater({ codePush, client, installSource: "play-store" }).checkNow(),
    ).toEqual({ status: "managed", source: "play-store" });
    expect(checkCount).toBe(1);
  });

  test("never rejects when checkForUpdate, sync, or notifyApplicationReady throw", async () => {
    const checkErr = new Error("offline");
    const syncErr = new Error("sync failed");
    const { client, seen } = makeClient();

    const failCheck = createThoonCordovaUpdater({
      client,
      codePush: {
        checkForUpdate: async () => {
          throw checkErr;
        },
        sync: async () => 0,
        notifyApplicationReady: async () => {},
      },
    });
    expect(await failCheck.checkNow()).toEqual({ status: "failed", error: checkErr });

    const failSync = createThoonCordovaUpdater({
      client,
      codePush: {
        checkForUpdate: async () => ({ appVersion: "1.4.0" }),
        sync: async () => {
          throw syncErr;
        },
        notifyApplicationReady: async () => {
          throw new Error("ignored");
        },
      },
    });
    const res = await failSync.checkNow();
    expect(res.status).toBe("available");
    if (res.status === "available") {
      expect(await res.install()).toEqual({ status: "failed", error: syncErr });
    }
    expect(await failSync.reportStart()).toEqual({ status: "accepted" });
    expect(seen).toEqual(["/c/mobile/boot-ok"]);
  });

  test("shares concurrent checkNow calls", async () => {
    let calls = 0;
    const { client } = makeClient();
    const updater = createThoonCordovaUpdater({
      client,
      codePush: {
        checkForUpdate: async () => {
          calls++;
          await Promise.resolve();
          return null;
        },
        sync: async () => 0,
        notifyApplicationReady: async () => {},
      },
    });
    const [a, b] = await Promise.all([updater.checkNow(), updater.checkNow()]);
    expect([a, b]).toEqual([{ status: "current" }, { status: "current" }]);
    expect(calls).toBe(1);
  });

  test("passes deploymentKey to codePush.checkForUpdate", async () => {
    let seenKey: string | undefined;
    const { client } = makeClient();
    const updater = createThoonCordovaUpdater({
      client,
      deploymentKey: "dep_beta_123",
      codePush: {
        checkForUpdate: async (key) => {
          seenKey = key;
          return null;
        },
        sync: async () => 0,
        notifyApplicationReady: async () => {},
      },
    });
    expect(await updater.checkNow()).toEqual({ status: "current" });
    expect(seenKey).toBe("dep_beta_123");
  });

  test("does not report installed on UP_TO_DATE or UNKNOWN_ERROR and deduplicates concurrent install", async () => {
    const { client } = makeClient();
    const upToDate = await createThoonCordovaUpdater({
      client,
      codePush: {
        checkForUpdate: async () => ({ appVersion: "1.4.0" }),
        sync: async () => 0,
        notifyApplicationReady: async () => {},
      },
    }).checkNow();
    expect(upToDate.status).toBe("available");
    if (upToDate.status === "available") {
      expect(await upToDate.install()).toEqual({ status: "current", syncStatus: 0 });
    }

    const unknownErr = await createThoonCordovaUpdater({
      client,
      codePush: {
        checkForUpdate: async () => ({ appVersion: "1.4.0" }),
        sync: async () => 3,
        notifyApplicationReady: async () => {},
      },
    }).checkNow();
    expect(unknownErr.status).toBe("available");
    if (unknownErr.status === "available") {
      expect(await unknownErr.install()).toMatchObject({ status: "failed" });
    }

    let syncCalls = 0;
    const concurrent = await createThoonCordovaUpdater({
      client,
      codePush: {
        checkForUpdate: async () => ({ appVersion: "1.4.0" }),
        sync: async () => {
          syncCalls++;
          await Promise.resolve();
          return 1;
        },
        notifyApplicationReady: async () => {},
      },
    }).checkNow();
    expect(concurrent.status).toBe("available");
    if (concurrent.status === "available") {
      const [a, b] = await Promise.all([concurrent.install(), concurrent.install()]);
      expect([a, b]).toEqual([
        { status: "installed", syncStatus: 1 },
        { status: "installed", syncStatus: 1 },
      ]);
      expect(syncCalls).toBe(1);
    }
  });
});
