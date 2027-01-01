import { isRecord, parseJson, textOrNull, ThoonSdkError } from "./errors";
import { isTrustedUrl } from "./url";

export { isRecord, parseJson, shouldRetryStatus, textOrNull } from "./errors";
export { type FeedUrlOptions, type FeedUrls, feedUrls, isTrustedUrl } from "./url";

export interface ThoonAsset {
  id: string;
  platform: string;
  arch: string;
  kind: string;
  variant: string | null;
  component: string | null;
  fileName: string;
  /** 0 if the feed does not say. */
  sizeBytes: number;
  sha512: string | null;
  /** In hex. It detects a damaged download, not a changed feed. Check a publisher signature too. */
  sha256: string | null;
  sha1: string | null;
  edSignature: string | null;
  minisignSignature: string | null;
  /** Works for about an hour. Check again instead of storing it. */
  url: string;
}

export interface ThoonRelease {
  version: string;
  channel: string;
  releaseId: string;
  notes: string | null;
  publishedAt: string | null;
  critical: boolean;
  minimumSelfUpdateVersion: string | null;
  requiresManualUpdateBelow: string | null;
  assets: ThoonAsset[];
}

export interface ChangelogEntry {
  id: string;
  version: string;
  channel: string;
  /** Markdown. Clean it before you show it as HTML. */
  notes: string | null;
  publishedAt: string | null;
  critical: boolean;
  /** The release's own page, where the feed has one. Check its scheme before you link to it. */
  url: string | null;
}

export interface ChangelogPage {
  channel: string;
  releases: ChangelogEntry[];
  /** Pass it as `cursor` for older releases. `null` on the last page. */
  nextCursor: string | null;
}

const SKEW_STATUSES = ["current", "behind", "manual_update_required", "unsupported"] as const;
export type ThoonSkewStatus = (typeof SKEW_STATUSES)[number];

/** What the project's version policy says about this version. A hint to show, never a reason to stop. */
export interface ThoonSkew {
  /** The oldest version the project still supports, or `null` if only `offered` was returned. */
  minVersion: string | null;
  status: ThoonSkewStatus | null;
  /** Whether the server offered an installable release (`X-Thoon-Offered: 1` / `0`). */
  offered?: boolean | null;
}

function firstHeaderToken(raw: string | null): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim() ?? "";
  return first || null;
}

export function readSkew(headers: Headers): ThoonSkew | null {
  const minVersion = firstHeaderToken(headers.get("X-Thoon-Min-Version"));
  const rawOffered = firstHeaderToken(headers.get("X-Thoon-Offered"));
  const offered = rawOffered === "1" ? true : rawOffered === "0" ? false : null;
  if (!minVersion && offered === null) return null;
  const status = firstHeaderToken(headers.get("X-Thoon-Skew-Status"));
  return {
    minVersion,
    status: SKEW_STATUSES.find((known) => known === status) ?? null,
    ...(offered !== null ? { offered } : {}),
  };
}

function invalid(what: string): ThoonSdkError {
  return new ThoonSdkError("invalid_response", `The answer is not a Thoon ${what}`);
}

function parseAsset(value: unknown): ThoonAsset | null {
  if (!isRecord(value)) return null;
  const { id, platform, arch, kind, fileName, sizeBytes, url } = value;
  if (
    typeof id !== "string" ||
    typeof platform !== "string" ||
    typeof arch !== "string" ||
    typeof kind !== "string" ||
    typeof fileName !== "string" ||
    typeof url !== "string" ||
    !isTrustedUrl(url)
  ) {
    return null;
  }
  return {
    id,
    platform,
    arch,
    kind,
    fileName,
    url,
    sizeBytes: typeof sizeBytes === "number" && Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0,
    variant: textOrNull(value.variant),
    component: textOrNull(value.component),
    sha512: textOrNull(value.sha512),
    sha256: textOrNull(value.sha256),
    sha1: textOrNull(value.sha1),
    edSignature: textOrNull(value.edSignature),
    minisignSignature: textOrNull(value.minisignSignature),
  };
}

export function parseRelease(text: string): ThoonRelease {
  const value = parseJson(text);
  if (!isRecord(value) || typeof value.version !== "string" || !value.version || !Array.isArray(value.assets)) {
    throw invalid("update feed");
  }
  return {
    version: value.version,
    channel: textOrNull(value.channel) ?? "",
    releaseId: textOrNull(value.releaseId) ?? "",
    notes: textOrNull(value.notes),
    publishedAt: textOrNull(value.publishedAt),
    critical: value.critical === true,
    minimumSelfUpdateVersion: textOrNull(value.minimumSelfUpdateVersion),
    requiresManualUpdateBelow: textOrNull(value.requiresManualUpdateBelow),
    assets: value.assets.map(parseAsset).filter((asset) => asset !== null),
  };
}

