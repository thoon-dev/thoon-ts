import type { ChangelogEntry } from "./types";

/** `compact` shows the first line of the notes. `full` shows all of them. */
export type ChangelogMode = "compact" | "full";

export interface ChangelogPageQuery {
  channel?: string | null;
  /** Releases per page. The server accepts 1 to 100 and defaults to 25. */
  limit?: number;
  /** The `nextCursor` of the previous page. */
  cursor?: string | null;
  /** Only releases above this version, or from this ISO date on. */
  since?: string | null;
}

const CHANGELOG_FILE = /^changelog\.(?:json|xml|md)$/;

/** The folder of a changelog file without its `ch/:channel/` part, or `null` for any other address. */
function changelogFolder(path: string): string | null {
  const segments = path.split("/");
  if (!CHANGELOG_FILE.test(segments.pop() ?? "")) return null;
  // In /u/ch/app/changelog.json, `ch` is the organization
  const isOrganization = segments.at(-3) === "u" && segments.at(-5) !== "u";
  if (segments.at(-2) === "ch" && !isOrganization) segments.splice(-2);
  return segments.map((segment) => `${segment}/`).join("");
}

function splitUrl(url: string): { path: string; params: URLSearchParams } {
  const [address = ""] = url.split("#", 1);
  const at = address.indexOf("?");
  return at < 0
    ? { path: address, params: new URLSearchParams() }
    : { path: address.slice(0, at), params: new URLSearchParams(address.slice(at + 1)) };
}

function joinUrl(path: string, params: URLSearchParams): string {
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

/** Whether a link to this address opens a web page. Relative addresses count. */
function isWebUrl(url: string): boolean {
  try {
    return /^https?:$/.test(new URL(url, "https://relative.invalid").protocol);
  } catch {
    return false;
  }
}

/**
 * The address of one page of `changelog.json`. The channel goes in the path, which static mirrors
 * serve too, unless the address isn't a Thoon changelog, like a proxy's. Then it is a parameter.
 */
export function changelogPageUrl(feedUrl: string, query: ChangelogPageQuery = {}): string {
  const { channel, limit, cursor, since } = query;
  if (!channel && limit === undefined && !cursor && !since) return feedUrl;
  const { path, params } = splitUrl(feedUrl);
  let address = path;
  if (channel) {
    const folder = changelogFolder(path);
    if (folder === null) {
      params.set("channel", channel);
    } else {
      params.delete("channel");
      address = `${folder}ch/${encodeURIComponent(channel)}/${path.slice(path.lastIndexOf("/") + 1)}`;
    }
  }
  if (limit !== undefined) {
    params.set("limit", String(Math.min(100, Math.max(1, Math.trunc(limit) || 1))));
  }
  if (since) params.set("since", since);
  if (cursor) params.set("cursor", cursor);
  return joinUrl(address, params);
}

function siblingUrl(feedUrl: string, file: string, channel?: string | null): string | null {
  const { path, params } = splitUrl(changelogPageUrl(feedUrl, { channel }));
  if (changelogFolder(path) === null || !isWebUrl(path)) return null;
  // A subscription starts at the newest release
  params.delete("cursor");
  return joinUrl(path.slice(0, path.lastIndexOf("/") + 1) + file, params);
}

/** The Atom feed beside a `changelog.json`, or `null` when the address isn't a Thoon changelog. */
export function atomFeedUrl(feedUrl: string, channel?: string | null): string | null {
  return siblingUrl(feedUrl, "changelog.xml", channel);
}

/** The Markdown file beside a `changelog.json`, or `null` when the address isn't a Thoon changelog. */
export function markdownUrl(feedUrl: string, channel?: string | null): string | null {
  return siblingUrl(feedUrl, "changelog.md", channel);
}

export interface ChangelogFilter {
  /** Every word must appear in the version or notes, or start the ISO date, like `2026-12`. */
  query?: string;
  channel?: string | null;
}

export function filterChangelogEntries(
  entries: ChangelogEntry[],
  { query = "", channel }: ChangelogFilter,
): ChangelogEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0 && !channel) return entries;
  return entries.filter((entry) => {
    if (channel && entry.channel !== channel) return false;
    const text = `v${entry.version}\n${entry.notes ?? ""}`.toLowerCase();
    return words.every(
      (word) =>
        text.includes(word) || (/^\d{4}(?:-|$)/.test(word) && entry.publishedAt?.startsWith(word)),
    );
  });
}

/** The notes to show, as plain text. Compact is the first line, without its heading or list marker. */
export function changelogNotes(entry: Pick<ChangelogEntry, "notes">, mode: ChangelogMode): string {
  const notes = entry.notes?.trim() ?? "";
  if (mode === "full") return notes;
  const [line = ""] = notes.split(/\r?\n/, 1);
  return line.replace(/^(?:#{1,6}|[-*+>]|\d+\.)\s+/, "").trim();
}

const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escapes text for HTML content and quoted attributes. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => HTML_ENTITIES[char] ?? char);
}

