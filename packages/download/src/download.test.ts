import { describe, expect, test } from "bun:test";
import { readInstallAttribution } from "@thoon-sdk/core";
import { decodeFilenameAttribution, readAttributionFromFilename } from "@thoon-sdk/core/attribution";
import { partAttrs } from "@ui-sdk/core/testing";
import {
  detectClientPlatform,
  formatAssetLabel,
  isInstallerAsset,
  type NavigatorLike,
  pickBestAsset,
} from "./detect";
import { downloadWithAttribution } from "./download";
import {
  changelogWidgetPrimitive,
  createChangelogController,
  createDownloadController,
  downloadWidgetPrimitive,
} from "./primitives";
import {
  readAttributionFromMarkerBuffer,
  readAttributionFromZipTail,
} from "./reader";
import {
  createMarkerReplaceTransformStream,
  createZipCommentTransformStream,
  encodeFilenameAttribution,
  sanitizeAttributionPayload,
} from "./stream-metadata";
import type {
  ChangelogPage,
  DownloadArch,
  ThoonAsset,
  DownloadPlatform,
  ThoonRelease,
} from "./types";

declare global {
  var __UI_SDK_STRICT__: boolean | undefined;
}
globalThis.__UI_SDK_STRICT__ = true;

function makeAsset(overrides: Partial<ThoonAsset>): ThoonAsset {
  return {
    id: overrides.id ?? "ast_1",
    platform: overrides.platform ?? "darwin",
    arch: overrides.arch ?? "arm64",
    kind: overrides.kind ?? "installer",
    variant: overrides.variant ?? null,
    component: overrides.component ?? null,
    fileName: overrides.fileName ?? "Thoon-2.0.0-arm64.dmg",
    sizeBytes: overrides.sizeBytes ?? 1024,
    sha512: null,
    sha256: null,
    sha1: null,
    edSignature: null,
    minisignSignature: null,
    url: overrides.url ?? "https://api.thoon.dev/r/ast_1",
  };
}

function makeMinimalZip(comment = ""): Uint8Array {
  const commentBytes = new TextEncoder().encode(comment);
  const body = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
  const eocd = new Uint8Array(22 + commentBytes.byteLength);
  eocd[0] = 0x50;
  eocd[1] = 0x4b;
  eocd[2] = 0x05;
  eocd[3] = 0x06;
  const view = new DataView(eocd.buffer);
  view.setUint16(20, commentBytes.byteLength, true);
  eocd.set(commentBytes, 22);
  const out = new Uint8Array(body.byteLength + eocd.byteLength);
  out.set(body, 0);
  out.set(eocd, body.byteLength);
  return out;
}

async function pipeChunks(
  chunks: Uint8Array[],
  transform: TransformStream<Uint8Array, Uint8Array>,
): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
  const reader = source.pipeThrough(transform).getReader();
  const out: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of out) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

describe("detectClientPlatform", () => {
  test("detects Apple Silicon macOS via userAgentData", async () => {
    const detected = await detectClientPlatform({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      platform: "MacIntel",
      userAgentData: {
        platform: "macOS",
        getHighEntropyValues: async () => ({
          platform: "macOS",
          architecture: "arm",
          bitness: "64",
        }),
      },
    });
    expect(detected).toEqual({
      platform: "darwin",
      arch: "arm64",
      source: "ua-data",
    });
  });

  test("detects Windows x64 via userAgentData", async () => {
    const detected = await detectClientPlatform({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      userAgentData: {
        platform: "Windows",
        getHighEntropyValues: async () => ({
          platform: "Windows",
          architecture: "x86",
          bitness: "64",
        }),
      },
    });
    expect(detected).toEqual({
      platform: "windows",
      arch: "x64",
      source: "ua-data",
    });
  });

  test("detects Windows arm64 via UA fallback", async () => {
    const detected = await detectClientPlatform({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; ARM64; rv:120.0)",
      platform: "Win32",
    });
    expect(detected).toEqual({
      platform: "windows",
      arch: "arm64",
      source: "ua",
    });
  });

  test("detects Linux Ubuntu deb hint and Fedora rpm hint", async () => {
    const ubuntu = await detectClientPlatform({
      userAgent: "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:120.0)",
      platform: "Linux x86_64",
    });
    expect(ubuntu.platform).toBe("linux");
    expect(ubuntu.arch).toBe("x64");
    expect(ubuntu.linuxPackageHint).toBe("deb");

    const fedora = await detectClientPlatform({
      userAgent: "Mozilla/5.0 (X11; Fedora; Linux aarch64)",
      platform: "Linux aarch64",
    });
    expect(fedora.platform).toBe("linux");
    expect(fedora.arch).toBe("arm64");
    expect(fedora.linuxPackageHint).toBe("rpm");
  });

  test("falls back gracefully when userAgentData rejects and leaves macOS arch unknown", async () => {
    const detected = await detectClientPlatform({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)",
      platform: "MacIntel",
      userAgentData: {
        getHighEntropyValues: async () => {
          throw new Error("denied");
        },
      },
    });
    expect(detected.platform).toBe("darwin");
    expect(detected.arch).toBe("unknown");
    expect(detected.source).toBe("ua");
  });

  test("does not trust Intel Mac OS X UA string for Safari/Firefox Apple Silicon", async () => {
    const safari = await detectClientPlatform({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      platform: "MacIntel",
    });
    expect(safari).toEqual({
      platform: "darwin",
      arch: "unknown",
      source: "ua",
    });

    const macAssets = [
      makeAsset({ id: "mac_x64", platform: "darwin", arch: "x64", fileName: "App-x64.dmg" }),
      makeAsset({ id: "mac_arm64", platform: "darwin", arch: "arm64", fileName: "App-arm64.dmg" }),
    ];
    expect(pickBestAsset(macAssets, safari)?.id).toBe("mac_arm64");

    const withUniversal = [
      ...macAssets,
      makeAsset({ id: "mac_uni", platform: "darwin", arch: "universal", fileName: "App-universal.dmg" }),
    ];
    expect(pickBestAsset(withUniversal, safari)?.id).toBe("mac_uni");
  });
});

