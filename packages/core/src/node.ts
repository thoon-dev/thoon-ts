import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createThoonClient, type ThoonClient, type ThoonClientOptions } from "./client";
import { invalidOption, isRecord, parseJson, ThoonSdkError, toSdkError } from "./errors";
import type { ThoonAsset } from "./feed";
import { type FetchLike, fetchPrivately } from "./http";
import type { KeyValueStorage } from "./storage";
import { isTrustedUrl } from "./url";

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

export interface DownloadVerifiedOptions {
  /** Override expected hex SHA-256 checksum (otherwise `asset.sha256` is required). */
  expectedSha256?: string;
  /** Optional custom `fetch` implementation. */
  fetchImpl?: FetchLike;
  /** Optional headers (for example from `client.getRequestHeaders()`). */
  headers?: Record<string, string>;
  /** Optional abort signal. */
  signal?: AbortSignal;
  /** Optional maximum byte limit. */
  maxBytes?: number;
  /** Optional download progress callback. */
  onProgress?: (progress: { received: number; total: number | null }) => void;
}

export interface VerifiedDownloadResult {
  path: string;
  bytesWritten: number;
  sha256: string;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

/**
 * Streams an asset to a randomized temporary file while computing SHA-256 incrementally,
 * verifies the digest before atomically renaming into `destinationPath`, and removes the
 * temporary file on any error or checksum mismatch.
 */
export async function downloadVerifiedToFile(
  asset: Pick<ThoonAsset, "url" | "sha256" | "sizeBytes">,
  destinationPath: string,
  options: DownloadVerifiedOptions = {},
): Promise<VerifiedDownloadResult> {
  if (!isTrustedUrl(asset.url)) {
    throw invalidOption("asset.url must be a trusted https:// address");
  }
  const expected = (options.expectedSha256 ?? asset.sha256 ?? "").trim().toLowerCase();
  if (!SHA256_HEX_RE.test(expected)) {
    throw invalidOption("A valid 64-character hex SHA-256 checksum is required");
  }
  if (!destinationPath.trim()) {
    throw invalidOption("destinationPath must not be empty");
  }
  const maxBytes = options.maxBytes;
  if (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes <= 0)) {
    throw invalidOption("maxBytes must be a positive number");
  }

  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  let response: Response;
  try {
    response = await fetchPrivately(fetchImpl, asset.url, {
      method: "GET",
      headers: options.headers,
      signal: options.signal,
    });
  } catch (thrown) {
    throw toSdkError(thrown, "Could not download asset");
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ThoonSdkError("http", `Asset download answered ${response.status}`, {
      status: response.status,
    });
  }

  mkdirSync(dirname(destinationPath), { recursive: true });
  const tempPath = `${destinationPath}.thoon-tmp-${randomBytes(8).toString("hex")}`;
  const contentLengthHeader = response.headers.get("Content-Length");
  const parsedLength = contentLengthHeader ? Number(contentLengthHeader) : Number.NaN;
  const total =
    Number.isFinite(parsedLength) && parsedLength > 0
      ? parsedLength
      : asset.sizeBytes > 0
        ? asset.sizeBytes
        : null;

  const hash = createHash("sha256");
  const stream = createWriteStream(tempPath, { flags: "wx", mode: 0o600 });
  let bytesWritten = 0;

  const writeChunk = (chunk: Uint8Array): Promise<void> =>
    new Promise((resolve, reject) => {
      if (stream.write(chunk)) {
        resolve();
        return;
      }
      const onDrain = () => {
        stream.off("error", onError);
        resolve();
      };
      const onError = (err: Error) => {
        stream.off("drain", onDrain);
        reject(err);
      };
      stream.once("drain", onDrain);
      stream.once("error", onError);
    });

  const finishStream = (): Promise<void> =>
    new Promise((resolve, reject) => {
      stream.once("error", reject);
      stream.end(() => {
        stream.off("error", reject);
        resolve();
      });
    });

  try {
    const reader = response.body?.getReader();
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytesWritten += value.byteLength;
          if (maxBytes !== undefined && bytesWritten > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new ThoonSdkError("invalid_response", "Downloaded asset exceeds maxBytes limit");
          }
          hash.update(value);
          await writeChunk(value);
          options.onProgress?.({ received: bytesWritten, total });
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const buf = new Uint8Array(await response.arrayBuffer());
      bytesWritten = buf.byteLength;
      if (maxBytes !== undefined && bytesWritten > maxBytes) {
        throw new ThoonSdkError("invalid_response", "Downloaded asset exceeds maxBytes limit");
      }
      hash.update(buf);
      await writeChunk(buf);
      options.onProgress?.({ received: bytesWritten, total });
    }

    await finishStream();

    const actual = hash.digest("hex").toLowerCase();
    if (actual !== expected) {
      throw new ThoonSdkError(
        "invalid_response",
        `Checksum mismatch: expected ${expected}, got ${actual}`,
      );
    }

    renameSync(tempPath, destinationPath);
    return { path: destinationPath, bytesWritten, sha256: actual };
  } catch (thrown) {
    stream.destroy();
    rmSync(tempPath, { force: true });
    throw thrown instanceof ThoonSdkError ? thrown : toSdkError(thrown, "Asset download failed");
  }
}
