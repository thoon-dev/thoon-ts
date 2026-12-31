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
  escapeHtml,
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
  canTagCertificateTable,
  createPeCertificateTransformStream,
  detectInstallerFormat,
  type InstallerFormat,
  type PeCertificateTable,
} from "./native-metadata";
export {
  type ChangelogChangeReason,
  type ChangelogWidgetApi,
  type ChangelogWidgetOptions,
  changelogWidgetPrimitive,
  type ChangelogWidgetState,
  type ChangelogWidgetStatus,
  createChangelogController,
  createDownloadController,
  type DownloadOpenReason,
  type DownloadSelectionReason,
  type DownloadWidgetApi,
  type DownloadWidgetOptions,
  downloadWidgetPrimitive,
  type DownloadWidgetState,
  type DownloadWidgetStatus,
} from "./primitives";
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
  findZipEocdOffset,
  sanitizeAttributionPayload,
  sanitizeDownloadFileName,
} from "./stream-metadata";
export type {
  AttributionMethod,
  AttributionMode,
  AttributionPayload,
  AttributionReason,
  AttributionResult,
  ChangelogEntry,
  ChangelogFeed,
  DetectedClient,
  DownloadArch,
  DownloadAsset,
  DownloadPlatform,
  DownloadProgress,
  DownloadResult,
  DownloadStreamOptions,
  FetchLike,
  GenericReleaseFeed,
  LinuxPackageHint,
} from "./types";
