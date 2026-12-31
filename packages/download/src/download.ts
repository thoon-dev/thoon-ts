import { decodeFilenameAttribution } from "@thoon-sdk/core/attribution";
import { isTrustedUrl } from "@thoon-sdk/core/feed";
import {
  type PipelineHooks,
  type PipelineOutcome,
  type PipelineRequest,
  removeTemporaryDownload,
  runDownloadPipeline,
} from "./download-pipeline";
import type { WorkerCommand, WorkerReply } from "./download-worker";
import {
  sanitizeAttributionPayload,
  sanitizeDownloadFileName,
  tagFileName,
} from "./stream-metadata";
import type {
  AttributionReason,
  AttributionResult,
  DownloadResult,
  DownloadStreamOptions,
} from "./types";

const DEFAULT_MAX_BUFFERED_BYTES = 128 * 1024 * 1024;
const OBJECT_URL_LIFETIME_MS = 60_000;
// Longer than the object URL, because the browser may still be copying out of the file.
const TEMPORARY_FILE_LIFETIME_MS = 5 * 60_000;
// `/r/:assetId` names the file from `?thn=`. Custom domains serve the same path.
const THOON_ASSET_PATH_RE = /^\/r\/ast_[^/]+(?:\/[^/]+)?$/;

function parseDownloadUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, globalThis.location?.href ?? "https://localhost");
  } catch {
    throw new Error("Invalid download URL");
  }
  // Anyone on the network could replace an installer that comes over plain HTTP
  if (!isTrustedUrl(parsed.href)) {
    throw new Error("A download URL must use https:// and must not contain credentials");
  }
  return parsed;
}

function fileNameFromUrl(url: URL): string {
  const last = url.pathname.split("/").filter(Boolean).at(-1) ?? "";
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** Callers pass a trusted URL, or an object URL created in this module. */
function clickDownloadLink(href: string, fileName: string): void {
  if (typeof document === "undefined") return;
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/** Hands the transfer to the browser, asking the server to name the file where it can. */
function downloadDirectly(params: {
  url: URL;
  baseName: string;
  taggedName: string;
  /** The token in `taggedName`, if this download put one there. */
  token: string | null;
  reason: AttributionReason | null;
}): DownloadResult {
  const { url, baseName, taggedName, token, reason } = params;
  const href = new URL(url);
  const isThoonAsset = THOON_ASSET_PATH_RE.test(url.pathname);

  let attribution: AttributionResult;
  if (!token) {
    attribution = { status: "skipped", method: null, reason: reason ?? "no-attribution" };
  } else if (isThoonAsset || url.origin === globalThis.location?.origin) {
    if (isThoonAsset) href.searchParams.set("thn", token);
    attribution = { status: "requested", method: "filename", reason };
  } else {
    // Browsers ignore the `download` name on cross-origin links.
    attribution = { status: "skipped", method: null, reason: reason ?? "cross-origin-name" };
  }

  const fileName = attribution.status === "requested" ? taggedName : baseName;
  clickDownloadLink(href.href, fileName);
  return { fileName, bytesWritten: 0, delivery: "direct", attribution };
}

function saveBlob(file: Blob, fileName: string, temporaryName: string | null): void {
  const objectUrl = URL.createObjectURL(file);
  try {
    clickDownloadLink(objectUrl, fileName);
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), OBJECT_URL_LIFETIME_MS);
    if (temporaryName) {
      setTimeout(() => void removeTemporaryDownload(temporaryName), TEMPORARY_FILE_LIFETIME_MS);
    }
  }
}

