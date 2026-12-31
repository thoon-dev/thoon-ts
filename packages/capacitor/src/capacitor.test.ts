import { describe, expect, test } from "bun:test";
import { createThoonClient } from "@thoon-sdk/core";
import {
  capgoUpdaterConfig,
  createThoonCapacitorUpdater,
  fromCapawesomeLiveUpdate,
  fromCapgoUpdater,
} from "./index";

const SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function makeClient(status: number, body?: unknown) {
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
      if (status === 204) return new Response(null, { status: 204 });
      return Response.json(body, { status });
    },
  });
  return { client, seen };
}

const RELEASE = {
  version: "1.4.0",
  channel: "stable",
  releaseId: "rel_140",
  notes: "Bug fixes",
  publishedAt: "2026-12-28T00:00:00Z",
  critical: false,
  assets: [
    {
      id: "ast_1",
      platform: "any",
      arch: "universal",
      kind: "full",
      component: "main",
      fileName: "web-1.4.0.zip",
      sizeBytes: 4096,
      sha256: SHA,
      url: "https://api.thoon.dev/r/ast_1/web-1.4.0.zip",
    },
  ],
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

  test("works with @capgo/capacitor-updater adapter for next and reload installs", async () => {
    const calls: unknown[][] = [];
    const adapter = fromCapgoUpdater({
      download: async (opts) => {
        calls.push(["download", opts]);
        return { id: "cap_140" };
      },
      next: async (opts) => void calls.push(["next", opts]),
      set: async (opts) => void calls.push(["set", opts]),
      notifyAppReady: async () => void calls.push(["ready"]),
    });
    const { client } = makeClient(200, RELEASE);
    const updater = createThoonCapacitorUpdater({ adapter, client });
    expect(updater.manifestUrl).toBe("https://api.thoon.dev/u/acme/mobile/ch/stable/capacitor.json");

    const check = await updater.checkNow();
    expect(check.status).toBe("available");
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
        if (path.endsWith("/boot-ok")) return Response.json({ accepted: true }, { status: 202 });
        return Response.json(RELEASE, { status: 200 });
      },
    });
    const updater = createThoonCapacitorUpdater({ adapter, client });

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

  test("returns current on 204 and managed when installSource is set", async () => {
    const adapter = fromCapgoUpdater({
      download: async () => ({ id: "x" }),
      next: async () => {},
      set: async () => {},
      notifyAppReady: async () => {},
    });
    const { client: currentClient } = makeClient(204);
    expect(await createThoonCapacitorUpdater({ adapter, client: currentClient }).checkNow()).toEqual({
      status: "current",
    });

    const { client: managedClient, seen } = makeClient(200, RELEASE);
    expect(
      await createThoonCapacitorUpdater({ adapter, client: managedClient, installSource: "app-store" }).checkNow(),
    ).toEqual({ status: "managed", source: "app-store" });
    expect(seen).toEqual([]);
  });
});
