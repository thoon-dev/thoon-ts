# Thoon SDK for TypeScript

Update checks, download widgets and Crash Guard reports for apps that are published with [Thoon](https://thoon-docs.thoon.workers.dev).

> [!WARNING]
> Experimental, before v1. The API can still change. The packages are not on npm yet, so use them from a clone of this repository.

| Package | For | You pass in |
| --- | --- | --- |
| [`@thoon-sdk/core`](packages/core) | Any app with `fetch` and Web Crypto | Nothing |
| [`@thoon-sdk/electron`](packages/electron) | Electron | `autoUpdater` from `electron-updater`, and `app` |
| [`@thoon-sdk/tauri`](packages/tauri) | Tauri v2 | `check` from `@tauri-apps/plugin-updater` |
| [`@thoon-sdk/nsh`](packages/nsh) | Native Shell (`nsh` 0.9–0.11) | The `nsh/updater` module |
| [`@thoon-sdk/download`](packages/download) | Download and changelog widgets on a website | The feed address |
| [`@thoon-sdk/capacitor`](packages/capacitor) | Capacitor and Ionic live web bundles | `@capgo/capacitor-updater` or `@capawesome/capacitor-live-update` |
| [`@thoon-sdk/expo`](packages/expo) | Expo and React Native | The `expo-updates` module |
| [`@thoon-sdk/cordova`](packages/cordova) | Cordova and React Native CodePush | The CodePush plugin |

The packages import nothing from the updaters they connect to. `@thoon-sdk/core` has no dependencies. The others depend on it, and `@thoon-sdk/download/widgets` has an optional peer dependency on `@ui-sdk/core`.

## Core

```ts
import { createThoonClient } from "@thoon-sdk/core";

const client = createThoonClient({
  org: "acme",
  project: "desktop",
  channel: "stable",
  currentVersion: "1.2.0",
  platform: "darwin",
  arch: "arm64",
  baseUrl: "https://thoon-api.thoon.workers.dev",
});

const update = await client.checkUpdate();
if (update.status === "available") console.log(update.release.version, update.release.notes);
await client.reportStart();
```

`baseUrl` defaults to `https://api.thoon.dev`, which is not live yet. Until it is, set it to `https://thoon-api.thoon.workers.dev`. The other examples use this `client`.

## Electron

```ts
import { join } from "node:path";
import { app } from "electron";
import electronUpdater from "electron-updater";
import { createNodeClient, detectInstallSource } from "@thoon-sdk/core/node";
import { createThoonElectronUpdater } from "@thoon-sdk/electron";

const client = createNodeClient({
  org: "acme",
  project: "desktop",
  channel: "stable",
  currentVersion: app.getVersion(),
  baseUrl: "https://thoon-api.thoon.workers.dev",
  storagePath: join(app.getPath("userData"), "thoon.json"),
});

// Before the first window opens
const updater = createThoonElectronUpdater({
  autoUpdater: electronUpdater.autoUpdater,
  app,
  client,
  installSource: detectInstallSource(),
});
await updater.checkNow();
```

It reports a start when the first window has loaded. An app without windows calls `updater.reportStart()`.

## Tauri

```ts
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { createThoonTauriUpdater } from "@thoon-sdk/tauri";

const updater = createThoonTauriUpdater({ check, client });
await updater.reportStart();
const update = await updater.checkNow();
if (update.status === "available" && (await update.install()).status === "installed") await relaunch();
```

- The address is fixed in `tauri.conf.json`. `tauriUpdaterConfig()` makes that part. Another channel needs `updater_builder()` in Rust.
- `getSkewStatus()` and the `skew` of `checkUpdate()` work with the web view's `fetch` when `api.thoon.dev` is allowed (Thoon exposes both version headers via `Access-Control-Expose-Headers`). Pass `@tauri-apps/plugin-http`'s `fetch` as `fetchImpl` only if your app disables webview network access.
- A Rust panic does not reach JavaScript. Report it from a panic hook, as in the [Rust recipe](https://thoon-docs.thoon.workers.dev/recipes/rust).

## Native Shell

```ts
import * as updater from "nsh/updater";
import { createThoonNshUpdater } from "@thoon-sdk/nsh";

const thoon = createThoonNshUpdater({ updater, client, locale: "de" });
const update = await thoon.checkNow();
if (update.status === "available") await update.install({ when: "quit" });
if (update.status === "open_link") showDownloadButton(update.url);
```

- `nsh.json` needs `"source": "runtime"` in `updater`, or nsh refuses the address. `nshUpdaterConfig()` writes it.
- Reports use `fetch`, so allow `api.thoon.dev` in the app's network capabilities. Update checks do not need that.
- Staged rollouts do not work here, because nsh sends no device ID.

## Downloads

```ts
import {
  detectClientPlatform,
  downloadWithAttribution,
  pickBestAsset,
  type ThoonRelease,
} from "@thoon-sdk/download";

const response = await fetch("https://thoon-api.thoon.workers.dev/u/acme/desktop/ch/stable/generic.json");
const feed: ThoonRelease = await response.json();
const asset = pickBestAsset(feed.assets, await detectClientPlatform());

if (asset) {
  await downloadWithAttribution(asset.url, {
    fileName: asset.fileName,
    attribution: { utm_source: "newsletter" },
  });
}
```

UI SDK widget primitives live at `@thoon-sdk/download/widgets` (`@ui-sdk/core` is an optional peer dependency so attribution-only consumers have zero UI framework dependency). `readInstallAttribution` in `@thoon-sdk/core` reads the campaign tag from the file name again.

## Capacitor

```ts
import { CapacitorUpdater } from "@capgo/capacitor-updater";
import { createThoonCapacitorUpdater, fromCapgoUpdater } from "@thoon-sdk/capacitor";

const updater = createThoonCapacitorUpdater({ adapter: fromCapgoUpdater(CapacitorUpdater), client });
await updater.reportStart();
const update = await updater.checkNow();
if (update.status === "available") await update.install({ when: "next" });
```

For `@capawesome/capacitor-live-update`, use `fromCapawesomeLiveUpdate`.

## Expo

```ts
import * as Updates from "expo-updates";
import { createThoonExpoUpdater } from "@thoon-sdk/expo";

const updater = createThoonExpoUpdater({ updates: Updates, client });
await updater.reportStart();
const update = await updater.checkNow();
if (update.status === "available") await update.install({ when: "reload" });
```

`expoUpdatesConfig()` makes the `updates` part of `app.json`.

## Cordova

```ts
import codePush from "react-native-code-push";
import { createThoonCordovaUpdater } from "@thoon-sdk/cordova";

const updater = createThoonCordovaUpdater({ codePush, client });
await updater.reportStart();
const update = await updater.checkNow();
if (update.status === "available") await update.install();
```

`codepushConfig()` makes the server address. The callbacks of `cordova-plugin-code-push` need a small adapter that returns promises.

## What to know

- **`channel` is the one this build was published on.** Crash Guard finds the release by version and channel. To get updates from another one, use the `channel` option of the wrapper or `switchChannel()`.
- **An answer from storage is never an update.** Offline, `checkUpdate()` returns `unreachable` with `lastKnown`, because the release may have been halted since.
- **Without `storage` no device ID is sent,** and unsent crash reports are lost when the process ends.
- **Reports leave out the user name in home folder paths.** Error messages and `metadata` are otherwise sent as they are.
- **The license key and the device ID stay on the server you chose.** The client follows up to five redirects itself and leaves both out once the address changes. Browsers do not show where a redirect leads, so there every redirected request goes without them. A `fetchImpl` that ignores `redirect: "manual"` sends them on.
- **Rejected promises are not crashes.** Electron keeps running after one, so `reportUnhandledRejections` is off by default. Turned on, a harmless rejection can halt a good release.

## Test

```bash
bun install
bun run typecheck
bun test
```

## Other languages

[Go](https://github.com/thoon-dev/thoon-go) · [Rust](https://github.com/thoon-dev/thoon-rs) · [Swift](https://github.com/thoon-dev/thoon-swift) · [Python](https://github.com/thoon-dev/thoon-python) · [.NET](https://github.com/thoon-dev/thoon-dotnet) · [Dart and Flutter](https://github.com/thoon-dev/thoon-dart) · [Java and Kotlin](https://github.com/thoon-dev/thoon-java) · [C++](https://github.com/thoon-dev/thoon-cpp)

[Docs](https://thoon-docs.thoon.workers.dev) · [CLI and GitHub Actions](https://github.com/thoon-dev/thoon) · [Examples](https://github.com/thoon-dev/examples)

## License

[MIT](LICENSE)
