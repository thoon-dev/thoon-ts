import { describe, expect, test } from "bun:test";
import { partAttrs, partPresent } from "@ui-sdk/core/testing";
import {
  atomFeedUrl,
  changelogNotes,
  changelogPageUrl,
  type ChangelogView,
  filterChangelogEntries,
  markdownUrl,
  renderChangelogHtml,
} from "./changelog";
import { type ChangelogWidgetOptions, changelogWidgetPrimitive } from "./primitives";
import type { ChangelogEntry, ChangelogPage } from "./types";

globalThis.__UI_SDK_STRICT__ = true;

const FEED = "https://api.thoon.dev/u/acme/app/changelog.json";

function makeEntry(version: string, overrides: Partial<ChangelogEntry> = {}): ChangelogEntry {
  return {
    id: `rel_${version}`,
    version,
    channel: "stable",
    notes: `Notes for ${version}`,
    publishedAt: "2026-12-20T00:00:00.000Z",
    critical: false,
    url: null,
    ...overrides,
  };
}

function makePage(versions: string[], nextCursor: string | null = null, channel = "stable"): ChangelogPage {
  return {
    channel,
    releases: versions.map((version) => makeEntry(version, { channel })),
    nextCursor,
  };
}

/** A widget whose feed answers from `respond`, with every requested address. */
function makeWidget(
  respond: (url: URL, signal: AbortSignal) => ChangelogPage | Response | Promise<Response>,
  options: Partial<ChangelogWidgetOptions> = {},
) {
  const urls: string[] = [];
  const widget = changelogWidgetPrimitive({
    id: crypto.randomUUID(),
    feedUrl: FEED,
    fetchImpl: async (input, init) => {
      urls.push(String(input));
      if (!init?.signal) throw new Error("Every request needs a signal");
      const answer = await respond(new URL(String(input)), init.signal);
      return answer instanceof Response ? answer : Response.json(answer);
    },
    ...options,
  });
  const versions = () => widget.get().visibleEntries.map((entry) => entry.version);
  return { widget, urls, versions };
}

const settle = () => new Promise((resolve) => setTimeout(resolve));

describe("changelog addresses", () => {
  test("adds the page parameters and keeps the ones already there", () => {
    expect(changelogPageUrl(FEED)).toBe(FEED);
    expect(changelogPageUrl(`${FEED}?a=1#top`, { limit: 50, cursor: "abc", since: "1.4.0" })).toBe(
      `${FEED}?a=1&limit=50&since=1.4.0&cursor=abc`,
    );
    expect(changelogPageUrl(FEED, { limit: 500 })).toBe(`${FEED}?limit=100`);
    expect(changelogPageUrl(FEED, { limit: 0 })).toBe(`${FEED}?limit=1`);
  });

  test.each([
    [FEED, "https://api.thoon.dev/u/acme/app/ch/beta/changelog.json"],
    [`${FEED}?channel=old`, "https://api.thoon.dev/u/acme/app/ch/beta/changelog.json"],
    ["https://api.thoon.dev/u/acme/app/ch/old/changelog.json", "https://api.thoon.dev/u/acme/app/ch/beta/changelog.json"],
    ["https://updates.acme.com/changelog.json", "https://updates.acme.com/ch/beta/changelog.json"],
    ["https://updates.acme.com/ch/old/changelog.json", "https://updates.acme.com/ch/beta/changelog.json"],
    ["/u/ch/app/changelog.json", "/u/ch/app/ch/beta/changelog.json"],
    ["/u/acme/u/ch/old/changelog.json", "/u/acme/u/ch/beta/changelog.json"],
    ["changelog.json", "ch/beta/changelog.json"],
    ["/api/releases?x=1", "/api/releases?x=1&channel=beta"],
  ])("puts the channel in %s", (feedUrl, expected) => {
    expect(changelogPageUrl(feedUrl, { channel: "beta" })).toBe(expected);
  });

  test("escapes the channel", () => {
    expect(changelogPageUrl(FEED, { channel: "a/b?c" })).toContain("/ch/a%2Fb%3Fc/changelog.json");
  });

  test("builds the Atom and Markdown addresses", () => {
    expect(atomFeedUrl(FEED)).toBe("https://api.thoon.dev/u/acme/app/changelog.xml");
    expect(markdownUrl(FEED)).toBe("https://api.thoon.dev/u/acme/app/changelog.md");
    expect(atomFeedUrl(FEED, "beta")).toBe("https://api.thoon.dev/u/acme/app/ch/beta/changelog.xml");
    expect(atomFeedUrl(`${FEED}?cursor=abc&limit=5`)).toBe(
      "https://api.thoon.dev/u/acme/app/changelog.xml?limit=5",
    );
    expect(atomFeedUrl("/api/releases")).toBeNull();
    expect(markdownUrl("javascript:alert(1)/changelog.json")).toBeNull();
  });
});

