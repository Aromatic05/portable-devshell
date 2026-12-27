import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type * as C from "@portable-devshell/harness-contracts";
import { isRecord } from "@portable-devshell/harness-driver-core";
import type { Context } from "hono";

import * as H from "../HttpUtils.js";

const BODY_TIMEOUT_MS = 15_000;
const MAX_ATT_BYTES = 8 * 1024 * 1024;
const MAX_ATT_REQ_BYTES = 12 * 1024 * 1024;
const ATT_TOKEN_TTL_MS = 86_400_000;
export const SAFE_ATT_ID = /^[A-Za-z0-9-]+$/u;
const SAFE_MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/u;
const SAFE_INLINE_MIMES = new Set([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "text/plain",
]);

interface StoredAttachmentMeta {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly size: number;
}
const sanitizeMime = (raw: string): string => {
    const base =
        raw
            .replace(/[\r\n\0]+/gu, "")
            .split(";")[0]
            ?.trim()
            .toLowerCase() ?? "";
    return SAFE_MIME_RE.test(base) ? base : "application/octet-stream";
};
const sanitizeFilename = (raw: string): string =>
    raw
        .replace(/[\r\n\0"\\/;]+/gu, "_")
        .replace(/[^\x20-\x7e]+/gu, "_")
        .trim()
        .slice(0, 120) || "attachment";

export function signAttToken(
    gatewayToken: string | undefined,
    id: string,
    expMs = Date.now() + ATT_TOKEN_TTL_MS,
): string | undefined {
    if (!gatewayToken) return undefined;
    const exp = String(expMs);
    return `${exp}.${createHmac("sha256", gatewayToken).update(`att:${id}:${exp}`).digest("base64url")}`;
}
export function verifyAttToken(gatewayToken: string | undefined, id: string, raw: string): boolean {
    if (!gatewayToken) return true;
    const dot = raw.indexOf(".");
    if (dot <= 0 || dot === raw.length - 1) return false;
    const expStr = raw.slice(0, dot);
    if (!/^\d+$/u.test(expStr) || Number.parseInt(expStr, 10) <= Date.now()) return false;
    return H.constantTimeEqual(
        createHmac("sha256", gatewayToken).update(`att:${id}:${expStr}`).digest("base64url"),
        raw.slice(dot + 1),
    );
}
export async function handleAttachmentUpload(
    c: Context,
    dataDir: string,
    gatewayToken?: string,
): Promise<Response> {
    const contentType = c.req.header("content-type")?.trim() ?? "";
    const tooLargeMsg = `Attachment exceeds maximum size (${MAX_ATT_BYTES} bytes).`;
    let name: string;
    let rawMime: string;
    let buf: Buffer;
    if (/^application\/json(?:\s*;|$)/iu.test(contentType)) {
        const r = await H.readJsonOr400(c, MAX_ATT_REQ_BYTES);
        if (!r.ok) return r.response;
        const b = r.body;
        if (
            !isRecord(b) ||
            typeof b.name !== "string" ||
            !b.name.trim() ||
            typeof b.mimeType !== "string" ||
            !b.mimeType.trim() ||
            typeof b.dataBase64 !== "string"
        )
            return H.httpErr(
                c,
                400,
                "invalid_attachment",
                "POST /api/attachments requires name, mimeType, and dataBase64.",
            );
        buf = Buffer.from(b.dataBase64, "base64");
        if (buf.byteLength > MAX_ATT_BYTES)
            return H.httpErr(c, 413, "attachment_too_large", tooLargeMsg);
        name = b.name.trim();
        rawMime = b.mimeType;
    } else {
        const hdrName = c.req.header("x-attachment-name")?.trim();
        let decoded = hdrName;
        if (hdrName) {
            try {
                decoded = decodeURIComponent(hdrName);
            } catch {
                decoded = hdrName;
            }
        }
        name = (c.req.query("name") ?? decoded ?? "").trim() || "attachment";
        rawMime = c.req.query("mimeType")?.trim() || contentType || "application/octet-stream";
        try {
            buf = await H.readBoundedBody(c.req.raw, MAX_ATT_BYTES, {
                timeoutMs: BODY_TIMEOUT_MS,
                tooLargeCode: "attachment_too_large",
                tooLargeMessage: tooLargeMsg,
            });
        } catch (err) {
            if (err instanceof H.BodyReadError)
                return H.httpErr(
                    c,
                    err.statusCode,
                    err.code,
                    err.message,
                    err.statusCode === 413 ? { connection: "close" } : undefined,
                );
            return H.httpErr(c, 400, "invalid_attachment", H.errInfo(err).message);
        }
    }
    const id = randomUUID();
    const dir = join(dataDir, "attachments");
    await mkdir(dir, { recursive: true });
    const binPath = join(dir, `${id}.bin`);
    const meta: StoredAttachmentMeta = {
        id,
        name,
        mimeType: sanitizeMime(rawMime),
        size: buf.byteLength,
    };
    await Promise.all([
        writeFile(binPath, buf, { mode: 0o600 }),
        writeFile(join(dir, `${id}.json`), JSON.stringify(meta), { encoding: "utf8", mode: 0o600 }),
    ]);
    const prefix = H.sanitizePrefix(c.req.header("x-forwarded-prefix")?.trim()) ?? "";
    const tok = signAttToken(gatewayToken, id);
    const record: C.AttachmentRecord = {
        ...meta,
        path: binPath,
        url: tok
            ? `${prefix}/api/attachments/${id}?att=${encodeURIComponent(tok)}`
            : `${prefix}/api/attachments/${id}`,
    };
    return H.jsonRes(c, { attachment: record });
}
export async function handleAttachmentDownload(
    c: Context,
    dataDir: string,
    id: string,
): Promise<Response> {
    if (!SAFE_ATT_ID.test(id))
        return H.httpErr(c, 400, "invalid_attachment_id", "Invalid attachment id.");
    const dir = join(dataDir, "attachments");
    try {
        const [metaRaw, data] = await Promise.all([
            readFile(join(dir, `${id}.json`), "utf8"),
            readFile(join(dir, `${id}.bin`)),
        ]);
        const meta = JSON.parse(metaRaw) as StoredAttachmentMeta;
        const mime = sanitizeMime(meta.mimeType || "application/octet-stream");
        const headers: Record<string, string> = {
            "content-type": mime === "text/plain" ? "text/plain; charset=utf-8" : mime,
            "content-length": String(data.byteLength),
            "cache-control": "private, max-age=3600",
            "x-content-type-options": "nosniff",
            ...(!SAFE_INLINE_MIMES.has(mime)
                ? {
                      "content-disposition": `attachment; filename="${sanitizeFilename(meta.name)}"`,
                      "content-security-policy": "sandbox",
                  }
                : {}),
        };
        return new Response(new Uint8Array(data), { status: 200, headers });
    } catch {
        return H.httpErr(c, 404, "attachment.not_found", `Attachment "${id}" not found.`);
    }
}
