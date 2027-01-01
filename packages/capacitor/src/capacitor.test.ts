import { describe, expect, test } from "bun:test";
import { createThoonClient } from "@thoon-sdk/core";
import {
  capgoUpdaterConfig,
  createThoonCapacitorUpdater,
  fromCapawesomeLiveUpdate,
  fromCapgoUpdater,
} from "./index";

const SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function makeClient() {
  const seen: string[] = [];
  const client = createThoonClient({
    org: "acme",
    project: "mobile",
    channel: "stable",
    currentVersion: "1.0.0",
    platform: "ios",
    arch: "universal",
    deviceId: "dev_123",
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      seen.push(path);
      if (path.endsWith("/boot-ok")) return Response.json({ accepted: true }, { status: 202 });
      return Response.json({ accepted: true }, { status: 202 });
    },
  });
  return { client, seen };
}

const CAPACITOR_RESPONSE = {
  version: "1.4.0",
  url: "https://api.thoon.dev/r/ast_1/web-1.4.0.zip",
  checksum: SHA,
  releaseId: "rel_140",
  notes: "Bug fixes",
  critical: false,
};

describe("@thoon-sdk/capacitor", () => {
  test("capgoUpdaterConfig builds the channel manifest URL", () => {
    expect(capgoUpdaterConfig({ org: "acme", project: "mobile", channel: "beta" })).toEqual({
      updateUrl: "https://api.thoon.dev/u/acme/mobile/ch/beta/capacitor.json",
    });
    expect(
      capgoUpdaterConfig({ org: "acme", project: "mobile", feedBaseUrl: "https://dl.example.com" }),
    ).toEqual({
      updateUrl: "https://dl.example.com/capacitor.json",
    });
  });

  test("POSTs Capacitor JSON payload to /capacitor.json and works with @capgo/capacitor-updater", async () => {
    const calls: unknown[][] = [];
    const requests: { url: string; method: string; body: Record<string, unknown> }[] = [];
    const adapter = fromCapgoUpdater({
      download: async (opts) => {
        calls.push(["download", opts]);
        return { id: "cap_140" };
      },
      next: async (opts) => void calls.push(["next", opts]),
      set: async (opts) => void calls.push(["set", opts]),
      notifyAppReady: async () => void calls.push(["ready"]),
    });
    const { client } = makeClient();
    const updater = createThoonCapacitorUpdater({
      adapter,
      client,
      platform: "ios",
      versionBuild: "42",
      versionOs: "18.0",
      fetchImpl: async (url, init) => {
        requests.push({
          url,
          method: init?.method ?? "GET",
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return Response.json(CAPACITOR_RESPONSE, { status: 200 });
      },
    });
    expect(updater.manifestUrl).toBe("https://api.thoon.dev/u/acme/mobile/ch/stable/capacitor.json");

    const check = await updater.checkNow();
    expect(check.status).toBe("available");
    expect(requests).toEqual([
      {
        url: "https://api.thoon.dev/u/acme/mobile/ch/stable/capacitor.json",
        method: "POST",
        body: {
          version_name: "1.0.0",
          platform: "ios",
          device_id: "dev_123",
          version_build: "42",
          version_os: "18.0",
          channel: "stable",
        },
      },
    ]);
    if (check.status === "available") {
      expect(await check.install({ when: "next" })).toEqual({ status: "installed", bundleId: "cap_140" });
      expect(await check.install({ when: "reload" })).toEqual({ status: "installed", bundleId: "cap_140" });
    }
    expect(calls).toEqual([
      ["download", { url: "https://api.thoon.dev/r/ast_1/web-1.4.0.zip", version: "1.4.0", checksum: SHA }],
      ["next", { id: "cap_140" }],
      ["download", { url: "https://api.thoon.dev/r/ast_1/web-1.4.0.zip", version: "1.4.0", checksum: SHA }],
      ["set", { id: "cap_140" }],
    ]);
  });

  test("works with @capawesome/capacitor-live-update adapter and notifies ready before reportStart", async () => {
    const calls: unknown[][] = [];
    const adapter = fromCapawesomeLiveUpdate({
      downloadBundle: async (opts) => void calls.push(["downloadBundle", opts]),
      setNextBundle: async (opts) => void calls.push(["setNextBundle", opts]),
      reload: async () => void calls.push(["reload"]),
      ready: async () => void calls.push(["ready"]),
    });
    const { client, seen } = makeClient();
    const updater = createThoonCapacitorUpdater({
      adapter,
      client,
      fetchImpl: async () => Response.json(CAPACITOR_RESPONSE, { status: 200 }),
    });

    const check = await updater.checkNow();
    expect(check.status).toBe("available");
    if (check.status === "available") {
      expect(await check.install({ when: "reload" })).toEqual({ status: "installed", bundleId: "rel_140" });
    }
    expect(await updater.reportStart()).toEqual({ status: "accepted" });
    expect(calls).toEqual([
      [
        "downloadBundle",
        { url: "https://api.thoon.dev/r/ast_1/web-1.4.0.zip", bundleId: "rel_140", artifactType: "zip", checksum: SHA },
      ],
      ["setNextBundle", { bundleId: "rel_140" }],
      ["reload"],
      ["ready"],
    ]);
    expect(seen).toContain("/c/mobile/boot-ok");
  });

  test("handles 204, empty object, 426 manual update, and managed installSource", async () => {
    const adapter = fromCapgoUpdater({
      download: async () => ({ id: "x" }),
      next: async () => {},
      set: async () => {},
      notifyAppReady: async () => {},
    });
    const { client } = makeClient();
    expect(
      await createThoonCapacitorUpdater({
        adapter,
        client,
        fetchImpl: async () => new Response(null, { status: 204 }),
      }).checkNow(),
    ).toEqual({ status: "current" });

    expect(
      await createThoonCapacitorUpdater({
        adapter,
        client,
        fetchImpl: async () => Response.json({}),
      }).checkNow(),
    ).toEqual({ status: "current" });

    expect(
      await createThoonCapacitorUpdater({
        adapter,
        client,
        fetchImpl: async () =>
          Response.json(
            {
              error: {
                code: "MANUAL_UPDATE_REQUIRED",
                details: { minimumVersion: "2.0.0", latestVersion: "2.1.0", notes: "Store update" },
              },
            },
            { status: 426 },
          ),
      }).checkNow(),
    ).toEqual({
      status: "manual_update_required",
      minimumVersion: "2.0.0",
      latestVersion: "2.1.0",
      notes: "Store update",
    });

    let fetched = false;
    expect(
      await createThoonCapacitorUpdater({
        adapter,
        client,
        installSource: "app-store",
        fetchImpl: async () => {
          fetched = true;
          return Response.json(CAPACITOR_RESPONSE);
        },
      }).checkNow(),
    ).toEqual({ status: "managed", source: "app-store" });
    expect(fetched).toBe(false);
  });

  test("fails on 5xx, network error, invalid JSON, or untrusted http:// bundle URL and deduplicates concurrent install", async () => {
    let downloadCalls = 0;
    const adapter = fromCapgoUpdater({
      download: async () => {
        downloadCalls++;
        await Promise.resolve();
        return { id: "cap_140" };
      },
      next: async () => {},
      set: async () => {},
      notifyAppReady: async () => {},
    });
    const { client } = makeClient();

    expect(
      await createThoonCapacitorUpdater({
        adapter,
        client,
        fetchImpl: async () => new Response("server error", { status: 503 }),
      }).checkNow(),
    ).toMatchObject({ status: "failed" });

    expect(
      await createThoonCapacitorUpdater({
        adapter,
        client,
        fetchImpl: async () => {
          throw new Error("network down");
        },
      }).checkNow(),
    ).toMatchObject({ status: "failed" });

    expect(
      await createThoonCapacitorUpdater({
        adapter,
        client,
        fetchImpl: async () => new Response("not-json", { status: 200 }),
      }).checkNow(),
    ).toMatchObject({ status: "failed" });

    expect(
      await createThoonCapacitorUpdater({
        adapter,
        client,
        fetchImpl: async () =>
          Response.json({ version: "1.4.0", url: "http://evil.example/bundle.zip" }, { status: 200 }),
      }).checkNow(),
    ).toMatchObject({ status: "failed" });

    const ok = await createThoonCapacitorUpdater({
      adapter,
      client,
      fetchImpl: async () => Response.json(CAPACITOR_RESPONSE, { status: 200 }),
    }).checkNow();
    expect(ok.status).toBe("available");
    if (ok.status === "available") {
      const [a, b] = await Promise.all([ok.install(), ok.install()]);
      expect([a, b]).toEqual([
        { status: "installed", bundleId: "cap_140" },
        { status: "installed", bundleId: "cap_140" },
      ]);
      expect(downloadCalls).toBe(1);
    }
  });
});
