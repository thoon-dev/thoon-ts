import {
  canTagCertificateTable,
  createPeCertificateTransformStream,
  detectInstallerFormat,
} from "./native-metadata";
import {
  concatBytes,
  createMarkerReplaceTransformStream,
  createZipCommentTransformStream,
  encodeAttributionToken,
} from "./stream-metadata";
import type {
  AttributionMode,
  AttributionMethod,
  AttributionPayload,
  AttributionReason,
  AttributionResult,
  DownloadProgress,
  FetchLike,
} from "./types";

/** Everything the transfer needs. Structured-cloneable, so it can be posted to a worker. */
export interface PipelineRequest {
  url: string;
  mode: Exclude<AttributionMode, "filename"> | null;
  attribution: AttributionPayload;
  marker: Uint8Array | null;
  /** Name of the source file, used to tell plain `.zip` files from signed ZIP-based packages. */
  sourceName: string;
  sizeBytes: number | null;
  maxBufferedBytes: number;
  fileHandle: FileSystemFileHandle | null;
}

export interface PipelineHooks {
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
}

export type PipelineOutcome =
  | {
      kind: "saved";
      bytesWritten: number;
      /** `null` when the bytes went to a picked file. */
      file: Blob | null;
      temporaryName: string | null;
      native: AttributionResult;
    }
  /** Nothing usable was written. The caller should download the original URL directly. */
  | { kind: "fallback"; reason: "fetch-failed" | "storage-failed" | "stream-failed" | "too-large" };

const PEEK_BYTES = 4096;
const PROGRESS_INTERVAL_MS = 100;
const TEMPORARY_DIRECTORY = "thoon-downloads";
const TEMPORARY_FILE_MAX_AGE_MS = 60 * 60 * 1000;

class TooLargeError extends Error {
  override name = "TooLargeError";
  override message = "File exceeds the in-memory limit";
}

interface Sink {
  writable: WritableStream<Uint8Array>;
  temporaryName: string | null;
  buffered: boolean;
  finish: () => Promise<Blob | null>;
}

async function openTemporaryDirectory(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(TEMPORARY_DIRECTORY, { create: true });
}

export async function removeTemporaryDownload(name: string): Promise<void> {
  try {
    await (await openTemporaryDirectory()).removeEntry(name);
  } catch {
    // Already gone, or still being read. The next download sweeps it.
  }
}

async function sweepTemporaryDownloads(directory: FileSystemDirectoryHandle): Promise<void> {
  const oldest = Date.now() - TEMPORARY_FILE_MAX_AGE_MS;
  for await (const name of directory.keys()) {
    if (Number.parseInt(name, 10) < oldest) await directory.removeEntry(name).catch(() => {});
  }
}

/** Origin-private storage keeps large files on disk. Returns `null` where it is unavailable. */
async function openTemporarySink(): Promise<Sink | null> {
  try {
    const directory = await openTemporaryDirectory();
    await sweepTemporaryDownloads(directory);
    const temporaryName = `${Date.now()}-${crypto.randomUUID()}`;
    const handle = await directory.getFileHandle(temporaryName, { create: true });
    try {
      return {
        writable: await handle.createWritable(),
        temporaryName,
        buffered: false,
        finish: () => handle.getFile(),
      };
    } catch {
      await removeTemporaryDownload(temporaryName);
      return null;
    }
  } catch {
    return null;
  }
}

function openMemorySink(type: string): Sink {
  const parts: BlobPart[] = [];
  return {
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        parts.push(chunk.slice());
      },
      abort() {
        parts.length = 0;
      },
    }),
    temporaryName: null,
    buffered: true,
    finish: async () => new Blob(parts, { type }),
  };
}

/** Reads enough of the stream to identify it, then returns an equivalent unread stream. */
async function peekStream(
  source: ReadableStream<Uint8Array>,
): Promise<{ head: Uint8Array; stream: ReadableStream<Uint8Array> }> {
  const reader = source.getReader();
  let head = new Uint8Array(0);
  while (head.byteLength < PEEK_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    head = concatBytes(head, value);
  }
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        if (head.byteLength > 0) controller.enqueue(head);
      },
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 1 },
  );
  return { head, stream };
}

type NativeTag =
  | {
      kind: "tag";
      method: AttributionMethod;
      /** Why the file has no tag if the stream ended without one. */
      missing: AttributionReason;
      createStream: (onApplied: () => void) => TransformStream<Uint8Array, Uint8Array>;
    }
  | { kind: "untagged"; reason: AttributionReason };

/** Chooses the tag for a file from the request and, in `auto` mode, from the first bytes of the file. */
function chooseNativeTag(
  request: PipelineRequest,
  head: Uint8Array,
  totalBytes: number | null,
): NativeTag {
  const { attribution, marker, mode } = request;
  const json = JSON.stringify(attribution);
  const zipComment: NativeTag = {
    kind: "tag",
    method: "zip-comment",
    missing: "not-a-zip",
    createStream: (onApplied) => createZipCommentTransformStream(json, onApplied),
  };
  if (mode === "zip-comment") return zipComment;
  if (mode === "marker" && marker) {
    return {
      kind: "tag",
      method: "marker",
      missing: "marker-not-found",
      createStream: (onApplied) =>
        createMarkerReplaceTransformStream(marker, new TextEncoder().encode(json), onApplied),
    };
  }
  if (mode !== "auto") return { kind: "untagged", reason: "unsupported-format" };

  const format = detectInstallerFormat(head);
  // MSIX, APK and similar packages are ZIP files whose signatures can cover the end record.
  if (format.kind === "zip" && request.sourceName.toLowerCase().endsWith(".zip")) return zipComment;
  if (format.kind !== "pe") return { kind: "untagged", reason: "unsupported-format" };
  const { certificates } = format;
  if (!certificates) return { kind: "untagged", reason: "unsigned-executable" };
  const token = encodeAttributionToken(attribution);
  if (!token || !canTagCertificateTable(certificates, totalBytes)) {
    return { kind: "untagged", reason: "unsupported-format" };
  }
  return {
    kind: "tag",
    method: "pe-certificate",
    missing: "unsupported-format",
    createStream: (onApplied) => createPeCertificateTransformStream(certificates, token, onApplied),
  };
}

