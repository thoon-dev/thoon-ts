import { type BuildIdentity, type CrashDetails, createCrashReport } from "./crash-report";
import { createCrashQueue, type TelemetryResult } from "./crash-queue";
import { invalidOption, isRecord, parseJson, ThoonSdkError, toSdkError } from "./errors";
import {
  type ChangelogPage,
  type ManualUpdate,
  normalizeArch,
  normalizePlatform,
  parseChangelog,
  parseManualUpdate,
  parseRelease,
  readSkew,
  selectAsset,
  type ThoonAsset,
  type ThoonRelease,
  type ThoonSkew,
} from "./feed";
import { createHttpClient, type FetchLike, type RequestPolicy } from "./http";
import { derivePrivacyDeviceId, type KeyValueStorage, memoryStorage, safeStorage } from "./storage";
import { checkedChannel, type FeedUrls, feedUrls, readBaseUrl, requireText } from "./url";
import { checkCompatibility, compareVersions } from "./version";
import { withDefaultTimers } from "./wrapper";

export interface ThoonClientOptions {
  /** Defaults to `https://api.thoon.dev`. */
  baseUrl?: string;
  /** Your own domain, if the project has one. Feeds are read from there, and reports go to `baseUrl`. */
  feedBaseUrl?: string;
  /** Workspace slug. */
  org: string;
  /** Project slug. */
  project: string;
  /** The channel this build was published on. Without it, the project's default channel. */
  channel?: string;
  currentVersion: string;
  /** Node's, Rust's and Go's names work too: `darwin`, `win32`, `linux`. */
  platform?: string;
  arch?: string;
  /**
   * A random ID for this copy of the app. Without one the SDK makes it and keeps it in `storage`.
   * Without either no ID is sent, because a new one at each start would count as a new device.
   */
  deviceId?: string;
  /** For projects with licensed updates. It is sent with feeds, never with reports. */
  licenseKey?: string;
  fetchImpl?: FetchLike;
  /** Without it, nothing outlives the process: no install ID, no unsent crash reports. */
  storage?: KeyValueStorage;
  /** `false` sends no start and no crash reports. */
  telemetry?: boolean;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  /** For each attempt. Defaults to 10 seconds. */
  timeoutMs?: number;
  /** Repeats after the first attempt, at most 5. Defaults to 2. */
  retries?: number;
}

export type UpdateCheck =
  | {
      status: "available";
      release: ThoonRelease;
      /** The file for this computer. `null` if the client has no `platform`, or nothing fits. */
      asset: ThoonAsset | null;
      fromCache: false;
      skew: ThoonSkew | null;
    }
  | { status: "current"; fromCache: false; skew: ThoonSkew | null }
  /** This version cannot update itself. Show the notes and a link to your website. */
  | ({ status: "manual_update_required"; fromCache: false; skew: ThoonSkew | null } & ManualUpdate)
  /**
   * No answer. `lastKnown` is what an earlier check found, to show and nothing more: the release may
   * have been halted since, so it is never reported as available.
   */
  | {
      status: "unreachable";
      fromCache: boolean;
      lastKnown: { version: string; checkedAtMs: number } | null;
      error: ThoonSdkError;
    }
  /** Thoon said no, for example because the project or the license is wrong. Trying again does not help. */
  | { status: "refused"; fromCache: false; error: ThoonSdkError };

export interface ReportStartOptions extends Partial<BuildIdentity>, RequestOptions {
  /** From `readInstallAttribution`. With `storage` it is counted once for each installation. */
  campaign?: string;
  /** When the bootloader or OTA plugin rolled back from a broken release. */
  rollbackFromVersion?: string;
  /** Optional reason recorded alongside a rollback (e.g. `ota_rollback`). */
  rebootReason?: string;
}

export interface ReportCrashOptions extends CrashDetails, Partial<BuildIdentity>, RequestOptions {
  /** The process is ending: save the report first, then try once for 1.5 seconds. */
  fatal?: boolean;
}

export interface ChangelogOptions extends RequestOptions {
  channel?: string;
  /** 1 to 100. Defaults to 25. */
  limit?: number;
  /** `nextCursor` of the page before. */
  cursor?: string;
  /** Only releases above a version, such as `1.4.0`, or from a date on, such as `2026-01-31`. */
  since?: string;
}

