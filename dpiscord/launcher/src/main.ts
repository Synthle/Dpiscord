/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Dpiscord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Dpiscord.exe - all-in-one launcher.
//
// First run: downloads the official Discord installer straight from Discord (through the
// built-in DPI bypass, so it works where Discord is blocked), unpacks its own private copy
// into %LOCALAPPDATA%\Dpiscord, injects the embedded Vencord build and creates shortcuts.
// Every run: re-applies the injection (in case Discord updated) and launches it with its
// own profile (%APPDATA%\Dpiscord), so it never touches a normal Discord install.

import { DpiConfig, startProxy } from "@main/dpiscord/proxy";
import { execFileSync, spawn } from "child_process";
import { createHash } from "crypto";
import {
    copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync,
    renameSync, rmSync, statSync, writeFileSync
} from "fs";
import http from "http";
import https from "https";
import { join } from "path";
import tls from "tls";

const LOCAL = process.env.LOCALAPPDATA!;
const ROAMING = process.env.APPDATA!;
const ROOT = join(LOCAL, "Dpiscord");
const CLIENT = join(ROOT, "client");
const VENCORD = join(ROOT, "vencord");
const PROFILE = join(ROAMING, "Dpiscord");
const SELF = join(ROOT, "Dpiscord.exe");
const TAR = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");

const INSTALLER_URL = "https://discord.com/api/downloads/distributions/app/installers/latest?channel=stable&platform=win&arch=x64";
const VENCORD_FILES = ["patcher.js", "preload.js", "renderer.js", "renderer.css"];

const PROXY: DpiConfig = {
    port: 47850, // different from the one inside Discord (47851) so both can run
    splitMode: "tlsrec+tcp",
    doh: true,
    dohServers: ["https://1.1.1.1/dns-query", "https://8.8.8.8/resolve"],
};

const say = (msg: string) => console.log(`[Dpiscord] ${msg}`);

// ---------------------------------------------------------------- embedded Vencord build

function getAsset(name: string): Buffer {
    let sea: typeof import("node:sea") | undefined;
    try { sea = require("node:sea"); } catch { }
    if (sea?.isSea()) return Buffer.from(sea.getAsset(name));
    // dev mode: straight from the Vencord build output
    return readFileSync(join(__dirname, "..", "..", "..", "dist", name));
}

function installVencord() {
    const files = VENCORD_FILES.map(name => [name, getAsset(name)] as const);
    const hash = createHash("sha256");
    files.forEach(([, buf]) => hash.update(buf));
    const version = hash.digest("hex");

    // Only (re)write when this exe carries a different build than the one we last wrote,
    // so updates Vencord applies by itself aren't reverted on every launch.
    const marker = join(VENCORD, ".embedded");
    if (existsSync(marker) && readFileSync(marker, "utf8") === version) return;

    say("Installing Vencord + DPI bypass build...");
    mkdirSync(VENCORD, { recursive: true });
    for (const [name, buf] of files) writeFileSync(join(VENCORD, name), buf);
    writeFileSync(marker, version);
}

// ---------------------------------------------------------------- downloads through the bypass

function connectViaProxy(host: string, port: number): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: PROXY.port, method: "CONNECT", path: `${host}:${port}` });
        req.on("connect", (res, socket) => {
            if (res.statusCode !== 200) return reject(new Error(`proxy CONNECT ${host} -> ${res.statusCode}`));
            const tlsSock = tls.connect({ socket, servername: host }, () => resolve(tlsSock));
            tlsSock.on("error", reject);
        });
        req.on("error", reject);
        req.end();
    });
}

async function download(url: string, dest: string, redirects = 5): Promise<void> {
    const u = new URL(url);
    const sock = await connectViaProxy(u.hostname, Number(u.port || 443));

    await new Promise<void>((resolve, reject) => {
        const req = https.get(url, { createConnection: () => sock, agent: false, headers: { "User-Agent": "Dpiscord" } }, res => {
            if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                if (!redirects) return reject(new Error("too many redirects"));
                return download(new URL(res.headers.location, url).href, dest, redirects - 1).then(resolve, reject);
            }
            if (res.statusCode !== 200) return reject(new Error(`GET ${url} -> ${res.statusCode}`));

            const total = Number(res.headers["content-length"]) || 0;
            let got = 0, lastPct = -1;
            res.on("data", (c: Buffer) => {
                got += c.length;
                const pct = total ? Math.floor(got / total * 100) : -1;
                if (pct !== lastPct && pct % 5 === 0) {
                    lastPct = pct;
                    process.stdout.write(`\r[Dpiscord] Downloading Discord... ${pct}% (${(got / 1048576).toFixed(0)} MB)   `);
                }
            });
            const out = createWriteStream(dest);
            res.pipe(out);
            out.on("finish", () => { process.stdout.write("\n"); resolve(); });
            out.on("error", reject);
            res.on("error", reject);
        });
        req.on("error", reject);
    });
}

// ---------------------------------------------------------------- Discord install

