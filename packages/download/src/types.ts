import type { FetchLike } from "@thoon-sdk/core";
import type { AttributionPayload } from "@thoon-sdk/core/attribution";

export type { AttributionPayload, FetchLike };
export type {
  ChangelogEntry,
  ChangelogPage as ChangelogFeed,
  ThoonAsset as DownloadAsset,
  ThoonRelease as GenericReleaseFeed,
} from "@thoon-sdk/core/feed";

/** `ios` and `android` are detected so that phones and tablets are not offered desktop installers. */
export type DownloadPlatform = "darwin" | "windows" | "linux" | "ios" | "android" | "unknown";

export type DownloadArch = "arm64" | "x64" | "universal" | "unknown";

export type LinuxPackageHint = "appimage" | "deb" | "rpm";

export interface DetectedClient {
  platform: DownloadPlatform;
  arch: DownloadArch;
  linuxPackageHint?: LinuxPackageHint;
  source: "ua-data" | "ua" | "unknown";
}

/**
 * - `filename`: tags the downloaded name. The browser downloads natively and the body is never read.
 * - `auto`: also writes a native tag where the format has a signature-safe slot, which is the
 *   certificate table of a signed `.exe` or the archive comment of a `.zip`.
 * - `marker`: overwrites a reserved placeholder. This breaks code signatures that cover it.
 * - `zip-comment`: writes the ZIP archive comment.
 *
 * Every mode except `filename` changes the file's checksum. Windows machines that opt in to
 * `EnableCertPaddingCheck` reject certificate-table tags, so use `filename` for those audiences.
 */
export type AttributionMode = "auto" | "filename" | "marker" | "zip-comment";

export type AttributionMethod = "filename" | "marker" | "zip-comment" | "pe-certificate";

export type AttributionReason =
  | "no-attribution"
  | "cross-origin-name"
  | "name-too-long"
  | "renamed-by-user"
  | "marker-too-small"
  | "marker-not-found"
  | "not-a-zip"
  | "unsigned-executable"
  | "unsupported-format"
  | "fetch-failed"
  | "storage-failed"
  | "stream-failed"
  | "too-large";

export interface AttributionResult {
  /**
   * `requested` means the server chooses the final name, so the client cannot confirm it. Thoon
   * applies the tag except when the asset redirects to an external URL.
   */
  status: "applied" | "requested" | "skipped";
  method: AttributionMethod | null;
  /** Why attribution was skipped, or why a weaker method than the requested one was used. */
  reason: AttributionReason | null;
}

export interface DownloadResult {
  fileName: string;
  /** Bytes written by this package. Zero for `direct`, where the browser owns the transfer. */
  bytesWritten: number;
  delivery: "direct" | "file-picker" | "blob";
  attribution: AttributionResult;
}

export interface DownloadProgress {
  loadedBytes: number;
  totalBytes: number | null;
}

export interface DownloadStreamOptions {
  mode?: AttributionMode;
  attribution?: AttributionPayload;
  fileName?: string;
  /** Placeholder bytes to replace in `marker` mode. */
  marker?: Uint8Array;
  /** Published file size. Lets `auto` validate a signed executable before rewriting its header. */
  sizeBytes?: number;
  signal?: AbortSignal;
  /** Called at most every 100 ms. Never called for `direct` delivery. */
  onProgress?: (progress: DownloadProgress) => void;
  /** Replaces `fetch`. Functions cannot cross to a worker, so this keeps the stream on this thread. */
  fetchImpl?: FetchLike;
  /** Streams to a location the visitor picks, where supported. Call from a click handler. */
  useFilePicker?: boolean;
  /**
   * Largest file held in memory when the browser has no disk-backed storage. Bigger files download
   * directly from the original URL. Defaults to 128 MiB.
   */
  maxBufferedBytes?: number;
}
