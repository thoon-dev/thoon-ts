import { acceptedArchs, normalizeArch, normalizePlatform } from "@thoon-sdk/core/feed";
import type {
  DetectedClient,
  DownloadArch,
  DownloadAsset,
  DownloadPlatform,
  LinuxPackageHint,
} from "./types";

interface NavigatorUADataValues {
  architecture?: string;
  platform?: string;
  bitness?: string;
}

interface NavigatorUAData {
  platform?: string;
  getHighEntropyValues?: (hints: string[]) => Promise<NavigatorUADataValues>;
}

export interface NavigatorLike {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  userAgentData?: NavigatorUAData;
}

const EXCLUDED_KINDS = new Set(["delta", "blockmap", "signature"]);

/** Mobile user agents also contain `Mac OS X` or `Linux`, so this runs before desktop detection. */
function detectMobilePlatform(nav: NavigatorLike): "ios" | "android" | null {
  const ua = nav.userAgent ?? "";
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  if (/Android/i.test(ua) || /^android$/i.test(nav.userAgentData?.platform ?? "")) return "android";
  // iPadOS asks for desktop sites by default, and then only its touch screen sets it apart from a Mac.
  if (/Macintosh/i.test(ua) && (nav.maxTouchPoints ?? 0) > 1) return "ios";
  return null;
}

function detectUaPlatform(raw = ""): DownloadPlatform {
  if (/mac|darwin|osx/i.test(raw)) return "darwin";
  if (/win/i.test(raw)) return "windows";
  if (/linux|x11|ubuntu|debian|fedora|cros/i.test(raw)) return "linux";
  return "unknown";
}

function detectLinuxHint(ua: string): LinuxPackageHint {
  if (/fedora|red ?hat|centos|rhel|suse/i.test(ua)) return "rpm";
  if (/ubuntu|debian|mint/i.test(ua)) return "deb";
  return "appimage";
}

function detectUaArch(ua: string, navPlatform: string): DownloadArch {
  if (/arm64|aarch64|woa/i.test(ua)) return "arm64";
  if (/x86_64|amd64|win64|wow64|x64/i.test(ua)) return "x64";
  if (/arm64|aarch64/i.test(navPlatform)) return "arm64";
  if (/x86_64|amd64/i.test(navPlatform)) return "x64";
  return "unknown";
}

/** Browsers report `arm` or `x86` here and give the word size separately. */
function normalizeUaDataArch({ architecture = "", bitness }: NavigatorUADataValues): DownloadArch {
  const raw = architecture.trim();
  if (/^x86$/i.test(raw)) return !bitness || bitness === "64" ? "x64" : "unknown";
  if (/^arm$/i.test(raw)) return "arm64";
  const canonical = normalizeArch(raw);
  if (canonical === "aarch64") return "arm64";
  if (canonical === "x86_64") return "x64";
  if (canonical === "universal" || canonical === "all") return "universal";
  return "unknown";
}

function normalizeAssetArch(raw: string): string {
  const arch = normalizeArch(raw);
  return arch === "all" ? "universal" : arch;
}

export async function detectClientPlatform(nav?: NavigatorLike): Promise<DetectedClient> {
  const targetNav: NavigatorLike | undefined =
    nav ?? (typeof navigator === "undefined" ? undefined : navigator);
  if (!targetNav) return { platform: "unknown", arch: "unknown", source: "unknown" };

  const mobile = detectMobilePlatform(targetNav);
  if (mobile) return { platform: mobile, arch: "unknown", source: "ua" };

  const { userAgent: ua = "", platform: navPlatform = "", userAgentData: uaData } = targetNav;
  const known = (value: DownloadPlatform) => (value === "unknown" ? null : value);
  const uaPlatform = known(detectUaPlatform(navPlatform)) ?? detectUaPlatform(ua);
  const uaArch = detectUaArch(ua, navPlatform);
  const describe = (
    platform: DownloadPlatform,
    arch: DownloadArch,
    source: DetectedClient["source"],
  ): DetectedClient => ({
    platform,
    arch,
    ...(platform === "linux" ? { linuxPackageHint: detectLinuxHint(ua) } : {}),
    source,
  });

  if (uaData?.getHighEntropyValues) {
    try {
      const high = await uaData.getHighEntropyValues(["architecture", "platform", "bitness"]);
      const platform = detectUaPlatform(
        high.platform ?? uaData.platform ?? targetNav.platform ?? ua,
      );
      const arch = normalizeUaDataArch(high);
      if (platform !== "unknown" || arch !== "unknown") {
        return describe(known(platform) ?? uaPlatform, arch === "unknown" ? uaArch : arch, "ua-data");
      }
    } catch {
      // Fall through to UA string parsing when high-entropy hints are denied.
    }
  }
  const identified = uaPlatform !== "unknown" || uaArch !== "unknown";
  return describe(uaPlatform, uaArch, identified ? "ua" : "unknown");
}

