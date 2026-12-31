import {
  type AttributionPayload,
  FILENAME_TAG_PREFIX,
  formatAttributionTag,
  splitFileExtension,
} from "@thoon-sdk/core/attribution";

const MAX_ATTRIBUTION_KEYS = 16;
const MAX_ATTRIBUTION_BYTES = 256;
// Filesystems cap a name at 255 bytes. The slack leaves room for a browser's " (1)" suffix.
const MAX_FILENAME_BYTES = 240;
const ZIP_EOCD_SIGNATURE = 0x0605_4b50;
export const ZIP_EOCD_MIN_BYTES = 22;
const ZIP_MAX_COMMENT_BYTES = 65535;
const ZIP_TAIL_WINDOW_BYTES = ZIP_EOCD_MIN_BYTES + ZIP_MAX_COMMENT_BYTES;

const TEXT_ENCODER = new TextEncoder();

export function sanitizeAttributionPayload(
  payload: AttributionPayload,
): Record<string, string> {
  const clean: Record<string, string> = {};
  let keyCount = 0;

  for (const [rawKey, rawVal] of Object.entries(payload)) {
    if (keyCount >= MAX_ATTRIBUTION_KEYS) break;
    // Values often come straight from URLSearchParams.get(), which can be null in untyped callers.
    if (typeof rawVal !== "string") continue;
    const key = rawKey.trim();
    const val = rawVal.trim();
    if (!key || !val || key.length > 32 || val.length > 128) continue;

    const candidate = { ...clean, [key]: val };
    if (TEXT_ENCODER.encode(JSON.stringify(candidate)).byteLength > MAX_ATTRIBUTION_BYTES) {
      continue;
    }
    clean[key] = val;
    keyCount += 1;
  }

  return clean;
}

function textToBase64Url(text: string): string {
  const binary = String.fromCharCode(...TEXT_ENCODER.encode(text));
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * Encodes a payload as the base64url token used by filename tags, `?thn=` and certificate tags.
 * Entries that would push the token past `maxLength` are dropped, keeping the earlier ones.
 */
export function encodeAttributionToken(
  payload: AttributionPayload,
  maxLength = Number.POSITIVE_INFINITY,
): string | null {
  let token: string | null = null;
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(sanitizeAttributionPayload(payload))) {
    const candidate = textToBase64Url(JSON.stringify({ ...kept, [key]: value }));
    if (candidate.length > maxLength) continue;
    kept[key] = value;
    token = candidate;
  }
  return token;
}

/**
 * Inserts an attribution tag before the file extension. Returns the name unchanged, and no token, when
 * there is nothing to encode, or no room for it in a valid filename.
 */
export function tagFileName(
  fileName: string,
  payload: AttributionPayload,
): { fileName: string; token: string | null } {
  const { base, ext } = splitFileExtension(fileName);
  const existingIdx = base.indexOf(FILENAME_TAG_PREFIX);
  const cleanBase = existingIdx >= 0 ? base.slice(0, existingIdx) : base;
  const fixedBytes = TEXT_ENCODER.encode(`${cleanBase}${formatAttributionTag("")}${ext}`).byteLength;
  const token = encodeAttributionToken(payload, MAX_FILENAME_BYTES - fixedBytes);
  return { fileName: token ? `${cleanBase}${formatAttributionTag(token)}${ext}` : fileName, token };
}

/** The file name of `tagFileName`. */
export function encodeFilenameAttribution(
  fileName: string,
  payload: AttributionPayload,
): string {
  return tagFileName(fileName, payload).fileName;
}

export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(a.byteLength + b.byteLength);
  joined.set(a);
  joined.set(b, a.byteLength);
  return joined;
}

export function findSequence(haystack: Uint8Array, needle: Uint8Array, startAt = 0): number {
  const [first] = needle;
  if (first === undefined) return startAt <= haystack.byteLength ? startAt : -1;
  // `indexOf` is native, so it skips through an installer many times faster than a loop here
  const last = haystack.byteLength - needle.byteLength;
  let at = haystack.indexOf(first, startAt);
  while (at >= 0 && at <= last) {
    let matched = 1;
    while (matched < needle.byteLength && haystack[at + matched] === needle[matched]) matched += 1;
    if (matched === needle.byteLength) return at;
    at = haystack.indexOf(first, at + 1);
  }
  return -1;
}

/**
 * Replaces every occurrence of a reserved placeholder, keeping the file size and offsets.
 * Rewriting bytes inside a signed file invalidates its signature, so reserve the placeholder in a
 * region the signature does not cover. `onApplied` runs on each replacement.
 */
