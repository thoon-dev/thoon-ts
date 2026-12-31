import { isRecord } from "./json";

/** The tags in an attribution token, such as `utm_campaign`. */
export type AttributionPayload = Record<string, string>;

export const FILENAME_TAG_PREFIX = "__thn_";
const FILENAME_TAG_SUFFIX = "__";
const DUPLICATE_SUFFIX_RE = / \(\d+\)$/;

const COMPOUND_EXTENSIONS = [
  ".appimage.tar.gz",
  ".app.tar.gz",
  ".tar.gz",
  ".tar.xz",
  ".tar.zst",
  ".tar.bz2",
] as const;

const TEXT_DECODER = new TextDecoder();

export function splitFileExtension(fileName: string): { base: string; ext: string } {
  const lower = fileName.toLowerCase();
  const compound = COMPOUND_EXTENSIONS.find((ext) => lower.endsWith(ext));
  const lastDot = fileName.lastIndexOf(".");
  const at = compound ? fileName.length - compound.length : lastDot > 0 ? lastDot : fileName.length;
  return { base: fileName.slice(0, at), ext: fileName.slice(at) };
}

/** Wraps a token in the `__thn_<token>__` tag that every reader looks for. */
export function formatAttributionTag(token: string): string {
  return `${FILENAME_TAG_PREFIX}${token}${FILENAME_TAG_SUFFIX}`;
}

function parseAttributionToken(token: string): AttributionPayload | null {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
  try {
    const binary = atob(token.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed: unknown = JSON.parse(TEXT_DECODER.decode(bytes));
    if (!isRecord(parsed)) return null;
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") result[k] = v;
    }
    return Object.keys(result).length > 0 ? result : null;
  } catch {
    return null;
  }
}

export function decodeFilenameAttribution(fileName: string): AttributionPayload | null {
  const { base } = splitFileExtension(fileName);
  const idx = base.lastIndexOf(FILENAME_TAG_PREFIX);
  if (idx < 0) return null;
  const afterPrefix = base
    .slice(idx + FILENAME_TAG_PREFIX.length)
    .replace(DUPLICATE_SUFFIX_RE, "");
  const termIdx = afterPrefix.lastIndexOf(FILENAME_TAG_SUFFIX);
  if (termIdx > 0) {
    const terminated = parseAttributionToken(afterPrefix.slice(0, termIdx));
    if (terminated) return terminated;
  }
  return parseAttributionToken(afterPrefix);
}

export function readAttributionFromFilename(
  filePathOrName: string,
): AttributionPayload | null {
  return decodeFilenameAttribution(filePathOrName.replace(/^.*[\\/]/s, ""));
}

export function deriveCampaignKey(
  payload: AttributionPayload | null | undefined,
): string | undefined {
  if (!payload) return undefined;
  const candidate =
    payload.campaign ??
    payload.utm_campaign ??
    payload.utm_source ??
    payload.offer ??
    payload.ref;
  const key = candidate?.trim().toLowerCase().replace(/[^a-z0-9._:-]/g, "").slice(0, 64);
  return key || undefined;
}