describe("changelog filters", () => {
  const entries = [
    makeEntry("2.0.0", { notes: "## Faster Sync\n\n- Dark mode" }),
    makeEntry("1.9.0", { notes: null, publishedAt: "2025-01-05T00:00:00.000Z" }),
    makeEntry("2.1.0-beta.1", { channel: "beta", publishedAt: null }),
  ];
  const find = (filter: Parameters<typeof filterChangelogEntries>[1]) =>
    filterChangelogEntries(entries, filter).map((entry) => entry.version);

  test("searches the version, notes and date", () => {
    expect(find({ query: "  " })).toHaveLength(3);
    expect(find({ query: "dark SYNC" })).toEqual(["2.0.0"]);
    expect(find({ query: "dark missing" })).toEqual([]);
    expect(find({ query: "v1.9" })).toEqual(["1.9.0"]);
    expect(find({ query: "2025-01" })).toEqual(["1.9.0"]);
    expect(find({ query: "2026" })).toEqual(["2.0.0"]);
    expect(find({ query: ".*" })).toEqual([]);
  });

  test("filters by channel", () => {
    expect(find({ channel: "beta" })).toEqual(["2.1.0-beta.1"]);
    expect(find({ channel: "stable", query: "sync" })).toEqual(["2.0.0"]);
  });

  test("shortens notes to their first line in compact mode", () => {
    const notes = "\n## Faster Sync\r\n\n- Dark mode\n";
    expect(changelogNotes({ notes }, "compact")).toBe("Faster Sync");
    expect(changelogNotes({ notes }, "full")).toBe("## Faster Sync\r\n\n- Dark mode");
    expect(changelogNotes({ notes: null }, "compact")).toBe("");
  });
});

