import { parseChangelog, parseRelease } from "@thoon-sdk/core/feed";
import {
  type ChangeDetails,
  createChange,
  createController,
  definePrimitive,
} from "@ui-sdk/core";
import {
  atomFeedUrl,
  type ChangelogMode,
  changelogPageUrl,
  filterChangelogEntries,
  markdownUrl,
} from "./changelog";
import { detectClientPlatform, isInstallerAsset, pickBestAsset } from "./detect";
import { downloadWithAttribution } from "./download";
import type {
  AttributionMode,
  AttributionPayload,
  ChangelogEntry,
  ChangelogFeed,
  DetectedClient,
  DownloadAsset,
  DownloadResult,
  FetchLike,
  GenericReleaseFeed,
} from "./types";

export type DownloadWidgetStatus =
  | "idle"
  | "loading"
  | "ready"
  | "downloading"
  | "error";

export type DownloadSelectionReason = "item-press" | "imperative";
export type DownloadOpenReason = "trigger-press" | "escape-key" | "tab-key" | "imperative";

export interface DownloadWidgetOptions {
  feedUrl: string;
  attribution?: AttributionPayload;
  mode?: AttributionMode;
  marker?: Uint8Array;
  /** Lets the visitor choose where to save, and streams there without buffering. */
  useFilePicker?: boolean;
  selectedAssetId?: string | null;
  defaultSelectedAssetId?: string | null;
  onSelectedAssetIdChange?: (
    assetId: string | null,
    details: ChangeDetails<DownloadSelectionReason>,
  ) => void;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean, details: ChangeDetails<DownloadOpenReason>) => void;
  autoFetch?: boolean;
  fetchImpl?: FetchLike;
  controller?: DownloadWidgetApi;
}

export interface DownloadWidgetState {
  status: DownloadWidgetStatus;
  release: GenericReleaseFeed | null;
  detected: DetectedClient | null;
  /**
   * The release has no installer that runs on this device, so none is preselected. The visitor can
   * still choose one in the picker. The root and trigger carry `data-no-build` until they do.
   */
  noBuildForDevice: boolean;
  selectedAssetId: string | null;
  highlightedAssetId: string | null;
  open: boolean;
  loadedBytes: number;
  totalBytes: number | null;
  error: string | null;
}

export interface DownloadWidgetApi {
  refresh: () => Promise<void>;
  selectAsset: (assetId: string, event?: Event) => void;
  highlightAsset: (assetId: string | null) => void;
  togglePicker: (event?: Event) => void;
  setOpen: (open: boolean, event?: Event) => void;
  /**
   * Downloads the selected asset. While a download is running, returns that same download. Resolves
   * to `null` when it fails or is cancelled.
   */
  download: () => Promise<DownloadResult | null>;
  /** Stops the running download and discards the partial file. */
  cancelDownload: () => void;
}

const autoFetchEnabled = new WeakMap<object, () => boolean>();

function startAutoFetch({ store, api }: {
  store: { get: () => { status: string } };
  api: { refresh: () => Promise<void> };
}): void {
  if (store.get().status === "idle" && (autoFetchEnabled.get(store)?.() ?? true)) void api.refresh();
}
const pickerTriggerElements = new WeakMap<object, HTMLElement>();
/** Pickers opened by the visitor, whose list should take focus when it renders. */
const pickersTakingFocus = new WeakSet<object>();

/** Runs one load at a time. A superseded or cancelled load can no longer report anything. */
function createFeedLoader(onError: (error: unknown) => void) {
  let active: AbortController | undefined;
  return {
    abort: () => active?.abort(),
    async run(load: (signal: AbortSignal) => Promise<void>): Promise<void> {
      active?.abort();
      active = new AbortController();
      const { signal } = active;
      try {
        await load(signal);
      } catch (err) {
        if (!signal.aborted) onError(err);
      }
    },
  };
}

/** The body, or `null` for a 204: nothing is published for this address. */
async function fetchFeed(
  options: { feedUrl: string; fetchImpl?: FetchLike },
  label: string,
  signal: AbortSignal,
): Promise<string | null> {
  const response = await (options.fetchImpl ?? fetch)(options.feedUrl, { signal });
  if (!response.ok) throw new Error(`${label} feed failed with HTTP ${response.status}`);
  return response.status === 204 ? null : response.text();
}