function appDirs() {
    if (!existsSync(CLIENT)) return [];
    return readdirSync(CLIENT)
        .filter(d => /^app-\d+\.\d+\.\d+$/.test(d) && existsSync(join(CLIENT, d, "Discord.exe")))
        .sort((a, b) => {
            const pa = a.slice(4).split(".").map(Number), pb = b.slice(4).split(".").map(Number);
            return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
        });
}

/** The Squirrel installer is an exe with a zip (Update.exe, RELEASES, full nupkg) appended. */
function carveZip(exe: string, out: string) {
    const b = readFileSync(exe);
    const eocd = b.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
    if (eocd < 0) throw new Error("Unexpected Discord installer format (no zip found)");
    const cdSize = b.readUInt32LE(eocd + 12), cdOff = b.readUInt32LE(eocd + 16);
    const start = eocd - cdSize - cdOff;
    writeFileSync(out, b.subarray(start, eocd + 22 + b.readUInt16LE(eocd + 20)));
}

async function installDiscord() {
    const tmp = join(ROOT, "tmp");
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });

    say("Fetching the latest Discord from discord.com (through the DPI bypass)...");
    const setup = join(tmp, "DiscordSetup.exe");
    await download(INSTALLER_URL, setup);

    say("Unpacking...");
    const outer = join(tmp, "outer.zip");
    carveZip(setup, outer);
    rmSync(setup);
    const x = join(tmp, "x");
    mkdirSync(x);
    execFileSync(TAR, ["-xf", outer, "-C", x]);
    rmSync(outer);

    const nupkg = readdirSync(x).find(f => f.endsWith("-full.nupkg"));
    const version = nupkg && /-(\d+\.\d+\.\d+)-full\.nupkg$/.exec(nupkg)?.[1];
    if (!nupkg || !version) throw new Error("Unexpected Discord installer contents");

    const pkg = join(tmp, "pkg");
    mkdirSync(pkg);
    execFileSync(TAR, ["-xf", join(x, nupkg), "-C", pkg, "lib/net45"]);

    // Recreate the normal Discord layout: <root>\Update.exe, <root>\installer.db, <root>\app-x.y.z\
    mkdirSync(join(CLIENT, "packages"), { recursive: true });
    const appDir = join(CLIENT, `app-${version}`);
    rmSync(appDir, { recursive: true, force: true });
    renameSync(join(pkg, "lib", "net45"), appDir);
    copyFileSync(join(x, "Update.exe"), join(CLIENT, "Update.exe"));
    copyFileSync(join(appDir, "app.ico"), join(CLIENT, "app.ico"));
    copyFileSync(join(x, "RELEASES"), join(CLIENT, "packages", "RELEASES"));
    if (existsSync(join(appDir, "installer.db"))) renameSync(join(appDir, "installer.db"), join(CLIENT, "installer.db"));

    rmSync(tmp, { recursive: true, force: true });
    say(`Discord ${version} installed.`);
}

// ---------------------------------------------------------------- injection

/** Minimal asar writer (same layout as @electron/asar), so Vencord's own repatcher can copy it. */
function buildAsar(files: Record<string, string>) {
    const header = { files: {} as Record<string, { size: number; offset: string; }> };
    const bodies: Buffer[] = [];
    let offset = 0;
    for (const [name, content] of Object.entries(files)) {
        const buf = Buffer.from(content);
        header.files[name] = { size: buf.length, offset: String(offset) };
        bodies.push(buf);
        offset += buf.length;
    }
    const json = Buffer.from(JSON.stringify(header));
    const padded = (json.length + 3) & ~3;
    const headerPickle = Buffer.alloc(8 + padded);
    headerPickle.writeUInt32LE(4 + padded, 0); // pickle payload size
    headerPickle.writeUInt32LE(json.length, 4); // string length
    json.copy(headerPickle, 8);
    const sizePickle = Buffer.alloc(8);
    sizePickle.writeUInt32LE(4, 0);
    sizePickle.writeUInt32LE(headerPickle.length, 4);
    return Buffer.concat([sizePickle, headerPickle, ...bodies]);
}

function inject() {
    const asar = buildAsar({
        "index.js": `process.env.DISCORD_USER_DATA_DIR ??= ${JSON.stringify(PROFILE)};\nrequire(${JSON.stringify(join(VENCORD, "patcher.js"))});`,
        "package.json": JSON.stringify({ name: "discord", main: "index.js" }),
    });

    for (const dir of appDirs()) {
        const res = join(CLIENT, dir, "resources");
        const app = join(res, "app.asar"), orig = join(res, "_app.asar");
        if (!existsSync(orig)) {
            if (!existsSync(app)) continue;
            renameSync(app, orig); // first injection: keep Discord's real app.asar
        } else if (existsSync(app) && statSync(app).isDirectory()) {
            rmSync(app, { recursive: true });
        }
        writeFileSync(app, asar);
    }
}

// ---------------------------------------------------------------- shortcuts / launch

function ps(script: string) {
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { stdio: "ignore" });
}

// Must match the AppUserModelID set inside the client (src/main/dpiscord/index.ts)
const AUMID = "Dpiscord.Dpiscord";