export function createMarkerReplaceTransformStream(
  marker: Uint8Array,
  replacement: Uint8Array,
  onApplied?: () => void,
): TransformStream<Uint8Array, Uint8Array> {
  if (marker.byteLength === 0) {
    throw new Error("Marker must not be empty");
  }
  if (replacement.byteLength > marker.byteLength) {
    throw new Error(
      `Replacement (${replacement.byteLength} bytes) exceeds marker capacity (${marker.byteLength} bytes)`,
    );
  }
  // Fixed-length replacement preserves binary size and internal section offsets.
  const fixedReplacement = new Uint8Array(marker.byteLength);
  fixedReplacement.set(replacement);

  /** Emits `bytes` with every marker that starts before `limit` replaced, and returns the rest. */
  const replaceUpTo = (
    bytes: Uint8Array<ArrayBuffer>,
    limit: number,
    controller: TransformStreamDefaultController<Uint8Array>,
  ) => {
    let cursor = 0;
    let hit = findSequence(bytes, marker);
    while (hit >= 0 && hit < limit) {
      if (hit > cursor) controller.enqueue(bytes.slice(cursor, hit));
      controller.enqueue(fixedReplacement.slice());
      onApplied?.();
      cursor = hit + marker.byteLength;
      hit = findSequence(bytes, marker, cursor);
    }
    if (cursor < limit) controller.enqueue(bytes.slice(cursor, limit));
    return bytes.slice(Math.max(cursor, limit, 0));
  };

  let carry = new Uint8Array(0);
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const combined = concatBytes(carry, chunk);
      // A marker can straddle the next chunk, so hold back one byte less than its length.
      carry = replaceUpTo(combined, combined.byteLength - marker.byteLength + 1, controller);
    },
    flush(controller) {
      replaceUpTo(carry, carry.byteLength, controller);
    },
  });
}

export function findZipEocdOffset(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const searchFloor = Math.max(0, bytes.byteLength - ZIP_TAIL_WINDOW_BYTES);
  for (let i = bytes.byteLength - ZIP_EOCD_MIN_BYTES; i >= searchFloor; i -= 1) {
    if (
      view.getUint32(i, true) === ZIP_EOCD_SIGNATURE &&
      i + ZIP_EOCD_MIN_BYTES + view.getUint16(i + 20, true) === bytes.byteLength
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Writes the archive comment of a ZIP. Input without a ZIP end record passes through unchanged, and
 * `onApplied` runs only when the comment was written.
 */
export function createZipCommentTransformStream(
  comment: string,
  onApplied?: () => void,
): TransformStream<Uint8Array, Uint8Array> {
  const commentBytes = TEXT_ENCODER.encode(comment).subarray(0, ZIP_MAX_COMMENT_BYTES);
  let tail = new Uint8Array(0);

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const combined = concatBytes(tail, chunk);
      const flushEnd = Math.max(0, combined.byteLength - ZIP_TAIL_WINDOW_BYTES);
      if (flushEnd > 0) controller.enqueue(combined.slice(0, flushEnd));
      tail = combined.slice(flushEnd);
    },
    flush(controller) {
      const eocdOffset = findZipEocdOffset(tail);
      if (eocdOffset < 0) {
        if (tail.byteLength > 0) controller.enqueue(tail);
        return;
      }
      const updated = concatBytes(tail.subarray(0, eocdOffset + ZIP_EOCD_MIN_BYTES), commentBytes);
      new DataView(updated.buffer).setUint16(eocdOffset + 20, commentBytes.byteLength, true);
      controller.enqueue(updated);
      onApplied?.();
    },
  });
}

// C0/C1 controls and line separators, plus bidi overrides that can make "gpj.exe" display as "exe.jpg".
const UNSAFE_NAME_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u2028-\u202E\u2066-\u2069]/g;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** Reduces an untrusted name to a single path segment that is valid on macOS, Windows and Linux. */
export function sanitizeDownloadFileName(rawName: string): string {
  const cleaned = rawName
    .replace(UNSAFE_NAME_CHARS_RE, "")
    .replace(/^.*[\\/]/s, "")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/\.\.+/g, ".")
    .trim()
    .replace(/[. ]+$/, "");
  if (!cleaned) return "download";
  return WINDOWS_RESERVED_NAME_RE.test(cleaned) ? `_${cleaned}` : cleaned;
}
