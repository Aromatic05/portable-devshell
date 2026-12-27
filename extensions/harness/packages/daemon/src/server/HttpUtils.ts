import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";

import type * as C from "@portable-devshell/harness-contracts";
import {
    DriverCapabilityError,
    constantTimeEqual,
    isRecord,
} from "@portable-devshell/harness-driver-core";
import type { RawData } from "ws";

export { constantTimeEqual };

const BODY_TIMEOUT_MS = 15_000;
const JSON_GZIP_MIN_BYTES = 2048;

export const ERR_HTTP_STATUS: Readonly<Record<string, number>> = {
    "thread.not_found": 404,
    "project.not_found": 404,
    "driver.not_found": 404,
    "bot.not_found": 404,
    "workspace.file_not_found": 404,
    "workspace.file_ambiguous": 409,
    "workspace.path_forbidden": 403,
    "workspace.symlink_forbidden": 403,
    "exec.busy": 409,
    "control.offline": 503,
};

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

export const headerStr = (req: IncomingMessage, name: string): string | undefined => {
    const v = firstHeader(req.headers, name);
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
};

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
    const timeoutMs = options.timeoutMs ?? BODY_TIMEOUT_MS;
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

export const errInfo = (err: unknown): { code: string; message: string } => {
    if (
        err instanceof Error &&
        err.name === "OrchestratorError" &&
        typeof (err as Error & { code?: unknown }).code === "string"
    ) {
        return { code: (err as Error & { code: string }).code, message: err.message };
    }
    if (err instanceof DriverCapabilityError) {
        return { code: "driver.capability_unsupported", message: err.message };
    }
    return { code: "command.failed", message: err instanceof Error ? err.message : String(err) };
};

export function acceptsEncoding(header: string | undefined, enc: "br" | "gzip"): boolean {
    if (!header) return false;
    for (const part of header.split(",")) {
        const [rawName, ...params] = part.trim().toLowerCase().split(";");
        if (rawName?.trim() !== enc) continue;
        const qParam = params.find((p) => p.trim().startsWith("q="));
        if (qParam) {
            const q = Number.parseFloat(qParam.split("=")[1] ?? "1");
            if (!Number.isFinite(q) || q <= 0) return false;
        }
        return true;
    }
    return false;
}

export function writeJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    acceptEncoding?: string,
): void {
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const useGzip =
        raw.byteLength >= JSON_GZIP_MIN_BYTES && acceptsEncoding(acceptEncoding, "gzip");
    const body = useGzip ? gzipSync(raw, { level: 1 }) : raw;
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": body.byteLength,
        "cache-control": "no-store",
        ...(useGzip ? { "content-encoding": "gzip", vary: "Accept-Encoding" } : {}),
    });
    res.end(body);
}

export const writeErr = (
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
): void => writeJson(res, status, { ok: false, code, message });

export async function readBodyOr400(
    req: IncomingMessage,
    res: ServerResponse,
    maxBytes = 4 * 1024 * 1024,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
    try {
        return {
            ok: true,
            body: await readJsonBody(req, {
                maxBytes,
                timeoutMs: BODY_TIMEOUT_MS,
                allowEmpty: true,
            }),
        };
    } catch (err) {
        writeErr(res, 400, "invalid_json", errInfo(err).message);
        return { ok: false };
    }
}

export async function runApi(
    res: ServerResponse,
    fn: () => Promise<unknown>,
    defaultStatus = 400,
    acceptEncoding?: string,
): Promise<void> {
    try {
        const payload = await fn();
        if (!res.headersSent) writeJson(res, 200, payload, acceptEncoding);
    } catch (err) {
        if (!res.headersSent) {
            const info = errInfo(err);
            writeJson(res, ERR_HTTP_STATUS[info.code] ?? defaultStatus, { ok: false, ...info });
        }
    }
}

export function isAllowedOrigin(req: IncomingMessage): boolean {
    const raw = headerStr(req, "origin");
    if (!raw) return true;
    try {
        const u = new URL(raw);
        const h = u.hostname.toLowerCase();
        if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]") return true;
        return Boolean(
            req.headers.host?.trim() &&
            u.host.toLowerCase() === req.headers.host.trim().toLowerCase(),
        );
    } catch {
        return false;
    }
}

export function extractGatewayToken(req: IncomingMessage, url: URL): string | undefined {
    const m = /^Bearer\s+(.+)$/iu.exec(headerStr(req, "authorization") ?? "");
    return (
        m?.[1]?.trim() ||
        headerStr(req, "x-devshell-gateway-token") ||
        url.searchParams.get("token")?.trim() ||
        undefined
    );
}

export function stripBasePrefix(pathname: string, basePath?: string): string {
    for (const p of [
        ...(basePath ? [basePath.replace(/\/+$/u, "")] : []),
        "/web/extensions/harness",
    ]) {
        if (!p || p === "/") continue;
        if (pathname === p) return "/";
        if (pathname.startsWith(`${p}/`)) return pathname.slice(p.length);
    }
    return pathname;
}

export const sanitizePrefix = (raw: string | undefined): string | undefined =>
    !raw || !raw.startsWith("/") || raw.startsWith("//") || /[\s<>"'`\\]/u.test(raw)
        ? undefined
        : raw.replace(/\/+$/u, "") || undefined;

export const rawToStr = (d: RawData): string =>
    typeof d === "string"
        ? d
        : Buffer.isBuffer(d)
          ? d.toString("utf8")
          : Array.isArray(d)
            ? Buffer.concat(d).toString("utf8")
            : Buffer.from(d).toString("utf8");

export const parseCursor = (v: unknown): C.ReplayCursor | undefined =>
    isRecord(v) &&
    typeof v.eventLogId === "string" &&
    v.eventLogId.length > 0 &&
    typeof v.seq === "number" &&
    Number.isInteger(v.seq) &&
    v.seq >= 0
        ? { eventLogId: v.eventLogId, seq: v.seq }
        : undefined;
