import type {
  ReportCrashOptions,
  ReportStartOptions,
  TelemetryResult,
  ThoonClient,
} from "@thoon-sdk/core";
import { feedUrls } from "@thoon-sdk/core/feed";
import { createCheckRunner, type ManagedResult } from "@thoon-sdk/core/internal";

/**
 * Connects Cordova / React Native CodePush OTA updates with Thoon and Crash Guard.
 * Nothing is imported from `cordova-plugin-code-push` or `react-native-code-push`:
 * pass the plugin object into `createThoonCordovaUpdater`.
 */

export interface CodePushRemotePackageLike {
  appVersion: string;
  label?: string;
  description?: string;
  isMandatory?: boolean;
  packageHash?: string;
  packageSize?: number;
  downloadUrl?: string;
}

export interface CodePushSyncOptions {
  /** Install mode numeric constant from CodePush (e.g. `ON_NEXT_RESTART`, `IMMEDIATE`). */
  installMode?: number;
  mandatoryInstallMode?: number;
  deploymentKey?: string;
  [key: string]: unknown;
}

/** The subset of `cordova-plugin-code-push` / `react-native-code-push` used here. */
export interface CodePushLike {
  checkForUpdate(deploymentKey?: string): Promise<CodePushRemotePackageLike | null>;
  sync(options?: CodePushSyncOptions): Promise<number>;
  notifyApplicationReady(): Promise<unknown>;
}

export interface ThoonCordovaOptions {
  codePush: CodePushLike;
  client: ThoonClient;
  /** Optional CodePush deployment key passed to `codePush.checkForUpdate(deploymentKey)`. */
  deploymentKey?: string;
  /** Set if the app is updated exclusively by an app store or MDM. */
  installSource?: string | null;
}

export type CordovaInstallResult =
  | { status: "installed"; syncStatus: number }
  | { status: "current"; syncStatus: number }
  | { status: "failed"; error: unknown };

export type CordovaUpdateCheck =
  | {
      status: "available";
      version: string;
      label: string | null;
      notes: string | null;
      mandatory: boolean;
      packageHash: string | null;
      packageSize: number | null;
      /** Runs `codePush.sync(options)`. Never rejects. */
      install(options?: CodePushSyncOptions): Promise<CordovaInstallResult>;
    }
  | { status: "current" }
  | { status: "failed"; error: unknown }
  | ManagedResult;

export interface ThoonCordovaUpdater {
  readonly manifestUrl: string;
  /** Never rejects. Calls at the same time share one check. */
  checkNow(): Promise<CordovaUpdateCheck>;
  /** Confirms the active bundle with CodePush, then reports a good start to Crash Guard. */
  reportStart(options?: ReportStartOptions): Promise<TelemetryResult>;
  reportCrash(options: ReportCrashOptions): Promise<TelemetryResult>;
}

export function createThoonCordovaUpdater(options: ThoonCordovaOptions): ThoonCordovaUpdater {
  const { codePush, client, deploymentKey, installSource } = options;
  const manifestUrl = client.urls().codepushManifest;
  let activeInstall: Promise<CordovaInstallResult> | undefined;

  function install(given?: CodePushSyncOptions): Promise<CordovaInstallResult> {
    if (activeInstall) return activeInstall;
    activeInstall = (async (): Promise<CordovaInstallResult> => {
      try {
        const syncStatus = await codePush.sync(given);
        // CodePush SyncStatus: 0 = UP_TO_DATE, 1 = UPDATE_INSTALLED, 2 = UPDATE_IGNORED, 3 = UNKNOWN_ERROR
        if (syncStatus === 1) return { status: "installed", syncStatus };
        if (syncStatus === 0) return { status: "current", syncStatus };
        return {
          status: "failed",
          error: new Error(`CodePush sync did not install update (status ${syncStatus})`),
        };
      } catch (error) {
        return { status: "failed", error };
      }
    })().finally(() => {
      activeInstall = undefined;
    });
    return activeInstall;
  }

  async function runCheck(): Promise<CordovaUpdateCheck> {
    let remote: CodePushRemotePackageLike | null;
    try {
      remote = await codePush.checkForUpdate(deploymentKey);
    } catch (error) {
      return { status: "failed", error };
    }
    if (!remote) return { status: "current" };
    return {
      status: "available",
      version: remote.appVersion,
      label: remote.label ?? null,
      notes: remote.description ?? null,
      mandatory: remote.isMandatory === true,
      packageHash: remote.packageHash ?? null,
      packageSize: remote.packageSize ?? null,
      install: (given) => install(given),
    };
  }

  return {
    manifestUrl,
    checkNow: createCheckRunner(installSource, runCheck),
    async reportStart(given) {
      await codePush.notifyApplicationReady().catch(() => {});
      return client.reportStart(given);
    },
    reportCrash: (given) => client.reportCrash(given),
  };
}

export interface CodePushConfig {
  serverUrl: string;
}

/**
 * Configuration for `cordova-plugin-code-push` / `react-native-code-push`.
 * Points `serverUrl` at Thoon's channel base URL so CodePush's `/v0.1/public/codepush/update_check`
 * and `updateCheck` requests resolve cleanly.
 */
export function codepushConfig(options: {
  org: string;
  project: string;
  channel?: string;
  baseUrl?: string;
  feedBaseUrl?: string;
}): CodePushConfig {
  return {
    serverUrl: feedUrls(options).base,
  };
}
