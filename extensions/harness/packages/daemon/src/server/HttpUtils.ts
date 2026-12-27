import type { IncomingMessage } from "node:http";
import { gzipSync } from "node:zlib";

import type * as C from "@portable-devshell/harness-contracts";
import {
    DriverCapabilityError,
    constantTimeEqual,
    isRecord,
} from "@portable-devshell/harness-driver-core";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { RawData } from "ws";
import type { z } from "zod";

export { constantTimeEqual };

const BODY_TIMEOUT_MS = 15_000;
const JSON_GZIP_MIN_BYTES = 2048;

export const ERR_HTTP_STATUS: Readonly<Record<string, ContentfulStatusCode>> = {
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

export class BodyReadError extends Error {
    readonly statusCode: ContentfulStatusCode;
    readonly code: string;
    constructor(statusCode: ContentfulStatusCode, code: string, message: string) {
        super(message);
        this.name = "BodyReadError";
        this.statusCode = statusCode;
        this.code = code;
    }
}

export const headerStr = (req: IncomingMessage, name: string): string | undefined => {
    const raw = req.headers[name.toLowerCase()];
    const v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
};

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

export async function readBoundedBody(
    req: Request,
    maxBytes: number,
    options: { timeoutMs?: number; tooLargeCode?: string; tooLargeMessage?: string } = {},
): Promise<Buffer> {
    const code = options.tooLargeCode ?? "payload_too_large";
    const msg = options.tooLargeMessage ?? `Request body exceeds ${maxBytes} bytes.`;
    const rawLen = Number.parseInt(req.headers.get("content-length") ?? "", 10);
    if (Number.isFinite(rawLen) && rawLen > maxBytes) throw new BodyReadError(413, code, msg);
    if (!req.body) return Buffer.alloc(0);
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        void reader.cancel().catch(() => {});
    }, options.timeoutMs ?? BODY_TIMEOUT_MS);
    timer.unref?.();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if ((bytes += value.byteLength) > maxBytes) {
                void reader.cancel().catch(() => {});
                throw new BodyReadError(413, code, msg);
            }
            chunks.push(value);
        }
        if (timedOut) throw new BodyReadError(408, "request_timeout", "Request body timed out.");
        return Buffer.concat(chunks, bytes);
    } catch (err) {
        if (err instanceof BodyReadError) throw err;
        if (timedOut) throw new BodyReadError(408, "request_timeout", "Request body timed out.");
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

export function jsonRes(
    c: Context,
    payload: unknown,
    status: ContentfulStatusCode = 200,
    extra?: Readonly<Record<string, string>>,
): Response {
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const useGzip =
        raw.byteLength >= JSON_GZIP_MIN_BYTES &&
        acceptsEncoding(c.req.header("accept-encoding"), "gzip");
    const body = useGzip ? gzipSync(raw, { level: 1 }) : raw;
    return new Response(new Uint8Array(body), {
        status,
        headers: {
            "content-type": "application/json; charset=utf-8",
            "content-length": String(body.byteLength),
            "cache-control": "no-store",
            ...(useGzip ? { "content-encoding": "gzip", vary: "Accept-Encoding" } : {}),
            ...extra,
        },
    });
}

export const httpErr = (
    c: Context,
    status: ContentfulStatusCode,
    code: string,
    message: string,
    extra?: Readonly<Record<string, string>>,
): Response => jsonRes(c, { ok: false, code, message }, status, extra);

export async function readJsonOr400(
    c: Context,
    maxBytes = 4 * 1024 * 1024,
): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
    try {
        const raw = (await readBoundedBody(c.req.raw, maxBytes)).toString("utf8");
        return { ok: true, body: raw.trim() ? (JSON.parse(raw) as unknown) : {} };
    } catch (err) {
        return {
            ok: false,
            response: httpErr(
                c,
                400,
                "invalid_json",
                err instanceof SyntaxError ? "Invalid JSON request body." : errInfo(err).message,
            ),
        };
    }
}

export async function parseBody<T>(
    c: Context,
    schema: z.ZodType<T>,
    errCode = "invalid_request",
    fallbackMsg = "Request body must be a JSON object.",
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
    const r = await readJsonOr400(c);
    if (!r.ok) return r;
    const p = schema.safeParse(r.body);
    if (p.success) return { ok: true, data: p.data };
    const i = p.error.issues[0];
    const msg =
        i?.message && !i.message.startsWith("Invalid input")
            ? i.message
            : typeof i?.path[0] === "string"
              ? `Invalid field "${i.path[0]}".`
              : fallbackMsg;
    return { ok: false, response: httpErr(c, 400, errCode, msg) };
}

export async function runApi(
    c: Context,
    fn: () => Promise<unknown>,
    defaultStatus: ContentfulStatusCode = 400,
): Promise<Response> {
    try {
        return jsonRes(c, await fn(), 200);
    } catch (err) {
        const info = errInfo(err);
        return jsonRes(c, { ok: false, ...info }, ERR_HTTP_STATUS[info.code] ?? defaultStatus);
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

export const extractGatewayToken = (
    req: IncomingMessage | Request,
    url: URL,
): string | undefined => {
    const get = (k: string) =>
        req instanceof Request ? req.headers.get(k)?.trim() || undefined : headerStr(req, k);
    return (
        /^Bearer\s+(.+)$/iu.exec(get("authorization") ?? "")?.[1]?.trim() ||
        get("x-devshell-gateway-token") ||
        url.searchParams.get("token")?.trim() ||
        undefined
    );
};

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
