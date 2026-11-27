/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Dpiscord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Dpiscord - in-process DPI bypass for Discord.
//
// A userspace port of GoodbyeDPI's tricks (no WinDivert / no driver / no admin):
// Chromium is pointed (via a PAC script) at a tiny local HTTP CONNECT proxy that
// runs inside Discord's main process. ONLY Discord hosts are routed here; for
// those we
//   - resolve DNS over HTTPS (defeats DNS poisoning / spoofed answers)
//   - split the TLS ClientHello into multiple TLS records ("tlsrec")
//   - split it again across multiple TCP segments (GoodbyeDPI's -e / -f)
// so passive DPI can't read the SNI out of a single packet.

import { lookup } from "dns/promises";
import http from "http";
import https from "https";
import net from "net";
import tls from "tls";

export type SplitMode = "tlsrec+tcp" | "tlsrec" | "tcp" | "none";

export interface DpiConfig {
    port: number;
    splitMode: SplitMode;
    doh: boolean;
    dohServers: string[];
}

export const DISCORD_DOMAINS = [
    "discord.com",
    "discordapp.com",
    "discordapp.net",
    "discord.gg",
    "discord.gift",
    "discord.media",
    "discord.co",
    "discord.dev",
    "discord.new",
    "discord.store",
    "discord.tools",
    "discord.design",
    "discordcdn.com",
    "discordstatus.com",
    "discordsays.com",
    "discord-activities.com",
    "dis.gd",
];

export function isDiscordHost(host: string) {
    host = host.toLowerCase().replace(/\.$/, "");
    return DISCORD_DOMAINS.some(d => host === d || host.endsWith("." + d));
}

/** PAC script: Discord hosts -> our proxy, everything else DIRECT. */
export function buildPac(port: number) {
    const checks = DISCORD_DOMAINS
        .map(d => `host === "${d}" || dnsDomainIs(host, ".${d}")`)
        .join(" || ");
    return `function FindProxyForURL(url, host) {
    host = host.toLowerCase();
    if (${checks}) return "PROXY 127.0.0.1:${port}; DIRECT";
    return "DIRECT";
}`;
}

export const stats = {
    running: false,
    port: 0,
    startedAt: 0,
    config: null as DpiConfig | null,
    connections: 0,
    active: 0,
    fragmented: 0,
    passthrough: 0, // non-Discord connections tunneled untouched
    dohLookups: 0,
    dohFailures: 0,
    errors: 0,
    lastError: "",
};

let log: (msg: string) => void = () => { };
export function setLogger(fn: (msg: string) => void) { log = fn; }
const seenHosts = new Set<string>();

// ---------------------------------------------------------------- DNS over HTTPS

const dnsCache = new Map<string, { ip: string; expires: number; }>();