export function parseChangelog(text: string): ChangelogPage {
  const value = parseJson(text);
  if (!isRecord(value) || !Array.isArray(value.releases)) throw invalid("changelog");
  const channel = textOrNull(value.channel) ?? "";
  return {
    channel,
    releases: value.releases.filter(isRecord).flatMap((release) =>
      typeof release.version === "string" && release.version
        ? [
            {
              // Pages are joined by ID, so entries without one must still differ
              id: textOrNull(release.id) ?? release.version,
              version: release.version,
              channel: textOrNull(release.channel) ?? channel,
              notes: textOrNull(release.notes),
              publishedAt: textOrNull(release.publishedAt),
              critical: release.critical === true,
              url: (() => {
                const candidate = textOrNull(release.url);
                return candidate && isTrustedUrl(candidate) ? candidate : null;
              })(),
            },
          ]
        : [],
    ),
    nextCursor: textOrNull(value.nextCursor),
  };
}

export interface ManualUpdate {
  /** Versions below this one cannot update themselves. */
  minimumVersion: string;
  latestVersion: string;
  notes: string | null;
}

/** The body of a 426. */
export function parseManualUpdate(text: string): ManualUpdate {
  const value = parseJson(text);
  const error = isRecord(value) && isRecord(value.error) ? value.error : {};
  const details = isRecord(error.details) ? error.details : {};
  const { minimumVersion, latestVersion } = details;
  if (typeof minimumVersion !== "string" || typeof latestVersion !== "string") throw invalid("update feed");
  return { minimumVersion, latestVersion, notes: textOrNull(details.notes) };
}

const PLATFORM_ALIASES: ReadonlyMap<string, string> = new Map([
  ["macos", "darwin"],
  ["osx", "darwin"],
  ["mac", "darwin"],
  ["win32", "windows"],
  ["win64", "windows"],
  ["win", "windows"],
]);
const ARCH_ALIASES: ReadonlyMap<string, string> = new Map([
  ["arm64", "aarch64"],
  ["x64", "x86_64"],
  ["amd64", "x86_64"],
  ["ia32", "x86"],
  ["i386", "x86"],
  ["i686", "x86"],
  ["386", "x86"],
  ["armv7l", "armv7"],
]);

/** Accepts Node's `win32` and `arm64`, Rust's and Go's names. */
export function normalizePlatform(platform: string): string {
  const name = platform.trim().toLowerCase();
  return PLATFORM_ALIASES.get(name) ?? name;
}

export function normalizeArch(arch: string): string {
  const name = arch.trim().toLowerCase();
  return ARCH_ALIASES.get(name) ?? name;
}

/** Builds a computer also runs, by emulation, best first. */
const EMULATED_ARCHS: ReadonlyMap<string, readonly string[]> = new Map([
  ["darwin:aarch64", ["x86_64"]],
  ["windows:aarch64", ["x86_64", "x86"]],
  ["windows:x86_64", ["x86"]],
]);

/**
 * The archs whose builds this computer can run, best first. The emulated ones are those that
 * the server offers.
 */
export function acceptedArchs(platform: string, arch: string | undefined): readonly string[] {
  if (!arch || arch === "universal") return ["universal"];
  return [arch, "universal", ...(EMULATED_ARCHS.get(`${platform}:${arch}`) ?? [])];
}

/**
 * The full download for this computer, or `null` if there is none or the platform is not known. That
 * is the main app, or the command-line tool of a release without a main app for this computer. If a release has several packagings, choose from `release.assets` by `variant` instead.
 */
export function selectAsset(
  assets: readonly ThoonAsset[],
  target: { platform?: string; arch?: string },
): ThoonAsset | null {
  const { platform, arch } = target;
  if (!platform) return null;
  const archs = acceptedArchs(platform, arch);
  const rank = (asset: ThoonAsset) =>
    archs.indexOf(asset.arch) * 2 + ((asset.variant ?? "default") === "default" ? 0 : 1);
  const best = (component: string) =>
    assets
      .filter(
        (asset) =>
          asset.kind === "full" &&
          (asset.component ?? "main") === component &&
          (asset.platform === platform || asset.platform === "any") &&
          archs.includes(asset.arch),
      )
      .sort((a, b) => rank(a) - rank(b))[0];
  return best("main") ?? best("cli") ?? null;
}