function getInstallerAssets(state: DownloadWidgetState): DownloadAsset[] {
  return state.release?.assets.filter(isInstallerAsset) ?? [];
}

function getSelectedAsset(state: DownloadWidgetState): DownloadAsset | null {
  return state.release?.assets.find((a) => a.id === state.selectedAssetId) ?? null;
}

function lacksBuild(state: DownloadWidgetState): boolean {
  return state.noBuildForDevice && getSelectedAsset(state) === null;
}

export const downloadWidgetPrimitive = definePrimitive({
  name: "thoon-download",
  options: {
    feedUrl: "string",
    attribution: "value",
    mode: "string",
    marker: "value",
    useFilePicker: "boolean",
    selectedAssetId: "value",
    defaultSelectedAssetId: "value",
    onSelectedAssetIdChange: "callback",
    open: "boolean",
    defaultOpen: "boolean",
    onOpenChange: "callback",
    autoFetch: "boolean",
    fetchImpl: "value",
    controller: "value",
  },
  controlled: ["open", "selectedAssetId"],
  state: (options: DownloadWidgetOptions): DownloadWidgetState => ({
    status: "idle",
    release: null,
    detected: null,
    noBuildForDevice: false,
    selectedAssetId:
      options.selectedAssetId ?? options.defaultSelectedAssetId ?? null,
    highlightedAssetId: null,
    open: options.open ?? options.defaultOpen ?? false,
    loadedBytes: 0,
    totalBytes: null,
    error: null,
  }),
  sync: (options) => {
    const patch: Partial<DownloadWidgetState> = {};
    if (options.open !== undefined) patch.open = options.open;
    if (options.selectedAssetId !== undefined) {
      patch.selectedAssetId = options.selectedAssetId;
    }
    return patch;
  },
  api: (context): DownloadWidgetApi => {
    const change = createChange(context);
    // A running download keeps its status, or the visitor would lose its progress and cancel button
    const isDownloading = () => context.store.get().status === "downloading";
    const loader = createFeedLoader((err) => {
      if (isDownloading()) return;
      const message = err instanceof Error ? err.message : "Failed to load release feed";
      context.store.set({ status: "error", error: message });
    });
    let downloadController: AbortController | null = null;
    let activeDownload: Promise<DownloadResult | null> | null = null;

    autoFetchEnabled.set(context.store, () => context.options().autoFetch !== false);

    context.onDestroy(() => {
      loader.abort();
      downloadController?.abort();
      pickerTriggerElements.delete(context.store);
    });

    const restoreTriggerFocus = () => {
      const triggerEl =
        pickerTriggerElements.get(context.store) ?? context.element("pickerTrigger");
      if (triggerEl && typeof triggerEl.focus === "function") {
        triggerEl.focus();
      }
    };

    const refresh = () =>
      loader.run(async (signal) => {
        if (!isDownloading()) context.store.set({ status: "loading", error: null });
        const [detected, body] = await Promise.all([
          detectClientPlatform(),
          fetchFeed(context.options(), "Release", signal),
        ]);
        signal.throwIfAborted();
        const release = body === null ? null : parseRelease(body);
        const assets = release?.assets ?? [];
        const { selectedAssetId: selected, highlightedAssetId: highlighted } = context.store.get();
        const best = pickBestAsset(assets, detected);
        context.store.set({
          ...(isDownloading() ? {} : { status: "ready", error: null }),
          release,
          detected,
          noBuildForDevice: best === null,
          highlightedAssetId: assets.some((a) => a.id === highlighted) ? highlighted : null,
        });
        const picked = best?.id ?? null;
        if (picked !== selected && !assets.some((a) => a.id === selected)) {
          change("selectedAssetId", picked, { reason: "imperative" });
        }
      });

    const highlightAsset = (assetId: string | null) => {
      context.store.set({ highlightedAssetId: assetId });
    };

    const setOpen = (open: boolean, event?: Event) => {
      const key = event && "key" in event ? event.key : undefined;
      const reason: DownloadOpenReason =
        key === "Escape" ? "escape-key" : key === "Tab" ? "tab-key" : event ? "trigger-press" : "imperative";
      const wasOpen = context.store.get().open;
      if (open) {
        if (event) pickersTakingFocus.add(context.store);
        const state = context.store.get();
        const installerAssets = getInstallerAssets(state);
        const initial =
          installerAssets.find((a) => a.id === state.selectedAssetId) ?? installerAssets[0];
        context.store.set({ highlightedAssetId: initial?.id ?? null });
      }
      change("open", open, { reason, event });
      const isOpen = context.store.get().open;
      if (!isOpen) {
        pickersTakingFocus.delete(context.store);
        context.store.set({ highlightedAssetId: null });
        if (wasOpen && reason === "escape-key") {
          restoreTriggerFocus();
        }
      }
    };

    const togglePicker = (event?: Event) => {
      setOpen(!context.store.get().open, event);
    };

    const selectAsset = (assetId: string, event?: Event) => {
      const reason: DownloadSelectionReason = event ? "item-press" : "imperative";
      change("selectedAssetId", assetId, { reason, event });
      if (context.store.get().open) {
        change("open", false, { reason: event ? "trigger-press" : "imperative", event });
        if (!context.store.get().open) {
          context.store.set({ highlightedAssetId: null });
          restoreTriggerFocus();
        }
      }
    };

    const runDownload = async (
      asset: DownloadAsset,
      signal: AbortSignal,
    ): Promise<DownloadResult | null> => {
      const opts = context.options();
      context.store.set({
        status: "downloading",
        loadedBytes: 0,
        totalBytes: asset.sizeBytes > 0 ? asset.sizeBytes : null,
        error: null,
      });
      try {
        const result = await downloadWithAttribution(asset.url, {
          mode: opts.mode,
          attribution: opts.attribution,
          fileName: asset.fileName,
          marker: opts.marker,
          sizeBytes: asset.sizeBytes,
          useFilePicker: opts.useFilePicker,
          fetchImpl: opts.fetchImpl,
          signal,
          onProgress: ({ loadedBytes, totalBytes }) => {
            context.store.set({ loadedBytes, totalBytes });
          },
        });
        context.store.set({ status: "ready" });
        return result;
      } catch (err) {
        // Dismissing the file picker also rejects with an AbortError. Neither is a failure.
        if (signal.aborted || (err instanceof Error && err.name === "AbortError")) {
          context.store.set({ status: "ready", loadedBytes: 0 });
          return null;
        }
        const message = err instanceof Error ? err.message : "Download failed";
        context.store.set({ status: "error", error: message });
        return null;
      }
    };

    const download = (): Promise<DownloadResult | null> => {
      if (activeDownload) return activeDownload;
      const asset = getSelectedAsset(context.store.get());
      if (!asset) {
        context.store.set({
          status: "error",
          error: lacksBuild(context.store.get())
            ? "No build is available for this device"
            : "No installer asset available",
        });
        return Promise.resolve(null);
      }
      downloadController = new AbortController();
      activeDownload = runDownload(asset, downloadController.signal).finally(() => {
        activeDownload = null;
        downloadController = null;
      });
      return activeDownload;
    };

    const cancelDownload = () => {
      downloadController?.abort();
    };

    return {
      refresh,
      selectAsset,
      highlightAsset,
      togglePicker,
      setOpen,
      download,
      cancelDownload,
    };
  },
  slots: (slot) => ({
    root: slot({
      attrs: (state) => ({
        "data-status": state.status,
        "data-open": state.open ? "" : undefined,
        "data-no-build": lacksBuild(state) ? "" : undefined,
      }),
      bind: (_el, part) => startAutoFetch(part),
    }),
    trigger: slot({
      role: "button",
      focus: "native",
      attrs: (state, { id }) => {
        const busy = state.status === "loading" || state.status === "downloading";
        return {
          id: `${id}-trigger`,
          "aria-busy": state.status === "downloading" ? "true" : undefined,
          "aria-disabled": busy || !getSelectedAsset(state) ? "true" : undefined,
          "data-status": state.status,
          "data-no-build": lacksBuild(state) ? "" : undefined,
        };
      },
      press: ({ api, store }) => {
        const s = store.get();
        if (s.status === "loading" || s.status === "downloading" || !getSelectedAsset(s)) {
          return;
        }
        void api.download();
      },
    }),
    pickerTrigger: slot({
      role: "button",
      focus: "native",
      attrs: (state, { id }) => ({
        id: `${id}-picker-trigger`,
        "aria-haspopup": "listbox",
        "aria-expanded": state.open ? "true" : "false",
        "aria-controls": state.open ? `${id}-picker-list` : undefined,
      }),
      press: ({ api }, event) => api.togglePicker(event),
      on: {
        keydown: (event, { api, store }) => {
          if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || store.get().open) return;
          event.preventDefault();
          api.setOpen(true, event);
        },
      },
      bind: (el, part) => {
        pickerTriggerElements.set(part.store, el);
        return () => {
          if (pickerTriggerElements.get(part.store) === el) {
            pickerTriggerElements.delete(part.store);
          }
        };
      },
    }),
    pickerList: slot({
      role: "listbox",
      present: (state) => state.open,
      keys: ["ArrowDown", "ArrowUp", "Home", "End", "Enter", " ", "Escape", "Tab"],
      attrs: (state, { id }) => ({
        id: `${id}-picker-list`,
        tabindex: "-1",
        "aria-labelledby": `${id}-picker-trigger`,
        "aria-activedescendant": state.highlightedAssetId
          ? `${id}-picker-option-${state.highlightedAssetId}`
          : undefined,
      }),
      // Focus stays on the list, and aria-activedescendant points at the highlighted option.
      bind: (el, part) => {
        if (pickersTakingFocus.delete(part.store)) el.focus({ preventScroll: true });
      },
      on: {
        keydown: (event, { el, id, api, store }) => {
          if (event.key === "Tab") {
            // Leave the default action alone so focus moves on as usual.
            api.setOpen(false, event);
            return;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            api.setOpen(false, event);
            return;
          }
          const assets = getInstallerAssets(store.get());
          const currentId = store.get().highlightedAssetId ?? store.get().selectedAssetId;
          const current = assets.findIndex((a) => a.id === currentId);
          if (event.key === "Enter" || event.key === " ") {
            if (!currentId || current < 0) return;
            event.preventDefault();
            api.selectAsset(currentId, event);
            return;
          }
          const next = new Map([
            ["Home", 0],
            ["End", -1],
            ["ArrowDown", (current + 1) % assets.length],
            ["ArrowUp", current < 0 ? -1 : current - 1],
          ]).get(event.key);
          const nextAsset = next === undefined ? undefined : assets.at(next);
          if (!nextAsset) return;
          event.preventDefault();
          api.highlightAsset(nextAsset.id);
          el?.ownerDocument
            .getElementById(`${id}-picker-option-${nextAsset.id}`)
            ?.scrollIntoView({ block: "nearest" });
        },
      },
    }),
    pickerOption: slot<{ assetId: string }>({
      role: "option",
      focus: "active-descendant",
      props: { assetId: "string" },
      attrs: (state, { id, props }) => ({
        id: `${id}-picker-option-${props.assetId}`,
        "aria-selected": state.selectedAssetId === props.assetId ? "true" : "false",
        "data-selected": state.selectedAssetId === props.assetId ? "" : undefined,
        "data-highlighted": state.highlightedAssetId === props.assetId ? "" : undefined,
      }),
      press: ({ api, props }, event) => api.selectAsset(props.assetId, event),
      on: {
        // Keep focus on the list while an option is pressed.
        pointerdown: (event) => event.preventDefault(),
        pointermove: (_event, { api, store, props }) => {
          if (store.get().highlightedAssetId !== props.assetId) api.highlightAsset(props.assetId);
        },
      },
    }),
    cancel: slot({
      role: "button",
      focus: "native",
      present: (state) => state.status === "downloading",
      press: ({ api }) => api.cancelDownload(),
    }),
    // Byte counts belong here. Inside `status` they would be read out on every update.
    progress: slot({
      role: "progressbar",
      present: (state) => state.status === "downloading",
      attrs: (state, { id }) => ({
        "aria-labelledby": `${id}-trigger`,
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow":
          state.totalBytes && state.loadedBytes > 0
            ? String(Math.min(100, Math.floor((state.loadedBytes / state.totalBytes) * 100)))
            : undefined,
      }),
    }),
    status: slot({
      role: (state) => (state.status === "error" ? "alert" : "status"),
      roles: ["alert", "status"],
      attrs: (state) => ({
        "aria-live": state.status === "error" ? "assertive" : "polite",
        "data-status": state.status,
      }),
    }),
  }),
  agent: {
    actions: ["refresh", "selectAsset", "download", "cancelDownload"],
  },
});