describe("pickBestAsset", () => {
  const assets: ThoonAsset[] = [
    makeAsset({ id: "delta_1", kind: "delta", fileName: "App.patch" }),
    makeAsset({ id: "blk_1", kind: "blockmap", fileName: "App.exe.blockmap", platform: "windows", arch: "x64" }),
    makeAsset({ id: "mac_zip", platform: "darwin", arch: "arm64", fileName: "App-arm64.zip" }),
    makeAsset({ id: "mac_dmg", platform: "darwin", arch: "arm64", fileName: "App-arm64.dmg" }),
    makeAsset({ id: "mac_uni", platform: "darwin", arch: "universal", fileName: "App-universal.dmg" }),
    makeAsset({ id: "win_msi", platform: "windows", arch: "x64", fileName: "App-x64.msi" }),
    makeAsset({ id: "win_exe", platform: "windows", arch: "x64", fileName: "App-x64.exe" }),
    makeAsset({ id: "lin_app", platform: "linux", arch: "x64", fileName: "App-x64.AppImage" }),
    makeAsset({ id: "lin_deb", platform: "linux", arch: "x64", fileName: "App-x64.deb" }),
    makeAsset({ id: "lin_rpm", platform: "linux", arch: "x64", fileName: "App-x64.rpm" }),
  ];

  test("prefers exact arch and native installer extension", () => {
    expect(pickBestAsset(assets, { platform: "darwin", arch: "arm64", source: "ua-data" })?.id).toBe("mac_dmg");
    expect(pickBestAsset(assets, { platform: "windows", arch: "x64", source: "ua-data" })?.id).toBe("win_exe");
    expect(pickBestAsset(assets, { platform: "linux", arch: "x64", linuxPackageHint: "deb", source: "ua" })?.id).toBe("lin_deb");
    expect(pickBestAsset(assets, { platform: "linux", arch: "x64", linuxPackageHint: "rpm", source: "ua" })?.id).toBe("lin_rpm");
    expect(pickBestAsset(assets, { platform: "linux", arch: "x64", linuxPackageHint: "appimage", source: "ua" })?.id).toBe("lin_app");
  });

  test("falls back to universal binary when exact arch missing", () => {
    expect(pickBestAsset(assets, { platform: "darwin", arch: "x64", source: "ua" })?.id).toBe("mac_uni");
  });

  test("offers nothing that cannot run on the device", () => {
    const pick = (asset: Partial<ThoonAsset>, platform: DownloadPlatform, arch: DownloadArch) =>
      pickBestAsset([makeAsset(asset)], { platform, arch, source: "ua" })?.fileName ?? null;
    const armDmg = { platform: "darwin", arch: "aarch64", fileName: "App-arm64.dmg" };
    expect(pick(armDmg, "linux", "x64")).toBeNull();
    expect(pick(armDmg, "darwin", "x64")).toBeNull();
    expect(pick(armDmg, "darwin", "unknown")).toBe("App-arm64.dmg");
    expect(pick(armDmg, "ios", "unknown")).toBeNull();
    expect(pick({ platform: "linux", arch: "x86_64", fileName: "App.AppImage" }, "android", "unknown")).toBeNull();
    expect(pick({ platform: "linux", arch: "armv7", fileName: "App.deb" }, "linux", "arm64")).toBeNull();
    // Emulation
    expect(pick({ platform: "darwin", arch: "x86_64", fileName: "Intel.dmg" }, "darwin", "arm64")).toBe("Intel.dmg");
    expect(pick({ platform: "windows", arch: "x86_64", fileName: "x64.exe" }, "windows", "arm64")).toBe("x64.exe");
    expect(pick({ platform: "linux", arch: "x86_64", fileName: "x64.deb" }, "linux", "arm64")).toBeNull();
    // Builds for any platform
    expect(pick({ platform: "any", arch: "universal", fileName: "App.zip" }, "linux", "x64")).toBe("App.zip");
  });

  test("detects phones and tablets before their desktop look-alikes", async () => {
    const detect = async (nav: NavigatorLike) => (await detectClientPlatform(nav)).platform;
    const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15";
    expect(await detect({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", platform: "iPhone" })).toBe("ios");
    expect(await detect({ userAgent: mac, platform: "MacIntel", maxTouchPoints: 5 })).toBe("ios");
    expect(await detect({ userAgent: mac, platform: "MacIntel", maxTouchPoints: 0 })).toBe("darwin");
    expect(await detect({ userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)", platform: "Linux armv81" })).toBe("android");
  });

  test("formats human-readable asset label", () => {
    expect(formatAssetLabel(assets[3]!)).toBe("macOS (Apple Silicon) — App-arm64.dmg");
  });

  test("does not match 32-bit x86/i686/ia32 builds as x64", () => {
    const winAssets = [
      makeAsset({ id: "win_x86", platform: "windows", arch: "x86", fileName: "App-x86.exe" }),
      makeAsset({ id: "win_i686", platform: "windows", arch: "i686", fileName: "App-i686.exe" }),
      makeAsset({ id: "win_ia32", platform: "windows", arch: "ia32", fileName: "App-ia32.exe" }),
      makeAsset({ id: "win_x64", platform: "windows", arch: "x64", fileName: "App-x64.exe" }),
    ];
    expect(
      pickBestAsset(winAssets, { platform: "windows", arch: "x64", source: "ua-data" })?.id,
    ).toBe("win_x64");
    expect(
      pickBestAsset(winAssets.slice(0, 3), { platform: "windows", arch: "x64", source: "ua-data" })?.id,
    ).toBe("win_x86");
    // Ensure a 32-bit build listed before an x86_64 build loses to exact +500 match.
    const ordered = [
      makeAsset({ id: "lin_i686", platform: "linux", arch: "i686", fileName: "App-i686.AppImage" }),
      makeAsset({ id: "lin_x86", platform: "linux", arch: "x86", fileName: "App-x86.AppImage" }),
      makeAsset({ id: "lin_ia32", platform: "linux", arch: "ia32", fileName: "App-ia32.AppImage" }),
      makeAsset({ id: "lin_x86_64", platform: "linux", arch: "x86_64", fileName: "App-x86_64.AppImage" }),
    ];
    expect(
      pickBestAsset(ordered, { platform: "linux", arch: "x64", source: "ua" })?.id,
    ).toBe("lin_x86_64");
  });

  test("continues matching arm64 with aarch64 and x64 with x86_64", () => {
    const linuxAssets = [
      makeAsset({ id: "lin_aarch64", platform: "linux", arch: "aarch64", fileName: "App-aarch64.AppImage" }),
      makeAsset({ id: "lin_x86_64", platform: "linux", arch: "x86_64", fileName: "App-x86_64.AppImage" }),
    ];
    expect(
      pickBestAsset(linuxAssets, { platform: "linux", arch: "arm64", source: "ua" })?.id,
    ).toBe("lin_aarch64");
    expect(
      pickBestAsset(linuxAssets, { platform: "linux", arch: "x64", source: "ua" })?.id,
    ).toBe("lin_x86_64");
  });

  test("isInstallerAsset excludes .nupkg and non-primary components", () => {
    expect(isInstallerAsset(makeAsset({ fileName: "App-2.0.0-full.nupkg" }))).toBe(false);
    expect(isInstallerAsset(makeAsset({ component: "helper", fileName: "Helper.dmg" }))).toBe(false);
    expect(isInstallerAsset(makeAsset({ component: "main", fileName: "App.dmg" }))).toBe(true);
    expect(isInstallerAsset(makeAsset({ component: "Main", fileName: "App.dmg" }))).toBe(true);
    expect(isInstallerAsset(makeAsset({ component: null, fileName: "App.dmg" }))).toBe(true);
  });
});

describe("attribution encoding & streaming transforms", () => {
  test("filename encode/decode round-trips with compound extensions and terminator", () => {
    const tagged = encodeFilenameAttribution("MyApp-2.4.1.app.tar.gz", {
      campaign: "launch-hn",
      utm_source: "hackernews",
    });
    expect(tagged.endsWith("__.app.tar.gz")).toBe(true);
    expect(tagged.includes("__thn_")).toBe(true);
    expect(decodeFilenameAttribution(tagged)).toEqual({
      campaign: "launch-hn",
      utm_source: "hackernews",
    });
    expect(readAttributionFromFilename(`C:\\Users\\maya\\Downloads\\${tagged}`)).toEqual({
      campaign: "launch-hn",
      utm_source: "hackernews",
    });
  });

  test("@thoon-sdk/core reads the tag that the widget writes", () => {
    const tags = { utm_campaign: "Spring Sale", utm_source: "news" };
    const filename = encodeFilenameAttribution("App-Setup.exe", tags);
    // The same name as in the tests of @thoon-sdk/core, which cannot import the widget
    expect(filename).toBe(
      "App-Setup__thn_eyJ1dG1fY2FtcGFpZ24iOiJTcHJpbmcgU2FsZSIsInV0bV9zb3VyY2UiOiJuZXdzIn0__.exe",
    );
    expect(readInstallAttribution({ filename })).toEqual({ campaign: "springsale", tags, source: "filename" });
  });

  test("filename decode handles browser duplicate suffixes and legacy unterminated format", () => {
    const tagged = encodeFilenameAttribution("MyApp-2.4.1.dmg", { campaign: "hn" });
    const dupTerminated = tagged.replace(".dmg", " (1).dmg");
    expect(decodeFilenameAttribution(dupTerminated)).toEqual({ campaign: "hn" });

    const suffixTerminated = tagged.replace(".dmg", "-2.dmg");
    expect(decodeFilenameAttribution(suffixTerminated)).toEqual({ campaign: "hn" });

    const legacy = tagged.replace("__.dmg", ".dmg");
    expect(legacy.includes("__.dmg")).toBe(false);
    expect(decodeFilenameAttribution(legacy)).toEqual({ campaign: "hn" });

    const legacyDup = legacy.replace(".dmg", " (12).dmg");
    expect(decodeFilenameAttribution(legacyDup)).toEqual({ campaign: "hn" });
  });

  test("throws on oversized marker replacement and missing marker option", async () => {
    const marker = new TextEncoder().encode("__M__");
    const tooLarge = new TextEncoder().encode('{"campaign":"much-too-long"}');
    expect(() => createMarkerReplaceTransformStream(marker, tooLarge)).toThrow(/exceeds marker capacity/);

    await expect(
      downloadWithAttribution("https://api.thoon.dev/r/ast_1", {
        mode: "marker",
        attribution: { campaign: "hn" },
        fetchImpl: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      }),
    ).rejects.toThrow(/marker/i);
  });

  test("sanitizes oversized and empty attribution entries", () => {
    const clean = sanitizeAttributionPayload({
      campaign: "  beta  ",
      empty: "   ",
      huge: "x".repeat(400),
    });
    expect(clean).toEqual({ campaign: "beta" });
  });

  test("marker replacement handles split chunk boundaries including 1-byte chunks", async () => {
    const marker = new TextEncoder().encode("__THOON_META_00000000000000000000__");
    const replacement = new TextEncoder().encode(JSON.stringify({ campaign: "hn" }));
    const prefix = new TextEncoder().encode("HEADER:");
    const suffix = new TextEncoder().encode(":FOOTER");
    const full = new Uint8Array(prefix.byteLength + marker.byteLength + suffix.byteLength);
    full.set(prefix, 0);
    full.set(marker, prefix.byteLength);
    full.set(suffix, prefix.byteLength + marker.byteLength);

    const oneByteChunks = Array.from(full, (b) => new Uint8Array([b]));
    const transformed = await pipeChunks(
      oneByteChunks,
      createMarkerReplaceTransformStream(marker, replacement),
    );

    expect(transformed.byteLength).toBe(full.byteLength);
    const markerPrefix = new TextEncoder().encode('{"campaign":"hn"}');
    const outText = new TextDecoder().decode(transformed);
    expect(outText.startsWith("HEADER:")).toBe(true);
    expect(outText.endsWith(":FOOTER")).toBe(true);
    expect(outText.includes('{"campaign":"hn"}')).toBe(true);

    const readBack = readAttributionFromMarkerBuffer(
      transformed,
      new TextEncoder().encode("HEADER:"),
    );
    expect(readBack).toEqual({ campaign: "hn" });
    expect(markerPrefix.byteLength).toBeLessThan(marker.byteLength);
  });

  test("ZIP EOCD comment transform round-trips through reader", async () => {
    const zip = makeMinimalZip("old");
    const payload = JSON.stringify({ campaign: "docs-beta", ref: "tw" });
    const chunks = [zip.slice(0, 12), zip.slice(12)];
    const updated = await pipeChunks(chunks, createZipCommentTransformStream(payload));
    expect(readAttributionFromZipTail(updated)).toEqual({
      campaign: "docs-beta",
      ref: "tw",
    });
  });
});

describe("@ui-sdk/core primitives", () => {
  test("downloadWidgetPrimitive fetches feed, auto-selects asset, toggles picker and updates selection", async () => {
    const feed: ThoonRelease = {
      version: "2.4.1",
      channel: "stable",
      releaseId: "rel_1",
      notes: "Speed boosts",
      publishedAt: "2026-12-20T00:00:00.000Z",
      critical: false,
      minimumSelfUpdateVersion: null,
      requiresManualUpdateBelow: null,
      assets: [
        makeAsset({ id: "ast_mac", platform: "darwin", arch: "arm64", fileName: "App.dmg" }),
        makeAsset({ id: "ast_win", platform: "windows", arch: "x64", fileName: "App.exe" }),
        makeAsset({ id: "ast_linux", platform: "linux", arch: "x64", fileName: "App.AppImage" }),
      ],
    };

    const controller = createDownloadController();
    const instance = downloadWidgetPrimitive({
      id: "dl-1",
      feedUrl: "https://api.thoon.dev/u/acme/app/generic.json",
      controller,
      fetchImpl: async () => new Response(JSON.stringify(feed), { status: 200 }),
    });

    await instance.api.refresh();
    expect(instance.get().status).toBe("ready");
    expect(instance.get().selectedAssetId).not.toBeNull();

    instance.api.togglePicker();
    expect(instance.get().open).toBe(true);

    instance.api.selectAsset("ast_win");
    expect(instance.get().selectedAssetId).toBe("ast_win");
    expect(instance.get().open).toBe(false);
    instance.destroy();
  });

  test("leaves the button disabled when no build fits, until the visitor picks one", async () => {
    const instance = downloadWidgetPrimitive({
      id: "dl-none",
      feedUrl: "https://api.thoon.dev/u/acme/app/generic.json",
      autoFetch: false,
      fetchImpl: async () =>
        Response.json({ version: "1.0.0", assets: [makeAsset({ id: "ast_other", platform: "windows", arch: "x64", fileName: "App.exe" })] }),
    });
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" },
    });
    try {
      await instance.api.refresh();
    } finally {
      if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
    }
    expect(instance.get()).toMatchObject({ status: "ready", selectedAssetId: null, noBuildForDevice: true });
    expect(partAttrs(instance.part("trigger"))).toMatchObject({ "aria-disabled": "true", "data-no-build": "" });

    instance.api.selectAsset("ast_other");
    const trigger = partAttrs(instance.part("trigger"));
    expect(trigger["aria-disabled"]).toBeUndefined();
    expect(trigger["data-no-build"]).toBeUndefined();

    instance.api.selectAsset("missing");
    expect(await instance.api.download()).toBeNull();
    expect(instance.get().error).toBe("No build is available for this device");
    instance.destroy();
  });

  test("changelogWidgetPrimitive fetches releases and increases limit with loadMore", async () => {
    const feed: ChangelogPage = {
      channel: "stable",
      releases: Array.from({ length: 15 }, (_, i) => ({
        id: `rel_${i}`,
        version: `2.0.${15 - i}`,
        channel: "stable",
        notes: `Notes ${i}`,
        publishedAt: "2026-12-20T00:00:00.000Z",
        critical: false,
        url: null,
      })),
      nextCursor: null,
    };

    const controller = createChangelogController();
    const instance = changelogWidgetPrimitive({
      id: "cl-1",
      feedUrl: "https://api.thoon.dev/u/acme/app/changelog.json",
      defaultLimit: 5,
      controller,
      fetchImpl: async () => new Response(JSON.stringify(feed), { status: 200 }),
    });

    await instance.api.refresh();
    expect(instance.get().status).toBe("ready");
    expect(instance.get().entries.length).toBe(15);
    expect(instance.get().limit).toBe(5);

    instance.api.loadMore(5);
    expect(instance.get().limit).toBe(10);
    instance.destroy();
  });

  test("respects autoFetch: false in both primitives", async () => {
    let dlCalls = 0;
    const dl = downloadWidgetPrimitive({
      id: "dl-no-auto",
      feedUrl: "https://api.thoon.dev/u/acme/app/generic.json",
      autoFetch: false,
      fetchImpl: async () => {
        dlCalls += 1;
        return new Response("{}", { status: 200 });
      },
    });
    const fakeEl = Object.assign(new EventTarget(), { focus: () => {} });
    const dlRootPart = dl.part("root");
    Reflect.apply(
      downloadWidgetPrimitive.slots.root.bind ?? (() => {}),
      undefined,
      [fakeEl, dlRootPart],
    );
    await Promise.resolve();
    expect(dlCalls).toBe(0);
    expect(dl.get().status).toBe("idle");
    dl.destroy();

    let clCalls = 0;
    const cl = changelogWidgetPrimitive({
      id: "cl-no-auto",
      feedUrl: "https://api.thoon.dev/u/acme/app/changelog.json",
      autoFetch: false,
      fetchImpl: async () => {
        clCalls += 1;
        return new Response("{}", { status: 200 });
      },
    });
    const clRootPart = cl.part("root");
    Reflect.apply(
      changelogWidgetPrimitive.slots.root.bind ?? (() => {}),
      undefined,
      [fakeEl, clRootPart],
    );
    await Promise.resolve();
    expect(clCalls).toBe(0);
    expect(cl.get().status).toBe("idle");
    cl.destroy();

    // Confirm autoFetch defaults to true when omitted.
    let defaultCalls = 0;
    const dlDefault = downloadWidgetPrimitive({
      id: "dl-auto-default",
      feedUrl: "https://api.thoon.dev/u/acme/app/generic.json",
      fetchImpl: async () => {
        defaultCalls += 1;
        return new Response(
          JSON.stringify({
            version: "1.0.0",
            channel: "stable",
            releaseId: "rel_1",
            notes: null,
            publishedAt: null,
            critical: false,
            minimumSelfUpdateVersion: null,
            requiresManualUpdateBelow: null,
            assets: [],
          }),
          { status: 200 },
        );
      },
    });
    Reflect.apply(
      downloadWidgetPrimitive.slots.root.bind ?? (() => {}),
      undefined,
      [fakeEl, dlDefault.part("root")],
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(defaultCalls).toBe(1);
    dlDefault.destroy();
  });

  test("listbox ArrowDown/ArrowUp/Home/End move highlight without closing; Enter/Space select and restore focus", async () => {
    const feed: ThoonRelease = {
      version: "2.4.1",
      channel: "stable",
      releaseId: "rel_1",
      notes: null,
      publishedAt: "2026-12-20T00:00:00.000Z",
      critical: false,
      minimumSelfUpdateVersion: null,
      requiresManualUpdateBelow: null,
      assets: [
        makeAsset({ id: "ast_1", platform: "darwin", arch: "arm64", fileName: "App-arm64.dmg" }),
        makeAsset({ id: "ast_2", platform: "windows", arch: "x64", fileName: "App-x64.exe" }),
        makeAsset({ id: "ast_3", platform: "linux", arch: "x64", fileName: "App-x64.AppImage" }),
      ],
    };

    const instance = downloadWidgetPrimitive({
      id: "dl-kbd",
      feedUrl: "https://api.thoon.dev/u/acme/app/generic.json",
      autoFetch: false,
      defaultSelectedAssetId: "ast_1",
      fetchImpl: async () => new Response(JSON.stringify(feed), { status: 200 }),
    });

    await instance.api.refresh();

    let triggerFocusCount = 0;
    const triggerEl = Object.assign(new EventTarget(), {
      focus: () => {
        triggerFocusCount += 1;
      },
    });
    const pickerTriggerPart = instance.part("pickerTrigger");
    const closedAttrs = partAttrs(pickerTriggerPart);
    expect(closedAttrs["aria-haspopup"]).toBe("listbox");
    expect(closedAttrs["aria-expanded"]).toBe("false");
    expect(closedAttrs["aria-controls"]).toBeUndefined();

    const unbindTrigger: unknown = Reflect.apply(
      downloadWidgetPrimitive.slots.pickerTrigger.bind ?? (() => {}),
      undefined,
      [triggerEl, pickerTriggerPart],
    );

    instance.api.setOpen(true);
    expect(instance.get().open).toBe(true);
    expect(instance.get().highlightedAssetId).toBe("ast_1");

    const openAttrs = partAttrs(instance.part("pickerTrigger"));
    expect(openAttrs["aria-haspopup"]).toBe("listbox");
    expect(openAttrs["aria-expanded"]).toBe("true");
    expect(openAttrs["aria-controls"]).toBe("dl-kbd-picker-list");

    const listPart = instance.part("pickerList");
    const keydown = downloadWidgetPrimitive.slots.pickerList.on?.keydown;
    expect(typeof keydown).toBe("function");

    const sendKey = (key: string) => {
      let prevented = false;
      const event = Object.assign(new Event("keydown", { cancelable: true }), {
        key,
        preventDefault: () => {
          prevented = true;
        },
      });
      Reflect.apply(keydown ?? (() => {}), undefined, [
        event,
        {
          el: undefined,
          id: listPart.id,
          key: listPart.key,
          props: listPart.props,
          store: listPart.store,
          api: listPart.api,
        },
      ]);
      return prevented;
    };

    expect(sendKey("ArrowDown")).toBe(true);
    expect(instance.get().open).toBe(true);
    expect(instance.get().selectedAssetId).toBe("ast_1");
    expect(instance.get().highlightedAssetId).toBe("ast_2");
    expect(partAttrs(instance.part("pickerList"))["aria-activedescendant"]).toBe(
      "dl-kbd-picker-option-ast_2",
    );

    expect(sendKey("End")).toBe(true);
    expect(instance.get().open).toBe(true);
    expect(instance.get().highlightedAssetId).toBe("ast_3");

    expect(sendKey("Home")).toBe(true);
    expect(instance.get().open).toBe(true);
    expect(instance.get().highlightedAssetId).toBe("ast_1");

    expect(sendKey("ArrowUp")).toBe(true);
    expect(instance.get().open).toBe(true);
    expect(instance.get().highlightedAssetId).toBe("ast_3");

    expect(sendKey("Enter")).toBe(true);
    expect(instance.get().open).toBe(false);
    expect(instance.get().selectedAssetId).toBe("ast_3");
    expect(instance.get().highlightedAssetId).toBeNull();
    expect(triggerFocusCount).toBe(1);

    instance.api.setOpen(true);
    expect(sendKey("ArrowDown")).toBe(true);
    expect(sendKey(" ")).toBe(true);
    expect(instance.get().open).toBe(false);
    expect(instance.get().selectedAssetId).toBe("ast_1");
    expect(triggerFocusCount).toBe(2);

    instance.api.setOpen(true);
    expect(sendKey("Escape")).toBe(true);
    expect(instance.get().open).toBe(false);
    expect(instance.get().highlightedAssetId).toBeNull();
    expect(triggerFocusCount).toBe(3);

    if (typeof unbindTrigger === "function") unbindTrigger();
    instance.destroy();
  });

  test("guards trigger.press when no asset is selected and sets alert role on error", async () => {
    const instance = downloadWidgetPrimitive({
      id: "dl-err",
      feedUrl: "https://api.thoon.dev/u/acme/app/generic.json",
      autoFetch: false,
      fetchImpl: async () => new Response("boom", { status: 500 }),
    });

    const triggerPart = instance.part("trigger");
    const triggerPress = downloadWidgetPrimitive.slots.trigger.press;
    if (typeof triggerPress === "function") {
      triggerPress({
        el: undefined,
        id: triggerPart.id,
        key: triggerPart.key,
        props: triggerPart.props,
        store: triggerPart.store,
        api: triggerPart.api,
      });
    }
    expect(instance.get().status).toBe("idle");

    const statusIdle = partAttrs(instance.part("status"));
    expect(statusIdle.role).toBe("status");
    expect(statusIdle["aria-live"]).toBe("polite");

    await instance.api.refresh();
    expect(instance.get().status).toBe("error");
    const statusErr = partAttrs(instance.part("status"));
    expect(statusErr.role).toBe("alert");
    expect(statusErr["aria-live"]).toBe("assertive");
    instance.destroy();
  });

  test("cancels stale refresh responses so out-of-order fetches never clobber newer state", async () => {
    let dlResolve1!: (res: Response) => void;
    let dlResolve2!: (res: Response) => void;
    const dlSignals: AbortSignal[] = [];
    let dlCall = 0;

    const makeRelease = (version: string): ThoonRelease => ({
      version,
      channel: "stable",
      releaseId: `rel_${version}`,
      notes: null,
      publishedAt: "2026-12-20T00:00:00.000Z",
      critical: false,
      minimumSelfUpdateVersion: null,
      requiresManualUpdateBelow: null,
      assets: [makeAsset({ id: `ast_${version}`, fileName: `App-${version}.dmg` })],
    });

    const dl = downloadWidgetPrimitive({
      id: "dl-race",
      feedUrl: "https://api.thoon.dev/u/acme/app/generic.json",
      autoFetch: false,
      fetchImpl: (_input, init) => {
        if (init?.signal) dlSignals.push(init.signal);
        dlCall += 1;
        return new Promise<Response>((resolve) => {
          if (dlCall === 1) dlResolve1 = resolve;
          else dlResolve2 = resolve;
        });
      },
    });

    const firstDl = dl.api.refresh();
    const secondDl = dl.api.refresh();
    expect(dlSignals[0]?.aborted).toBe(true);
    expect(dlSignals[1]?.aborted).toBe(false);

    dlResolve2(new Response(JSON.stringify(makeRelease("2.0.0")), { status: 200 }));
    await secondDl;
    expect(dl.get().release?.version).toBe("2.0.0");

    // Even if the stale first response resolves later, it must be ignored.
    dlResolve1(new Response(JSON.stringify(makeRelease("1.0.0")), { status: 200 }));
    await firstDl;
    expect(dl.get().release?.version).toBe("2.0.0");
    dl.destroy();

    let clResolve1!: (res: Response) => void;
    let clResolve2!: (res: Response) => void;
    const clSignals: AbortSignal[] = [];
    let clCall = 0;

    const makeChangelog = (version: string): ChangelogPage => ({
      channel: "stable",
      releases: [
        {
          id: `rel_${version}`,
          version,
          channel: "stable",
          notes: version,
          publishedAt: "2026-12-20T00:00:00.000Z",
          critical: false,
          url: null,
        },
      ],
      nextCursor: null,
    });

    const cl = changelogWidgetPrimitive({
      id: "cl-race",
      feedUrl: "https://api.thoon.dev/u/acme/app/changelog.json",
      autoFetch: false,
      fetchImpl: (_input, init) => {
        if (init?.signal) clSignals.push(init.signal);
        clCall += 1;
        return new Promise<Response>((resolve) => {
          if (clCall === 1) clResolve1 = resolve;
          else clResolve2 = resolve;
        });
      },
    });

    const firstCl = cl.api.refresh();
    const secondCl = cl.api.refresh();
    expect(clSignals[0]?.aborted).toBe(true);
    expect(clSignals[1]?.aborted).toBe(false);

    clResolve2(new Response(JSON.stringify(makeChangelog("2.0.0")), { status: 200 }));
    await secondCl;
    expect(cl.get().entries[0]?.version).toBe("2.0.0");

    clResolve1(new Response(JSON.stringify(makeChangelog("1.0.0")), { status: 200 }));
    await firstCl;
    expect(cl.get().entries[0]?.version).toBe("2.0.0");
    cl.destroy();
  });

  test("rejects disallowed URL schemes and sanitizes traversal fileName values", async () => {
    await expect(
      downloadWithAttribution("javascript:alert(1)", { mode: "filename" }),
    ).rejects.toThrow("must use https://");

    const res = await downloadWithAttribution("https://updates.example.com/app.dmg", {
      mode: "filename",
      fileName: "../../evil.dmg",
    });
    expect(res.fileName).toBe("evil.dmg");
    expect(res.fileName.includes("..")).toBe(false);
    expect(res.fileName.includes("/")).toBe(false);
  });

  test("requests ?thn= attribution for non-ast_ /r/:assetId paths", async () => {
    const res = await downloadWithAttribution("https://api.thoon.dev/r/custom_123/App.zip", {
      attribution: { utm_source: "docs" },
    });
    expect(res.delivery).toBe("direct");
    expect(res.attribution).toEqual({
      status: "requested",
      method: "filename",
      reason: null,
    });
  });

  test("built dist/index.js references ./download-worker.js rather than .ts", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const builtIndex = resolve(import.meta.dir, "../dist/index.js");
    const builtWorker = resolve(import.meta.dir, "../dist/download-worker.js");
    if (existsSync(builtIndex)) {
      const content = readFileSync(builtIndex, "utf8");
      expect(content).toContain("./download-worker.js");
      expect(content).not.toContain("./download-worker.ts");
      expect(existsSync(builtWorker)).toBe(true);
    }
  });
});
