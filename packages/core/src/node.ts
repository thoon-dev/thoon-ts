import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createThoonClient, type ThoonClient, type ThoonClientOptions } from "./client";
import { isRecord, parseJson } from "./errors";
import type { KeyValueStorage } from "./storage";

/**
 * Keeps the SDK's values in one JSON file, such as `thoon.json` in the app's data folder. Use one file
 * for each process that runs at the same time. It writes before it returns, so a crash report is on
 * disk even if the process ends right after.
 */
export function fileStorage(path: string): KeyValueStorage {
  let values: Map<string, string> | undefined;

  function load(): Map<string, string> {
    if (!values) {
      const saved = existsSync(path) ? parseJson(readFileSync(path, "utf8")) : undefined;
      values = new Map(
        Object.entries(isRecord(saved) ? saved : {}).flatMap(([key, value]) =>
          typeof value === "string" ? [[key, value]] : [],
        ),
      );
    }
    return values;
  }

  function save(next: Map<string, string>): void {
    mkdirSync(dirname(path), { recursive: true });
    // Replaced as a whole, so a crash while writing leaves the old file
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(Object.fromEntries(next)), { mode: 0o600 });
    renameSync(temporary, path);
  }

  return {
    get: (key) => load().get(key) ?? null,
    set: (key, value) => save(load().set(key, value)),
    delete: (key) => {
      if (load().delete(key)) save(load());
    },
  };
}

export type InstallSource =
  | "mac-app-store"
  | "microsoft-store"
  | "homebrew"
  | "winget"
  | "scoop"
  | "snap"
  | "flatpak"
  | "npm"
  | "nix";

const MANAGED_PATHS: readonly (readonly [InstallSource, RegExp])[] = [
  ["homebrew", /\/(?:cellar|caskroom)\//],
  ["snap", /^\/snap\//],
  ["scoop", /\/scoop\/(?:apps|shims)\//],
  ["winget", /\/microsoft\/winget\/(?:packages|links)\//],
  ["microsoft-store", /\/program files\/windowsapps\//],
  ["npm", /\/node_modules\//],
  ["nix", /\/nix\/store\//],
];

/**
 * The store or package manager that installed this program, or `null` for a direct download. Those
 * update it themselves, so it must not replace its own files. Only the path is read, not inherited
 * variables such as `SNAP`, which a program also gets from the terminal that started it. A Homebrew
 * cask that moved its app to `/Applications` therefore looks like a direct download.
 */
export function detectInstallSource(
  executablePath: string = process.execPath,
  env: Readonly<Record<string, string | undefined>> = process.env,
): InstallSource | null {
  const path = executablePath.replaceAll("\\", "/");
  const lower = path.toLowerCase();
  const bundleEnd = lower.indexOf(".app/");
  if (bundleEnd >= 0 && existsSync(`${path.slice(0, bundleEnd + 4)}/Contents/_MASReceipt/receipt`)) {
    return "mac-app-store";
  }
  if (env.FLATPAK_ID && lower.startsWith("/app/")) return "flatpak";
  return MANAGED_PATHS.find(([, pattern]) => pattern.test(lower))?.[0] ?? null;
}

export interface NodeThoonClientOptions extends ThoonClientOptions {
  /** Path to a JSON file used for `fileStorage` when `storage` is not provided. */
  storagePath?: string;
}

/**
 * Convenience factory for Node.js and Electron main processes.
 * Defaults `platform` to `process.platform`, `arch` to `process.arch`,
 * and creates `fileStorage(storagePath)` when `storagePath` is given.
 */
export function createNodeClient(options: NodeThoonClientOptions): ThoonClient {
  const { storagePath, storage, platform = process.platform, arch = process.arch, ...rest } = options;
  return createThoonClient({
    ...rest,
    platform,
    arch,
    storage: storage ?? (storagePath ? fileStorage(storagePath) : undefined),
  });
}