export type ChangelogWidgetStatus = "idle" | "loading" | "ready" | "error";
export type ChangelogChangeReason = "input-change" | "imperative";

export interface ChangelogWidgetOptions {
  feedUrl: string;
  /** How many releases show. */
  limit?: number;
  defaultLimit?: number;
  onLimitChange?: (limit: number, details: ChangeDetails<"trigger-press" | "imperative">) => void;
  /** Releases to fetch at a time, from 1 to 100. The server's default is 25. */
  pageSize?: number;
  /** Only releases above this version, or from this ISO date on. Read when the changelog loads. */
  since?: string;
  /** Searches the loaded releases. */
  query?: string;
  defaultQuery?: string;
  onQueryChange?: (query: string, details: ChangeDetails<ChangelogChangeReason>) => void;
  /** `null` shows the channel of `feedUrl`. */
  channel?: string | null;
  defaultChannel?: string | null;
  onChannelChange?: (
    channel: string | null,
    details: ChangeDetails<ChangelogChangeReason>,
  ) => void;
  /** The channels to offer in the channel select. */
  channels?: string[];
  mode?: ChangelogMode;
  autoFetch?: boolean;
  fetchImpl?: FetchLike;
  controller?: ChangelogWidgetApi;
}

export interface ChangelogWidgetState {
  status: ChangelogWidgetStatus;
  /** Every loaded release, newest first. */
  entries: ChangelogEntry[];
  /** The loaded releases that match the search, up to `limit`. */
  visibleEntries: ChangelogEntry[];
  /** `loadMore` can show or fetch more releases. */
  hasMore: boolean;
  /** A search is on and older releases are not loaded, so it did not cover them. Tell the visitor. */
  searchIncomplete: boolean;
  /** The next page is loading. `status` is `ready`, and the loaded releases stay in place. */
  loadingMore: boolean;
  nextCursor: string | null;
  limit: number;
  query: string;
  channel: string | null;
  /** The channel the loaded releases are from, as the feed names it. */
  loadedChannel: string | null;
  channels: string[];
  mode: ChangelogMode;
  feedUrl: string;
  /** `null` when `feedUrl` is not a Thoon changelog, so its Atom address is unknown. */
  atomUrl: string | null;
  markdownUrl: string | null;
  error: string | null;
}

