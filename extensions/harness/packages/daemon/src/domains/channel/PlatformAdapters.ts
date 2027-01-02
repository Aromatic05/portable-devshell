import type { OneBotSocketLike } from "@portable-devshell/harness-bot";
import { assertSafeUrl } from "@portable-devshell/shared";
import { WebSocket } from "ws";

export function wrapWsSocket(ws: WebSocket): OneBotSocketLike {
    return {
        get isOpen() {
            return ws.readyState === WebSocket.OPEN;
        },
        send(data: string) {
            ws.send(data);
        },
        close(code?: number, reason?: string) {
            try {
                ws.close(code, reason);
            } catch {
                ws.terminate();
            }
        },
        onMessage(handler: (data: string) => void) {
            ws.on("message", (raw) => {
                const text =
                    typeof raw === "string"
                        ? raw
                        : Buffer.isBuffer(raw)
                          ? raw.toString("utf8")
                          : Array.isArray(raw)
                            ? Buffer.concat(raw).toString("utf8")
                            : Buffer.from(raw).toString("utf8");
                handler(text);
            });
        },
        onClose(handler: (code: number, reason: string) => void) {
            ws.on("close", (code, buf) => handler(code, buf.toString("utf8")));
        },
        onError(handler: (error: unknown) => void) {
            ws.on("error", (err) => handler(err));
        },
    };
}

export async function connectOneBotForwardWs(
    url: string,
    headers: Record<string, string>,
    timeoutMs = 15_000,
    allowPrivateNetwork = false,
): Promise<OneBotSocketLike> {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error(`Invalid OneBot WebSocket URL: "${url}"`);
    }
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
        throw new Error(`Unsupported OneBot WebSocket protocol: ${parsed.protocol}`);
    }
    if (!allowPrivateNetwork) {
        const httpEquivalent = parsed.toString().replace(/^ws/u, "http");
        await assertSafeUrl(httpEquivalent);
    }
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(parsed.toString(), { headers, handshakeTimeout: timeoutMs });
        let settled = false;
        const finish = (err?: unknown) => {
            if (settled) return;
            settled = true;
            if (err) {
                try {
                    ws.terminate();
                } catch {
                    // ignore
                }
                reject(err);
            } else {
                resolve(wrapWsSocket(ws));
            }
        };
        ws.once("open", () => finish());
        ws.once("error", (err) => finish(err));
        ws.once("close", (code) => finish(new Error(`OneBot WS closed before open (${code})`)));
    });
}
