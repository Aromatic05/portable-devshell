import type { IncomingHttpHeaders, IncomingMessage } from "node:http";

import { constantTimeEqual } from "@portable-devshell/harness-driver-core";

export { constantTimeEqual };

export class HttpBodyError extends Error {
    readonly statusCode: number;
    readonly code: string;

    constructor(statusCode: number, code: string, message: string) {
        super(message);
        this.name = "HttpBodyError";
        this.statusCode = statusCode;
        this.code = code;
    }
}

export function firstHeader(headers: IncomingHttpHeaders, name: string): string | undefined {
    const raw = headers[name.toLowerCase()];
    return Array.isArray(raw) ? raw[0] : raw;
}

export interface ReadRawBodyOptions {
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
    readonly tooLargeCode?: string;
    readonly tooLargeMessage?: string;
    readonly onTooLarge?: "destroy" | "pause";
}

export async function readRawBody(
    req: IncomingMessage,
    options: ReadRawBodyOptions = {},
): Promise<Buffer> {
    const maxBytes = options.maxBytes ?? 1_048_576;
    const timeoutMs = options.timeoutMs ?? 15_000;
    const tooLargeCode = options.tooLargeCode ?? "payload_too_large";
    const tooLargeMessage = options.tooLargeMessage ?? `Request body exceeds ${maxBytes} bytes.`;
    const onTooLarge = options.onTooLarge ?? "destroy";
    return await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        let settled = false;
        const finish = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onError);
            req.off("aborted", onAborted);
            fn();
        };
        const timer = setTimeout(() => {
            finish(() => {
                req.destroy();
                reject(new HttpBodyError(408, "request_timeout", "Request body timed out."));
            });
        }, timeoutMs);
        timer.unref?.();

        const onData = (chunk: Buffer | string): void => {
            const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            bytes += buf.byteLength;
            if (bytes > maxBytes) {
                finish(() => {
                    if (onTooLarge === "pause") req.pause();
                    else req.destroy();
                    reject(new HttpBodyError(413, tooLargeCode, tooLargeMessage));
                });
                return;
            }
            chunks.push(buf);
        };
        const onEnd = (): void => finish(() => resolve(Buffer.concat(chunks, bytes)));
        const onError = (err: Error): void => finish(() => reject(err));
        const onAborted = (): void =>
            finish(() => reject(new HttpBodyError(499, "client_aborted", "Request aborted.")));

        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
        req.on("aborted", onAborted);
    });
}

export interface ReadJsonBodyOptions {
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
    readonly allowEmpty?: boolean;
}

export async function readJsonBody(
    req: IncomingMessage,
    options: ReadJsonBodyOptions = {},
): Promise<unknown> {
    const raw = (
        await readRawBody(req, {
            ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        })
    ).toString("utf8");

    if (!raw.trim()) {
        if (options.allowEmpty) return {};
        throw new HttpBodyError(400, "invalid_json", "Empty JSON request body.");
    }
    try {
        return JSON.parse(raw) as unknown;
    } catch {
        throw new HttpBodyError(400, "invalid_json", "Invalid JSON request body.");
    }
}