export interface ChangelogWidgetApi {
  /** Loads the first page again. */
  refresh: () => Promise<void>;
  /** Shows more loaded releases, and fetches the next page once they run out. */
  loadMore: (step?: number, event?: Event) => Promise<void>;
  setQuery: (query: string, event?: Event) => void;
  /** Stops the current request and loads the channel, unless nothing was loaded yet. */
  setChannel: (channel: string | null, event?: Event) => void;
}

type DerivedChangelogState = Pick<
  ChangelogWidgetState,
  "visibleEntries" | "hasMore" | "searchIncomplete" | "atomUrl" | "markdownUrl"
>;

function deriveChangelogState(
  state: Omit<ChangelogWidgetState, keyof DerivedChangelogState>,
): DerivedChangelogState {
  const matching = filterChangelogEntries(state.entries, { query: state.query });
  return {
    visibleEntries: matching.slice(0, state.limit),
    hasMore: matching.length > state.limit || state.nextCursor !== null,
    searchIncomplete: state.query.trim() !== "" && state.nextCursor !== null,
    atomUrl: atomFeedUrl(state.feedUrl, state.channel),
    markdownUrl: markdownUrl(state.feedUrl, state.channel),
  };
}

async function fetchChangelogPage(
  url: string,
  fetchImpl: FetchLike | undefined,
  signal: AbortSignal,
): Promise<ChangelogFeed> {
  const body = await fetchFeed({ feedUrl: url, fetchImpl }, "Changelog", signal);
  signal.throwIfAborted();
  return parseChangelog(body ?? "");
}

