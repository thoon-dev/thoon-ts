import type { ReportCrashOptions, ReportStartOptions, TelemetryResult, ThoonClient } from "@thoon-sdk/core";
import { feedUrls } from "@thoon-sdk/core/feed";
import { createCheckRunner, type ManagedResult, retryAsync, withDefaultTimers } from "@thoon-sdk/core/internal";

/**
 * Connects the updater of Native Shell (nsh.dev) and Crash Guard. Nothing is imported from nsh: pass
 * in the module, as `import * as updater from "nsh/updater"`. The types follow nsh 0.9.0.
 */

export interface NshUpdate {
  version: string;
  notes?: string | null;
  /** The archive, or a store's page on phones. */
  url: string;
  canInstall: boolean;
  shell: boolean;
}

export interface NshDownloadProgress {
  received: number;
  total?: number | null;
}

/** The part of `nsh/updater` that is used. Follows nsh 0.9–0.11. */
export interface NshUpdaterLike {
  checkForUpdate(options?: { url?: string; channel?: string; locale?: string }): Promise<NshUpdate | null>;
  downloadUpdate(
    onProgress?: (progress: NshDownloadProgress) => void,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  installAndRestart(): Promise<void>;
  installOnQuit(): Promise<void>;
  /** Optional OTA package APIs (nsh 0.9+ runtime package updates). */
  checkForPackage?(options?: { url?: string; channel?: string; locale?: string }): Promise<NshUpdate | null>;
  downloadPackage?(
    onProgress?: (progress: NshDownloadProgress) => void,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  applyPackage?(options?: { when?: "restart" | "quit" }): Promise<void>;
  confirmPackage?(): Promise<void>;
}

export interface ThoonNshOptions {
  updater: NshUpdaterLike;
  client: ThoonClient;
  /** The channel to get updates from. Defaults to the one of the client. */
  channel?: string;
  /** The language for the notes, such as `zh-TW`. */
  locale?: string;
  /** Set if a store or package manager installed the app and updates it. */
  installSource?: string | null;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface NshInstallOptions {
  /** `restart` replaces the app now. `quit` waits until the user closes it. Defaults to `restart`. */
  when?: "restart" | "quit";
  onProgress?: (progress: NshDownloadProgress) => void;
  signal?: AbortSignal;
}

export type NshInstallResult =
  /** Installed when the app quits, or the app is restarting. */
  | { status: "installed" }
  | { status: "cancelled" }
  /** The app is unchanged. */
  | { status: "failed"; stage: "download" | "install"; error: unknown };

interface NshOffer {
  version: string;
  notes: string | null;
  /** Only the installed app is behind. The code it runs is already this version or newer. */
  shellOnly: boolean;
}

export type NshUpdateCheck =
  | ({
      status: "available";
      /** Downloads, checks against the signed manifest and installs. Never rejects. */
      install(options?: NshInstallOptions): Promise<NshInstallResult>;
    } & NshOffer)
  /** The app cannot replace itself here, as on phones. Show a button that opens `url`. */
  | ({ status: "open_link"; url: string } & NshOffer)
  | { status: "current" }
  /** Also when no signed release is offered on the channel. */
  | { status: "failed"; error: unknown }
  | ManagedResult;

export interface ThoonNshUpdater {
  readonly manifestUrl: string;
  /** Never rejects. Calls at the same time share one check. */
  checkNow(): Promise<NshUpdateCheck>;
  /**
   * Checks for an OTA runtime package update (nsh 0.9+). Returns `{ status: "current" }` if the
   * provided `updater` does not expose `checkForPackage`. Never rejects.
   */
  checkPackageNow(): Promise<NshUpdateCheck>;
  /**
   * Call it after the first frame. If the app updates by package, wait until nsh's trial of a new one
   * is over, or use `confirmAndReportStart()`.
   */
  reportStart(options?: ReportStartOptions): Promise<TelemetryResult>;
  /** Confirms a trial OTA package with nsh (if supported) before reporting a good start to Crash Guard. */
  confirmAndReportStart(options?: ReportStartOptions): Promise<TelemetryResult>;
  reportCrash(options: ReportCrashOptions): Promise<TelemetryResult>;
}

export function createThoonNshUpdater(options: ThoonNshOptions): ThoonNshUpdater {
  const { updater, client, locale, installSource } = options;
  const timers = withDefaultTimers(options);
  const manifestUrl = client.urls(options.channel).nshManifest;

  function makeInstaller(
    download: (onProgress?: (progress: NshDownloadProgress) => void, opts?: { signal?: AbortSignal }) => Promise<void>,
    apply: (when: "restart" | "quit") => Promise<void>,
  ) {
    let activeInstall: Promise<NshInstallResult> | undefined;
    return (given: NshInstallOptions = {}): Promise<NshInstallResult> => {
      if (activeInstall) return activeInstall;
      activeInstall = (async (): Promise<NshInstallResult> => {
        const { when = "restart", onProgress, signal } = given;
        const isCancelled = () => signal?.aborted === true;
        if (isCancelled()) return { status: "cancelled" };
        try {
          await download(onProgress, { signal });
        } catch (error) {
          return isCancelled() ? { status: "cancelled" } : { status: "failed", stage: "download", error };
        }
        // The download may have finished before it noticed
        if (isCancelled()) return { status: "cancelled" };
        try {
          await apply(when);
          return { status: "installed" };
        } catch (error) {
          return { status: "failed", stage: "install", error };
        }
      })().finally(() => {
        activeInstall = undefined;
      });
      return activeInstall;
    };
  }

  function makeCheck(
    check: (request: { url: string; locale?: string }) => Promise<NshUpdate | null>,
    install: (options?: NshInstallOptions) => Promise<NshInstallResult>,
  ) {
    return async (): Promise<NshUpdateCheck> => {
      try {
        const request = { url: manifestUrl, locale };
        // Retry once: manifest and signature are fetched separately and may race a publish/halt.
        const update = await retryAsync(() => check(request), { retries: 1, timers, shouldRetry: () => true });
        if (!update) return { status: "current" };
        const offer = { version: update.version, notes: update.notes ?? null, shellOnly: update.shell };
        return update.canInstall
          ? { status: "available", ...offer, install }
          : { status: "open_link", ...offer, url: update.url };
      } catch (error) {
        return { status: "failed", error };
      }
    };
  }

  const runCheck = makeCheck(
    (request) => updater.checkForUpdate(request),
    makeInstaller(
      (onProgress, opts) => updater.downloadUpdate(onProgress, opts),
      (when) => (when === "quit" ? updater.installOnQuit() : updater.installAndRestart()),
    ),
  );

  const runPackageCheck = updater.checkForPackage
    ? makeCheck(
        (request) => updater.checkForPackage!(request),
        async (given = {}) => {
          if (!updater.downloadPackage || !updater.applyPackage) {
            return { status: "failed", stage: "install", error: new Error("nsh/updater package APIs are unavailable") };
          }
          return makeInstaller(
            (onProgress, opts) => updater.downloadPackage!(onProgress, opts),
            (when) => updater.applyPackage!({ when }),
          )(given);
        },
      )
    : async (): Promise<NshUpdateCheck> => ({ status: "current" });

  return {
    manifestUrl,
    checkNow: createCheckRunner(installSource, runCheck),
    checkPackageNow: createCheckRunner(installSource, runPackageCheck),
    reportStart: (given) => client.reportStart(given),
    async confirmAndReportStart(given) {
      await updater.confirmPackage?.().catch(() => {});
      return client.reportStart(given);
    },
    reportCrash: (given) => client.reportCrash(given),
  };
}

export interface NshUpdaterConfig {
  source: "runtime";
  url: string;
  channels?: Record<string, string>;
  publicKey: string;
}

/**
 * `updater` for `nsh.json`. nsh lets an app name the manifest's address only with
 * `"source": "runtime"`, which this SDK needs to choose the channel. The key stays fixed in the
 * package, so a manifest from any address still has to be signed with yours.
 */
export function nshUpdaterConfig(options: {
  org: string;
  project: string;
  channel?: string;
  /** Additional opt-in channels (for example `["beta", "nightly"]`) written to `updater.channels`. */
  channels?: readonly string[];
  /** The contents of the `.pub` file from `nsh keygen`. */
  publicKey: string;
  baseUrl?: string;
  /** Your own domain, if the project has one. */
  feedBaseUrl?: string;
}): NshUpdaterConfig {
  const channels = options.channels?.length
    ? Object.fromEntries(
        options.channels.map((name) => [
          name,
          feedUrls({
            org: options.org,
            project: options.project,
            channel: name,
            baseUrl: options.baseUrl,
            feedBaseUrl: options.feedBaseUrl,
          }).nshManifest,
        ]),
      )
    : undefined;
  return {
    source: "runtime",
    url: feedUrls(options).nshManifest,
    ...(channels ? { channels } : {}),
    publicKey: options.publicKey.trim(),
  };
}