describe("changelogWidgetPrimitive pages", () => {
  test("shows loaded releases first, then fetches the next page and drops repeats", async () => {
    const { widget, urls, versions } = makeWidget(
      (url) =>
        url.searchParams.has("cursor")
          ? makePage(["1.2.0", "1.1.0", "1.0.0"], null)
          : makePage(["1.4.0", "1.3.0", "1.2.0"], "next+1"),
      { defaultLimit: 2, pageSize: 3, since: "0.9.0" },
    );
    await widget.api.refresh();
    expect(versions()).toEqual(["1.4.0", "1.3.0"]);

    await widget.api.loadMore(1);
    expect(versions()).toEqual(["1.4.0", "1.3.0", "1.2.0"]);
    expect(widget.get().hasMore).toBe(true);
    expect(urls).toEqual([`${FEED}?limit=3&since=0.9.0`]);

    await widget.api.loadMore(10);
    expect(urls[1]).toBe(`${FEED}?limit=3&since=0.9.0&cursor=next%2B1`);
    expect(versions()).toEqual(["1.4.0", "1.3.0", "1.2.0", "1.1.0", "1.0.0"]);
    expect(widget.get()).toMatchObject({ hasMore: false, nextCursor: null, loadingMore: false });
    expect(partPresent(widget.part("loadMore"))).toBe(false);
    widget.destroy();
  });

  test("sends the feed address unchanged by default", async () => {
    const { widget, urls } = makeWidget(() => makePage(["1.0.0"]));
    await widget.api.refresh();
    expect(urls).toEqual([FEED]);
    expect(widget.get().hasMore).toBe(false);
    widget.destroy();
  });

  test("leaves out releases and cursors that the feed describes wrongly", async () => {
    const { widget, versions } = makeWidget(() =>
      Response.json({ releases: [null, "x", { id: "rel_1" }, { version: "1.0.0", notes: 5 }], nextCursor: 7 }),
    );
    await widget.api.refresh();
    expect(versions()).toEqual(["1.0.0"]);
    expect(widget.get()).toMatchObject({ status: "ready", hasMore: false, nextCursor: null, entries: [{ notes: null }] });
    widget.destroy();
  });

  test("stops when a host ignores the cursor", async () => {
    const { widget, versions } = makeWidget(() => makePage(["1.0.0"], "again"));
    await widget.api.refresh();
    await widget.api.loadMore();
    expect(versions()).toEqual(["1.0.0"]);
    expect(widget.get().hasMore).toBe(false);
    widget.destroy();
  });

  test("fetches a page once, however often the button is pressed", async () => {
    const answer = Promise.withResolvers<Response>();
    const { widget, urls } = makeWidget((url) =>
      url.searchParams.has("cursor") ? answer.promise : makePage(["2.0.0"], "c"),
    );
    await widget.api.refresh();
    const first = widget.api.loadMore();
    await widget.api.loadMore();
    expect(widget.get()).toMatchObject({ status: "ready", loadingMore: true, limit: 20 });
    expect(partAttrs(widget.part("loadMore"))["aria-disabled"]).toBe("true");
    answer.resolve(Response.json(makePage(["1.0.0"])));
    await first;
    expect(urls).toHaveLength(2);
    widget.destroy();
  });

  test("keeps the releases when a page fails, and can try again", async () => {
    let fail = true;
    const { widget, versions } = makeWidget((url) => {
      if (!url.searchParams.has("cursor")) return makePage(["2.0.0"], "c");
      return fail ? new Response(null, { status: 503 }) : makePage(["1.0.0"]);
    });
    await widget.api.refresh();
    await widget.api.loadMore();
    expect(widget.get()).toMatchObject({ status: "error", loadingMore: false, hasMore: true });
    expect(widget.get().error).toContain("503");
    expect(versions()).toEqual(["2.0.0"]);

    fail = false;
    await widget.api.loadMore();
    expect(widget.get()).toMatchObject({ status: "ready", error: null });
    expect(versions()).toEqual(["2.0.0", "1.0.0"]);
    widget.destroy();
  });

  test("fetches when a controlled limit asks for more than is loaded", async () => {
    const asked: number[] = [];
    const { widget, urls } = makeWidget(
      (url) => (url.searchParams.has("cursor") ? makePage(["1.0.0"]) : makePage(["2.0.0"], "c")),
      {
        limit: 1,
        onLimitChange: (limit, details) => {
          asked.push(limit);
          if (asked.length === 1) details.cancel();
        },
      },
    );
    await widget.api.refresh();
    await widget.api.loadMore(1);
    expect(urls).toHaveLength(1);
    await widget.api.loadMore(1);
    expect(asked).toEqual([2, 2]);
    expect(urls).toHaveLength(2);
    expect(widget.get()).toMatchObject({ limit: 1, hasMore: true });
    widget.destroy();
  });
});