export interface ThoonClient {
  readonly currentVersion: string;
  /** The channel this build was published on. */
  readonly channel: string | undefined;
  /** Never rejects. Calls at the same time share one request. Schedule repeated checks yourself. */
  checkUpdate(options?: { channel?: string } & RequestOptions): Promise<UpdateCheck>;
  /**
   * What the version policy says, without counting as an update check. `null` if the project has no
   * policy or Thoon cannot be reached. Both version headers are exposed to browser `fetch` via CORS.
   */
  getSkewStatus(options?: { channel?: string; timeoutMs?: number }): Promise<ThoonSkew | null>;
  /** Call it once the app is usable. Never rejects. Only the first call of a process is sent. */
  reportStart(options?: ReportStartOptions): Promise<TelemetryResult>;
  /** Never rejects. Reports that cannot be sent wait in `storage`. */
  reportCrash(options: ReportCrashOptions): Promise<TelemetryResult>;
  /** Rejects with a `ThoonSdkError`. */
  getChangelog(options?: ChangelogOptions): Promise<ChangelogPage>;
  /** All feed and manifest addresses for the given channel (defaults to client's channel). */
  urls(channel?: string): FeedUrls;
  /** The Crash Guard webhook ingest endpoint for an external provider (e.g. `sentry`, `bugsnag`). */
  crashWebhookUrl(provider: string): string;
  /** Awaits any queued crash reports waiting to be uploaded (useful before process exit). */
  flush(): Promise<void>;
  /** `X-Device-Id` and `X-License-Key`, for an updater that makes its own requests. */
  getRequestHeaders(): Promise<Record<string, string>>;
}

const MAX_RETRIES = 5;
/** Timers cannot wait longer. */
const MAX_TIMEOUT_MS = 2_147_483_647;
// The server refuses longer ones
const MAX_VERSION_CHARS = 128;
const MAX_TARGET_CHARS = 32;
const DEFAULT_POLICY: RequestPolicy = { retries: 2, timeoutMs: 10_000 };
const FATAL_POLICY: RequestPolicy = { retries: 0, timeoutMs: 1_500 };
const HEADER_VALUE_PATTERN = /^[\x21-\x7e]+$/;

function requireHeaderValue(value: string | undefined, name: string): string | undefined {
  if (value !== undefined && !HEADER_VALUE_PATTERN.test(value)) {
    throw invalidOption(`${name} may only have printable ASCII characters without spaces`);
  }
  return value;
}

function toPolicy({ timeoutMs, retries }: RequestOptions, defaults = DEFAULT_POLICY): RequestPolicy {
  const wanted = Math.trunc(retries ?? defaults.retries);
  return {
    timeoutMs:
      timeoutMs !== undefined && timeoutMs > 0 ? Math.min(MAX_TIMEOUT_MS, timeoutMs) : defaults.timeoutMs,
    // With NaN the retries would never end
    retries: Number.isNaN(wanted) ? defaults.retries : Math.min(MAX_RETRIES, Math.max(0, wanted)),
  };
}

interface CachedFeed {
  /** The answer depends on all of the address, so it is only good for the same one. */
  url: string;
  etag: string | null;
  body: string;
  checkedAtMs: number;
}

interface ReadFeed extends CachedFeed {
  release: ThoonRelease;
}

function decodeCachedFeed(raw: string | null, url: string): ReadFeed | null {
  const value = raw === null ? undefined : parseJson(raw);
  if (!isRecord(value) || value.url !== url) return null;
  const { etag, body, checkedAtMs } = value;
  if (typeof body !== "string" || typeof checkedAtMs !== "number") return null;
  try {
    return { url, etag: typeof etag === "string" ? etag : null, body, checkedAtMs, release: parseRelease(body) };
  } catch {
    return null;
  }
}