async function dohQuery(server: string, host: string, type: "A" | "AAAA"): Promise<{ ip: string; ttl: number; }> {
    const url = `${server}${server.includes("?") ? "&" : "?"}name=${encodeURIComponent(host)}&type=${type}`;
    const res = await fetch(url, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error(`DoH ${server} -> ${res.status}`);
    const json: any = await res.json();
    const want = type === "A" ? 1 : 28;
    const ans = (json.Answer ?? []).find((a: any) => a.type === want);
    if (!ans) throw new Error(`DoH ${server}: no ${type} for ${host}`);
    return { ip: ans.data, ttl: Math.max(30, Number(ans.TTL) || 60) };
}

async function resolve(host: string, cfg: DpiConfig): Promise<string> {
    if (net.isIP(host)) return host;

    const cached = dnsCache.get(host);
    if (cached && cached.expires > Date.now()) return cached.ip;

    if (cfg.doh && cfg.dohServers.length) {
        stats.dohLookups++;
        try {
            const r = await Promise.any(cfg.dohServers.map(s => dohQuery(s, host, "A")))
                .catch(() => Promise.any(cfg.dohServers.map(s => dohQuery(s, host, "AAAA"))));
            dnsCache.set(host, { ip: r.ip, expires: Date.now() + r.ttl * 1000 });
            return r.ip;
        } catch {
            stats.dohFailures++;
            // fall through to system DNS
        }
    }

    const { address } = await lookup(host);
    dnsCache.set(host, { ip: address, expires: Date.now() + 60_000 });
    return address;
}

// ---------------------------------------------------------------- ClientHello fragmentation

/** Returns offset (inside the TLS record body) of the SNI hostname bytes, or -1. */
function findSni(body: Buffer): { off: number; len: number; } | null {
    try {
        // Handshake: type(1) len(3) version(2) random(32)
        if (body[0] !== 0x01) return null;
        let p = 4 + 2 + 32;
        p += 1 + body[p]; // session id
        p += 2 + body.readUInt16BE(p); // cipher suites
        p += 1 + body[p]; // compression methods
        const extEnd = p + 2 + body.readUInt16BE(p);
        p += 2;
        while (p + 4 <= extEnd) {
            const type = body.readUInt16BE(p);
            const len = body.readUInt16BE(p + 2);
            if (type === 0x0000) {
                // server_name: list len(2) name type(1) name len(2) name
                const nameLen = body.readUInt16BE(p + 4 + 3);
                return { off: p + 4 + 5, len: nameLen };
            }
            p += 4 + len;
        }
    } catch { }
    return null;
}

/**
 * Turns one TLS ClientHello record into a list of TCP writes.
 * Returns null if the data doesn't look like a complete ClientHello.
 */
function fragmentClientHello(data: Buffer, mode: SplitMode): Buffer[] | null {
    if (data.length < 6 || data[0] !== 0x16 || data[1] !== 0x03) return null;
    const recLen = data.readUInt16BE(3);
    if (data.length < 5 + recLen) return null;

    const body = data.subarray(5, 5 + recLen);
    const trailing = data.subarray(5 + recLen);
    const sni = findSni(body);
    // split in the middle of the hostname so no single piece contains it whole
    const sp = sni ? sni.off + Math.max(1, Math.floor(sni.len / 2)) : Math.min(2, body.length - 1);

    if (mode === "tlsrec" || mode === "tlsrec+tcp") {
        const hdr = (len: number) => Buffer.from([0x16, data[1], data[2], len >> 8, len & 0xff]);
        const rec1 = Buffer.concat([hdr(sp), body.subarray(0, sp)]);
        const rec2 = Buffer.concat([hdr(body.length - sp), body.subarray(sp), trailing]);
        if (mode === "tlsrec") return [Buffer.concat([rec1, rec2])];
        // GoodbyeDPI style: tiny first segment, then the rest of record 1, then record 2
        return [rec1.subarray(0, 1), rec1.subarray(1), rec2];
    }

    // plain TCP segmentation, no record rewriting
    const cut = 5 + sp;
    return [data.subarray(0, 1), data.subarray(1, cut), data.subarray(cut)];
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function writeFragments(sock: net.Socket, parts: Buffer[]) {
    for (let i = 0; i < parts.length; i++) {
        if (sock.destroyed) return;
        sock.write(parts[i]);
        if (i < parts.length - 1) await sleep(4); // make sure they leave as separate segments
    }
}

// ---------------------------------------------------------------- proxy

function fail(e: unknown) {
    stats.errors++;
    stats.lastError = String((e as any)?.message ?? e);
    log("error: " + stats.lastError);
}

function readHead(client: net.Socket): Promise<{ head: string; rest: Buffer; }> {
    return new Promise((resolve, reject) => {
        let buf = Buffer.alloc(0);
        const onData = (d: Buffer) => {
            buf = Buffer.concat([buf, d]);
            const idx = buf.indexOf("\r\n\r\n");
            if (idx !== -1) {
                cleanup();
                resolve({ head: buf.subarray(0, idx).toString("latin1"), rest: buf.subarray(idx + 4) });
            } else if (buf.length > 64 * 1024) {
                cleanup();
                reject(new Error("request head too large"));
            }
        };
        const onEnd = () => { cleanup(); reject(new Error("client closed")); };
        const cleanup = () => {
            client.pause(); // don't lose bytes while we connect upstream
            client.off("data", onData); client.off("end", onEnd); client.off("error", onEnd);
        };
        client.on("data", onData);
        client.on("end", onEnd);
        client.on("error", onEnd);
    });
}

/** Wait until we hold a full TLS record (or give up and pass through whatever we got). */
function readClientHello(client: net.Socket, initial: Buffer): Promise<Buffer> {
    return new Promise(resolve => {
        let buf = initial;
        const complete = () => buf.length >= 5 && (buf[0] !== 0x16 || buf.length >= 5 + buf.readUInt16BE(3));
        if (complete()) return resolve(buf);

        const timer = setTimeout(done, 1500);
        function onData(d: Buffer) {
            buf = Buffer.concat([buf, d]);
            if (complete()) done();
        }
        function done() {
            clearTimeout(timer);
            client.pause();
            client.off("data", onData);
            client.off("end", done);
            resolve(buf);
        }
        client.on("data", onData);
        client.on("end", done);
        client.resume();
    });
}

function pipeBoth(a: net.Socket, b: net.Socket) {
    a.pipe(b);
    b.pipe(a);
    const close = () => { a.destroy(); b.destroy(); };
    a.on("error", close).on("close", close);
    b.on("error", close).on("close", close);
}

async function handleConnect(client: net.Socket, target: string, rest: Buffer, cfg: DpiConfig) {
    const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(target);
    if (!m) throw new Error("bad CONNECT target " + target);
    const [, host, port] = m;

    const discord = isDiscordHost(host);
    // Non-Discord hosts (e.g. something honoring HTTPS_PROXY) get a plain, untouched tunnel.
    const ip = discord ? await resolve(host, cfg) : host;
    const upstream = net.connect({ host: ip, port: Number(port) });
    upstream.setNoDelay(true);
    upstream.on("error", () => { }); // never let a socket error crash Discord's main process
    await new Promise<void>((res, rej) => {
        upstream.once("connect", res);
        upstream.once("error", rej);
    });

    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");

    // first client bytes = TLS ClientHello
    if (!discord) {
        stats.passthrough++;
        if (rest.length) upstream.write(rest);
        pipeBoth(client, upstream);
        return;
    }

    if (!seenHosts.has(host)) {
        seenHosts.add(host);
        log(`${host} -> ${ip} (${cfg.splitMode})`);
    }

    const first = await readClientHello(client, rest);
    if (!first.length) { client.destroy(); upstream.destroy(); return; }

    const parts = cfg.splitMode === "none" ? null : fragmentClientHello(first, cfg.splitMode);
    if (parts) {
        stats.fragmented++;
        await writeFragments(upstream, parts);
    } else {
        upstream.write(first);
    }

    pipeBoth(client, upstream);
}

// ---------------------------------------------------------------- updater reverse proxy
//
// Discord's native (Rust) updater ignores proxy settings, but its endpoint is configurable.
// It gets pointed at http://127.0.0.1:<port>/__dpiscord/u/ and we fetch the real thing
// through our own bypass. Absolute Discord URLs in JSON responses (the manifest's package
// URLs) are rewritten to /__dpiscord/d/<host>/... so downloads come through here too.
// Package bytes are passed through untouched; the updater still verifies their sha256.

export const REVERSE_PREFIX = "/__dpiscord/";
export const reverseBase = (port: number) => `http://127.0.0.1:${port}${REVERSE_PREFIX}`;

function tlsViaSelf(host: string, cfg: DpiConfig): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: cfg.port, method: "CONNECT", path: `${host}:443` });
        req.on("connect", (res, socket) => {
            if (res.statusCode !== 200) return reject(new Error(`CONNECT ${host} -> ${res.statusCode}`));
            const sock = tls.connect({ socket, servername: host, ALPNProtocols: ["http/1.1"] }, () => resolve(sock));
            sock.on("error", reject);
        });
        req.on("error", reject);
        req.end();
    });
}

