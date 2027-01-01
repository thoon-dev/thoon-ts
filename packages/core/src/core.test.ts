import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  feedUrls,
  isTrustedUrl,
  normalizeArch,
  normalizePlatform,
  parseChangelog,
  parseRelease,
  readSkew,
  selectAsset,
  shouldRetryStatus,
} from "./feed";
import {
  decodeFilenameAttribution,
  formatAttributionTag,
  readAttributionFromFilename,
  splitFileExtension,
} from "./filename-attribution";
import {
  checkCompatibility,
  compareVersions,
  createThoonClient,
  derivePrivacyDeviceId,
  type KeyValueStorage,
  readInstallAttribution,
  type ThoonClientOptions,
  ThoonSdkError,
} from "./index";
import { createNodeClient, detectInstallSource, downloadVerifiedToFile, fileStorage } from "./node";
import { memoryStorage } from "./storage";
import { createCheckRunner, retryAsync } from "./wrapper";

const asset = {
  id: "ast_1",
  platform: "darwin",
  arch: "aarch64",
  kind: "full",
  variant: "default",
  component: "main",
  fileName: "App.zip",
  sizeBytes: 10,
  sha512: null,
  sha256: "ab",
  sha1: null,
  edSignature: null,
  minisignSignature: null,
  url: "https://api.thoon.dev/r/ast_1/App.zip?token=t",
};
const release = {
  version: "1.4.0",
  channel: "stable",
  releaseId: "rel_1",
  notes: "Faster",
  publishedAt: "2026-12-20T00:00:00.000Z",
  critical: false,
  minimumSelfUpdateVersion: null,
  requiresManualUpdateBelow: null,
  assets: [asset],
};

const json = (body: unknown, init?: ResponseInit) => Response.json(body, init);
const empty = (status: number, headers?: Record<string, string>) => new Response(null, { status, headers });
const accepted = () => json({ accepted: true }, { status: 202 });
const offline = () => {
  throw new TypeError("fetch failed");
};

