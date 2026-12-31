import { invalidOption } from "./errors";

const DEFAULT_BASE_URL = "https://api.thoon.dev";
const CHANNEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** HTTPS, or a server on this computer. Anyone on the network could change a plain HTTP answer. */
export function isTrustedUrl(raw: string): boolean {
  try {
    const { protocol, hostname, username, password } = new URL(raw);
    if (username || password) return false;
    return protocol === "https:" || (protocol === "http:" && isLoopback(hostname));
  } catch {
    return false;
  }
}

/** The address without a trailing slash. Throws if it is not trusted. */
export function readBaseUrl(raw = DEFAULT_BASE_URL, name = "baseUrl"): string {
  if (!isTrustedUrl(raw)) throw invalidOption(`${name} must be an https:// address`);
  const { origin, pathname } = new URL(raw);
  return `${origin}${pathname.replace(/\/+$/, "")}`;
}

export function requireText(value: string, name: string): string {
  if (!value.trim()) throw invalidOption(`${name} must not be empty`);
  return value.trim();
}

export function checkedChannel(channel: string | undefined): string | undefined {
  if (channel !== undefined && !CHANNEL_PATTERN.test(channel)) {
    throw invalidOption("channel must start with a letter or digit and have only letters, digits, . _ and -");
  }
  return channel;
}

export interface FeedUrlOptions {
  /** Workspace slug. */
  org: string;
  /** Project slug. */
  project: string;
  /** Without it, the project's default channel. */
  channel?: string;
  /** Defaults to `https://api.thoon.dev`. */
  baseUrl?: string;
  /** Your own domain, if the project has one. It leaves out workspace and project. */
  feedBaseUrl?: string;
}

export interface FeedUrls {
  /** For updaters that add a file name, such as `latest.yml`. */
  base: string;
  /** The signed manifest of an app built with Native Shell. */
  nshManifest: string;
  /** The OTA web bundle manifest for Capacitor / Ionic apps. */
  capacitorManifest: string;
  /** The OTA manifest for Expo Updates apps. */
  expoManifest: string;
  /** The OTA manifest for Cordova / React Native CodePush apps. */
  codepushManifest: string;
  /** The GitHub Releases-compatible JSON feed. */
  githubReleasesManifest: string;
  /** The AutoUpdater.NET XML feed. */
  autoupdaterNetManifest: string;
  /** The update4j XML configuration manifest. */
  update4jManifest: string;
}

/** Where a channel's feeds are. Throws a `ThoonSdkError` for an address that no request may use. */
export function feedUrls({ org, project, channel, baseUrl, feedBaseUrl }: FeedUrlOptions): FeedUrls {
  const slugs = [requireText(org, "org"), requireText(project, "project")].map(encodeURIComponent);
  const files = feedBaseUrl
    ? readBaseUrl(feedBaseUrl, "feedBaseUrl")
    : `${readBaseUrl(baseUrl)}/u/${slugs.join("/")}`;
  const name = checkedChannel(channel);
  const base = name ? `${files}/ch/${name}` : files;
  return {
    base,
    nshManifest: name ? `${files}/nsh/${name}/latest.json` : `${files}/nsh/latest.json`,
    capacitorManifest: `${base}/capacitor.json`,
    expoManifest: `${base}/expo.json`,
    codepushManifest: `${base}/codepush.json`,
    githubReleasesManifest: `${base}/github-releases.json`,
    autoupdaterNetManifest: `${base}/autoupdater.xml`,
    update4jManifest: `${base}/update4j.xml`,
  };
}
