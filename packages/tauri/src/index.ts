import type { ReportCrashOptions, ReportStartOptions, TelemetryResult, ThoonClient, ThoonSkew } from "@thoon-sdk/core";
import { type FeedUrlOptions, feedUrls, shouldRetryStatus } from "@thoon-sdk/core/feed";
import { createCheckRunner, type ManagedResult, retryAsync, withDefaultTimers } from "@thoon-sdk/core/internal";

/**
 * Connects the Tauri v2 updater plugin and Crash Guard. Nothing is imported from Tauri: pass in
 * `check` from `@tauri-apps/plugin-updater`.
 */

export type TauriDownloadEvent =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

/** The part of the plugin's `Update` that is used. */
export interface TauriUpdateLike {
  version: string;
  body?: string;
  download(onEvent?: (event: TauriDownloadEvent) => void): Promise<void>;
  install(): Promise<void>;
  close(): Promise<void>;
}

export type TauriCheckLike = (options?: {
  headers?: Record<string, string>;
  timeout?: number;
}) => Promise<TauriUpdateLike | null>;

export interface TauriDownloadProgress {
  downloadedBytes: number;
  /** `null` if the server did not say. */
  totalBytes: number | null;
}

export interface ThoonTauriOptions {
  check: TauriCheckLike;
  client: ThoonClient;
  /** Starts again from 0 when a download is repeated. */
  onProgress?: (progress: TauriDownloadProgress) => void;
  /** Set if a store or package manager installed the app and updates it. */
  installSource?: string | null;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type TauriInstallResult =
  /** On macOS and Linux, call `relaunch()` now. On Windows the installer has already closed the app. */
  | { status: "installed" }
  /**
   * The running version is unchanged, so the app can go on. `install()` can be called again, unless the
   * update was dismissed.
   */
  | { status: "failed"; stage: "download" | "install"; error: unknown };

export type TauriUpdateCheck =
  | {
      status: "available";
      version: string;
      notes: string | null;
      /** Downloads, checks the signature and installs. Never rejects. */
      install(): Promise<TauriInstallResult>;
      /**
       * Frees the update if the user does not want it now. A download that is running ends without being
       * installed, and an installation that has begun is finished first.
       */
      dismiss(): Promise<void>;
    }
  | { status: "current" }
  | { status: "failed"; error: unknown }
  | ManagedResult;

export interface ThoonTauriUpdater {
  /** Never rejects. Calls at the same time share one check. */
  checkNow(): Promise<TauriUpdateCheck>;
  /**
   * What the version policy says, without counting as an update check. Works with webview `fetch`
   * when `api.thoon.dev` is allowed (Thoon exposes skew headers via CORS). Pass `@tauri-apps/plugin-http`'s
   * `fetch` as `fetchImpl` only if webview network access is disabled.
   */
  getSkewStatus(): Promise<ThoonSkew | null>;
  /** Call it once the first screen works. */
  reportStart(options?: ReportStartOptions): Promise<TelemetryResult>;
  /** For JavaScript errors that end the app or make it useless. A Rust panic never gets here. */
  reportCrash(options: ReportCrashOptions): Promise<TelemetryResult>;
}

const CHECK_TIMEOUT_MS = 15_000;
const MAX_RETRIES = 1;
const BASE_DELAY_MS = 1_000;

/**
 * The plugin rejects with text, such as "Download request failed with status: 404 Not Found" or, from
 * reqwest, "HTTP status client error (404 Not Found)". A failed connection names no status.
 */
function isTransient(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  const status = /\bstatus\b\D{0,20}([1-5]\d\d)\b/i.exec(text)?.[1];
  return status === undefined || shouldRetryStatus(Number(status));
}

type OfferState =
  | { status: "offered" }
  | { status: "installing" | "installed"; result: Promise<TauriInstallResult> }
  /** `result` is of the installation that was running, or says that there is none. */
  | { status: "dismissed"; result: Promise<TauriInstallResult>; closed: Promise<void> };

export function createThoonTauriUpdater(options: ThoonTauriOptions): ThoonTauriUpdater {
  const { check, client, installSource, onProgress } = options;
  const timers = withDefaultTimers(options);

  const withRetry = <T>(run: () => Promise<T>, canRetry = () => true): Promise<T> =>
    retryAsync(run, {
      retries: MAX_RETRIES,
      timers,
      baseDelayMs: BASE_DELAY_MS,
      shouldRetry: (error) => canRetry() && isTransient(error),
    });

  function download(update: TauriUpdateLike): Promise<void> {
    let downloadedBytes = 0;
    let totalBytes: number | null = null;
    return update.download((event) => {
      if (event.event === "Finished") return;
      if (event.event === "Started") totalBytes = event.data.contentLength ?? null;
      else downloadedBytes += event.data.chunkLength;
      try {
        onProgress?.({ downloadedBytes, totalBytes });
      } catch (error) {
        // A mistake in the progress bar must not stop the update
        console.error("onProgress failed", error);
      }
    });
  }

  function describe(update: TauriUpdateLike): TauriUpdateCheck {
    let state: OfferState = { status: "offered" };
    const isDismissed = () => state.status === "dismissed";
    const dismissed = (): TauriInstallResult => ({
      status: "failed",
      stage: "download",
      error: new Error("The update was dismissed"),
    });

    async function runInstall(): Promise<TauriInstallResult> {
      try {
        await withRetry(async () => {
          // Also after the wait before a second attempt
          if (!isDismissed()) await download(update);
        }, () => !isDismissed());
      } catch (error) {
        return isDismissed() ? dismissed() : { status: "failed", stage: "download", error };
      }
      if (isDismissed()) return dismissed();
      try {
        // Not repeated by itself: it may have replaced some files already
        await update.install();
      } catch (error) {
        return { status: "failed", stage: "install", error };
      }
      return { status: "installed" };
    }

    async function closeAfter(result: Promise<TauriInstallResult> | undefined): Promise<void> {
      // The plugin still needs the update until then
      await result;
      await update.close().catch(() => {});
    }

    return {
      status: "available",
      version: update.version,
      notes: update.body ?? null,
      install() {
        if (state.status !== "offered") return state.result;
        // Starts after `state` is set, so that a dismissal from `onProgress` is not overwritten
        const result = Promise.resolve()
          .then(runInstall)
          .then((outcome) => {
            if (state.status === "installing") {
              state = outcome.status === "failed" ? { status: "offered" } : { status: "installed", result };
            }
            return outcome;
          });
        state = { status: "installing", result };
        return result;
      },
      dismiss() {
        if (state.status === "dismissed") return state.closed;
        const running = state.status === "offered" ? undefined : state.result;
        const closed = closeAfter(running);
        state = { status: "dismissed", result: running ?? Promise.resolve(dismissed()), closed };
        return closed;
      },
    };
  }

  async function runCheck(): Promise<TauriUpdateCheck> {
    try {
      const headers = await client.getRequestHeaders();
      const update = await withRetry(() => check({ headers, timeout: CHECK_TIMEOUT_MS }));
      return update ? describe(update) : { status: "current" };
    } catch (error) {
      return { status: "failed", error };
    }
  }

  return {
    checkNow: createCheckRunner(installSource, runCheck),
    getSkewStatus: () => client.getSkewStatus(),
    reportStart: (given) => client.reportStart(given),
    reportCrash: (given) => client.reportCrash(given),
  };
}

export interface TauriUpdaterConfig {
  pubkey: string;
  endpoints: string[];
}

/**
 * `plugins.updater` for `tauri.conf.json`. The address is fixed when the app is built: the plugin's
 * JavaScript cannot change it. To switch channels in a running app, use `updater_builder()` in Rust.
 */
export function tauriUpdaterConfig(options: FeedUrlOptions & { pubkey: string }): TauriUpdaterConfig {
  return {
    pubkey: options.pubkey,
    endpoints: [
      `${feedUrls(options).base}/latest.json?platform={{target}}&arch={{arch}}&currentVersion={{current_version}}`,
    ],
  };
}
