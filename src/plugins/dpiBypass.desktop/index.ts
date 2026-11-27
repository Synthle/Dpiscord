/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Dpiscord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Dpiscord - DPI bypass for Discord (userspace GoodbyeDPI port).
// The actual bypass lives in src/main/dpiscord and starts before Discord loads;
// this plugin holds its settings and shows its status.

import { ApplicationCommandInputType, sendBotMessage } from "@api/Commands";
import { definePluginSettings } from "@api/Settings";
import { Devs } from "@utils/constants";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { showToast } from "@webpack/common";

const Native = VencordNative.pluginHelpers.DpiBypass as PluginNative<typeof import("./native")>;

const settings = definePluginSettings({
    splitMode: {
        type: OptionType.SELECT,
        description: "How to hide the SNI from DPI",
        restartNeeded: true,
        options: [
            { label: "TLS record split + TCP split (strongest)", value: "tlsrec+tcp", default: true },
            { label: "TLS record split only", value: "tlsrec" },
            { label: "TCP segment split only (classic GoodbyeDPI)", value: "tcp" },
            { label: "None (only DoH)", value: "none" },
        ],
    },
    doh: {
        type: OptionType.BOOLEAN,
        description: "Resolve Discord domains with DNS-over-HTTPS (bypasses DNS poisoning)",
        default: true,
        restartNeeded: true,
    },
    dohServers: {
        type: OptionType.STRING,
        description: "DoH JSON endpoints, comma separated (empty = Cloudflare + Google)",
        default: "",
        restartNeeded: true,
    },
    port: {
        type: OptionType.NUMBER,
        description: "Local proxy port (change if something else uses it)",
        default: 47851,
        restartNeeded: true,
    },
});

async function statusText() {
    const s = await Native.getStatus();
    if (!s.running)
        return `**DPI bypass is NOT running.**${s.lastError ? `\nLast error: \`${s.lastError}\`` : ""}`;

    const up = Math.round((Date.now() - s.startedAt) / 60000);
    return [
        `**DPI bypass active** on 127.0.0.1:${s.port} (up ${up} min)`,
        `Mode: \`${s.config?.splitMode}\` · DoH: ${s.config?.doh ? "on" : "off"}`,
        `Connections: ${s.connections} (${s.active} open) · ClientHellos split: ${s.fragmented}`,
        `DoH lookups: ${s.dohLookups} (${s.dohFailures} fell back to system DNS) · Errors: ${s.errors}`,
        s.lastError ? `Last error: \`${s.lastError}\`` : "",
    ].filter(Boolean).join("\n");
}

export default definePlugin({
    name: "DpiBypass",
    description: "Dpiscord: bypasses DPI blocking of Discord (TLS ClientHello splitting + DNS-over-HTTPS). Only Discord's own domains are touched.",
    tags: ["Utility"],
    authors: [Devs.Dpiscord],
    enabledByDefault: true,
    settings,

    commands: [{
        name: "dpi",
        description: "Show Dpiscord DPI bypass status",
        inputType: ApplicationCommandInputType.BUILT_IN,
        execute: async (_, ctx) => {
            sendBotMessage(ctx.channel.id, { content: await statusText() });
        },
    }],

    async start() {
        const s = await Native.getStatus();
        if (!s.running)
            showToast({ text: `DPI bypass not running${s.lastError ? ": " + s.lastError : " (restart Dpiscord)"}`, variant: "critical" });
    },
});