/** Keeps a native field's value equal to the state, which attributes alone cannot do. */
function followValue(
  el: HTMLElement,
  store: { subscribe: (listener: () => void) => () => void },
  read: () => string,
): () => void {
  const write = () => {
    const value = read();
    if ("value" in el && el.value !== value) el.value = value;
  };
  write();
  return store.subscribe(write);
}

function fieldValue(el: EventTarget | null | undefined): string | null {
  return el && "value" in el && typeof el.value === "string" ? el.value : null;
}

export const changelogWidgetPrimitive = definePrimitive({
  name: "thoon-changelog",
  options: {
    feedUrl: "string",
    limit: "number",
    defaultLimit: "number",
    onLimitChange: "callback",
    pageSize: "number",
    since: "string",
    query: "string",
    defaultQuery: "string",
    onQueryChange: "callback",
    channel: "string",
    defaultChannel: "string",
    onChannelChange: "callback",
    channels: "list",
    mode: "string",
    autoFetch: "boolean",
    fetchImpl: "value",
    controller: "value",
  },
  controlled: ["limit", "query", "channel"],
  state: (options: ChangelogWidgetOptions): ChangelogWidgetState => {
    const state = {
      status: "idle" as const,
      entries: [],
      loadingMore: false,
      nextCursor: null,
      limit: options.limit ?? options.defaultLimit ?? 10,
      query: options.query ?? options.defaultQuery ?? "",
      channel: (options.channel === undefined ? options.defaultChannel : options.channel) || null,
      loadedChannel: null,
      channels: options.channels ?? [],
      mode: options.mode ?? "full",
      feedUrl: options.feedUrl,
      error: null,
    };
    return { ...state, ...deriveChangelogState(state) };
  },
  sync: (options) => {
    const patch: Partial<ChangelogWidgetState> = {
      feedUrl: options.feedUrl,
      channels: options.channels ?? [],
      mode: options.mode ?? "full",
    };
    if (options.limit !== undefined) patch.limit = options.limit;
    if (options.query !== undefined) patch.query = options.query;
    if (options.channel !== undefined) patch.channel = options.channel || null;
    return patch;
  },
  api: (context): ChangelogWidgetApi => {
    const { store } = context;
    const change = createChange(context);
    const loader = createFeedLoader((err) => {
      const message = err instanceof Error ? err.message : "Failed to load changelog";
      store.set({ status: "error", loadingMore: false, error: message });
    });
    /** The first page's address. Its cursor only fits the same channel and filters. */
    let firstPageUrl = "";
    let { channel: currentChannel } = store.get();

    autoFetchEnabled.set(store, () => context.options().autoFetch !== false);

    context.onDestroy(loader.abort);

    const refresh = () =>
      loader.run(async (signal) => {
        store.set({ status: "loading", loadingMore: false, error: null });
        const { feedUrl, pageSize, since, fetchImpl } = context.options();
        const url = changelogPageUrl(feedUrl, {
          channel: store.get().channel,
          limit: pageSize,
          since,
        });
        const page = await fetchChangelogPage(url, fetchImpl, signal);
        firstPageUrl = url;
        store.set({
          status: "ready",
          entries: page.releases,
          nextCursor: page.nextCursor || null,
          loadedChannel: page.channel || null,
          error: null,
        });
      });

    const fetchNextPage = (cursor: string) =>
      loader.run(async (signal) => {
        store.set({ status: "ready", loadingMore: true, error: null });
        const url = changelogPageUrl(firstPageUrl, { cursor });
        const page = await fetchChangelogPage(url, context.options().fetchImpl, signal);
        const { entries } = store.get();
        const loaded = new Set(entries.map((entry) => entry.id));
        const added = page.releases.filter((entry) => !loaded.has(entry.id));
        store.set({
          status: "ready",
          loadingMore: false,
          entries: [...entries, ...added],
          // A host that ignores the cursor repeats its first page, which would never end
          nextCursor: added.length > 0 ? page.nextCursor || null : null,
          error: null,
        });
      });

    const loadMore = async (step = 10, event?: Event) => {
      const { status, limit, entries, query, nextCursor, loadingMore } = store.get();
      if (loadingMore) return;
      const next = Math.max(1, limit + Math.max(1, Math.trunc(step)));
      const changed = change("limit", next, {
        reason: event ? "trigger-press" : "imperative",
        event,
      });
      if (!changed || nextCursor === null || status === "loading") return;
      if (filterChangelogEntries(entries, { query }).length >= next) return;
      await fetchNextPage(nextCursor);
    };

    const setQuery = (query: string, event?: Event) => {
      change("query", query, { reason: event ? "input-change" : "imperative", event });
    };

    const setChannel = (channel: string | null, event?: Event) => {
      change("channel", channel || null, { reason: event ? "input-change" : "imperative", event });
    };

    store.subscribe(() => {
      const state = store.get();
      const switched = state.channel !== currentChannel;
      currentChannel = state.channel;
      store.set(deriveChangelogState(state));
      if (switched && state.status !== "idle") {
        store.set({ entries: [], nextCursor: null, loadedChannel: null });
        void refresh();
      }
    });

    return { refresh, loadMore, setQuery, setChannel };
  },
  slots: (slot) => ({
    root: slot({
      attrs: (state) => ({
        "data-status": state.status,
        "data-mode": state.mode,
        "data-search-incomplete": state.searchIncomplete ? "" : undefined,
      }),
      bind: (_el, part) => startAutoFetch(part),
    }),
    /** An `<input>`. Give it a label. */
    search: slot({
      attrs: () => ({ type: "search", autocomplete: "off" }),
      on: {
        input: (event, { api }) => {
          const value = fieldValue(event.target);
          if (value !== null) api.setQuery(value, event);
        },
      },
      bind: (el, part) => followValue(el, part.store, () => part.store.get().query),
    }),
    /** A `<select>` with an option for each of `channels`. Give it a label. */
    channelSelect: slot({
      on: {
        change: (event, { api }) => {
          const value = fieldValue(event.target);
          if (value !== null) api.setChannel(value, event);
        },
      },
      bind: (el, part) =>
        followValue(el, part.store, () => {
          const { channel, loadedChannel } = part.store.get();
          return channel ?? loadedChannel ?? "";
        }),
    }),
    /** An `<a>` to the Atom feed of the current channel. */
    rssLink: slot({
      present: (state) => state.atomUrl !== null,
      attrs: (state) => ({
        href: state.atomUrl ?? undefined,
        type: "application/atom+xml",
      }),
    }),
    list: slot({
      attrs: (state) => ({
        "aria-busy": state.status === "loading" || state.loadingMore ? "true" : undefined,
      }),
    }),
    entry: slot<{ version: string }>({
      props: { version: "string" },
      attrs: (state, { props }) => ({
        "data-version": props.version,
        "data-critical": state.entries.some((e) => e.version === props.version && e.critical)
          ? ""
          : undefined,
      }),
    }),
    /** Holds `changelogNotes(entry, mode)` as text. To show Markdown, sanitize what you render. */
    notes: slot({
      attrs: (state) => ({ "data-mode": state.mode }),
    }),
    /** Announces errors, and that a search covered loaded releases only. */
    status: slot({
      role: (state) => (state.status === "error" ? "alert" : "status"),
      roles: ["alert", "status"],
      attrs: (state) => ({
        "aria-live": state.status === "error" ? "assertive" : "polite",
        "data-status": state.status,
        "data-search-incomplete": state.searchIncomplete ? "" : undefined,
      }),
    }),
    loadMore: slot({
      role: "button",
      focus: "native",
      present: (state) => state.hasMore,
      attrs: (state) => ({
        "aria-busy": state.loadingMore ? "true" : undefined,
        "aria-disabled": state.loadingMore ? "true" : undefined,
      }),
      press: ({ api }, event) => void api.loadMore(10, event),
    }),
  }),
  agent: {
    actions: ["refresh", "loadMore", "setQuery", "setChannel"],
  },
});

export function createDownloadController(): DownloadWidgetApi {
  return createController<DownloadWidgetApi>();
}

export function createChangelogController(): ChangelogWidgetApi {
  return createController<ChangelogWidgetApi>();
}