describe("changelogWidgetPrimitive search and channels", () => {
  test("searches loaded releases and says when older ones were left out", async () => {
    const { widget, versions } = makeWidget((url) =>
      url.searchParams.has("cursor")
        ? makePage(["1.2.0", "1.1.0"])
        : makePage(["2.0.0", "1.3.0"], "c"),
    );
    await widget.api.refresh();
    expect(widget.get().searchIncomplete).toBe(false);
    widget.api.setQuery("1.");
    expect(versions()).toEqual(["1.3.0"]);
    expect(widget.get()).toMatchObject({ searchIncomplete: true, hasMore: true });
    expect(partAttrs(widget.part("status"))["data-search-incomplete"]).toBe("");

    await widget.api.loadMore();
    expect(versions()).toEqual(["1.3.0", "1.2.0", "1.1.0"]);
    expect(widget.get().searchIncomplete).toBe(false);
    widget.destroy();
  });

  test("a channel change stops the request, clears the releases and starts at the first page", async () => {
    const slow = Promise.withResolvers<Response>();
    const signals: AbortSignal[] = [];
    const { widget, urls, versions } = makeWidget((url, signal) => {
      signals.push(signal);
      if (url.pathname.includes("/ch/beta/")) return makePage(["3.0.0-beta.1"], "b", "beta");
      return url.searchParams.has("cursor") ? slow.promise : makePage(["2.0.0"], "s");
    });
    await widget.api.refresh();
    const more = widget.api.loadMore();
    widget.api.setChannel("beta");
    expect(signals[1]?.aborted).toBe(true);
    expect(widget.get()).toMatchObject({
      status: "loading",
      entries: [],
      nextCursor: null,
      loadingMore: false,
      atomUrl: "https://api.thoon.dev/u/acme/app/ch/beta/changelog.xml",
    });
    await settle();
    slow.resolve(Response.json(makePage(["1.0.0"])));
    await more;
    expect(versions()).toEqual(["3.0.0-beta.1"]);
    expect(widget.get()).toMatchObject({ nextCursor: "b", loadedChannel: "beta" });

    await widget.api.loadMore();
    expect(urls.at(-1)).toBe("https://api.thoon.dev/u/acme/app/ch/beta/changelog.json?cursor=b");
    widget.destroy();
  });

  test("updates the addresses when the channel changes during the first load", async () => {
    const { widget } = makeWidget(() => new Promise(() => {}));
    void widget.api.refresh();
    widget.api.setChannel("beta");
    expect(widget.get().atomUrl).toContain("/ch/beta/");
    widget.destroy();
  });

  test("a controlled channel loads when the option changes, not when it is asked for", async () => {
    const asked: (string | null)[] = [];
    const { widget, urls } = makeWidget(() => makePage(["1.0.0"]), {
      channel: "stable",
      onChannelChange: (channel) => asked.push(channel),
    });
    await widget.api.refresh();
    widget.api.setChannel("beta");
    expect(asked).toEqual(["beta"]);
    expect(urls).toHaveLength(1);
    widget.setOptions({
      id: widget.id,
      feedUrl: FEED,
      channel: "beta",
      fetchImpl: async (input) => {
        urls.push(String(input));
        return Response.json(makePage(["1.0.0"]));
      },
    });
    await settle();
    expect(urls.slice(1)).toEqual(["https://api.thoon.dev/u/acme/app/ch/beta/changelog.json"]);
    widget.destroy();
  });

  test("a channel change loads nothing before the first load", async () => {
    const { widget, urls } = makeWidget(() => makePage([]), { autoFetch: false });
    widget.api.setChannel("beta");
    await settle();
    expect(urls).toEqual([]);
    expect(widget.get()).toMatchObject({ status: "idle", channel: "beta" });
    widget.destroy();
  });

  test("links the feed, or leaves the link out when its address is unknown", () => {
    const { widget } = makeWidget(() => makePage([]), { mode: "compact", channels: ["stable"] });
    expect(partAttrs(widget.part("rssLink"))).toMatchObject({
      href: "https://api.thoon.dev/u/acme/app/changelog.xml",
      type: "application/atom+xml",
    });
    expect(partAttrs(widget.part("notes"))["data-mode"]).toBe("compact");
    expect(widget.get().channels).toEqual(["stable"]);
    widget.destroy();

    const other = makeWidget(() => makePage([]), { feedUrl: "/api/releases" }).widget;
    expect(partPresent(other.part("rssLink"))).toBe(false);
    other.destroy();
  });

  test("the search field and channel select follow the state and change it", () => {
    const { widget } = makeWidget(() => makePage([]), { defaultQuery: "sync" });
    const wire = (slot: "search" | "channelSelect", type: "input" | "change") => {
      const el = Object.assign(new EventTarget(), { value: "" });
      const part = widget.part(slot);
      const definition = changelogWidgetPrimitive.slots[slot];
      const unbind = Reflect.apply(definition.bind ?? (() => {}), undefined, [el, part]);
      el.addEventListener(type, (event) => {
        Reflect.apply(definition.on?.[type] ?? (() => {}), undefined, [event, part]);
      });
      const enter = (value: string) => {
        el.value = value;
        el.dispatchEvent(new Event(type));
      };
      return { el, unbind, enter };
    };
    const search = wire("search", "input");
    expect(search.el.value).toBe("sync");
    search.enter("dark");
    expect(widget.get().query).toBe("dark");
    widget.api.setQuery("");
    expect(search.el.value).toBe("");

    const select = wire("channelSelect", "change");
    select.enter("beta");
    expect(widget.get().channel).toBe("beta");
    select.enter("");
    expect(widget.get().channel).toBeNull();

    search.unbind?.();
    widget.api.setQuery("later");
    expect(search.el.value).toBe("");
    widget.destroy();
  });
});

