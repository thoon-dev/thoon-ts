import type { ReportCrashOptions, TelemetryResult, ThoonClient, ThoonSkew } from "@thoon-sdk/core";
import { shouldRetryStatus } from "@thoon-sdk/core/feed";
import { managedBy, type ManagedResult, retryAsync, singleFlight, withDefaultTimers } from "@thoon-sdk/core/internal";

/**
 * Connects electron-updater and Crash Guard. Nothing is imported from Electron: pass in the
 * `autoUpdater` of electron-updater and Electron's `app`.
 */

export interface ElectronUpdateInfo {
  version: string;
}

interface UpdaterEvents {
  (event: "update-available" | "update-downloaded", listener: (info: ElectronUpdateInfo) => void): unknown;
  (event: "error", listener: (error: Error) => void): unknown;
}

/** The part of electron-updater's `autoUpdater` that is used. */
export interface ElectronUpdaterLike {
  setFeedURL(options: { provider: "generic"; url: string; useMultipleRangeRequest: boolean }): void;
  checkForUpdates(): Promise<{
    updateInfo: ElectronUpdateInfo;
    downloadPromise?: Promise<unknown> | null;
  } | null>;
  downloadUpdate(): Promise<unknown>;
  on: UpdaterEvents;
  removeListener: UpdaterEvents;
  allowDowngrade: boolean;
  requestHeaders: Record<string, string | string[] | number | undefined> | null;
}

interface WindowLike {
  webContents: { once(event: "did-finish-load", listener: () => void): unknown };
}
type WindowCreatedListener = (event: unknown, window: WindowLike) => void;

/** The part of Electron's `app` that is used. */
export interface ElectronAppLike {
  readonly isPackaged: boolean;
  on(event: "browser-window-created", listener: WindowCreatedListener): unknown;
  removeListener(event: "browser-window-created", listener: WindowCreatedListener): unknown;
}

