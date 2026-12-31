import {
  type AttributionPayload,
  decodeFilenameAttribution,
  readAttributionFromFilename,
} from "@thoon-sdk/core/attribution";
import { findSequence, findZipEocdOffset, ZIP_EOCD_MIN_BYTES } from "./stream-metadata";

const TEXT_DECODER = new TextDecoder();
const CERTIFICATE_TAG_WINDOW_BYTES = 1024;
const CERTIFICATE_TAG_RE = /__thn_[A-Za-z0-9_-]+__(?=\0*$)/;

/** Trimmed, without blank tags. Null when none is left. */
function cleanTags(entries: ReadonlyArray<readonly [string, unknown]>): AttributionPayload | null {
  const result: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (typeof value === "string" && key.trim() && value.trim()) result[key.trim()] = value.trim();
  }
  return Object.keys(result).length > 0 ? result : null;
}

function parseAttributionJson(raw: string): AttributionPayload | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return cleanTags(Object.entries(parsed));
  } catch {
    return null;
  }
}

function parseAttributionString(raw: string): AttributionPayload | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) return parseAttributionJson(trimmed);

  const pairs = trimmed.split(/[&;\n]+/).filter((pair) => pair.includes("="));
  return cleanTags(
    pairs.map((pair) => {
      const eq = pair.indexOf("=");
      return [pair.slice(0, eq), pair.slice(eq + 1)];
    }),
  );
}

function readZipComment(tailBytes: Uint8Array): string {
  const eocdOffset = findZipEocdOffset(tailBytes);
  if (eocdOffset < 0) return "";
  // The end record is only recognized when its comment runs to the end of the file.
  return TEXT_DECODER.decode(tailBytes.subarray(eocdOffset + ZIP_EOCD_MIN_BYTES));
}

export function readAttributionFromZipTail(
  tailBytes: Uint8Array,
): AttributionPayload | null {
  return parseAttributionString(readZipComment(tailBytes));
}

/** Reads the tag `auto` mode adds to a signed `.exe`. The last 1 KiB of the file is enough. */
export function readAttributionFromCertificateTail(
  tailBytes: Uint8Array,
): AttributionPayload | null {
  const tail = TEXT_DECODER.decode(tailBytes.subarray(-CERTIFICATE_TAG_WINDOW_BYTES));
  const tag = CERTIFICATE_TAG_RE.exec(tail)?.[0];
  return tag ? decodeFilenameAttribution(tag) : null;
}

/**
 * Reads whatever `auto` mode wrote: the certificate tag, then the ZIP comment, then the filename.
 * Pass up to the last 64 KiB of the installer as `tail`.
 */
export function readInstallerAttribution(params: {
  fileName: string;
  tail?: Uint8Array;
}): AttributionPayload | null {
  const { fileName, tail } = params;
  return (
    (tail &&
      (readAttributionFromCertificateTail(tail) ??
        // This package writes JSON. A comment such as `build=123` is the publisher's own.
        parseAttributionJson(readZipComment(tail)))) ??
    readAttributionFromFilename(fileName)
  );
}

export function readAttributionFromMarkerBuffer(
  bytes: Uint8Array,
  prefix: Uint8Array,
): AttributionPayload | null {
  const hit = prefix.byteLength === 0 ? -1 : findSequence(bytes, prefix);
  if (hit < 0) return null;
  const start = hit + prefix.byteLength;
  const end = bytes.indexOf(0, start);
  return parseAttributionString(TEXT_DECODER.decode(bytes.subarray(start, end < 0 ? undefined : end)));
}