/** What `renderChangelogHtml` reads. The state of `changelogWidgetPrimitive` fits. */
export interface ChangelogView {
  status: "idle" | "loading" | "ready" | "error";
  visibleEntries: ChangelogEntry[];
  limit: number;
  mode: ChangelogMode;
  query: string;
  searchIncomplete: boolean;
  error: string | null;
}

export interface RenderChangelogOptions {
  /**
   * Renders the notes in full mode. The returned HTML is inserted as is, so it must be sanitized.
   * Without it, notes are escaped plain text.
   */
  renderNotes?: (notes: string, entry: ChangelogEntry) => string;
}

const MAX_PLACEHOLDERS = 10;

function renderEntry(
  entry: ChangelogEntry,
  mode: ChangelogMode,
  renderNotes: RenderChangelogOptions["renderNotes"],
): string {
  const version = escapeHtml(entry.version);
  const title =
    entry.url && isWebUrl(entry.url) ? `<a href="${escapeHtml(entry.url)}">${version}</a>` : version;
  const date = entry.publishedAt?.slice(0, 10);
  const notes = changelogNotes(entry, mode);
  const body =
    mode === "full" && notes && renderNotes
      ? `<div class="thoon-changelog-notes" data-rendered>${renderNotes(notes, entry)}</div>`
      : `<div class="thoon-changelog-notes">${escapeHtml(notes || "No release notes.")}</div>`;
  return [
    `<li class="thoon-changelog-entry"${entry.critical ? " data-critical" : ""}>`,
    `<div class="thoon-changelog-head"><strong>${title}</strong>`,
    date ? `<time datetime="${escapeHtml(date)}">${escapeHtml(date)}</time>` : "",
    entry.critical ? '<span class="thoon-changelog-critical">Critical</span>' : "",
    `</div>${body}</li>`,
  ].join("");
}

/**
 * Renders the releases as an HTML string, on a server or for `innerHTML`. Everything from the feed is
 * escaped. Keep the search field and buttons outside the element it fills, so they hold their focus.
 */
export function renderChangelogHtml(
  view: ChangelogView,
  { renderNotes }: RenderChangelogOptions = {},
): string {
  const { status, visibleEntries, mode } = view;
  const waiting = visibleEntries.length === 0 && (status === "idle" || status === "loading");
  const rows = waiting
    ? '<li class="thoon-changelog-entry" data-placeholder aria-hidden="true"></li>'.repeat(
        Math.min(MAX_PLACEHOLDERS, Math.max(1, Math.trunc(view.limit) || 1)),
      )
    : visibleEntries.map((entry) => renderEntry(entry, mode, renderNotes)).join("");
  const messages = [
    status === "error" ? (view.error ?? "Failed to load changelog") : "",
    status === "ready" && visibleEntries.length === 0
      ? view.query.trim()
        ? "No matching releases."
        : "No releases."
      : "",
    view.searchIncomplete ? "Only loaded releases were searched. Load more to search older ones." : "",
  ].filter(Boolean);
  return [
    `<div class="thoon-changelog" data-mode="${escapeHtml(mode)}" data-status="${status}"${status === "loading" ? ' aria-busy="true"' : ""}>`,
    rows ? `<ul class="thoon-changelog-list" role="list">${rows}</ul>` : "",
    ...messages.map((text) => `<p class="thoon-changelog-message">${escapeHtml(text)}</p>`),
    "</div>",
  ].join("");
}

/**
 * Optional styles for `renderChangelogHtml`. Set the `--thoon-changelog-*` properties to theme them.
 * Compact rows have one fixed height, so placeholders take exactly the room of the rows they stand for.
 */
export const changelogStyles = `
.thoon-changelog {
  color: var(--thoon-changelog-foreground, inherit);
  font: var(--thoon-changelog-font, inherit);
}
.thoon-changelog-list { list-style: none; margin: 0; padding: 0; }
.thoon-changelog-entry {
  box-sizing: border-box;
  min-block-size: var(--thoon-changelog-row-size, 5rem);
  padding-block: var(--thoon-changelog-space, 0.75rem);
  border-block-end: 1px solid var(--thoon-changelog-border, color-mix(in srgb, currentColor 15%, transparent));
}
.thoon-changelog[data-mode="compact"] .thoon-changelog-entry {
  block-size: var(--thoon-changelog-row-size, 5rem);
  overflow: hidden;
}
.thoon-changelog-head { display: flex; gap: 0.75rem; align-items: baseline; white-space: nowrap; }
.thoon-changelog-head strong { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
.thoon-changelog-head time { font-variant-numeric: tabular-nums; }
.thoon-changelog-head time,
.thoon-changelog-message { color: var(--thoon-changelog-muted, inherit); }
.thoon-changelog-critical { color: var(--thoon-changelog-critical, inherit); font-weight: 600; }
.thoon-changelog-notes { overflow-wrap: anywhere; white-space: pre-wrap; }
.thoon-changelog-notes[data-rendered] { white-space: normal; }
.thoon-changelog[data-mode="compact"] .thoon-changelog-notes {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
`;