// Sets System.AppUserModel.ID on a .lnk so Windows treats Dpiscord as its own app
// (own taskbar group, toast notifications work).
const SET_AUMID_PS = `
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
[ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IPropertyStore { int GetCount(out uint c); int GetAt(uint i, out PropertyKey k); int GetValue(ref PropertyKey k, out PropVariant v); int SetValue(ref PropertyKey k, ref PropVariant v); int Commit(); }
[StructLayout(LayoutKind.Sequential, Pack = 4)] public struct PropertyKey { public Guid fmtid; public uint pid; }
[StructLayout(LayoutKind.Explicit)] public struct PropVariant { [FieldOffset(0)] public ushort vt; [FieldOffset(8)] public IntPtr p; [FieldOffset(8)] public long pad; }
public static class DpiscordLnk {
    [DllImport("shell32.dll")] static extern int SHGetPropertyStoreFromParsingName([MarshalAs(UnmanagedType.LPWStr)] string path, IntPtr pbc, int flags, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore ps);
    public static void SetAumid(string path, string id) {
        Guid iid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"); IPropertyStore store;
        Marshal.ThrowExceptionForHR(SHGetPropertyStoreFromParsingName(path, IntPtr.Zero, 2, ref iid, out store));
        PropertyKey key = new PropertyKey(); key.fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"); key.pid = 5;
        PropVariant v = new PropVariant(); v.vt = 31; v.p = Marshal.StringToCoTaskMemUni(id);
        Marshal.ThrowExceptionForHR(store.SetValue(ref key, ref v));
        Marshal.ThrowExceptionForHR(store.Commit());
        Marshal.ReleaseComObject(store);
    }
}
"@
`;

/** Copies this exe to %LOCALAPPDATA%\Dpiscord when it's new/newer, and (re)creates the shortcuts. */
function installSelf(force: boolean) {
    const exe = process.execPath;
    if (!exe.toLowerCase().endsWith("dpiscord.exe")) return; // dev mode, no shortcuts

    let changed = false;
    if (exe.toLowerCase() !== SELF.toLowerCase()) {
        const cur = statSync(exe), old = existsSync(SELF) ? statSync(SELF) : null;
        if (!old || old.size !== cur.size || old.mtimeMs < cur.mtimeMs) {
            try { copyFileSync(exe, SELF); changed = true; } catch { }
        }
    }
    if (!changed && !force) return;

    const icon = join(CLIENT, "app.ico");
    const lnk = (pathExpr: string) => `
$p = ${pathExpr}
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($p)
$s.TargetPath = '${SELF}'; $s.WorkingDirectory = '${ROOT}'; $s.IconLocation = '${icon}'
$s.Description = 'Dpiscord - Discord with DPI bypass + Vencord'
$s.Save()
try { [DpiscordLnk]::SetAumid($p, '${AUMID}') } catch { }
`;
    try {
        ps(SET_AUMID_PS
            + lnk(`'${join(ROAMING, "Microsoft", "Windows", "Start Menu", "Programs", "Dpiscord.lnk")}'`)
            + lnk("[Environment]::GetFolderPath('Desktop') + '\\Dpiscord.lnk'"));
    } catch { }
}

function launch() {
    const latest = appDirs().at(-1);
    if (!latest) throw new Error("Discord is not installed");
    say(`Starting Dpiscord (${latest})...`);
    spawn(join(CLIENT, latest, "Discord.exe"), [], {
        cwd: join(CLIENT, latest),
        detached: true,
        stdio: "ignore",
        env: { ...process.env, DISCORD_USER_DATA_DIR: PROFILE },
    }).unref();
}

function uninstall() {
    say("Removing Dpiscord...");
    // only our copy, never a normal Discord install
    try { ps(`Get-Process Discord -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '${CLIENT}\\*' } | Stop-Process -Force`); } catch { }
    rmSync(CLIENT, { recursive: true, force: true });
    rmSync(VENCORD, { recursive: true, force: true });
    rmSync(join(ROAMING, "Microsoft", "Windows", "Start Menu", "Programs", "Dpiscord.lnk"), { force: true });
    try { ps("Remove-Item -Force -ErrorAction SilentlyContinue ([Environment]::GetFolderPath('Desktop')+'\\Dpiscord.lnk')"); } catch { }
    say(`Done. Your Dpiscord login/settings are kept in ${PROFILE} (delete it to remove them too).`);
}

async function main() {
    if (process.argv.includes("--uninstall")) return uninstall();

    mkdirSync(ROOT, { recursive: true });
    installVencord();

    const fresh = !appDirs().length;
    if (fresh || process.argv.includes("--reinstall")) {
        startProxy(PROXY);
        await new Promise(r => setTimeout(r, 200));
        await installDiscord();
    }

    inject();
    installSelf(fresh);
    launch();
}

main().then(
    () => process.exit(0),
    e => {
        console.error(`\n[Dpiscord] Failed: ${e?.stack ?? e}`);
        console.error("Press Enter to close.");
        process.stdin.once("data", () => process.exit(1));
    }
);