describe("renderChangelogHtml", () => {
  const view = (overrides: Partial<ChangelogView> = {}): ChangelogView => ({
    status: "ready",
    visibleEntries: [],
    limit: 10,
    mode: "full",
    query: "",
    searchIncomplete: false,
    error: null,
    ...overrides,
  });
  const attack = `"><img src=x onerror='alert(1)'></script>&`;
  const escaped = "&quot;&gt;&lt;img src=x onerror=&#39;alert(1)&#39;&gt;&lt;/script&gt;&amp;";

  test.each(["full", "compact"] as const)("escapes everything from the feed in %s mode", (mode) => {
    const entry = makeEntry(attack, { notes: attack, publishedAt: `"><img src=x>` });
    const html = renderChangelogHtml(view({ mode, visibleEntries: [entry], status: "error", error: attack }));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("</script");
    expect(html.split(escaped)).toHaveLength(4);
  });

  test("links a release only to a web address", () => {
    const link = (url: string) =>
      renderChangelogHtml(view({ visibleEntries: [makeEntry("1.0.0", { url })] }));
    expect(link("https://acme.com/r?a=1&b=2")).toContain('<a href="https://acme.com/r?a=1&amp;b=2">1.0.0</a>');
    for (const url of ["javascript:alert(1)", " java\tscript:alert(1)", "data:text/html,x", "https://["]) {
      expect(link(url)).not.toContain("<a ");
    }
  });

  test("uses the app's renderer for full notes only", () => {
    const visibleEntries = [makeEntry("1.0.0", { notes: "**Bold**" })];
    const renderNotes = (notes: string) => `<b>${notes.replaceAll("*", "")}</b>`;
    expect(renderChangelogHtml(view({ visibleEntries }), { renderNotes })).toContain("<b>Bold</b>");
    expect(renderChangelogHtml(view({ visibleEntries, mode: "compact" }), { renderNotes })).toContain(
      ">**Bold**<",
    );
  });

  test("holds a row for each release that is loading", () => {
    const rows = (html: string) => html.split("data-placeholder").length - 1;
    expect(rows(renderChangelogHtml(view({ status: "loading", limit: 4 })))).toBe(4);
    expect(rows(renderChangelogHtml(view({ status: "loading", limit: 1000 })))).toBe(10);
    expect(
      rows(renderChangelogHtml(view({ status: "loading", visibleEntries: [makeEntry("1.0.0")] }))),
    ).toBe(0);
  });

  test("explains an empty list and a partial search", () => {
    expect(renderChangelogHtml(view())).toContain("No releases.");
    const html = renderChangelogHtml(view({ query: "x", searchIncomplete: true }));
    expect(html).toContain("No matching releases.");
    expect(html).toContain("Only loaded releases were searched.");
  });

  test("renders the widget's own state", async () => {
    const { widget } = makeWidget(() => makePage(["1.0.0"]));
    expect(renderChangelogHtml(widget.get())).toContain("data-placeholder");
    await widget.api.refresh();
    expect(renderChangelogHtml(widget.get())).toContain("Notes for 1.0.0");
    widget.destroy();
  });
});