/** Preferred file types per platform, best first. */
const EXTENSION_SCORES: Record<string, ReadonlyArray<readonly [RegExp, number]>> = {
  darwin: [
    [/\.dmg$/i, 40],
    [/\.pkg$/i, 30],
    [/\.zip$/i, 20],
    [/\.(?:tar\.gz|tgz)$/i, 10],
  ],
  windows: [
    [/\.exe$/i, 40],
    [/\.msi$/i, 30],
    [/\.msix$/i, 20],
    [/\.zip$/i, 10],
  ],
  linux: [
    [/\.appimage$/i, 40],
    [/\.deb$/i, 30],
    [/\.rpm$/i, 20],
    [/\.(?:tar\.gz|tgz|tar\.xz)$/i, 10],
  ],
};

function extensionScore(
  fileName: string,
  platform: string,
  linuxHint?: LinuxPackageHint,
): number {
  if (platform === "linux" && linuxHint && fileName.toLowerCase().endsWith(`.${linuxHint}`)) return 50;
  return EXTENSION_SCORES[platform]?.find(([pattern]) => pattern.test(fileName))?.[1] ?? 0;
}

export function isInstallerAsset(asset: DownloadAsset): boolean {
  return (
    !EXCLUDED_KINDS.has(asset.kind.trim().toLowerCase()) &&
    (asset.component === null || asset.component.trim().toLowerCase() === "main") &&
    !/\.(?:blockmap|sig|asc|nupkg)$/i.test(asset.fileName)
  );
}

/**
 * Picks the best installer for a device, or `null` when the release has none that would run on it.
 * If the platform could not be detected, it returns a best guess.
 */
export function pickBestAsset(
  assets: readonly DownloadAsset[],
  target: DetectedClient,
): DownloadAsset | null {
  if (target.platform === "ios" || target.platform === "android") return null;

  // Convert browser UA tokens ("arm64", "x64") to canonical feed archs ("aarch64", "x86_64").
  const targetArch = target.arch === "unknown" ? undefined : normalizeArch(target.arch);
  const accepted =
    target.platform !== "unknown" && targetArch && targetArch !== "universal"
      ? acceptedArchs(target.platform, targetArch)
      : null;

  let best: DownloadAsset | null = null;
  let bestScore = -1;

  for (const asset of assets) {
    if (!isInstallerAsset(asset)) continue;
    const plat = normalizePlatform(asset.platform);
    const arch = normalizeAssetArch(asset.arch);

    let score = 0;
    if (target.platform !== "unknown") {
      const anyPlatform = plat === "any";
      if (plat !== target.platform && !anyPlatform) continue;
      if (accepted && !accepted.includes(arch)) continue;
      // A build for this platform always beats one for any platform.
      if (!anyPlatform) score += 1000;
      if (targetArch && arch === targetArch) {
        score += 500;
      } else if (arch === "universal") {
        score += 300;
      } else if (target.arch === "unknown" && arch === "aarch64" && target.platform === "darwin") {
        // Browsers hide Apple Silicon, and most Macs in use have it.
        score += 150;
      } else if (arch === "x86_64") {
        score += 100;
      }
      score += extensionScore(asset.fileName, target.platform, target.linuxPackageHint);
    } else {
      if (plat === "darwin") score += 20;
      else if (plat === "windows") score += 15;
      else if (plat === "linux") score += 10;
      score += extensionScore(asset.fileName, plat);
    }

    if (score > bestScore) {
      bestScore = score;
      best = asset;
    }
  }

  return best;
}

const PLATFORM_LABELS: Record<string, string> = {
  darwin: "macOS",
  windows: "Windows",
  linux: "Linux",
};

export function formatAssetLabel(asset: DownloadAsset): string {
  const platform = normalizePlatform(asset.platform);
  const isMac = platform === "darwin";
  const archLabels: Record<string, string> = {
    aarch64: isMac ? "Apple Silicon" : "ARM64",
    x86_64: isMac ? "Intel" : "x64",
    universal: "Universal",
  };
  const platformLabel = PLATFORM_LABELS[platform] ?? asset.platform;
  const archLabel = archLabels[normalizeAssetArch(asset.arch)] ?? asset.arch;
  return `${platformLabel} (${archLabel}) — ${asset.fileName}`;
}
