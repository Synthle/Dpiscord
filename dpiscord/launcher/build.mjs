/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Dpiscord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Builds dist/Dpiscord.exe: Vencord fork (standalone) + launcher, packed into one Node SEA exe.
//
//   node build.mjs              build everything
//   node build.mjs --no-exe     only bundle dist/launcher.cjs (for testing with plain node)
//
// Set DPISCORD_REPO=<github user>/<repo> to enable Vencord's built-in updater against your own
// fork's GitHub releases. Without it the updater is disabled, so it can never swap the DPI
// bypass build for upstream Vencord.

import { execFileSync } from "child_process";
import { build } from "esbuild";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const vencord = join(here, "..", "..");
const dist = join(here, "dist");
const noExe = process.argv.includes("--no-exe");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// 1. Vencord fork
const repo = process.env.DPISCORD_REPO;
console.log(`> Building Vencord (standalone, updater ${repo ? "-> " + repo : "disabled"})`);
execFileSync(process.execPath, ["scripts/build/build.mjs", "--standalone", ...(repo ? [] : ["--disable-updater"])], {
    cwd: vencord,
    stdio: "inherit",
    env: { ...process.env, ...(repo ? { VENCORD_REMOTE: repo } : {}) },
});

// 2. Launcher bundle
console.log("> Bundling launcher");
await build({
    entryPoints: [join(here, "src", "main.ts")],
    outfile: join(dist, "launcher.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    external: ["node:sea"],
    logLevel: "warning",
});

if (noExe) process.exit(0);

// 3. Single executable
console.log("> Creating Dpiscord.exe");
const assets = Object.fromEntries(
    ["patcher.js", "preload.js", "renderer.js", "renderer.css"].map(f => [f, join(vencord, "dist", f)])
);
writeFileSync(join(dist, "sea-config.json"), JSON.stringify({
    main: join(dist, "launcher.cjs"),
    output: join(dist, "sea-prep.blob"),
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    assets,
}, null, 2));
execFileSync(process.execPath, ["--experimental-sea-config", join(dist, "sea-config.json")], { stdio: "inherit" });

const exe = join(dist, "Dpiscord.exe");
copyFileSync(process.execPath, exe);
// icon + version info first: editing resources after the SEA blob is injected can break it
execFileSync(join(here, "node_modules", "rcedit", "bin", "rcedit-x64.exe"), [
    exe,
    "--set-icon", join(here, "assets", "app.ico"),
    "--set-version-string", "FileDescription", "Dpiscord",
    "--set-version-string", "ProductName", "Dpiscord",
    "--set-version-string", "OriginalFilename", "Dpiscord.exe",
    "--set-version-string", "InternalName", "Dpiscord",
    "--set-version-string", "CompanyName", "Dpiscord",
    "--set-version-string", "LegalCopyright", "GPL-3.0-or-later",
], { stdio: "inherit" });
execFileSync(process.execPath, [
    join(here, "node_modules", "postject", "dist", "cli.js"),
    exe, "NODE_SEA_BLOB", join(dist, "sea-prep.blob"),
    "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
], { stdio: "inherit" });

rmSync(join(dist, "sea-prep.blob"));
rmSync(join(dist, "sea-config.json"));
console.log(`> Done: ${exe}`);
