import {
  type FetchLike,
  type ReportCrashOptions,
  type ReportStartOptions,
  type TelemetryResult,
  type ThoonClient,
  ThoonSdkError,
} from "@thoon-sdk/core";
import { feedUrls, isRecord, isTrustedUrl, parseJson, textOrNull } from "@thoon-sdk/core/feed";
import {
  createCheckRunner,
  createHttpClient,
  type ManagedResult,
  readTextBounded,
  withDefaultTimers,
} from "@thoon-sdk/core/internal";

/**
 * Connects Capacitor / Ionic (and Cordova-style) web bundle OTA updates with Thoon and Crash Guard.
 * Nothing is imported from Capacitor, Capgo or Capawesome: pass the plugin module into an adapter.
 */

export interface CapacitorBundle {
  id: string;
  version: string;
  url: string;
  sha256?: string | null;
}

/** Minimal bundle-switching interface shared by Capgo, Capawesome and custom native plugins. */
export interface CapacitorBundleAdapter {
  download(bundle: CapacitorBundle): Promise<{ id: string }>;
  setNext(bundleId: string): Promise<void>;
  setAndReload(bundleId: string): Promise<void>;
  /** Clears the plugin's rollback timer after the app boots cleanly. */
  notifyReady(): Promise<void>;
}

/** The subset of `@capgo/capacitor-updater`'s `CapacitorUpdater` used here. */
export interface CapgoUpdaterLike {
  download(options: { url: string; version: string; checksum?: string }): Promise<{ id: string }>;
  next(options: { id: string }): Promise<unknown>;
  set(options: { id: string }): Promise<unknown>;
  notifyAppReady(): Promise<unknown>;
}

/** Adapts `@capgo/capacitor-updater` without importing it. */
export function fromCapgoUpdater(updater: CapgoUpdaterLike): CapacitorBundleAdapter {
  return {
    download: (bundle) =>
      updater.download({
        url: bundle.url,
        version: bundle.version,
        ...(bundle.sha256 ? { checksum: bundle.sha256 } : {}),
      }),
    setNext: async (id) => {
      await updater.next({ id });
    },
    setAndReload: async (id) => {
      await updater.set({ id });
    },
    notifyReady: async () => {
      await updater.notifyAppReady();
    },
  };
}

/** The subset of `@capawesome/capacitor-live-update`'s `LiveUpdate` used here. */
export interface CapawesomeLiveUpdateLike {
  downloadBundle(options: {
    url: string;
    bundleId: string;
    artifactType?: "zip";
    checksum?: string;
  }): Promise<unknown>;
  setNextBundle(options: { bundleId: string }): Promise<unknown>;
  reload(): Promise<unknown>;
  ready(): Promise<unknown>;
}

/** Adapts `@capawesome/capacitor-live-update` without importing it. */
export function fromCapawesomeLiveUpdate(updater: CapawesomeLiveUpdateLike): CapacitorBundleAdapter {
  return {
    download: async (bundle) => {
      await updater.downloadBundle({
        url: bundle.url,
        bundleId: bundle.id,
        artifactType: "zip",
        ...(bundle.sha256 ? { checksum: bundle.sha256 } : {}),
      });
      return { id: bundle.id };
    },
    setNext: async (bundleId) => {
      await updater.setNextBundle({ bundleId });
    },
    setAndReload: async (bundleId) => {
      await updater.setNextBundle({ bundleId });
      await updater.reload();
    },
    notifyReady: async () => {
      await updater.ready();
    },
  };
}

export interface ThoonCapacitorOptions {
  adapter: CapacitorBundleAdapter;
  client: ThoonClient;
  /** The channel to get updates from. Defaults to the one of the client. */
  channel?: string;
  /** Set if the app is updated exclusively by an app store or MDM. */
  installSource?: string | null;
  /** Native platform sent to `POST /capacitor.json` (e.g. `"ios"`, `"android"`). */
  platform?: string;
  /** Optional native build number sent as `version_build`. */
  versionBuild?: string;
  /** Optional OS version sent as `version_os`. */
  versionOs?: string;
  /** Custom `fetch` implementation for `POST /capacitor.json`. */
  fetchImpl?: FetchLike;
}

export interface CapacitorInstallOptions {
  /** `reload` switches immediately. `next` applies on the next cold start. Defaults to `next`. */
  when?: "reload" | "next";
}

export type CapacitorInstallResult =
  | { status: "installed"; bundleId: string }
  | { status: "failed"; stage: "download" | "apply"; error: unknown };

export type CapacitorUpdateCheck =
  | {
      status: "available";
      version: string;
      bundleId: string;
      url: string;
      sha256: string | null;
      notes: string | null;
      critical: boolean;
      /** Downloads and activates the zipped web bundle. Never rejects. */
      install(options?: CapacitorInstallOptions): Promise<CapacitorInstallResult>;
    }
  | { status: "current" }
  | { status: "manual_update_required"; minimumVersion: string; latestVersion: string; notes: string | null }
  | { status: "failed"; error: ThoonSdkError | Error }
  | ManagedResult;

