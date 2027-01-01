import type {
  ReportCrashOptions,
  ReportStartOptions,
  TelemetryResult,
  ThoonClient,
} from "@thoon-sdk/core";
import { feedUrls } from "@thoon-sdk/core/feed";
import { createCheckRunner, type ManagedResult } from "@thoon-sdk/core/internal";

/**
 * Connects Expo Updates OTA updates with Thoon and Crash Guard.
 * Nothing is imported from `expo-updates`: pass the module into `createThoonExpoUpdater`.
 */

/** Minimal result returned by `expo-updates`'s `checkForUpdateAsync()`. */
export interface ExpoUpdateCheckResultLike {
  isAvailable: boolean;
  manifest?: { id?: string; [key: string]: unknown } | null;
  reason?: string;
}

/** Minimal result returned by `expo-updates`'s `fetchUpdateAsync()`. */
export interface ExpoUpdateFetchResultLike {
  isNew: boolean;
  manifest?: { id?: string; [key: string]: unknown } | null;
}

/** The subset of `expo-updates` used here. */
export interface ExpoUpdatesLike {
  checkForUpdateAsync(): Promise<ExpoUpdateCheckResultLike>;
  fetchUpdateAsync(): Promise<ExpoUpdateFetchResultLike>;
  reloadAsync(): Promise<void>;
}

export interface ThoonExpoOptions {
  updates: ExpoUpdatesLike;
  client: ThoonClient;
  /** Set if the app is updated exclusively by an app store or MDM. */
  installSource?: string | null;
}

export interface ExpoInstallOptions {
  /** `reload` restarts into the new bundle immediately. `next` applies on the next cold start. Defaults to `next`. */
  when?: "reload" | "next";
}

export type ExpoInstallResult =
  | { status: "installed"; manifestId: string | null }
  | { status: "current" }
  | { status: "failed"; stage: "fetch" | "reload"; error: unknown };

export type ExpoUpdateCheck =
  | {
      status: "available";
      manifestId: string | null;
      manifest: { id?: string; [key: string]: unknown } | null;
      /** Fetches the update and optionally reloads immediately. Never rejects. */
      install(options?: ExpoInstallOptions): Promise<ExpoInstallResult>;
    }
  | { status: "current" }
  | { status: "failed"; error: unknown }
  | ManagedResult;

export interface ThoonExpoUpdater {
  readonly manifestUrl: string;
  /** Never rejects. Calls at the same time share one check. */
  checkNow(): Promise<ExpoUpdateCheck>;
  reportStart(options?: ReportStartOptions): Promise<TelemetryResult>;
  reportCrash(options: ReportCrashOptions): Promise<TelemetryResult>;
}

export function createThoonExpoUpdater(options: ThoonExpoOptions): ThoonExpoUpdater {
  const { updates, client, installSource } = options;
  const manifestUrl = client.urls().expoManifest;
  let activeInstall: Promise<ExpoInstallResult> | undefined;

  function install(given: ExpoInstallOptions = {}): Promise<ExpoInstallResult> {
    if (activeInstall) return activeInstall;
    activeInstall = (async (): Promise<ExpoInstallResult> => {
      const { when = "next" } = given;
      let fetched: ExpoUpdateFetchResultLike;
      try {
        fetched = await updates.fetchUpdateAsync();
      } catch (error) {
        return { status: "failed", stage: "fetch", error };
      }
      if (!fetched.isNew) return { status: "current" };
      if (when === "reload") {
        try {
          await updates.reloadAsync();
        } catch (error) {
          return { status: "failed", stage: "reload", error };
        }
      }
      return { status: "installed", manifestId: fetched.manifest?.id ?? null };
    })().finally(() => {
      activeInstall = undefined;
    });
    return activeInstall;
  }

  async function runCheck(): Promise<ExpoUpdateCheck> {
    let result: ExpoUpdateCheckResultLike;
    try {
      result = await updates.checkForUpdateAsync();
    } catch (error) {
      return { status: "failed", error };
    }
    if (!result.isAvailable) return { status: "current" };
    const manifest = result.manifest ?? null;
    return {
      status: "available",
      manifestId: manifest?.id ?? null,
      manifest,
      install: (given) => install(given),
    };
  }

  return {
    manifestUrl,
    checkNow: createCheckRunner(installSource, runCheck),
    reportStart: (given) => client.reportStart(given),
    reportCrash: (given) => client.reportCrash(given),
  };
}

export interface ExpoUpdatesConfig {
  url: string;
}

/**
 * `updates` config for `app.json` / `app.config.ts`. Points `expo-updates` directly at
 * Thoon's `expo.json` manifest endpoint.
 */
export function expoUpdatesConfig(options: {
  org: string;
  project: string;
  channel?: string;
  baseUrl?: string;
  feedBaseUrl?: string;
}): ExpoUpdatesConfig {
  return {
    url: feedUrls(options).expoManifest,
  };
}
