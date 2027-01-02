import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

import type { AdapterCapabilities } from "./ChannelAdapter.js";

export interface WebhookVerifyResult {
    readonly ok: boolean;
    readonly statusCode: number;
    readonly reason?: string;
}

const DEFAULT_REPLAY_WINDOW_SEC = 300;

export const WEBHOOK_CAPABILITIES: AdapterCapabilities = Object.freeze({
    supportsTopics: true,
    supportsStreamingEdit: false,
    supportsButtons: false,
    supportsReactions: false,
    supportsAttachments: true,
    supportsTyping: false,
    maxMessageLength: 32_000,
    formatMode: "plain",
});

function readHeader(
    headers: Record<string, string | readonly string[] | undefined>,
    name: string,
): string | undefined {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() !== lower) continue;
        if (typeof v === "string") return v.trim() || undefined;
        if (Array.isArray(v) && typeof v[0] === "string") return v[0].trim() || undefined;
    }
    return undefined;
}

function safeEqualSecret(a: string, b: string): boolean {
    const digestA = createHash("sha256").update(a, "utf8").digest();
    const digestB = createHash("sha256").update(b, "utf8").digest();
    return timingSafeEqual(digestA, digestB);
}

function isPrivateIpv4(ip: string): boolean {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        return true;
    }
    const [a, b, c] = parts as [number, number, number, number];
    return (
        a === 0 ||
        a === 10 ||
        (a === 100 && b >= 64 && b <= 127) ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 0 && c === 0) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224
    );
}

function isPrivateOrLocalHost(hostname: string): boolean {
    const h = hostname
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/gu, "")
        .replace(/\.+$/u, "")
        .split("%")[0]!;
    if (!h || h === "localhost" || h.endsWith(".localhost")) return true;
    const family = isIP(h);
    if (family === 4) return isPrivateIpv4(h);
    if (family === 6) {
        if (h === "::" || h === "::1") return true;
        const v4Dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(h);
        if (v4Dotted) return isPrivateIpv4(v4Dotted[1]!);
        const v4Hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(h);
        if (v4Hex) {
            const hi = parseInt(v4Hex[1]!, 16);
            const lo = parseInt(v4Hex[2]!, 16);
            return isPrivateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
        }
        const first = parseInt(h.split(":")[0] || "0", 16);
        return (
            (first & 0xfe00) === 0xfc00 ||
            (first & 0xffc0) === 0xfe80 ||
            (first & 0xffc0) === 0xfec0 ||
            (first & 0xff00) === 0xff00
        );
    }
    return false;
}

export function assertSafeWebhookUrl(rawUrl: string): URL {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`Unsupported webhook URL scheme: ${parsed.protocol}`);
    }
    if (isPrivateOrLocalHost(parsed.hostname)) {
        throw new Error(`Refusing outbound webhook to private/loopback host: ${parsed.hostname}`);
    }
    return parsed;
}

export function signWebhookPayload(
    rawBytes: Buffer,
    secret: string,
    nowMs = Date.now(),
): { readonly timestamp: string; readonly signature: string } {
    const timestamp = String(Math.floor(nowMs / 1_000));
    const sig = createHmac("sha256", secret)
        .update(timestamp)
        .update(".")
        .update(rawBytes)
        .digest("hex");
    return { timestamp, signature: `sha256=${sig}` };
}

/**
 * Verify raw-byte HMAC-SHA256 signature and timestamp replay window.
 * Always verifies against exact raw request bytes (`rawBody: Buffer`), NEVER re-serialized JSON.
 */
export function verifyWebhookSignature(input: {
    readonly rawBody: Buffer;
    readonly headers: Record<string, string | readonly string[] | undefined>;
    readonly secret: string;
    readonly authMode?: "hmac" | "secret";
    readonly replayWindowSec?: number;
    readonly nowMs?: number;
}): WebhookVerifyResult {
    const sigHeader =
        readHeader(input.headers, "x-harness-signature-256") ??
        readHeader(input.headers, "x-webhook-signature-256") ??
        readHeader(input.headers, "x-hub-signature-256");
    const tsHeader =
        readHeader(input.headers, "x-harness-timestamp") ??
        readHeader(input.headers, "x-webhook-timestamp");
    const directSecret =
        readHeader(input.headers, "x-webhook-secret") ??
        readHeader(input.headers, "x-telegram-bot-api-secret-token") ??
        readHeader(input.headers, "x-harness-secret") ??
        readHeader(input.headers, "x-callback-secret");

    const mode = input.authMode ?? "hmac";
    if (mode === "hmac") {
        if (!sigHeader || !tsHeader) {
            return {
                ok: false,
                statusCode: 401,
                reason: "Missing required HMAC signature or timestamp header",
            };
        }
        const replayWindow = input.replayWindowSec ?? DEFAULT_REPLAY_WINDOW_SEC;
        let tsMs = Number.NaN;
        if (/^\d+$/u.test(tsHeader)) {
            const tsNum = Number(tsHeader);
            if (Number.isSafeInteger(tsNum) && tsNum > 0) {
                tsMs = tsNum > 1e12 ? tsNum : tsNum * 1_000;
            }
        } else if (/^\d{4}-\d{2}-\d{2}T/u.test(tsHeader)) {
            tsMs = Date.parse(tsHeader);
        }
        if (!Number.isFinite(tsMs)) {
            return { ok: false, statusCode: 400, reason: "Invalid webhook timestamp header" };
        }
        const nowMs = input.nowMs ?? Date.now();
        if (Math.abs(nowMs - tsMs) > replayWindow * 1_000) {
            return {
                ok: false,
                statusCode: 401,
                reason: "Webhook timestamp outside replay window",
            };
        }

        const cleanedSig = sigHeader.replace(/^(?:sha256=|v1=)/iu, "").toLowerCase();
        const hmacTimestamped = createHmac("sha256", input.secret)
            .update(tsHeader)
            .update(".")
            .update(input.rawBody)
            .digest("hex");
        if (safeEqualSecret(cleanedSig, hmacTimestamped)) {
            return { ok: true, statusCode: 200 };
        }
        return { ok: false, statusCode: 401, reason: "Invalid webhook HMAC signature" };
    }

    // Explicit direct-secret mode (e.g. Telegram secret_token or explicitly configured secret mode)
    if (directSecret && safeEqualSecret(directSecret, input.secret)) {
        return { ok: true, statusCode: 200 };
    }

    return { ok: false, statusCode: 401, reason: "Missing or invalid webhook authentication" };
}
