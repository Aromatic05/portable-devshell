import {
    renderQrTerminal,
    type ControlMobilePairResult,
} from "@portable-devshell/shared";

import type { CliDispatchContext } from "../Dispatch.js";
import type { CliParsedCommand } from "../Parse.js";

export async function executeMobileCommand(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    if (command.kind !== "mobile") return false;
    const result = await context.clients.server.createMobilePair();
    context.writeValue(result, renderMobilePairText(result));
    return true;
}

export function renderMobilePairText(result: ControlMobilePairResult): string {
    const qr = renderQrTerminal(result.pairUri, { border: 2, ecLevel: "M" });
    const sourceLabel =
        result.source === "public"
            ? "public (auto WebRTC Direct / P2P / Relay)"
            : result.source === "lan"
              ? "LAN (same network)"
              : "local (loopback / adb reverse)";
    const lines = [
        "Scan this QR code in the Portable DevShell Android app:",
        "",
        qr,
        "",
        `Web URL:   ${result.url}`,
        `Endpoint:  ${sourceLabel}`,
        `Auth:      ${result.authMode}`,
    ];
    if (result.expiresAt !== undefined) {
        lines.push(`Expires:   ${result.expiresAt} (single-use pairing code)`);
    }
    if (result.source === "local") {
        lines.push(
            "Tip:       Enable an Access tunnel (e.g. cloudflared/frp) or set web.publicBaseUrl for remote mobile access.",
        );
    }
    lines.push(`Pair URI:  ${result.pairUri}`);
    return `${lines.join("\n")}\n`;
}
