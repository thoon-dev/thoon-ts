export {
  decodeFilenameAttribution,
  deriveCampaignKey,
  readAttributionFromFilename,
} from "@thoon-sdk/core/attribution";
export {
  atomFeedUrl,
  type ChangelogFilter,
  type ChangelogMode,
  changelogNotes,
  type ChangelogPageQuery,
  changelogPageUrl,
  changelogStyles,
  type ChangelogView,
  filterChangelogEntries,
  markdownUrl,
  renderChangelogHtml,
  type RenderChangelogOptions,
} from "./changelog";
export {
  detectClientPlatform,
  formatAssetLabel,
  isInstallerAsset,
  type NavigatorLike,
  pickBestAsset,
} from "./detect";
export { downloadWithAttribution } from "./download";
export {
  createPeCertificateTransformStream,
  detectInstallerFormat,
  type InstallerFormat,
  type PeCertificateTable,
} from "./native-metadata";
export {
  readAttributionFromCertificateTail,
  readAttributionFromMarkerBuffer,
  readAttributionFromZipTail,
  readInstallerAttribution,
} from "./reader";
export {
  createMarkerReplaceTransformStream,
  createZipCommentTransformStream,
  encodeAttributionToken,
  encodeFilenameAttribution,
  sanitizeDownloadFileName,
} from "./stream-metadata";
export type {
  AttributionMethod,
  AttributionMode,
  AttributionPayload,
  AttributionReason,
  AttributionResult,
  ChangelogEntry,
  ChangelogPage,
  DetectedClient,
  DownloadArch,
  DownloadPlatform,
  DownloadProgress,
  DownloadResult,
  DownloadStreamOptions,
  FetchLike,
  LinuxPackageHint,
  ThoonAsset,
  ThoonRelease,
} from "./types";
