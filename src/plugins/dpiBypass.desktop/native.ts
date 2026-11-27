/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Dpiscord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { stats } from "@main/dpiscord/proxy";

export function getStatus() {
    return { ...stats, config: stats.config && { ...stats.config } };
}