interface ProcessEvents {
  (event: "uncaughtExceptionMonitor", listener: (error: Error) => void): unknown;
  (event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
}
export interface ProcessLike {
  on: ProcessEvents;
  removeListener: ProcessEvents;
}
declare const process: ProcessLike | undefined;

export interface ThoonElectronOptions {
  autoUpdater: ElectronUpdaterLike;
  /** Without it, call `reportStart()` yourself, and do not attach in development. */
  app?: ElectronAppLike;
  /** Its `channel` is the one this build was published on. */
  client: ThoonClient;
  /** The channel to get updates from, if the user chose another one. */
  channel?: string;
  /**
   * Reports a start when the first window has loaded, and uncaught exceptions of the main process.
   * On by default.
   */
  autoReportLifecycle?: boolean;
  /**
   * Also reports unhandled promise rejections. Off by default: Electron keeps running after one, and
   * each counts as a crash, so a harmless one could halt a good release.
   */
  reportUnhandledRejections?: boolean;
  /** From `detectInstallSource()`. A store or package manager then updates the app, not this updater. */
  installSource?: string | null;
  onUpdateAvailable?: (info: ElectronUpdateInfo) => void;
  /** Ask the user, then call `autoUpdater.quitAndInstall()`. */
  onUpdateDownloaded?: (info: ElectronUpdateInfo) => void;
  /** Called once for each check or download that failed for good. The app keeps running. */
  onError?: (error: unknown) => void;
  /** For tests. */
  process?: ProcessLike;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type ElectronUpdateCheck =
  /** With electron-updater's `autoDownload`, the download has started. */
  | { status: "available"; version: string }
  | { status: "current" }
  | { status: "failed"; error: unknown }
  /** Updated by this store or package manager. */
  | ManagedResult
  /** Not packaged, or disposed. */
  | { status: "inactive" };

export interface ThoonElectronUpdater {
  /** Never rejects. */
  checkNow(): Promise<ElectronUpdateCheck>;
  /**
   * Gets updates from another channel from the next check on. Reports keep naming the channel of the
   * running build. Someone who leaves `beta` stays on their version until `stable` has a newer one.
   */
  switchChannel(channel: string): void;
  /** What the version policy says. Does not count as an update check. */
  getSkewStatus(): Promise<ThoonSkew | null>;
  /** For apps without a window, or with `autoReportLifecycle: false`. Sent once. */
  reportStart(): Promise<TelemetryResult>;
  /** Reports a crash to Crash Guard. */
  reportCrash(options: ReportCrashOptions): Promise<TelemetryResult>;
  /** Removes every listener that was added here. */
  dispose(): void;
}

const MAX_RETRIES = 2;
const BASE_DELAY_MS = 1_000;

/** A 429 is not repeated: Thoon asks for over a minute, and electron-updater does not say how long. */
function isTransient(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const statusCode = "statusCode" in error ? error.statusCode : undefined;
  if (typeof statusCode === "number") return statusCode !== 429 && shouldRetryStatus(statusCode);
  const text = `${"code" in error ? error.code : ""} ${"message" in error ? error.message : ""}`;
  return /net::ERR_|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|timed out/.test(text);
}

interface AttachedState {
  status: "attached";
  /** `offered` once electron-updater has announced a version during this check. */
  check: "idle" | "asking" | "offered";
  /** electron-updater gives every check the download that is already running, so one check watches it. */
  download: "idle" | "watched";
}

type UpdaterState =
  | AttachedState
  | { status: "managed"; source: string }
  /** In development nothing is updated or reported. */
  | { status: "unpackaged" }
  | { status: "disposed" };

export function createThoonElectronUpdater(options: ThoonElectronOptions): ThoonElectronUpdater {
  const { autoUpdater, app, client, installSource, onError } = options;
  const timers = withDefaultTimers(options);
  let channel = options.channel ?? client.channel;
  let state: UpdaterState = { status: "attached", check: "idle", download: "idle" };
  if (installSource) state = { status: "managed", source: installSource };
  if (app && !app.isPackaged) state = { status: "unpackaged" };
  const isDisposed = () => state.status === "disposed";
  const cleanups: (() => void)[] = [];

  const setFeed = () =>
    autoUpdater.setFeedURL({
      provider: "generic",
      url: client.urls(channel).base,
      // Object storage refuses several ranges in one request
      useMultipleRangeRequest: false,
    });

  async function setHeaders(): Promise<void> {
    const headers = await client.getRequestHeaders();
    if (isDisposed()) return;
    autoUpdater.requestHeaders = {
      ...autoUpdater.requestHeaders,
      ...headers,
      // Otherwise analytics and skew checks do not know which version asked
      "X-Thoon-Version": client.currentVersion,
      "X-Thoon-Client-Version": client.currentVersion,
    };
  }

  const withRetries = <T>(run: (attempt: number) => Promise<T>): Promise<T> =>
    retryAsync(run, {
      retries: MAX_RETRIES,
      timers,
      baseDelayMs: BASE_DELAY_MS,
      jitter: "full",
      shouldRetry: (error) => !isDisposed() && isTransient(error),
    });

  const reportError = (error: unknown) => {
    if (!isDisposed()) onError?.(error);
  };

  async function watchDownload(attached: AttachedState, download: Promise<unknown>): Promise<void> {
    if (isDisposed()) {
      await download.catch(() => {});
      return;
    }
    if (attached.download === "watched") {
      // Whoever watches repeats and reports a failure
      await download.catch(() => {});
      return;
    }
    attached.download = "watched";
    try {
      await withRetries((attempt) => (attempt === 0 ? download : autoUpdater.downloadUpdate()));
    } catch (error) {
      reportError(error);
    } finally {
      attached.download = "idle";
    }
  }

  async function runCheck(attached: AttachedState): Promise<ElectronUpdateCheck> {
    try {
      await setHeaders();
      if (isDisposed()) return { status: "inactive" };
      const result = await withRetries(() => {
        attached.check = "asking";
        return autoUpdater.checkForUpdates();
      });
      if (!result || isDisposed()) return { status: "inactive" };
      const { downloadPromise, updateInfo } = result;
      if (downloadPromise) void watchDownload(attached, downloadPromise);
      return attached.check === "offered"
        ? { status: "available", version: updateInfo.version }
        : { status: "current" };
    } catch (error) {
      if (isDisposed()) return { status: "inactive" };
      reportError(error);
      return { status: "failed", error };
    } finally {
      attached.check = "idle";
    }
  }

  function listenToUpdater(attached: AttachedState): void {
    const onAvailable = (info: ElectronUpdateInfo) => {
      if (attached.check === "asking") attached.check = "offered";
      options.onUpdateAvailable?.(info);
    };
    const onDownloaded = (info: ElectronUpdateInfo) => options.onUpdateDownloaded?.(info);
    // Without a listener, Node.js throws the `error` event
    const onUpdaterError = (error: Error) => {
      // While a check or download is repeated here, one failed attempt is not an error yet
      if (attached.check === "idle" && attached.download === "idle") onError?.(error);
    };
    autoUpdater.on("update-available", onAvailable);
    autoUpdater.on("update-downloaded", onDownloaded);
    autoUpdater.on("error", onUpdaterError);
    cleanups.push(() => {
      autoUpdater.removeListener("update-available", onAvailable);
      autoUpdater.removeListener("update-downloaded", onDownloaded);
      autoUpdater.removeListener("error", onUpdaterError);
    });
  }

  function listenToCrashes(target: ProcessLike): void {
    // Only watches. A listener for `uncaughtException` would keep a broken app running.
    const onException = (error: Error) => void client.reportCrash({ error, fatal: true });
    target.on("uncaughtExceptionMonitor", onException);
    cleanups.push(() => target.removeListener("uncaughtExceptionMonitor", onException));

    if (!options.reportUnhandledRejections) return;
    const onRejection = (reason: unknown) => {
      // The warning that Node.js prints without a listener
      console.error("Unhandled promise rejection:", reason);
      void client.reportCrash({ error: reason });
    };
    target.on("unhandledRejection", onRejection);
    cleanups.push(() => target.removeListener("unhandledRejection", onRejection));
  }

  function listenToWindows(target: ElectronAppLike): void {
    // `whenReady` is too early: a release that shows an empty window would count as a good start
    const onWindow: WindowCreatedListener = (_event, window) => {
      window.webContents.once("did-finish-load", () => {
        if (!isDisposed()) void client.reportStart();
      });
    };
    target.on("browser-window-created", onWindow);
    cleanups.push(() => target.removeListener("browser-window-created", onWindow));
  }

  if (state.status === "attached") {
    setFeed();
    listenToUpdater(state);
  }
  if (state.status !== "unpackaged" && (options.autoReportLifecycle ?? true)) {
    if (app) listenToWindows(app);
    const target = options.process ?? (typeof process === "undefined" ? undefined : process);
    if (target) listenToCrashes(target);
  }

  const checkOnce = singleFlight(async () =>
    state.status === "attached" ? runCheck(state) : { status: "inactive" as const },
  );

  return {
    async checkNow() {
      if (state.status === "managed") return managedBy(state.source);
      return state.status === "attached" ? checkOnce() : { status: "inactive" };
    },

    switchChannel(next) {
      // Also checks the name, before anything changes
      client.urls(next);
      channel = next;
      if (state.status !== "attached") return;
      setFeed();
      // electron-updater turns this on when an app sets `autoUpdater.channel`
      autoUpdater.allowDowngrade = false;
    },

    getSkewStatus: () => client.getSkewStatus({ channel }),

    async reportStart() {
      return state.status === "unpackaged" ? { status: "disabled" } : client.reportStart();
    },

    async reportCrash(given) {
      return state.status === "unpackaged" ? { status: "disabled" } : client.reportCrash(given);
    },

    dispose() {
      state = { status: "disposed" };
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
  };
}