export function createThoonClient(options: ThoonClientOptions): ThoonClient {
  const org = requireText(options.org, "org");
  const project = requireText(options.project, "project");
  const currentVersion = requireText(options.currentVersion, "currentVersion");
  const platform = options.platform && normalizePlatform(options.platform);
  const arch = options.arch && normalizeArch(options.arch);
  const licenseKey = requireHeaderValue(options.licenseKey, "licenseKey");
  const explicitDeviceId = requireHeaderValue(options.deviceId, "deviceId");
  const baseUrl = readBaseUrl(options.baseUrl);
  const buildChannel = options.channel;
  const urlsFor = (channel = buildChannel) =>
    feedUrls({ org, project, channel, baseUrl, feedBaseUrl: options.feedBaseUrl });
  // Refuses a bad channel or domain now, not at the first check
  urlsFor();
  const reportUrl = `${baseUrl}/c/${encodeURIComponent(project)}`;
  const orgQuery = `?${new URLSearchParams({ org })}`;

  const now = options.now ?? Date.now;
  const storage = safeStorage(options.storage ?? memoryStorage());
  const storageKey = (name: string) => `thoon:${org}/${project}:${name}`;
  const request = createHttpClient({
    fetchImpl: options.fetchImpl ?? ((url, init) => fetch(url, init)),
    ...withDefaultTimers(options),
    now,
  });

  const feedAddress = (channel?: string) => {
    const query = new URLSearchParams({
      ...(platform ? { platform } : {}),
      ...(arch ? { arch } : {}),
      currentVersion,
    });
    return `${urlsFor(channel).base}/generic.json?${query}`;
  };

  // ---- Headers -------------------------------------------------------------

  let deviceId: Promise<string | undefined> | undefined;
  async function loadDeviceId(): Promise<string | undefined> {
    if (explicitDeviceId || !options.storage) return explicitDeviceId;
    try {
      const key = storageKey("install-id");
      const saved = await storage.get(key);
      const seed = saved || crypto.randomUUID();
      if (!saved && !(await storage.set(key, seed))) return undefined;
      return await derivePrivacyDeviceId(seed, project);
    } catch {
      return undefined;
    }
  }
  const deviceHeaders = async (): Promise<Record<string, string>> => {
    deviceId ??= loadDeviceId();
    const id = await deviceId;
    return id ? { "X-Device-Id": id } : {};
  };
  const getRequestHeaders = async (): Promise<Record<string, string>> => ({
    ...(await deviceHeaders()),
    ...(licenseKey ? { "X-License-Key": licenseKey } : {}),
  });

  // ---- Updates -------------------------------------------------------------

  /** Thoon has compared the versions already. A feed exported to another server answers everyone alike. */
  function decideUpdate(release: ThoonRelease, skew: ThoonSkew | null): UpdateCheck {
    const { requiresManualUpdateBelow, minimumSelfUpdateVersion, version, notes } = release;
    if (compareVersions(version, currentVersion) <= 0) return { status: "current", fromCache: false, skew };
    const compatibility = checkCompatibility({ current: currentVersion, ...release });
    if (compatibility === "ok") {
      const asset = selectAsset(release.assets, { platform, arch });
      return { status: "available", release, asset, fromCache: false, skew };
    }
    const limit = compatibility === "manual_update_required" ? requiresManualUpdateBelow : minimumSelfUpdateVersion;
    return {
      status: "manual_update_required",
      minimumVersion: limit ?? version,
      latestVersion: version,
      notes,
      fromCache: false,
      skew,
    };
  }

  async function fetchUpdate(channel: string | undefined, policy: RequestPolicy): Promise<UpdateCheck> {
    const cacheKey = storageKey(`feed:${channel ?? buildChannel ?? ""}`);
    let cached: ReadFeed | null = null;
    try {
      const url = feedAddress(channel);
      cached = decodeCachedFeed(await storage.get(cacheKey), url);
      const known = cached;
      const answer = await request({
        url,
        policy,
        init: {
          headers: {
            Accept: "application/json",
            ...(await getRequestHeaders()),
            ...(known?.etag ? { "If-None-Match": known.etag } : {}),
          },
        },
        accept: [304, 426],
        read: async (response) => {
          const skew = readSkew(response.headers);
          if (response.status === 204) return { skew };
          if (response.status === 426) return { skew, manual: parseManualUpdate(await response.text()) };
          const checkedAtMs = now();
          if (response.status === 304) {
            // Only an ETag that was sent can confirm the earlier answer
            if (!known?.etag) {
              throw new ThoonSdkError("invalid_response", "Thoon answered 304 to a request without an ETag");
            }
            return { skew, feed: { ...known, checkedAtMs } };
          }
          const body = await response.text();
          const etag = response.headers.get("ETag");
          return { skew, feed: { url, etag, body, checkedAtMs, release: parseRelease(body) } };
        },
      });
      const { skew, feed, manual } = answer;
      if (!feed) {
        // What an earlier check found is not offered any more
        await storage.delete(cacheKey);
        return manual
          ? { status: "manual_update_required", ...manual, fromCache: false, skew }
          : { status: "current", fromCache: false, skew };
      }

      const { release, ...record } = feed;
      await storage.set(cacheKey, JSON.stringify(record satisfies CachedFeed));
      return decideUpdate(release, skew);
    } catch (thrown) {
      const error = toSdkError(thrown, "The update check could not be started");
      if (!error.retryable && error.code !== "invalid_response") {
        return { status: "refused", fromCache: false, error };
      }
      return {
        status: "unreachable",
        fromCache: cached !== null,
        lastKnown: cached && { version: cached.release.version, checkedAtMs: cached.checkedAtMs },
        error,
      };
    }
  }

  const checks = new Map<string, Promise<UpdateCheck>>();
  const MAX_ETAG_CACHE_ENTRIES = 64;
  const changelogCache = new Map<string, { etag: string; body: string }>();

  function getCachedChangelog(url: string): { etag: string; body: string } | null {
    const hit = changelogCache.get(url);
    if (!hit) return null;
    // Refresh LRU position
    changelogCache.delete(url);
    changelogCache.set(url, hit);
    return hit;
  }

  function setCachedChangelog(url: string, etag: string, body: string): void {
    const trimmed = etag.trim();
    if (!trimmed) return;
    if (changelogCache.has(url)) changelogCache.delete(url);
    else if (changelogCache.size >= MAX_ETAG_CACHE_ENTRIES) {
      const oldest = changelogCache.keys().next().value;
      if (oldest !== undefined) changelogCache.delete(oldest);
    }
    changelogCache.set(url, { etag: trimmed, body });
  }

  // ---- Reports -------------------------------------------------------------

  let isTelemetryOn = options.telemetry ?? true;

  async function sendReport(url: string, body: string, policy: RequestPolicy): Promise<TelemetryResult> {
    if (!isTelemetryOn) return { status: "disabled" };
    try {
      return await request<TelemetryResult>({
        url,
        policy,
        init: {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(await deviceHeaders()) },
          body,
        },
        read: async (response) => {
          const answer = response.status === 204 ? undefined : parseJson(await response.text());
          // Zero telemetry: 204 to a crash, and `accepted: false` to a start
          if (response.status === 204 || (isRecord(answer) && answer.accepted === false)) {
            isTelemetryOn = false;
            return { status: "disabled" };
          }
          if (!isRecord(answer) || answer.accepted !== true) {
            throw new ThoonSdkError("invalid_response", "The answer is not from Thoon");
          }
          return { status: "accepted" };
        },
      });
    } catch (thrown) {
      const error = toSdkError(thrown, "The report could not be sent");
      const canWait = error.retryable || error.code === "invalid_response";
      return { status: canWait ? "queued" : "failed", error };
    }
  }

  const crashes = createCrashQueue({
    storage,
    storageKey: storageKey("crashes"),
    now,
    send: (body, policy) => sendReport(`${reportUrl}${orgQuery}`, body, policy),
  });

  /** Throws if the server could not take it. */
  const buildIdentity = (given: Partial<BuildIdentity>): BuildIdentity => {
    const build = {
      version: given.version ?? currentVersion,
      channel: checkedChannel(given.channel ?? buildChannel),
      platform: given.platform ? normalizePlatform(given.platform) : platform || undefined,
      arch: given.arch ? normalizeArch(given.arch) : arch || undefined,
    };
    if (!build.version || build.version.length > MAX_VERSION_CHARS) {
      throw invalidOption(`version must have 1 to ${MAX_VERSION_CHARS} characters`);
    }
    for (const name of ["platform", "arch"] as const) {
      if ((build[name]?.length ?? 0) > MAX_TARGET_CHARS) {
        throw invalidOption(`${name} must have at most ${MAX_TARGET_CHARS} characters`);
      }
    }
    return build;
  };

  async function sendStart(given: ReportStartOptions): Promise<TelemetryResult> {
    const policy = toPolicy(given);
    let build: BuildIdentity;
    try {
      build = buildIdentity(given);
    } catch (thrown) {
      return { status: "failed", error: toSdkError(thrown, "The start could not be described") };
    }
    const installKey = storageKey("campaign-reported");
    const campaign = given.campaign && !(await storage.get(installKey)) ? given.campaign.slice(0, 128) : undefined;
    const rollbackFromVersion = given.rollbackFromVersion?.trim().slice(0, 128) || undefined;
    const rebootReason = given.rebootReason?.trim().slice(0, 64) || undefined;
    const body = JSON.stringify({
      ...build,
      campaign,
      ...(rollbackFromVersion ? { rollbackFromVersion } : {}),
      ...(rebootReason ? { rebootReason } : {}),
    });
    const result = await sendReport(`${reportUrl}/boot-ok${orgQuery}`, body, policy);
    if (result.status === "accepted") {
      if (campaign) await storage.set(installKey, "1");
      void crashes.flush(policy);
    } else if (result.status === "disabled") {
      await crashes.clear();
    } else if (result.status === "queued") {
      // A start that arrives hours later would be counted in the wrong hour
      return { status: "failed", error: result.error };
    }
    return result;
  }

  let start: Promise<TelemetryResult> | undefined;

  return {
    currentVersion,
    channel: buildChannel,

    checkUpdate({ channel, ...limits } = {}) {
      const key = channel ?? buildChannel ?? "";
      let check = checks.get(key);
      if (!check) {
        check = fetchUpdate(channel, toPolicy(limits)).finally(() => checks.delete(key));
        checks.set(key, check);
      }
      return check;
    },

    async getSkewStatus({ channel, timeoutMs } = {}) {
      try {
        return await request({
          url: feedAddress(channel),
          init: { method: "HEAD", headers: await getRequestHeaders() },
          policy: toPolicy({ timeoutMs, retries: 0 }),
          accept: [426],
          read: (response) => readSkew(response.headers),
        });
      } catch {
        return null;
      }
    },

    reportStart(given = {}) {
      start ??= sendStart(given).then((result) => {
        if (result.status === "failed") start = undefined;
        return result;
      });
      return start;
    },

    async reportCrash({ fatal, timeoutMs, retries, ...given }) {
      if (!isTelemetryOn) return { status: "disabled" };
      try {
        const report = createCrashReport(buildIdentity(given), given);
        return await crashes.add(report, toPolicy({ timeoutMs, retries }, fatal ? FATAL_POLICY : undefined));
      } catch (thrown) {
        const error =
          thrown instanceof ThoonSdkError ? thrown : invalidOption("The crash could not be described");
        return { status: "failed", error };
      }
    },

    async getChangelog({ channel, limit, cursor, since, ...limits } = {}) {
      const query = new URLSearchParams({
        ...(limit === undefined ? {} : { limit: String(limit) }),
        ...(since ? { since } : {}),
        ...(cursor ? { cursor } : {}),
      });
      const url = `${urlsFor(channel).base}/changelog.json${query.size > 0 ? `?${query}` : ""}`;
      const cacheKey = storageKey(`changelog:${channel ?? buildChannel ?? ""}`);
      let cached = getCachedChangelog(url);
      if (!cached) {
        const rawCached = await storage.get(cacheKey);
        const parsedCache = rawCached === null ? undefined : parseJson(rawCached);
        if (
          isRecord(parsedCache) &&
          parsedCache.url === url &&
          typeof parsedCache.body === "string" &&
          typeof parsedCache.etag === "string" &&
          parsedCache.etag.trim()
        ) {
          cached = { etag: parsedCache.etag.trim(), body: parsedCache.body };
          setCachedChangelog(url, cached.etag, cached.body);
        }
      }
      return request({
        url,
        init: {
          headers: {
            Accept: "application/json",
            ...(await getRequestHeaders()),
            ...(cached ? { "If-None-Match": cached.etag } : {}),
          },
        },
        policy: toPolicy(limits),
        accept: [304],
        read: async (response) => {
          if (response.status === 304) {
            if (!cached) {
              throw new ThoonSdkError("invalid_response", "Thoon answered 304 to a request without an ETag");
            }
            return parseChangelog(cached.body);
          }
          const body = await response.text();
          const page = parseChangelog(body);
          const etag = response.headers.get("ETag")?.trim();
          if (etag) {
            setCachedChangelog(url, etag, body);
            await storage.set(cacheKey, JSON.stringify({ url, etag, body }));
          }
          return page;
        },
      });
    },

    urls: (channel) => urlsFor(channel),
    crashWebhookUrl: (provider) => {
      const normalized = requireText(provider, "provider").replace(/^\/+|\/+$/g, "").toLowerCase();
      if (!normalized || normalized.includes("/")) {
        throw invalidOption("provider must be a single path segment");
      }
      return `${reportUrl}/ingest/${encodeURIComponent(normalized)}${orgQuery}`;
    },
    async flush() {
      await crashes.flush(DEFAULT_POLICY);
    },
    getRequestHeaders,
  };
}