/** Runs the transfer in a worker, or on this thread when a worker cannot be used. */
async function transfer(request: PipelineRequest, hooks: PipelineHooks): Promise<PipelineOutcome> {
  if (hooks.fetchImpl || typeof Worker === "undefined") return runDownloadPipeline(request, hooks);

  let worker: Worker;
  try {
    // Bundlers only detect the worker when this expression is written inline.
    worker = new Worker(new URL("./download-worker.ts", import.meta.url), { type: "module" });
  } catch {
    return runDownloadPipeline(request, hooks);
  }

  const { signal, onProgress } = hooks;
  const post = (command: WorkerCommand) => worker.postMessage(command);
  let resolve!: (value: PipelineOutcome | "unavailable") => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<PipelineOutcome | "unavailable">((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const onAbort = () => {
    // The worker discards its partial file and then closes itself.
    post({ type: "abort" });
    reject(signal?.reason);
  };
  let started = false;
  worker.addEventListener("message", (event: MessageEvent<WorkerReply>) => {
    started = true;
    const message = event.data;
    if (message.type === "progress") {
      if (!signal?.aborted) onProgress?.(message.progress);
    } else if (message.type === "done") {
      resolve(message.outcome);
    } else {
      reject(new Error(message.message));
    }
  });
  // A CSP or bundling problem surfaces here, before the worker has sent anything.
  worker.addEventListener("error", (event) => {
    event.preventDefault();
    worker.terminate();
    resolve(started ? { kind: "fallback", reason: "stream-failed" } : "unavailable");
  });
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    try {
      post({ type: "start", request });
    } catch {
      worker.terminate();
      resolve("unavailable");
    }
    const outcome = await promise;
    return outcome === "unavailable" ? await runDownloadPipeline(request, hooks) : outcome;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

function isFileHandle(value: unknown): value is FileSystemFileHandle {
  return (
    typeof value === "object" &&
    value !== null &&
    "createWritable" in value &&
    typeof value.createWritable === "function"
  );
}

function getFilePicker(): ((suggestedName: string) => Promise<FileSystemFileHandle>) | null {
  const picker: unknown =
    typeof window === "undefined" ? undefined : Reflect.get(window, "showSaveFilePicker");
  if (typeof picker !== "function") return null;
  return async (suggestedName) => {
    const handle: unknown = await Reflect.apply(picker, window, [{ suggestedName }]);
    if (!isFileHandle(handle)) throw new Error("Invalid file handle returned by file picker");
    return handle;
  };
}

/**
 * Downloads a file and attaches campaign metadata to it. A completed download always wins: if the
 * file cannot be fetched or tagged, the browser downloads the original URL and the result says why.
 *
 * Rejects on an unsafe URL, an HTTP error, an abort, or when the visitor dismisses the file picker.
 */
export async function downloadWithAttribution(
  url: string,
  options: DownloadStreamOptions = {},
): Promise<DownloadResult> {
  const target = parseDownloadUrl(url);
  const mode = options.mode ?? "filename";
  const { marker, signal } = options;
  if (mode === "marker" && !marker?.byteLength) {
    throw new Error('Marker mode requires a non-empty "marker" Uint8Array option');
  }
  signal?.throwIfAborted();

  const attribution = sanitizeAttributionPayload(options.attribution ?? {});
  const hasAttribution = Object.keys(attribution).length > 0;
  const baseName = sanitizeDownloadFileName(options.fileName ?? fileNameFromUrl(target));
  // `baseName` can have an older tag, which says nothing about this download
  const { fileName: taggedName, token } = tagFileName(baseName, attribution);
  const direct = (reason: AttributionReason | null) =>
    downloadDirectly({ url: target, baseName, taggedName, token, reason });

  if (mode === "marker" && marker) {
    const replacementBytes = new TextEncoder().encode(JSON.stringify(attribution)).byteLength;
    if (hasAttribution && replacementBytes > marker.byteLength) return direct("marker-too-small");
  }
  const picker = options.useFilePicker ? getFilePicker() : null;
  const nativeMode = hasAttribution && mode !== "filename" ? mode : null;
  if (!picker && !nativeMode) {
    return direct(hasAttribution && !token ? "name-too-long" : null);
  }

  const tagsName = mode === "filename" || mode === "auto";
  const suggestedName = tagsName ? taggedName : baseName;
  // Must stay ahead of any other await: the picker needs the click's user activation.
  const fileHandle = picker ? await picker(suggestedName) : null;
  signal?.throwIfAborted();

  const outcome = await transfer(
    {
      url: target.href,
      mode: nativeMode,
      attribution,
      marker: marker ?? null,
      sourceName: baseName,
      sizeBytes: options.sizeBytes && options.sizeBytes > 0 ? options.sizeBytes : null,
      maxBufferedBytes: options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES,
      fileHandle,
    },
    { fetchImpl: options.fetchImpl, signal, onProgress: options.onProgress },
  );
  if (outcome.kind === "fallback") return direct(outcome.reason);

  const fileName = fileHandle?.name || suggestedName;
  if (outcome.file) saveBlob(outcome.file, fileName, outcome.temporaryName);

  let result = outcome.native;
  if (!hasAttribution) {
    result = { status: "skipped", method: null, reason: "no-attribution" };
  } else if (tagsName && result.status !== "applied") {
    const nativeReason = nativeMode ? result.reason : null;
    result = token && decodeFilenameAttribution(fileName)
      ? { status: "applied", method: "filename", reason: nativeReason }
      : { status: "skipped", method: null, reason: token ? "renamed-by-user" : "name-too-long" };
  }
  return {
    fileName,
    bytesWritten: outcome.bytesWritten,
    delivery: outcome.file ? "blob" : "file-picker",
    attribution: result,
  };
}