interface Call {
  url: URL;
  method: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/** A client whose requests are answered in order. The last answer repeats. */
function setup(answers: (() => Response | Promise<Response>)[], options: Partial<ThoonClientOptions> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const clock = { now: 1_766_500_000_000 };
  const queue = [...answers];
  const client = createThoonClient({
    org: "acme",
    project: "desktop",
    currentVersion: "1.3.0",
    platform: "darwin",
    arch: "arm64",
    now: () => clock.now,
    random: () => 1,
    sleep: async (ms) => void sleeps.push(ms),
    fetchImpl: async (url, init) => {
      calls.push({
        url: new URL(url),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : {},
      });
      const answer = queue.length > 1 ? queue.shift() : queue[0];
      if (!answer) throw new Error("no answer left");
      return answer();
    },
    ...options,
  });
  return { client, calls, sleeps, clock, answer: (...next: typeof answers) => void queue.splice(0, queue.length, ...next) };
}

describe("options", () => {
  const base = { org: "acme", project: "desktop", currentVersion: "1.0.0" };

  test.each([
    { baseUrl: "http://api.thoon.dev" },
    { baseUrl: "https://user:pass@api.thoon.dev" },
    { baseUrl: "nonsense" },
    { feedBaseUrl: "http://updates.acme.com" },
    { org: " " },
    { currentVersion: "" },
    { channel: "../stable" },
    { licenseKey: "key\r\nX-Evil: 1" },
    { deviceId: "a b" },
  ])("refuses %o", (bad) => {
    expect(() => createThoonClient({ ...base, ...bad })).toThrow(ThoonSdkError);
  });

  test("addresses follow the API, and a custom domain leaves out workspace and project", () => {
    const own = createThoonClient(base);
    expect(own.urls().base).toBe("https://api.thoon.dev/u/acme/desktop");
    expect(own.urls("beta").base).toBe("https://api.thoon.dev/u/acme/desktop/ch/beta");
    expect(own.urls().nshManifest).toBe("https://api.thoon.dev/u/acme/desktop/nsh/latest.json");
    expect(own.urls("beta").nshManifest).toBe("https://api.thoon.dev/u/acme/desktop/nsh/beta/latest.json");
    expect(own.urls().capacitorManifest).toBe("https://api.thoon.dev/u/acme/desktop/capacitor.json");
    expect(own.urls("beta").capacitorManifest).toBe("https://api.thoon.dev/u/acme/desktop/ch/beta/capacitor.json");
    expect(own.urls().expoManifest).toBe("https://api.thoon.dev/u/acme/desktop/expo.json");
    expect(own.urls("beta").expoManifest).toBe("https://api.thoon.dev/u/acme/desktop/ch/beta/expo.json");
    expect(own.urls().codepushManifest).toBe("https://api.thoon.dev/u/acme/desktop/codepush.json");
    expect(own.urls("beta").codepushManifest).toBe("https://api.thoon.dev/u/acme/desktop/ch/beta/codepush.json");
    expect(own.urls().githubReleasesManifest).toBe("https://api.thoon.dev/u/acme/desktop/github-releases.json");
    expect(own.urls("beta").githubReleasesManifest).toBe("https://api.thoon.dev/u/acme/desktop/ch/beta/github-releases.json");
    expect(own.urls().autoupdaterNetManifest).toBe("https://api.thoon.dev/u/acme/desktop/autoupdater.xml");
    expect(own.urls("beta").update4jManifest).toBe("https://api.thoon.dev/u/acme/desktop/ch/beta/update4j.xml");
    expect(own.crashWebhookUrl("sentry")).toBe("https://api.thoon.dev/c/desktop/ingest/sentry?org=acme");
    expect(own.crashWebhookUrl("Sentry")).toBe("https://api.thoon.dev/c/desktop/ingest/sentry?org=acme");
    expect(own.crashWebhookUrl("/bugsnag/")).toBe("https://api.thoon.dev/c/desktop/ingest/bugsnag?org=acme");
    expect(() => own.crashWebhookUrl("a/b")).toThrow("provider");
    expect(() => own.urls("a/b")).toThrow("channel");

    const custom = createThoonClient({ ...base, feedBaseUrl: "https://updates.acme.com/", channel: "beta" });
    expect(custom.urls().base).toBe("https://updates.acme.com/ch/beta");
    expect(custom.urls().nshManifest).toBe("https://updates.acme.com/nsh/beta/latest.json");
    expect(custom.urls().capacitorManifest).toBe("https://updates.acme.com/ch/beta/capacitor.json");
    expect(custom.urls().expoManifest).toBe("https://updates.acme.com/ch/beta/expo.json");
    expect(custom.urls().codepushManifest).toBe("https://updates.acme.com/ch/beta/codepush.json");
    expect(custom.urls().githubReleasesManifest).toBe("https://updates.acme.com/ch/beta/github-releases.json");
    expect(custom.urls().autoupdaterNetManifest).toBe("https://updates.acme.com/ch/beta/autoupdater.xml");
    expect(custom.urls().update4jManifest).toBe("https://updates.acme.com/ch/beta/update4j.xml");
    expect(custom.crashWebhookUrl("sentry")).toBe("https://api.thoon.dev/c/desktop/ingest/sentry?org=acme");
  });
});

describe("checkUpdate", () => {
  test("asks for this computer and returns the release, its file and the version policy", async () => {
    const { client, calls } = setup([
      () => json(release, { headers: { "X-Thoon-Min-Version": "1.2.0", "X-Thoon-Skew-Status": "behind" } }),
    ], { licenseKey: "lic_1", deviceId: "device-1" });
    expect(await client.checkUpdate()).toMatchObject({
      status: "available",
      release: { version: "1.4.0", notes: "Faster" },
      asset: { id: "ast_1" },
      fromCache: false,
      skew: { minVersion: "1.2.0", status: "behind" },
    });
    const [call] = calls;
    expect(call?.url.pathname).toBe("/u/acme/desktop/generic.json");
    expect(Object.fromEntries(call?.url.searchParams ?? [])).toEqual({
      platform: "darwin",
      arch: "aarch64",
      currentVersion: "1.3.0",
    });
    expect(call?.headers.get("X-Device-Id")).toBe("device-1");
    expect(call?.headers.get("X-License-Key")).toBe("lic_1");

    await client.checkUpdate({ channel: "beta" });
    expect(calls[1]?.url.pathname).toBe("/u/acme/desktop/ch/beta/generic.json");
  });

  test("204 is current, and an unknown policy status is left out", async () => {
    const { client } = setup([
      () => empty(204, { "X-Thoon-Min-Version": "1.0.0", "X-Thoon-Skew-Status": "brand_new" }),
    ]);
    expect(await client.checkUpdate()).toEqual({
      status: "current",
      fromCache: false,
      skew: { minVersion: "1.0.0", status: null },
    });
  });

  test("sends the ETag again, and 304 repeats the answer it belongs to", async () => {
    const storage = memoryStorage();
    const first = setup([() => json(release, { headers: { ETag: '"a"' } }), () => empty(304)], { storage });
    await first.client.checkUpdate();
    expect(await first.client.checkUpdate()).toMatchObject({ status: "available", fromCache: false });
    expect(first.calls.map(({ headers }) => headers.get("If-None-Match"))).toEqual([null, '"a"']);

    // After an update the address differs, so the old answer is not used
    const updated = setup([() => empty(204)], { storage, currentVersion: "1.4.0" });
    await updated.client.checkUpdate();
    expect(updated.calls[0]?.headers.get("If-None-Match")).toBeNull();
  });

  test("a 304 without an earlier answer, or without its ETag, is not trusted", async () => {
    const { client } = setup([() => empty(304)]);
    expect(await client.checkUpdate()).toMatchObject({ status: "unreachable", error: { code: "invalid_response" } });

    const untagged = setup([() => json(release), () => empty(304)]);
    expect((await untagged.client.checkUpdate()).status).toBe("available");
    expect(await untagged.client.checkUpdate()).toMatchObject({
      status: "unreachable",
      lastKnown: { version: "1.4.0" },
      error: { code: "invalid_response" },
    });
  });

  test("offline, the last answer is only information, never an available update", async () => {
    const { client, clock, answer } = setup([() => json(release)]);
    await client.checkUpdate();
    const checkedAtMs = clock.now;
    clock.now += 60_000;
    answer(offline);
    expect(await client.checkUpdate()).toMatchObject({
      status: "unreachable",
      fromCache: true,
      lastKnown: { version: "1.4.0", checkedAtMs },
      error: { code: "network" },
    });

    // Halted: Thoon has nothing newer any more, so it is forgotten
    answer(() => empty(204));
    await client.checkUpdate();
    answer(offline);
    expect(await client.checkUpdate()).toMatchObject({ status: "unreachable", fromCache: false, lastKnown: null });
  });

  test("repeats 5xx with growing waits, at most three attempts by default", async () => {
    const { client, calls, sleeps } = setup([() => empty(503)]);
    expect(await client.checkUpdate()).toMatchObject({ status: "unreachable", error: { status: 503 } });
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([500, 1000]);
    await client.checkUpdate({ retries: 0 });
    expect(calls).toHaveLength(4);
  });

  test.each([
    [Number.NaN, 3],
    [Number.POSITIVE_INFINITY, 6],
    [Number.NEGATIVE_INFINITY, 1],
    [-3, 1],
    [1.9, 2],
    [99, 6],
  ])("retries: %d makes %d requests", async (retries, requests) => {
    let left = 20;
    const { client, calls } = setup([() => empty(left-- > 0 ? 503 : 404)]);
    await client.checkUpdate({ retries });
    expect(calls).toHaveLength(requests);
  });

  test.each([Number.POSITIVE_INFINITY, 1e12, Number.NaN, -1])("timeoutMs: %d still sends the request", async (timeoutMs) => {
    const { client } = setup([() => empty(204)]);
    expect((await client.checkUpdate({ timeoutMs })).status).toBe("current");
  });

  test("waits for a short Retry-After and returns a long one instead of hanging", async () => {
    const short = setup([() => empty(429, { "Retry-After": "3" }), () => empty(204)]);
    expect((await short.client.checkUpdate()).status).toBe("current");
    expect(short.sleeps).toEqual([3000]);

    const date = setup([() => empty(503, { "Retry-After": new Date(1_766_500_004_000).toUTCString() }), () => empty(204)]);
    await date.client.checkUpdate();
    expect(date.sleeps).toEqual([4000]);

    const long = setup([() => empty(429, { "Retry-After": "75" })]);
    expect(await long.client.checkUpdate()).toMatchObject({ status: "unreachable", error: { retryAfterMs: 75_000 } });
    expect([long.calls.length, long.sleeps]).toEqual([1, []]);
  });

  test("a wrong project or license is refused at once, with the server's code", async () => {
    const { client, calls } = setup([() => json({ error: { code: "NOT_FOUND", message: "x" } }, { status: 404 })]);
    expect(await client.checkUpdate()).toMatchObject({
      status: "refused",
      error: { status: 404, serverCode: "NOT_FOUND", message: "Thoon answered 404 NOT_FOUND" },
    });
    expect(calls).toHaveLength(1);
  });

  test("426 and a feed on another server both lead to a manual update", async () => {
    const details = { minimumVersion: "2.0.0", latestVersion: "2.4.1", notes: "Download it" };
    const answered = setup([() => json({ error: { code: "MANUAL_UPDATE_REQUIRED", details } }, { status: 426 })]);
    expect(await answered.client.checkUpdate()).toMatchObject({ status: "manual_update_required", ...details });

    const exported = setup([() => json({ ...release, minimumSelfUpdateVersion: "1.3.5" })]);
    expect(await exported.client.checkUpdate()).toMatchObject({
      status: "manual_update_required",
      minimumVersion: "1.3.5",
      latestVersion: "1.4.0",
    });
  });

  test("never offers the same or an older version", async () => {
    for (const version of ["1.3.0", "1.2.9", "1.3.0-beta.1"]) {
      const { client } = setup([() => json({ ...release, version })]);
      expect((await client.checkUpdate()).status).toBe("current");
    }
  });

  test("a login page is no answer, and files with an unsafe address are left out", async () => {
    const portal = setup([() => new Response("<html>Sign in</html>")]);
    expect(await portal.client.checkUpdate()).toMatchObject({ status: "unreachable", error: { code: "invalid_response" } });
    expect(portal.calls).toHaveLength(1);

    const unsafe = setup([() => json({ ...release, assets: [{ ...asset, url: "http://cdn.test/App.zip" }, 5] })]);
    expect(await unsafe.client.checkUpdate()).toMatchObject({ status: "available", asset: null, release: { assets: [] } });
  });

  test("picks the main app for this computer, exact before universal", async () => {
    const assets = [
      { ...asset, id: "windows", platform: "windows" },
      { ...asset, id: "delta", kind: "delta" },
      { ...asset, id: "helper", component: "cli" },
      { ...asset, id: "universal", arch: "universal" },
      { ...asset, id: "dmg", variant: "dmg" },
      { ...asset, id: "exact" },
    ];
    const pick = async (options: Partial<ThoonClientOptions>) => {
      const check = await setup([() => json({ ...release, assets })], options).client.checkUpdate();
      return check.status === "available" ? check.asset?.id : check.status;
    };
    expect(await pick({})).toBe("exact");
    expect(await pick({ arch: "x64" })).toBe("universal");
    expect(await pick({ platform: "linux" })).toBeUndefined();
    expect(await pick({ platform: undefined })).toBeUndefined();
  });

  test("a release that is only a command-line tool gives that tool's file", async () => {
    const assets = [
      { ...asset, id: "windows", component: "cli", platform: "windows" },
      { ...asset, id: "universal", component: "cli", arch: "universal" },
      { ...asset, id: "exact", component: "cli" },
      { ...asset, id: "helper", component: "helper" },
    ];
    const { client } = setup([() => json({ ...release, assets })]);
    expect(await client.checkUpdate()).toMatchObject({ status: "available", asset: { id: "exact" } });
    const other = setup([() => json({ ...release, assets: assets.slice(3) })]);
    expect(await other.client.checkUpdate()).toMatchObject({ status: "available", asset: null });
  });

  test("calls at the same time share one request, other channels do not", async () => {
    const { client, calls } = setup([() => empty(204)]);
    await Promise.all([client.checkUpdate(), client.checkUpdate(), client.checkUpdate({ channel: "beta" })]);
    expect(calls).toHaveLength(2);
    await client.checkUpdate();
    expect(calls).toHaveLength(3);
  });

  test("gives up on a server that never answers", async () => {
    const { client } = setup([], {
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    });
    expect(await client.checkUpdate({ timeoutMs: 5, retries: 0 })).toMatchObject({
      status: "unreachable",
      error: { code: "timeout" },
    });
  });

  test("a broken storage does not break the check", async () => {
    const broken = () => {
      throw new Error("disk full");
    };
    const { client, calls } = setup([() => json(release)], { storage: { get: broken, set: broken, delete: broken } });
    expect((await client.checkUpdate()).status).toBe("available");
    // An ID that cannot be kept would be a new device at every start
    expect(calls[0]?.headers.has("X-Device-Id")).toBe(false);
  });
});

describe("redirects", () => {
  const secrets = { licenseKey: "lic_secret", deviceId: "device-1" };
  const seen = ({ headers }: Pick<Request, "headers">) => [headers.get("X-License-Key"), headers.get("X-Device-Id")];

  test("another server never gets the license key or the device ID, the same one does", async () => {
    const other: Request[] = [];
    const own: Request[] = [];
    using target = Bun.serve({
      port: 0,
      fetch: (request) => {
        other.push(request.clone());
        return json(release);
      },
    });
    using source = Bun.serve({
      port: 0,
      fetch: (request) => {
        own.push(request.clone());
        return new URL(request.url).pathname === "/moved"
          ? new Response(null, { status: 301, headers: { Location: `${target.url}feed` } })
          : new Response(null, { status: 307, headers: { Location: "/moved" } });
      },
    });
    const { client } = setup([], { ...secrets, fetchImpl: undefined, feedBaseUrl: source.url.href });
    expect((await client.checkUpdate({ retries: 0 })).status).toBe("available");
    expect(own.map(seen)).toEqual([["lic_secret", "device-1"], ["lic_secret", "device-1"]]);
    expect(other.map(seen)).toEqual([[null, null]]);
  });

  test("an unsafe address and an endless loop are no answer", async () => {
    const unsafe = setup([() => empty(302, { Location: "http://cdn.test/feed" })], secrets);
    expect(await unsafe.client.checkUpdate()).toMatchObject({ status: "unreachable", error: { code: "invalid_response" } });
    expect(unsafe.calls).toHaveLength(1);

    const loop = setup([() => empty(302, { Location: "/again" })], secrets);
    expect(await loop.client.checkUpdate()).toMatchObject({ status: "unreachable", error: { code: "invalid_response" } });
    expect(loop.calls).toHaveLength(6);
  });

  test("a report is repeated with its body after a 308", async () => {
    const { client, calls } = setup([() => empty(308, { Location: "https://eu.thoon.dev/c" }), accepted], secrets);
    expect(await client.reportStart()).toEqual({ status: "accepted" });
    expect(calls[1]).toMatchObject({ method: "POST", body: { version: "1.3.0" } });
    expect(calls.map(seen)).toEqual([[null, "device-1"], [null, null]]);
  });

  test("a browser hides the address, so it follows without them", async () => {
    const opaque = () => Object.defineProperty(empty(200), "type", { value: "opaqueredirect" });
    const { client, calls } = setup([opaque, () => empty(204)], secrets);
    expect((await client.checkUpdate()).status).toBe("current");
    expect(calls.map(seen)).toEqual([["lic_secret", "device-1"], [null, null]]);
  });
});

test("getSkewStatus uses HEAD, which is not counted, and is null without an answer", async () => {
  const { client, calls, answer } = setup([
    () => empty(200, { "X-Thoon-Min-Version": "1.2.0", "X-Thoon-Skew-Status": "unsupported" }),
  ]);
  expect(await client.getSkewStatus()).toEqual({ minVersion: "1.2.0", status: "unsupported" });
  expect(calls[0]?.method).toBe("HEAD");
  answer(() => empty(204));
  expect(await client.getSkewStatus()).toBeNull();
  answer(offline);
  expect(await client.getSkewStatus()).toBeNull();
});

describe("device ID", () => {
  test("is a hash of a stored random ID, the same for checks, starts and crashes", async () => {
    const storage = memoryStorage();
    const { client, calls } = setup([accepted], { storage });
    await client.checkUpdate();
    await client.reportStart();
    await client.reportCrash({ error: new Error("x") });
    const again = setup([accepted], { storage });
    await again.client.reportStart();
    const ids = [...calls, ...again.calls].map(({ headers }) => headers.get("X-Device-Id"));
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(1);

    const seed = (await storage.get("thoon:acme/desktop:install-id")) ?? "";
    expect(ids[0]).toBe(await derivePrivacyDeviceId(seed, "desktop"));
    expect(ids[0]).not.toContain(seed);
  });

  test("is left out when it could not be kept for the next start", async () => {
    const { client, calls } = setup([accepted]);
    await client.reportStart();
    expect(calls[0]?.headers.has("X-Device-Id")).toBe(false);
  });

  test("derivePrivacyDeviceId is SHA-256 of seed:salt", async () => {
    const expected = new Bun.CryptoHasher("sha256").update("seed:salt").digest("hex");
    expect(await derivePrivacyDeviceId("seed", "salt")).toBe(expected);
    expect(await derivePrivacyDeviceId("seed", "other")).not.toBe(expected);
  });
});

describe("reportStart", () => {
  test("is sent once per process, to boot-ok, without the license key", async () => {
    const { client, calls } = setup([accepted], { channel: "stable", licenseKey: "lic_1" });
    const results = await Promise.all([client.reportStart(), client.reportStart()]);
    expect(await client.reportStart()).toEqual({ status: "accepted" });
    expect(results).toEqual([{ status: "accepted" }, { status: "accepted" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: "POST",
      body: { version: "1.3.0", channel: "stable", platform: "darwin", arch: "aarch64" },
    });
    expect(`${calls[0]?.url.pathname}${calls[0]?.url.search}`).toBe("/c/desktop/boot-ok?org=acme");
    expect(calls[0]?.headers.has("X-License-Key")).toBe(false);
  });

  test("can be tried again after it failed", async () => {
    const { client, answer } = setup([offline]);
    expect(await client.reportStart({ retries: 0 })).toMatchObject({ status: "failed", error: { code: "network" } });
    answer(accepted);
    expect(await client.reportStart()).toEqual({ status: "accepted" });
  });

  test("an identity that the server refuses is not sent", async () => {
    const { client, calls } = setup([accepted]);
    for (const bad of [{ version: "v".repeat(129) }, { version: "" }, { platform: "p".repeat(33) }, { arch: "a".repeat(33) }, { channel: "a b" }]) {
      const failed = { status: "failed", error: { code: "invalid_options" } };
      expect(await client.reportStart(bad)).toMatchObject(failed);
      expect(await client.reportCrash({ error: "x", ...bad })).toMatchObject(failed);
    }
    expect(calls).toEqual([]);
    const longest = { version: "v".repeat(128), platform: "p".repeat(32), arch: "a".repeat(32) };
    expect(await client.reportStart(longest)).toEqual({ status: "accepted" });
    expect(await client.reportCrash({ error: "x", ...longest })).toEqual({ status: "accepted" });
  });

  test("counts a campaign once for each installation", async () => {
    const storage = memoryStorage();
    const campaigns = [];
    for (let launch = 0; launch < 2; launch++) {
      const { client, calls } = setup([accepted], { storage });
      await client.reportStart({ campaign: "launch" });
      campaigns.push(calls[0]?.body.campaign);
    }
    expect(campaigns).toEqual(["launch", undefined]);
  });
});

/** Fails like code in an app, with a stack that names a user. */
function crash(message = "Cannot read properties of undefined") {
  const error = new TypeError(message);
  error.stack = `TypeError: ${message}\n    at renderSidebar (/Users/jane/app/main.js:10:5)\n    at /Users/jane/app/main.js:20:1`;
  return error;
}

describe("reportCrash", () => {
  test("sends what the API reads, without the user's name", async () => {
    const { client, calls } = setup([accepted], { channel: "stable" });
    const result = await client.reportCrash({ error: crash("ENOENT C:\\Users\\Jane Doe\\x"), metadata: { screen: "home" } });
    expect(result).toEqual({ status: "accepted" });
    expect(`${calls[0]?.url.pathname}${calls[0]?.url.search}`).toBe("/c/desktop?org=acme");
    expect(calls[0]?.body).toEqual({
      version: "1.3.0",
      channel: "stable",
      platform: "darwin",
      arch: "aarch64",
      errorType: "TypeError",
      message: "ENOENT ~\\x",
      signature: "TypeError at renderSidebar",
      stack: expect.stringContaining("(~/app/main.js:10:5)"),
      metadata: { screen: "home" },
    });
    expect(JSON.stringify(calls[0]?.body)).not.toMatch(/jane/i);
  });

  test("reads stacks of Safari's engine and takes anything that was thrown", async () => {
    const { client, calls } = setup([accepted]);
    await client.reportCrash({ error: { name: "RangeError", message: "x", stack: "openTab@tauri://localhost/a.js:1:2\n@tauri://b.js:3:4" } });
    await client.reportCrash({ error: "just text" });
    await client.reportCrash({ error: undefined, fingerprint: 'has "quotes"\nand lines' });
    expect(calls.map(({ body }) => [body.errorType, body.message, body.signature])).toEqual([
      ["RangeError", "x", "RangeError at openTab"],
      ["Error", "just text", undefined],
      ["Error", "undefined", "has quotes and lines"],
    ]);
  });

  test("a long message leaves room for the stack and its group", async () => {
    const { client, calls } = setup([accepted]);
    const message = "m".repeat(13_000);
    function loadProfile(): never {
      throw new Error(message);
    }
    try {
      loadProfile();
    } catch (error) {
      await client.reportCrash({ error });
    }
    const stack = `TypeError: ${message}\n    at loadProfile (/app/main.js:1:2)`;
    await client.reportCrash({ error: { name: "TypeError", message, stack } });
    expect(calls[0]?.body.signature).toBe("Error at loadProfile");
    expect(calls[1]?.body.signature).toBe("TypeError at loadProfile");
    expect(calls[1]?.body.stack).toBe(`TypeError: ${"m".repeat(512)}\n    at loadProfile (/app/main.js:1:2)`);
  });

  test("a fingerprint does not name the user either", async () => {
    const { client, calls } = setup([accepted]);
    await client.reportCrash({ error: "x", fingerprint: "open /Users/jane/x" });
    expect(calls[0]?.body.signature).toBe("open ~/x");
    expect(JSON.stringify(calls[0]?.body)).not.toContain("jane");
  });

  test("keeps the body below 16 KiB, with the fields that the API needs first", async () => {
    let sent = "";
    const { client } = setup([], {
      fetchImpl: async (_url, init) => {
        sent = String(init?.body);
        return accepted();
      },
    });
    await client.reportCrash({ error: crash("é".repeat(5000)), stack: "é".repeat(50_000), metadata: { log: "x".repeat(50_000) } });
    expect(new TextEncoder().encode(sent).byteLength).toBeLessThanOrEqual(16 * 1024);
    expect(sent.indexOf('"signature"')).toBeLessThan(sent.indexOf('"stack"'));
    expect(JSON.parse(sent).version).toBe("1.3.0");
  });

  test("sends the same crash once an hour, also across restarts, and another version separately", async () => {
    const storage = memoryStorage();
    const { client, calls, clock } = setup([accepted], { storage });
    expect((await client.reportCrash({ error: crash() })).status).toBe("accepted");
    expect((await client.reportCrash({ error: crash() })).status).toBe("duplicate");
    const restarted = setup([accepted], { storage });
    expect((await restarted.client.reportCrash({ error: crash() })).status).toBe("duplicate");
    expect((await client.reportCrash({ error: crash(), version: "1.2.0" })).status).toBe("accepted");
    clock.now += 3_600_000;
    expect((await client.reportCrash({ error: crash() })).status).toBe("accepted");
    expect(calls).toHaveLength(3);
  });

  test("a clock that was set back does not hide a crash", async () => {
    const { client, calls, clock } = setup([accepted]);
    await client.reportCrash({ error: crash() });
    clock.now -= 86_400_000;
    expect((await client.reportCrash({ error: crash() })).status).toBe("accepted");
    expect(calls).toHaveLength(2);
  });

  test("every crash that waits is queued, not a duplicate, and goes out later", async () => {
    const storage = memoryStorage();
    const { client } = setup([offline], { storage });
    for (const fingerprint of ["A", "B"]) {
      expect(await client.reportCrash({ error: "x", fingerprint, retries: 0 })).toMatchObject({
        status: "queued",
        error: { code: "network" },
      });
    }
    const next = setup([accepted], { storage });
    await next.client.reportCrash({ error: "x", fingerprint: "C" });
    expect(next.calls.map(({ body }) => body.signature)).toEqual(["A", "B", "C"]);
  });

  test("crashes that wait when telemetry turns out to be off are disabled", async () => {
    const { client, answer } = setup([offline]);
    await client.reportCrash({ error: "x", fingerprint: "A", retries: 0 });
    answer(() => empty(204));
    expect(await client.reportCrash({ error: "x", fingerprint: "B" })).toEqual({ status: "disabled" });
  });

  test("an unsent crash goes out after the next start, with the version that crashed", async () => {
    const storage = memoryStorage();
    const crashed = setup([offline], { storage, channel: "beta" });
    expect(await crashed.client.reportCrash({ error: crash(), fatal: true })).toMatchObject({ status: "queued" });
    expect(crashed.calls).toHaveLength(1);

    const next = setup([accepted], { storage, currentVersion: "1.4.0", channel: "stable" });
    await next.client.reportStart();
    // The queue has one owner, so this waits until it is empty
    await next.client.reportCrash({ error: new Error("another") });
    expect(next.calls.map(({ body }) => [body.version, body.channel, body.errorType])).toEqual([
      ["1.4.0", "stable", undefined],
      ["1.3.0", "beta", "TypeError"],
      ["1.4.0", "stable", "Error"],
    ]);
  });

  test("a fatal crash is saved before anything is awaited, also the first of a process", () => {
    const storage = memoryStorage();
    const { client } = setup([offline], { storage });
    void client.reportCrash({ error: crash(), fatal: true });
    expect(String(storage.get("thoon:acme/desktop:crashes"))).toContain("renderSidebar");
  });

  test("a crash survives a process that ends at once", async () => {
    const folder = mkdtempSync(join(tmpdir(), "thoon-sdk-"));
    try {
      const path = join(folder, "thoon.json");
      const script = `
        import { createThoonClient } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
        import { fileStorage } from ${JSON.stringify(join(import.meta.dir, "node.ts"))};
        const client = createThoonClient({
          org: "acme", project: "desktop", currentVersion: "1.3.0",
          storage: fileStorage(${JSON.stringify(path)}),
          fetchImpl: () => new Promise(() => {}),
        });
        void client.reportCrash({ error: new Error("at startup"), fatal: true });
        process.exit(1);
      `;
      expect(await Bun.spawn([process.execPath, "-e", script], { cwd: folder }).exited).toBe(1);
      const next = setup([accepted], { storage: fileStorage(path) });
      await next.client.reportStart();
      await next.client.reportCrash({ error: "later" });
      expect(next.calls.map(({ body }) => body.message)).toEqual([undefined, "at startup", "later"]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("a storage that answers later works too", async () => {
    const values = memoryStorage();
    const storage: KeyValueStorage = {
      get: async (key) => values.get(key),
      set: async (key, value) => values.set(key, value),
      delete: async (key) => values.delete(key),
    };
    await setup([offline], { storage }).client.reportCrash({ error: "first", retries: 0 });
    const next = setup([accepted], { storage });
    const results = await Promise.all([next.client.reportCrash({ error: "a" }), next.client.reportCrash({ error: "b" })]);
    expect(results).toEqual([{ status: "accepted" }, { status: "accepted" }]);
    expect(next.calls.map(({ body }) => body.message)).toEqual(["first", "a", "b"]);
  });

  test("keeps the 20 newest, and drops one that the server cannot take", async () => {
    const storage = memoryStorage();
    const { client, calls, answer } = setup([offline], { storage });
    for (let i = 0; i < 25; i++) await client.reportCrash({ error: "x", fingerprint: `crash ${i}`, retries: 0 });
    calls.length = 0;
    answer(() => empty(413), accepted);
    await client.reportStart({ retries: 0 }).catch(() => {});
    await client.reportCrash({ error: "x", fingerprint: "last", retries: 0 });
    const signatures = calls.map(({ body }) => body.signature).filter(Boolean);
    expect(signatures).toContain("crash 6");
    expect(signatures).not.toContain("crash 4");
    expect(signatures.at(-1)).toBe("last");
    expect(new Set(signatures).size).toBe(signatures.length);
  });

  test("a report that always makes the server fail does not block the others for ever", async () => {
    const { client, calls, answer } = setup([() => empty(500)]);
    for (let i = 0; i < 4; i++) {
      expect((await client.reportCrash({ error: crash(), retries: 0 })).status).toBe("queued");
    }
    expect((await client.reportCrash({ error: crash(), retries: 0 })).status).toBe("failed");
    calls.length = 0;
    answer(accepted);
    expect((await client.reportCrash({ error: "next" })).status).toBe("accepted");
    expect(calls).toHaveLength(1);
  });

  test.each([
    ["telemetry: false", () => setup([accepted], { telemetry: false })],
    ["zero telemetry, told by a start", () => setup([() => json({ accepted: false, reason: "zero_telemetry" }, { status: 202 })])],
    ["zero telemetry, told by a crash", () => setup([() => empty(204)])],
  ] as const)("stops with %s", async (name, make) => {
    const { client, calls } = make();
    const first = name.endsWith("a crash") ? await client.reportCrash({ error: crash() }) : await client.reportStart();
    expect(first).toEqual({ status: "disabled" });
    const sent = calls.length;
    expect(sent).toBe(name.startsWith("zero") ? 1 : 0);
    expect(await client.reportCrash({ error: "other" })).toEqual({ status: "disabled" });
    expect(await client.reportStart()).toEqual({ status: "disabled" });
    expect(calls).toHaveLength(sent);
  });
});

describe("getChangelog", () => {
  test("pages with limit, cursor and since", async () => {
    const entry = { id: "rel_1", version: "1.4.0", channel: "beta", notes: null, publishedAt: null, critical: true, url: null };
    const { client, calls } = setup([() => json({ project: "desktop", channel: "beta", releases: [entry, 3], nextCursor: "abc" })]);
    const page = await client.getChangelog({ channel: "beta", limit: 1, since: "1.0.0" });
    expect(page).toEqual({ channel: "beta", releases: [entry], nextCursor: "abc" });
    await client.getChangelog({ channel: "beta", limit: 1, since: "1.0.0", cursor: page.nextCursor ?? "" });
    expect(calls[1]?.url.pathname).toBe("/u/acme/desktop/ch/beta/changelog.json");
    expect(Object.fromEntries(calls[1]?.url.searchParams ?? [])).toEqual({ limit: "1", since: "1.0.0", cursor: "abc" });
  });

  test("rejects with a ThoonSdkError", async () => {
    const { client } = setup([() => empty(403)]);
    expect(client.getChangelog()).rejects.toMatchObject({ name: "ThoonSdkError", status: 403, retryable: false });
  });
});

describe("versions", () => {
  test.each(["1..2", "1.2.3.4", "1.2.3-", "1.2", "1.2.3-a..b", "nightly"])("%p is no version", (version) => {
    expect(compareVersions(version, "0.0.0-0")).toBe(-1);
  });

  test("names that every object has are only names", () => {
    for (const name of ["constructor", "__proto__", "toString", "plan9"]) {
      expect(normalizePlatform(name)).toBe(name.toLowerCase());
      expect(normalizeArch(name)).toBe(name.toLowerCase());
    }
  });

  test("checkCompatibility", () => {
    const limits = { minimumSelfUpdateVersion: "1.5.0", requiresManualUpdateBelow: "1.2.0" };
    expect(checkCompatibility({ current: "1.1.0", ...limits })).toBe("manual_update_required");
    expect(checkCompatibility({ current: "1.2.0", ...limits })).toBe("stepping_stone_required");
    expect(checkCompatibility({ current: "1.5.0", ...limits })).toBe("ok");
    expect(checkCompatibility({ current: "0.1.0", minimumSelfUpdateVersion: null })).toBe("ok");
  });
});

describe("feed", () => {
  test("selectAsset takes the own build, then universal, then an emulated one", () => {
    const pick = (target: { platform: string; arch?: string }, archs: string[]) => {
      const assets = archs.map((arch) => ({ ...asset, platform: target.platform, arch }));
      return selectAsset(assets, target)?.arch;
    };
    const mac = { platform: "darwin", arch: "aarch64" };
    expect(pick(mac, ["x86_64", "universal", "aarch64"])).toBe("aarch64");
    expect(pick(mac, ["x86_64", "universal"])).toBe("universal");
    expect(pick(mac, ["x86_64"])).toBe("x86_64");
    expect(pick({ platform: "windows", arch: "aarch64" }, ["x86", "x86_64"])).toBe("x86_64");
    expect(pick({ platform: "windows", arch: "x86_64" }, ["x86"])).toBe("x86");
    expect(pick({ platform: "darwin", arch: "x86_64" }, ["aarch64"])).toBeUndefined();
    expect(pick({ platform: "linux", arch: "aarch64" }, ["x86_64"])).toBeUndefined();
    expect(pick({ platform: "darwin" }, ["x86_64"])).toBeUndefined();
  });

  test("the parsers leave out what cannot be used", () => {
    for (const sizeBytes of [-1, "10", null]) {
      expect(parseRelease(JSON.stringify({ ...release, assets: [{ ...asset, sizeBytes }] })).assets[0]?.sizeBytes).toBe(0);
    }
    expect(() => parseRelease(JSON.stringify({ ...release, version: "" }))).toThrow(ThoonSdkError);
    const page = parseChangelog(JSON.stringify({ releases: [{ version: "1.1.0" }, { version: "" }, { version: "1.0.0" }] }));
    expect(page.releases.map(({ id }) => id)).toEqual(["1.1.0", "1.0.0"]);
  });

  test("feedUrls refuses what no request may use", () => {
    expect(feedUrls({ org: "acme", project: "desktop", channel: "beta", baseUrl: "http://localhost:8787/" })).toEqual({
      base: "http://localhost:8787/u/acme/desktop/ch/beta",
      nshManifest: "http://localhost:8787/u/acme/desktop/nsh/beta/latest.json",
      capacitorManifest: "http://localhost:8787/u/acme/desktop/ch/beta/capacitor.json",
      expoManifest: "http://localhost:8787/u/acme/desktop/ch/beta/expo.json",
      codepushManifest: "http://localhost:8787/u/acme/desktop/ch/beta/codepush.json",
      githubReleasesManifest: "http://localhost:8787/u/acme/desktop/ch/beta/github-releases.json",
      autoupdaterNetManifest: "http://localhost:8787/u/acme/desktop/ch/beta/autoupdater.xml",
      update4jManifest: "http://localhost:8787/u/acme/desktop/ch/beta/update4j.xml",
    });
    for (const bad of [{ baseUrl: "http://api.thoon.dev" }, { channel: "../x" }, { org: " " }]) {
      expect(() => feedUrls({ org: "acme", project: "desktop", ...bad })).toThrow(ThoonSdkError);
    }
  });

  test.each([
    ["https://cdn.test/a", true],
    ["http://localhost:3000/a", true],
    ["http://127.0.0.1/a", true],
    ["http://[::1]/a", true],
    ["http://cdn.test/a", false],
    ["http://localhost.evil.test/a", false],
    ["https://user:pass@cdn.test/a", false],
    ["javascript:alert(1)", false],
    ["/relative", false],
  ])("isTrustedUrl(%p) is %p", (url, trusted) => {
    expect(isTrustedUrl(url)).toBe(trusted);
  });

  test("shouldRetryStatus", () => {
    const retried = [200, 304, 400, 404, 408, 409, 426, 429, 499, 500, 501, 502, 503, 504, 599, 600].filter(shouldRetryStatus);
    expect(retried).toEqual([408, 429, 500, 502, 503, 504, 599]);
  });
});

test("createCheckRunner shares a running check, and starts none in a managed app", async () => {
  let runs = 0;
  const run = async () => ++runs;
  const check = createCheckRunner(null, run);
  expect(await Promise.all([check(), check()])).toEqual([1, 1]);
  expect(await check()).toBe(2);
  expect(await createCheckRunner("snap", run)()).toEqual({ status: "managed", source: "snap" });
  expect(runs).toBe(2);
});

describe("retryAsync", () => {
  test("backs off with equal or full jitter and respects shouldRetryStatus by default", async () => {
    const equalSleeps: number[] = [];
    let attempts = 0;
    const result = await retryAsync(
      async (attempt) => {
        attempts++;
        if (attempt < 2) throw Object.assign(new Error("busy"), { status: 503 });
        return "ok";
      },
      {
        retries: 2,
        timers: { random: () => 0.5, sleep: async (ms) => void equalSleeps.push(ms) },
      },
    );
    expect(result).toBe("ok");
    expect([attempts, equalSleeps]).toEqual([3, [1500, 3000]]);

    const fullSleeps: number[] = [];
    await expect(
      retryAsync(
        async () => {
          throw new Error("offline");
        },
        {
          retries: 2,
          jitter: "full",
          timers: { random: () => 1, sleep: async (ms) => void fullSleeps.push(ms) },
        },
      ),
    ).rejects.toThrow("offline");
    expect(fullSleeps).toEqual([1000, 2000]);

    let refusedAttempts = 0;
    await expect(
      retryAsync(
        async () => {
          refusedAttempts++;
          throw Object.assign(new Error("missing"), { statusCode: 404 });
        },
        {
          retries: 2,
          timers: { random: () => 0.5, sleep: async () => {} },
        },
      ),
    ).rejects.toThrow("missing");
    expect(refusedAttempts).toBe(1);
  });

  test("stops before the next attempt if shouldRetry turns false during sleep", async () => {
    let active = true;
    let attempts = 0;
    await expect(
      retryAsync(
        async () => {
          attempts++;
          throw new Error("transient");
        },
        {
          retries: 2,
          timers: {
            random: () => 0.5,
            sleep: async () => {
              active = false;
            },
          },
          shouldRetry: () => active,
        },
      ),
    ).rejects.toThrow("transient");
    expect(attempts).toBe(1);
  });
});

describe("filename attribution", () => {
  test("round-trips compound extensions and __thn_...__ tags", () => {
    const payload = { utm_campaign: "Launch Week", utm_source: "hn" };
    const token = btoa(JSON.stringify(payload)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const files = [
      "App-1.0.0.appimage.tar.gz",
      "App-1.0.0.app.tar.gz",
      "App-1.0.0.tar.gz",
      "App-1.0.0.tar.xz",
      "App-1.0.0.tar.zst",
      "App-1.0.0.tar.bz2",
      "App-1.0.0.APP.TAR.GZ",
      "App-Setup.exe",
      "App.dmg",
      "app",
      ".hidden",
    ];
    for (const fileName of files) {
      const { base, ext } = splitFileExtension(fileName);
      const framed = `${base}${formatAttributionTag(token)}${ext}`;
      expect(framed).toBe(`${base}__thn_${token}__${ext}`);
      expect(decodeFilenameAttribution(framed)).toEqual(payload);
      expect(decodeFilenameAttribution(`${base}${formatAttributionTag(token)} (1)${ext}`)).toEqual(payload);
      expect(readAttributionFromFilename(`/tmp/downloads/${framed}`)).toEqual(payload);
      expect(readAttributionFromFilename(`C:\\Users\\a\\Downloads\\${framed}`)).toEqual(payload);
    }
    expect(decodeFilenameAttribution("App-Setup.exe")).toBeNull();
    expect(decodeFilenameAttribution("App__thn_not!valid__.exe")).toBeNull();
    expect(decodeFilenameAttribution(`App${formatAttributionTag(btoa("{}").replace(/=+$/, ""))}.exe`)).toBeNull();
  });
});

test("readInstallAttribution reads the name, then the path, then the environment", () => {
  // As `@thoon-sdk/download` writes it, whose tests check that both still agree
  const tagged = "App-Setup__thn_eyJ1dG1fY2FtcGFpZ24iOiJTcHJpbmcgU2FsZSIsInV0bV9zb3VyY2UiOiJuZXdzIn0__.exe";
  expect(readInstallAttribution({ filename: tagged, env: { THOON_CAMPAIGN: "other" } })).toEqual({
    campaign: "springsale",
    tags: { utm_campaign: "Spring Sale", utm_source: "news" },
    source: "filename",
  });
  expect(readInstallAttribution({ filename: "App.exe", executablePath: `C:\\Downloads\\${tagged}` })?.source).toBe("executable");
  expect(readInstallAttribution({ env: { THOON_CAMPAIGN: "Launch" } })).toEqual({
    campaign: "launch",
    tags: { campaign: "launch" },
    source: "env",
  });
  expect(readInstallAttribution({ filename: "App.exe", env: {} })).toBeNull();
});

describe("node", () => {
  test("fileStorage survives a restart and a damaged file", async () => {
    const folder = mkdtempSync(join(tmpdir(), "thoon-sdk-"));
    try {
      const path = join(folder, "data", "thoon.json");
      const storage: KeyValueStorage = fileStorage(path);
      expect(await storage.get("a")).toBeNull();
      await storage.set("a", "1");
      await storage.set("b", "2");
      await storage.delete("a");
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ b: "2" });
      expect(await fileStorage(path).get("b")).toBe("2");
      writeFileSync(path, "{");
      expect(await fileStorage(path).get("b")).toBeNull();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test.each([
    ["/opt/homebrew/Cellar/tool/1.0/bin/tool", "homebrew"],
    ["C:\\Users\\a\\scoop\\apps\\tool\\current\\tool.exe", "scoop"],
    ["C:\\Program Files\\WindowsApps\\Acme.App_1.0\\App.exe", "microsoft-store"],
    ["C:\\Users\\a\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Acme\\tool.exe", "winget"],
    ["/snap/tool/12/bin/tool", "snap"],
    ["/usr/lib/node_modules/tool/bin", "npm"],
    ["/nix/store/abc123-tool-1.0/bin/tool", "nix"],
    ["/app/bin/tool", "flatpak"],
    ["/Applications/App.app/Contents/MacOS/App", null],
  ] as const)("detectInstallSource(%s)", (path, source) => {
    expect(detectInstallSource(path, source === "flatpak" ? { FLATPAK_ID: "x" } : {})).toBe(source);
  });

  test("a variable inherited from another program's terminal does not count", () => {
    expect(detectInstallSource("/opt/app/tool", { SNAP: "/snap/code/1", FLATPAK_ID: "x" })).toBeNull();
  });

  test("createNodeClient defaults platform/arch and wires storagePath to fileStorage", async () => {
    const folder = mkdtempSync(join(tmpdir(), "thoon-node-"));
    try {
      const storagePath = join(folder, "thoon.json");
      const calls: { url: string; body: Record<string, unknown> }[] = [];
      const client = createNodeClient({
        org: "acme",
        project: "desktop",
        currentVersion: "1.0.0",
        storagePath,
        fetchImpl: async (url, init) => {
          calls.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : {} });
          return accepted();
        },
      });
      await client.reportStart({ rollbackFromVersion: "1.1.0", rebootReason: "crash_loop" });
      await client.flush();
      expect(calls[0]?.body).toMatchObject({
        version: "1.0.0",
        rollbackFromVersion: "1.1.0",
        rebootReason: "crash_loop",
      });
      expect(JSON.parse(readFileSync(storagePath, "utf8"))).toHaveProperty("thoon:acme/desktop:install-id");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("Wave A hardening", () => {
  test("parseChangelog drops untrusted entry.url and getChangelog supports ETag/304", async () => {
    const page = parseChangelog(
      JSON.stringify({
        channel: "stable",
        releases: [
          { id: "1", version: "1.0.0", url: "javascript:alert(1)" },
          { id: "2", version: "1.1.0", url: "https://thoon.dev/releases/1.1.0" },
        ],
        nextCursor: null,
      }),
    );
    expect(page.releases.map((r) => r.url)).toEqual([null, "https://thoon.dev/releases/1.1.0"]);

    const { client, calls } = setup([
      () => json({ channel: "stable", releases: [{ id: "1", version: "1.0.0" }], nextCursor: null }, { headers: { ETag: '"cl:1"' } }),
      () => empty(304),
    ]);
    const first = await client.getChangelog({ since: "0.9.0", limit: 10 });
    const second = await client.getChangelog({ since: "0.9.0", limit: 10 });
    expect(second).toEqual(first);
    expect(calls[0]?.url.searchParams.get("since")).toBe("0.9.0");
    expect(calls[0]?.url.searchParams.get("limit")).toBe("10");
    expect(calls[1]?.headers.get("If-None-Match")).toBe('"cl:1"');
  });

  test("readSkew parses X-Thoon-Offered and POST refuses opaque redirect", async () => {
    const { client } = setup([
      () => empty(204, { "X-Thoon-Min-Version": "1.0.0", "X-Thoon-Skew-Status": "current", "X-Thoon-Offered": "0" }),
    ]);
    expect(await client.checkUpdate()).toEqual({
      status: "current",
      fromCache: false,
      skew: { minVersion: "1.0.0", status: "current", offered: false },
    });

    const opaque = () => Object.defineProperty(empty(200), "type", { value: "opaqueredirect" });
    const postRedirect = setup([opaque], { deviceId: "device-1" });
    expect(await postRedirect.client.reportStart({ retries: 0 })).toMatchObject({
      status: "failed",
      error: { code: "invalid_response" },
    });
    expect(postRedirect.calls).toHaveLength(1);
  });

  test("POST->GET redirect strips Content-Length and Content-Type, cross-origin strips Authorization and Cookie", async () => {
    const { client, calls } = setup([
      () => empty(303, { Location: "https://other.thoon.dev/next" }),
      accepted,
    ], { deviceId: "device-1", licenseKey: "lic_1" });
    await client.reportStart({ retries: 0 });
    expect(calls[1]?.method).toBe("GET");
    expect(calls[1]?.headers.get("Content-Type")).toBeNull();
    expect(calls[1]?.headers.get("Content-Length")).toBeNull();
    expect(calls[1]?.headers.get("Authorization")).toBeNull();
    expect(calls[1]?.headers.get("Cookie")).toBeNull();
    expect(calls[1]?.headers.get("X-Device-Id")).toBeNull();
    expect(calls[1]?.headers.get("X-License-Key")).toBeNull();
  });

  test("follows 5 redirects and rejects 6th, HTTPS->HTTP downgrade, and userinfo@", async () => {
    const fiveHops = setup([
      () => empty(302, { Location: "https://api.thoon.dev/hop1" }),
      () => empty(302, { Location: "https://api.thoon.dev/hop2" }),
      () => empty(302, { Location: "https://api.thoon.dev/hop3" }),
      () => empty(302, { Location: "https://api.thoon.dev/hop4" }),
      () => empty(302, { Location: "https://api.thoon.dev/hop5" }),
      () => empty(204),
    ]);
    expect(await fiveHops.client.checkUpdate({ retries: 0 })).toMatchObject({ status: "current" });
    expect(fiveHops.calls).toHaveLength(6);

    const sixHops = setup([
      () => empty(302, { Location: "https://api.thoon.dev/hop1" }),
      () => empty(302, { Location: "https://api.thoon.dev/hop2" }),
      () => empty(302, { Location: "https://api.thoon.dev/hop3" }),
      () => empty(302, { Location: "https://api.thoon.dev/hop4" }),
      () => empty(302, { Location: "https://api.thoon.dev/hop5" }),
      () => empty(302, { Location: "https://api.thoon.dev/hop6" }),
      () => empty(204),
    ]);
    expect(await sixHops.client.checkUpdate({ retries: 0 })).toMatchObject({
      status: "unreachable",
      error: { code: "invalid_response" },
    });

    const downgrade = setup([() => empty(302, { Location: "http://127.0.0.1/downgrade" })]);
    expect(await downgrade.client.checkUpdate({ retries: 0 })).toMatchObject({
      status: "unreachable",
      error: { code: "invalid_response" },
    });

    const userinfo = setup([() => empty(302, { Location: "https://user:pass@api.thoon.dev/secret" })]);
    expect(await userinfo.client.checkUpdate({ retries: 0 })).toMatchObject({
      status: "unreachable",
      error: { code: "invalid_response" },
    });
  });

  test("301/302 convert POST to GET while 307/308 preserve POST", async () => {
    for (const status of [301, 302] as const) {
      const { client, calls } = setup([
        () => empty(status, { Location: "https://api.thoon.dev/redirected" }),
        accepted,
      ]);
      await client.reportStart({ retries: 0 });
      expect(calls[1]?.method).toBe("GET");
      expect(calls[1]?.headers.get("Content-Type")).toBeNull();
    }

    for (const status of [307, 308] as const) {
      const { client, calls } = setup([
        () => empty(status, { Location: "https://api.thoon.dev/redirected" }),
        accepted,
      ]);
      await client.reportStart({ retries: 0 });
      expect(calls[1]?.method).toBe("POST");
      expect(calls[1]?.headers.get("Content-Type")).toBe("application/json");
    }
  });

  test("readSkew parses RFC 9110 comma-folded headers and X-Thoon-Offered alone", () => {
    expect(
      readSkew(
        new Headers({
          "X-Thoon-Min-Version": " 1.2.0, 1.2.0 ",
          "X-Thoon-Skew-Status": "behind, behind",
          "X-Thoon-Offered": "1, 1",
        }),
      ),
    ).toEqual({ minVersion: "1.2.0", status: "behind", offered: true });

    expect(readSkew(new Headers({ "X-Thoon-Offered": "0" }))).toEqual({
      minVersion: null,
      status: null,
      offered: false,
    });
  });

  test("getChangelog isolates ETags per page URL without clobbering", async () => {
    const { client, calls } = setup([
      () => json({ channel: "stable", releases: [{ id: "1", version: "2.0.0" }], nextCursor: "cur_2" }, { headers: { ETag: '"p1"' } }),
      () => json({ channel: "stable", releases: [{ id: "2", version: "1.0.0" }], nextCursor: null }, { headers: { ETag: '"p2"' } }),
      () => empty(304),
      () => empty(304),
    ]);
    const p1 = await client.getChangelog({ limit: 1 });
    const p2 = await client.getChangelog({ limit: 1, cursor: "cur_2" });
    const p1Again = await client.getChangelog({ limit: 1 });
    const p2Again = await client.getChangelog({ limit: 1, cursor: "cur_2" });
    expect(p1Again).toEqual(p1);
    expect(p2Again).toEqual(p2);
    expect(calls[2]?.headers.get("If-None-Match")).toBe('"p1"');
    expect(calls[3]?.headers.get("If-None-Match")).toBe('"p2"');
  });

  test("reportCrash scrubs home-directory usernames containing spaces", async () => {
    const bodies: string[] = [];
    const client = createThoonClient({
      org: "acme",
      project: "app",
      currentVersion: "1.0.0",
      fetchImpl: async (_url, init) => {
        if (typeof init?.body === "string") bodies.push(init.body);
        return accepted();
      },
    });
    const err = new Error("Failed reading /Users/Jane Doe/Library/app.json and /home/John Smith/cfg");
    err.stack = "Error: boom\n    at load (C:\\Users\\Jane Doe\\AppData\\app.js:10:2)";
    await client.reportCrash({ error: err, retries: 0 });
    expect(bodies[0]).not.toContain("Jane Doe");
    expect(bodies[0]).not.toContain("John Smith");
    expect(bodies[0]).toContain("~/Library/app.json");
    expect(bodies[0]).toContain("~/cfg");
  });

  test("downloadVerifiedToFile verifies streaming SHA-256 and cleans up temp file on mismatch", async () => {
    const folder = mkdtempSync(join(tmpdir(), "thoon-dl-"));
    try {
      const payload = new TextEncoder().encode("verified binary payload");
      const sha256 = createHash("sha256").update(payload).digest("hex");
      const dest = join(folder, "nested", "app.bin");

      const progress: number[] = [];
      const res = await downloadVerifiedToFile(
        { url: "https://api.thoon.dev/r/ast_1/app.bin", sha256, sizeBytes: payload.byteLength },
        dest,
        {
          fetchImpl: async () => new Response(payload, { status: 200, headers: { "Content-Length": String(payload.byteLength) } }),
          onProgress: ({ received }) => progress.push(received),
        },
      );
      expect(res).toEqual({ path: dest, bytesWritten: payload.byteLength, sha256 });
      expect(readFileSync(dest, "utf8")).toBe("verified binary payload");
      expect(progress.at(-1)).toBe(payload.byteLength);

      const badDest = join(folder, "bad.bin");
      await expect(
        downloadVerifiedToFile(
          { url: "https://api.thoon.dev/r/ast_1/bad.bin", sha256: "0".repeat(64), sizeBytes: payload.byteLength },
          badDest,
          { fetchImpl: async () => new Response(payload, { status: 200 }) },
        ),
      ).rejects.toThrow(/Checksum mismatch/);
      expect(existsSync(badDest)).toBe(false);
      expect(readdirSync(folder).filter((f) => f.includes(".thoon-tmp-"))).toEqual([]);

      await expect(
        downloadVerifiedToFile(
          { url: "http://evil.example/app.bin", sha256, sizeBytes: 10 },
          badDest,
          { fetchImpl: async () => new Response(payload, { status: 200 }) },
        ),
      ).rejects.toThrow(/trusted https/);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
