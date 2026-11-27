/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Dpiscord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Dpiscord main-process bootstrap. Runs from patcher.ts before Discord's own code
// and before app "ready", so Chromium switches still apply.

import { RendererSettings } from "@main/settings";
import { installDpiscordNativeHooks } from "@shared/dpiscordNativeHooks";
import { app, BrowserWindow, Tray } from "electron";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";

import { buildPac, DpiConfig, reverseBase, setLogger, SplitMode, startProxy } from "./proxy";

export const DPI_DEFAULTS: DpiConfig = {
    port: 47851,
    splitMode: "tlsrec+tcp",
    doh: true,
    dohServers: [
        "https://1.1.1.1/dns-query",
        "https://8.8.8.8/resolve",
    ],
};

const dataRoot = process.env.DISCORD_USER_DATA_DIR ?? join(app.getPath("userData"), "..");
const logFile = join(dataRoot, "dpiscord.log");
try {
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(logFile, `Dpiscord started ${new Date().toISOString()} (${process.argv.slice(1).join(" ")})\n`);
} catch { }
setLogger(msg => {
    console.log("[Dpiscord]", msg);
    try { appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`); } catch { }
});

// Dpiscord is a separate copy of Discord. Don't let Squirrel lifecycle events from it
// rewrite the real Discord's shortcuts, autostart entry or discord:// handler.
const squirrelEvent = process.argv.find(a => a.startsWith("--squirrel-"));
if (squirrelEvent && squirrelEvent !== "--squirrel-firstrun") {
    console.log(`[Dpiscord] Ignoring ${squirrelEvent}`);
    app.exit(0);
}
app.setAsDefaultProtocolClient = () => false;

const s: Record<string, any> = RendererSettings.plain.plugins?.DpiBypass ?? {};
const enabled = s.enabled ?? true; // plugin is enabledByDefault

if (enabled) {
    const cfg: DpiConfig = {
        port: Number(s.port) || DPI_DEFAULTS.port,
        splitMode: (s.splitMode as SplitMode) ?? DPI_DEFAULTS.splitMode,
        doh: s.doh ?? DPI_DEFAULTS.doh,
        dohServers: typeof s.dohServers === "string" && s.dohServers.trim()
            ? s.dohServers.split(/[\s,]+/).filter(Boolean)
            : DPI_DEFAULTS.dohServers,
    };

    startProxy(cfg);

    // Chromium (UI, API, gateway, CDN): only Discord hosts go through the proxy, the rest stays DIRECT.
    const pac = Buffer.from(buildPac(cfg.port)).toString("base64");
    app.commandLine.appendSwitch("proxy-pac-url", `data:application/x-ns-proxy-autoconfig;base64,${pac}`);

    // Discord's native (Rust) updater ignores proxies, but reads its endpoint from Discord's
    // settings.json before it starts. Point it at our reverse proxy.
    setUpdateEndpoint(reverseBase(cfg.port) + "u/");
} else {
    setUpdateEndpoint(undefined);
    setLogger(() => { });
    console.log("[Dpiscord] DPI bypass disabled in settings");
}

function setUpdateEndpoint(url: string | undefined) {
    const file = join(dataRoot, "discord", "settings.json");
    try {
        let settings: Record<string, any> = {};
        try { settings = JSON.parse(readFileSync(file, "utf8")); } catch { }
        if (settings.NEW_UPDATE_ENDPOINT === url) return;
        if (url) settings.NEW_UPDATE_ENDPOINT = url;
        else delete settings.NEW_UPDATE_ENDPOINT;
        mkdirSync(join(dataRoot, "discord"), { recursive: true });
        writeFileSync(file, JSON.stringify(settings, null, 2));
    } catch (e) {
        console.error("[Dpiscord] Failed to set update endpoint", e);
    }
}

// ---------------------------------------------------------------- branding
// Own taskbar/notification identity (matches the shortcut the launcher creates), so it
// never groups with or impersonates a normal Discord install.
const AUMID = "Dpiscord.Dpiscord";
app.setAppUserModelId(AUMID);
app.setAppUserModelId = () => { };

const rebrand = (s: string) => s.replace(/\bDiscord\b/g, "Dpiscord");

// Discord sets the title itself from its own page-title-updated handler, so rewrite at the source.
const { setTitle } = BrowserWindow.prototype;
BrowserWindow.prototype.setTitle = function (title: string) {
    return setTitle.call(this, rebrand(title));
};
// Taskbar identity for our AUMID: Discord's icon, relaunch through Dpiscord.exe
const clientRoot = join(dirname(process.execPath), "..");
const launcherExe = join(clientRoot, "..", "Dpiscord.exe");
const iconPath = existsSync(join(clientRoot, "app.ico")) ? join(clientRoot, "app.ico") : process.execPath;

app.on("browser-window-created", (_, win) => {
    win.on("page-title-updated", (e, title) => {
        e.preventDefault();
        win.setTitle(title);
    });
    if (process.platform === "win32") {
        try {
            win.setAppDetails({
                appId: AUMID,
                appIconPath: iconPath,
                appIconIndex: 0,
                relaunchCommand: existsSync(launcherExe) ? `"${launcherExe}"` : `"${process.execPath}"`,
                relaunchDisplayName: "Dpiscord",
            });
        } catch { }
    }
});

installDpiscordNativeHooks();

const { setToolTip } = Tray.prototype;
Tray.prototype.setToolTip = function (toolTip: string) {
    return setToolTip.call(this, rebrand(toolTip));
};
