import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { JsonValue } from "../types/Json.js";

const DEFAULT_MAX_JSON_BODY_BYTES = 1024 * 1024;

export const Http = Object.freeze({
    constantTimeEquals(left: string, right: string): boolean {
        const leftBuffer = Buffer.from(left, "utf8");
        const rightBuffer = Buffer.from(right, "utf8");
        return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
    },
    readBearerToken(authorization: string | undefined): string | undefined {
        const match = /^Bearer\s+(.+)$/iu.exec(authorization ?? "");
        const token = match?.[1]?.trim();
        return token && token.length > 0 ? token : undefined;
    },
    readCookie(header: string | undefined, name: string): string | undefined {
        if (header === undefined) return undefined;
        for (const segment of header.split(";")) {
            const separator = segment.indexOf("=");
            if (separator < 0 || segment.slice(0, separator).trim() !== name) continue;
            const value = segment.slice(separator + 1).trim();
            return value.length === 0 ? undefined : value;
        }
        return undefined;
    },
    async readJsonBody(
        request: IncomingMessage,
        maxBytes = DEFAULT_MAX_JSON_BODY_BYTES,
    ): Promise<JsonValue> {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buffer.byteLength;
            if (size > maxBytes) throw new Error("Request body is too large.");
            chunks.push(buffer);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonValue;
    },
    sameEndpoint(
        left: { listenHost: string; listenPort: number },
        right: { listenHost: string; listenPort: number },
    ): boolean {
        return left.listenHost === right.listenHost && left.listenPort === right.listenPort;
    },
    writeJson(
        response: ServerResponse,
        statusCode: number,
        body: unknown,
        headers?: Record<string, string>,
    ): void {
        if (response.headersSent) {
            response.end();
            return;
        }
        const payload = JSON.stringify(body);
        response.statusCode = statusCode;
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.setHeader("Content-Length", Buffer.byteLength(payload));
        if (headers !== undefined) {
            for (const [k, v] of Object.entries(headers)) response.setHeader(k, v);
        }
        response.end(payload);
    },
    writeUpgradeError(
        socket: Duplex,
        statusCode: number,
        statusText: string,
        message?: string,
    ): void {
        const body = message === undefined ? "" : `${message}\n`;
        socket.end(
            `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
    },
});