async function handleReverse(client: net.Socket, method: string, path: string, headers: string[], rest: Buffer, cfg: DpiConfig) {
    const sub = path.slice(REVERSE_PREFIX.length);
    let host: string, upstreamPath: string;
    if (sub.startsWith("u/")) {
        host = "updates.discord.com";
        upstreamPath = "/" + sub.slice(2);
    } else if (sub.startsWith("d/")) {
        const slash = sub.indexOf("/", 2);
        host = sub.slice(2, slash === -1 ? undefined : slash);
        upstreamPath = slash === -1 ? "/" : sub.slice(slash);
    } else {
        client.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        return;
    }
    if (!isDiscordHost(host)) {
        client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
    }

    const outHeaders: Record<string, string> = {};
    for (const h of headers) {
        const i = h.indexOf(":");
        if (i <= 0) continue;
        const name = h.slice(0, i).trim(), value = h.slice(i + 1).trim();
        if (/^(host|connection|proxy-.*|accept-encoding|keep-alive|transfer-encoding)$/i.test(name)) continue;
        outHeaders[name] = value;
    }
    outHeaders.Host = host;

    const sock = await tlsViaSelf(host, cfg);
    const req = https.request({ method, host, path: upstreamPath, headers: outHeaders, createConnection: () => sock, agent: false });

    const bodyLen = Number(outHeaders["Content-Length"] ?? outHeaders["content-length"] ?? 0);
    if (rest.length) req.write(rest);
    if (bodyLen > rest.length) {
        let remaining = bodyLen - rest.length;
        client.on("data", d => {
            req.write(d);
            if ((remaining -= d.length) <= 0) req.end();
        });
        client.resume();
    } else {
        req.end();
    }

    req.on("error", e => {
        fail(e);
        if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });

    req.on("response", res => {
        const isJson = /json/i.test(res.headers["content-type"] ?? "");
        const head = (extra: Record<string, string | number>) => {
            const lines = [`HTTP/1.1 ${res.statusCode} ${res.statusMessage ?? ""}`];
            for (const [k, v] of Object.entries(res.headers)) {
                if (/^(connection|transfer-encoding|content-length|keep-alive)$/i.test(k) || v == null) continue;
                for (const vv of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${vv}`);
            }
            for (const [k, v] of Object.entries(extra)) lines.push(`${k}: ${v}`);
            lines.push("Connection: close");
            return lines.join("\r\n") + "\r\n\r\n";
        };

        if (isJson) {
            const chunks: Buffer[] = [];
            res.on("data", c => chunks.push(c));
            res.on("end", () => {
                const base = reverseBase(cfg.port);
                const body = Buffer.from(Buffer.concat(chunks).toString("utf8")
                    .replace(/https:\/\/([a-z0-9.-]+)\//gi, (m, h) => isDiscordHost(h) ? `${base}d/${h}/` : m));
                client.end(Buffer.concat([Buffer.from(head({ "Content-Length": body.length })), body]));
            });
        } else {
            const len = res.headers["content-length"];
            client.write(head(len ? { "Content-Length": len } : {}));
            res.pipe(client);
        }
        res.on("error", () => client.destroy());
    });

    if (!seenHosts.has("rev:" + host)) {
        seenHosts.add("rev:" + host);
        log(`updater -> ${host} (via bypass)`);
    }
}

async function handleHttp(client: net.Socket, head: string, rest: Buffer, cfg: DpiConfig) {
    const [requestLine, ...headers] = head.split("\r\n");
    const [method, rawUrl, version] = requestLine.split(" ");

    if (rawUrl.startsWith(REVERSE_PREFIX)) return handleReverse(client, method, rawUrl, headers, rest, cfg);

    // Plain HTTP (rare for Discord). Absolute-form request from Chromium.
    const url = new URL(rawUrl);

    const discord = isDiscordHost(url.hostname);
    if (!discord) stats.passthrough++;
    const ip = discord ? await resolve(url.hostname, cfg) : url.hostname;
    const upstream = net.connect({ host: ip, port: Number(url.port || 80) });
    upstream.setNoDelay(true);
    upstream.on("error", () => { }); // never let a socket error crash Discord's main process
    await new Promise<void>((res, rej) => { upstream.once("connect", res); upstream.once("error", rej); });

    // GoodbyeDPI -r / -m: mangle Host header casing, force one request per connection
    const outHeaders = headers
        .filter(h => !/^(proxy-)?connection:/i.test(h))
        .map(h => discord ? h.replace(/^host:\s*/i, "hoSt: ") : h);
    outHeaders.push("Connection: close");
    const out = Buffer.concat([
        Buffer.from(`${method} ${url.pathname}${url.search} ${version}\r\n${outHeaders.join("\r\n")}\r\n\r\n`, "latin1"),
        rest,
    ]);

    // split the request so "hoSt:" never sits in the same segment as the method line
    const cut = out.indexOf("hoSt:");
    await writeFragments(upstream, cut > 0 ? [out.subarray(0, cut + 2), out.subarray(cut + 2)] : [out]);
    pipeBoth(client, upstream);
}

let server: net.Server | null = null;

export function startProxy(cfg: DpiConfig) {
    if (server) return;
    stats.config = cfg;

    server = net.createServer(client => {
        stats.connections++;
        stats.active++;
        client.once("close", () => stats.active--);
        client.on("error", () => { });

        readHead(client)
            .then(({ head, rest }) => {
                const [method, target] = head.split(" ", 2);
                return method === "CONNECT"
                    ? handleConnect(client, target, rest, cfg)
                    : handleHttp(client, head, rest, cfg);
            })
            .catch(e => {
                fail(e);
                if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            });
    });

    server.on("error", fail);

    server.listen(cfg.port, "127.0.0.1", () => {
        stats.running = true;
        stats.port = cfg.port;
        stats.startedAt = Date.now();
        log(`DPI bypass proxy listening on 127.0.0.1:${cfg.port} (${cfg.splitMode}, DoH ${cfg.doh ? "on" : "off"})`);
    });
}