export interface ThoonCapacitorUpdater {
  readonly manifestUrl: string;
  /** Never rejects. Calls at the same time share one check. */
  checkNow(): Promise<CapacitorUpdateCheck>;
  /** Confirms the active bundle with the native plugin, then reports a good start to Crash Guard. */
  reportStart(options?: ReportStartOptions): Promise<TelemetryResult>;
  reportCrash(options: ReportCrashOptions): Promise<TelemetryResult>;
}

export function createThoonCapacitorUpdater(options: ThoonCapacitorOptions): ThoonCapacitorUpdater {
  const { adapter, client, channel, installSource, platform, versionBuild, versionOs } = options;
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const request = createHttpClient({
    fetchImpl,
    ...withDefaultTimers({}),
    now: Date.now,
  });
  const manifestUrl = client.urls(channel).capacitorManifest;

  let activeInstall: Promise<CapacitorInstallResult> | undefined;

  function install(
    bundle: CapacitorBundle,
    given: CapacitorInstallOptions = {},
  ): Promise<CapacitorInstallResult> {
    if (activeInstall) return activeInstall;
    activeInstall = (async (): Promise<CapacitorInstallResult> => {
      const { when = "next" } = given;
      let downloaded: { id: string };
      try {
        downloaded = await adapter.download(bundle);
      } catch (error) {
        return { status: "failed", stage: "download", error };
      }
      try {
        await (when === "reload"
          ? adapter.setAndReload(downloaded.id)
          : adapter.setNext(downloaded.id));
        return { status: "installed", bundleId: downloaded.id };
      } catch (error) {
        return { status: "failed", stage: "apply", error };
      }
    })().finally(() => {
      activeInstall = undefined;
    });
    return activeInstall;
  }

  async function runCheck(): Promise<CapacitorUpdateCheck> {
    try {
      const headers = await client.getRequestHeaders();
      const deviceId = headers["X-Device-Id"];
      const body: Record<string, string> = {
        version_name: client.currentVersion,
        ...(platform ? { platform } : {}),
        ...(deviceId ? { device_id: deviceId } : {}),
        ...(versionBuild ? { version_build: versionBuild } : {}),
        ...(versionOs ? { version_os: versionOs } : {}),
        ...(channel ?? client.channel ? { channel: (channel ?? client.channel)! } : {}),
      };
      return await request<CapacitorUpdateCheck>({
        url: manifestUrl,
        policy: { retries: 0, timeoutMs: 10_000 },
        accept: [204, 426],
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            ...headers,
          },
          body: JSON.stringify(body),
        },
        read: async (response) => {
          if (response.status === 204) return { status: "current" };
          const text = await readTextBounded(response);
          const payload = parseJson(text);

          if (response.status === 426) {
            const error = isRecord(payload) && isRecord(payload.error) ? payload.error : {};
            const details = isRecord(error.details) ? error.details : {};
            return {
              status: "manual_update_required",
              minimumVersion: textOrNull(details.minimumVersion) ?? client.currentVersion,
              latestVersion: textOrNull(details.latestVersion) ?? client.currentVersion,
              notes: textOrNull(details.notes),
            };
          }

          if (!isRecord(payload)) {
            return {
              status: "failed",
              error: new ThoonSdkError("invalid_response", "Invalid Capacitor update manifest"),
            };
          }
          const version = textOrNull(payload.version);
          const url = textOrNull(payload.url);
          if (!version && !url) return { status: "current" };
          if (!version || !url || !isTrustedUrl(url)) {
            return {
              status: "failed",
              error: new ThoonSdkError("invalid_response", "Untrusted or incomplete Capacitor bundle URL"),
            };
          }

          const sha256 = textOrNull(payload.checksum) ?? textOrNull(payload.sha256);
          const bundle: CapacitorBundle = {
            id: textOrNull(payload.releaseId) ?? textOrNull(payload.id) ?? version,
            version,
            url,
            sha256,
          };
          return {
            status: "available",
            version,
            bundleId: bundle.id,
            url: bundle.url,
            sha256: bundle.sha256 ?? null,
            notes: textOrNull(payload.notes),
            critical: payload.critical === true,
            install: (given) => install(bundle, given),
          };
        },
      });
    } catch (error) {
      return { status: "failed", error: error instanceof Error ? error : new Error(String(error)) };
    }
  }

  return {
    manifestUrl,
    checkNow: createCheckRunner(installSource, runCheck),
    async reportStart(given) {
      await adapter.notifyReady().catch(() => {});
      return client.reportStart(given);
    },
    reportCrash: (given) => client.reportCrash(given),
  };
}

export interface CapgoUpdaterConfig {
  updateUrl: string;
}

/**
 * `plugins.CapacitorUpdater` for `capacitor.config.ts`. Points `@capgo/capacitor-updater`'s
 * built-in POST check directly at Thoon's `capacitor.json` endpoint.
 */
export function capgoUpdaterConfig(options: {
  org: string;
  project: string;
  channel?: string;
  baseUrl?: string;
  feedBaseUrl?: string;
}): CapgoUpdaterConfig {
  return {
    updateUrl: feedUrls(options).capacitorManifest,
  };
}