interface TaggedStream {
  stream: ReadableStream<Uint8Array>;
  /** Read it once `stream` has ended. */
  outcome: () => AttributionResult;
}

async function applyNativeTag(
  source: ReadableStream<Uint8Array>,
  request: PipelineRequest,
  totalBytes: number | null,
): Promise<TaggedStream> {
  const { head, stream } =
    request.mode === "auto" ? await peekStream(source) : { head: new Uint8Array(0), stream: source };
  const tag = chooseNativeTag(request, head, totalBytes);
  if (tag.kind === "untagged") {
    return { stream, outcome: () => ({ status: "skipped", method: null, reason: tag.reason }) };
  }
  const { method, missing, createStream } = tag;
  let tagsWritten = 0;
  return {
    stream: stream.pipeThrough(createStream(() => tagsWritten++)),
    outcome: () =>
      tagsWritten > 0
        ? { status: "applied", method, reason: null }
        : { status: "skipped", method, reason: missing },
  };
}

function createProgressStream(
  totalBytes: number | null,
  onChunk: (loadedBytes: number) => void,
  onProgress: PipelineHooks["onProgress"],
): TransformStream<Uint8Array, Uint8Array> {
  let loadedBytes = 0;
  let reportedBytes = -1;
  let reportedAt = Number.NEGATIVE_INFINITY;
  const report = () => {
    if (reportedBytes === loadedBytes) return;
    reportedBytes = loadedBytes;
    reportedAt = performance.now();
    try {
      onProgress?.({ loadedBytes, totalBytes });
    } catch (error) {
      // A mistake in the progress bar must not stop the download
      console.error("onProgress failed", error);
    }
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loadedBytes += chunk.byteLength;
      onChunk(loadedBytes);
      if (performance.now() - reportedAt >= PROGRESS_INTERVAL_MS) report();
      controller.enqueue(chunk);
    },
    flush: report,
  });
}

function parseContentLength(headers: Headers): number | null {
  // With a content encoding, Content-Length counts compressed bytes and the stream does not.
  if (headers.get("Content-Encoding")) return null;
  const length = Number.parseInt(headers.get("Content-Length") ?? "", 10);
  return Number.isFinite(length) && length > 0 ? length : null;
}

/**
 * Fetches, tags and stores one file with backpressure from end to end. Rejects only when a direct
 * download would fail too (an HTTP error) or the caller aborted.
 */
export async function runDownloadPipeline(
  request: PipelineRequest,
  hooks: PipelineHooks = {},
): Promise<PipelineOutcome> {
  const { signal } = hooks;
  let response: Response;
  try {
    response = await (hooks.fetchImpl ?? fetch)(request.url, { signal });
  } catch {
    signal?.throwIfAborted();
    return { kind: "fallback", reason: "fetch-failed" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Download failed with HTTP ${response.status}`);
  }
  if (!response.body) return { kind: "fallback", reason: "fetch-failed" };

  const totalBytes = request.sizeBytes ?? parseContentLength(response.headers);
  let sink: Sink;
  if (request.fileHandle) {
    try {
      const writable = await request.fileHandle.createWritable();
      sink = { writable, temporaryName: null, buffered: false, finish: async () => null };
    } catch {
      await response.body.cancel().catch(() => {});
      signal?.throwIfAborted();
      return { kind: "fallback", reason: "storage-failed" };
    }
  } else {
    sink =
      (await openTemporarySink()) ??
      openMemorySink(response.headers.get("Content-Type") ?? "application/octet-stream");
  }

  let bytesWritten = 0;
  const assertFits = (bytes: number | null) => {
    if (sink.buffered && bytes !== null && bytes > request.maxBufferedBytes) throw new TooLargeError();
  };
  try {
    assertFits(totalBytes);
    const tagged = await applyNativeTag(response.body, request, totalBytes);
    const progress = createProgressStream(
      totalBytes,
      (loadedBytes) => {
        bytesWritten = loadedBytes;
        assertFits(loadedBytes);
      },
      hooks.onProgress,
    );
    await tagged.stream.pipeThrough(progress).pipeTo(sink.writable, { signal });
    const file = await sink.finish();
    signal?.throwIfAborted();
    return {
      kind: "saved",
      bytesWritten,
      file,
      temporaryName: sink.temporaryName,
      native: tagged.outcome(),
    };
  } catch (err) {
    // Both are no-ops when pipeTo already tore the streams down.
    if (!response.body.locked) await response.body.cancel(err).catch(() => {});
    if (!sink.writable.locked) await sink.writable.abort(err).catch(() => {});
    if (sink.temporaryName) await removeTemporaryDownload(sink.temporaryName);
    signal?.throwIfAborted();
    return { kind: "fallback", reason: err instanceof TooLargeError ? "too-large" : "stream-failed" };
  }
}
