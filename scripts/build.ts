import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const packagesDir = join(root, "packages");

interface BuildTarget {
  pkg: string;
  entries: string[];
  target?: "browser" | "node";
}

const TARGETS: BuildTarget[] = [
  {
    pkg: "core",
    entries: ["index.ts", "feed.ts", "filename-attribution.ts", "wrapper.ts"],
    target: "browser",
  },
  {
    pkg: "core",
    entries: ["node.ts"],
    target: "node",
  },
  {
    pkg: "download",
    entries: ["index.ts", "widgets.ts", "download-worker.ts"],
    target: "browser",
  },
  { pkg: "electron", entries: ["index.ts"], target: "node" },
  { pkg: "tauri", entries: ["index.ts"], target: "browser" },
  { pkg: "nsh", entries: ["index.ts"], target: "browser" },
  { pkg: "capacitor", entries: ["index.ts"], target: "browser" },
  { pkg: "cordova", entries: ["index.ts"], target: "browser" },
  { pkg: "expo", entries: ["index.ts"], target: "browser" },
];

const EXTERNALS = [
  "@thoon-sdk/core",
  "@thoon-sdk/core/*",
  "@ui-sdk/core",
  "node:*",
];

// Clean dist directories first
for (const entry of readdirSync(packagesDir)) {
  const distDir = join(packagesDir, entry, "dist");
  if (existsSync(distDir)) rmSync(distDir, { recursive: true, force: true });
}

// 1. Emit .js bundles via Bun.build
for (const { pkg, entries, target = "browser" } of TARGETS) {
  const srcDir = join(packagesDir, pkg, "src");
  const outDir = join(packagesDir, pkg, "dist");
  const result = await Bun.build({
    entrypoints: entries.map((e) => join(srcDir, e)),
    outdir: outDir,
    format: "esm",
    target,
    external: EXTERNALS,
    splitting: false,
    sourcemap: "external",
  });
  if (!result.success) {
    console.error(`Build failed for @thoon-sdk/${pkg}:`);
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  if (pkg === "download") {
    const indexPath = join(outDir, "index.js");
    const source = readFileSync(indexPath, "utf8");
    const rewritten = source.replaceAll("./download-worker.ts", "./download-worker.js");
    if (rewritten === source) {
      console.error("Expected @thoon-sdk/download dist/index.js to reference ./download-worker.ts");
      process.exit(1);
    }
    writeFileSync(indexPath, rewritten);
  }
}

// 2. Emit .d.ts declarations via tsc
const pkgDirs = TARGETS.filter((t, i, arr) => arr.findIndex((x) => x.pkg === t.pkg) === i).map((t) =>
  join("packages", t.pkg),
);
const tscBin = Bun.which("tsc");
const cmd = tscBin
  ? [tscBin, "-b", "--force", ...pkgDirs]
  : ["bun", "x", "--package", "typescript@6.0.3", "tsc", "-b", "--force", ...pkgDirs];
const tscProc = Bun.spawnSync(cmd, {
  cwd: root,
  stdout: "inherit",
  stderr: "inherit",
});
if (tscProc.exitCode !== 0) {
  process.exit(tscProc.exitCode);
}

console.log(`Built ${TARGETS.length} bundles and emitted declarations for 8 packages.`);
