/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Dpiscord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Dpiscord: tweaks to Discord's native modules, applied wherever they get require()d
// (main process and preload).
//
// discord_utils tries to install the "Discord System Helper" Windows service (elevated)
// when it isn't present. For this side-by-side copy that would fail with a "path does not
// exist" dialog, or worse, register a second DiscordSystemHelper service that clashes with
// a normal Discord install. Report it as not installable and turn the install calls into
// no-ops. The helper only powers optional extras (game perf overlay stats, elevated keybinds).

function patchDiscordUtils(utils: any) {
    if (!utils || utils.__dpiscordPatched) return utils;
    utils.__dpiscordPatched = true;

    const noop = (ret: any) => () => ret;
    const overrides: Record<string, () => any> = {
        canSystemServiceBeInstalled: noop(false),
        doesSystemServiceHaveUpdate: noop(false),
        installSystemService: noop(Promise.resolve(false)),
        updateSystemService: noop(Promise.resolve(false)),
        toolServiceSetAllowed: () => utils.__origToolServiceSetAllowed?.(false),
        inputEventServiceSetAllowed: () => utils.__origInputEventServiceSetAllowed?.(false),
    };
    utils.__origToolServiceSetAllowed = utils.toolServiceSetAllowed;
    utils.__origInputEventServiceSetAllowed = utils.inputEventServiceSetAllowed;

    for (const [name, fn] of Object.entries(overrides)) {
        if (typeof utils[name] === "function") utils[name] = fn;
    }
    // Make sure nothing that was already allowed keeps the helper alive
    try { utils.__origToolServiceSetAllowed?.(false); } catch { }
    try { utils.__origInputEventServiceSetAllowed?.(false); } catch { }
    return utils;
}

export function installDpiscordNativeHooks() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Module = require("module");
    if (Module.__dpiscordHooked) return;
    Module.__dpiscordHooked = true;

    const origLoad = Module._load;
    Module._load = function (request: string, parent: any, isMain: boolean) {
        const exports = origLoad.apply(this, arguments);
        try {
            if (/discord_utils([\\/](index(\.js)?)?)?$/i.test(request)
                || /discord_utils[\\/]discord_utils[\\/]?(index\.js)?$/i.test(Module._resolveFilename(request, parent, isMain)))
                return patchDiscordUtils(exports);
        } catch { }
        return exports;
    };
}
