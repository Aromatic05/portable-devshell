import type { IncomingMessage, ServerResponse } from "node:http";

import {
    artifactErrorCodes,
    toRemoteErrorBody,
} from "@portable-devshell/shared";

import type { ArtifactHttpHost } from "../Api.js";
import type { ArtifactService } from "../Service.js";

const ROUTE_SUFFIX = "/artifacts/share";
const HTTP_CHUNK_BYTES = 512 * 1024;

interface ByteRange {
    end: number;
    start: number;
}

interface ArtifactHttpRouteOptions {
    publicBaseUrl?: string;
}

class UnsatisfiableRangeError extends Error {}

export class ArtifactHttpRoute {
    readonly #routeBase: string;
    readonly #service: ArtifactService;

    constructor(service: ArtifactService, options?: ArtifactHttpRouteOptions) {
        this.#service = service;
        this.#routeBase = artifactShareRoute(options?.publicBaseUrl);
    }

    install(server: ArtifactHttpHost): () => void {
        const path = `${this.#routeBase}/:token`;
        const removeHead = server.registerRawRoute(
            "head",
            path,
            async (request, response) => {
                await this.#handle(request, response, true);
            },
        );
        try {
            const removeGet = server.registerRawRoute(
                "get",
                path,
                async (request, response) => {
                    await this.#handle(request, response, false);
                },
            );
            return () => {
                removeGet();
                removeHead();
            };
        } catch (error) {
            removeHead();
            throw error;
        }
    }

    async #handle(
        request: IncomingMessage,
        response: ServerResponse,
        headOnly: boolean,
    ): Promise<void> {
        setSecurityHeaders(response);
        const token = readToken(request, this.#routeBase);
        if (token === undefined) {
            sendText(response, 404, "Artifact share was not found.");
            return;
        }

        let access;
        try {
            access = await this.#service.resolveShare(token);
        } catch (error) {
            sendShareError(response, error);
            return;
        }

        const totalBytes = access.share.bytes;
        const etag = shareEtag(access.share.blake3);
        const effectiveRangeHeader = resolveRangeHeader(
            request.headers.range,
            request.headers["if-range"],
            etag,
        );
        let range: ByteRange | undefined;
        try {
            range = parseRange(effectiveRangeHeader, totalBytes);
        } catch (error) {
            if (error instanceof UnsatisfiableRangeError) {
                response.statusCode = 416;
                response.setHeader("Content-Range", `bytes */${totalBytes}`);
                response.setHeader("Content-Length", "0");
                response.end();
                return;
            }
            throw error;
        }

        const start = range?.start ?? 0;
        const end = range?.end ?? Math.max(totalBytes - 1, 0);
        const length = totalBytes === 0 ? 0 : end - start + 1;
        // Full GETs and terminal Range responses (delivering the final byte)
        // consume one download from maxDownloads; prefix probes and earlier
        // chunks of a resumed download do not exhaust maxDownloads prematurely.
        const consumesQuota =
            range === undefined || (totalBytes > 0 && end === totalBytes - 1);
        if (headOnly) {
            response.statusCode = range === undefined ? 200 : 206;
            setDownloadHeaders(
                response,
                access.share,
                etag,
                range,
                start,
                end,
                totalBytes,
                length,
            );
            response.end();
            return;
        }

        try {
            access = await this.#service.beginShareDownload(token, {
                consumesQuota,
            });
        } catch (error) {
            sendShareError(response, error);
            return;
        }

        response.statusCode = range === undefined ? 200 : 206;
        setDownloadHeaders(
            response,
            access.share,
            etag,
            range,
            start,
            end,
            totalBytes,
            length,
        );
        const exclusiveEnd = length === 0 ? start : end + 1;
        let offset = start;
        let downloadFinished = false;
        let finalBytes: Buffer | undefined;
        try {
            while (offset < exclusiveEnd && length > 0) {
                if (
                    response.destroyed ||
                    (request.destroyed && !request.complete)
                ) {
                    throw new Error(
                        "Client disconnected before artifact download completed.",
                    );
                }
                const requested = Math.min(
                    HTTP_CHUNK_BYTES,
                    exclusiveEnd - offset,
                );
                const chunk = await readWhileConnected(response, (signal) =>
                    this.#service.readSharePayload(access, offset, requested, signal),
                );
                if (
                    chunk.offsetBytes !== offset ||
                    chunk.returnedBytes <= 0 ||
                    chunk.returnedBytes > requested ||
                    chunk.totalBytes !== totalBytes
                ) {
                    throw new Error(
                        "Artifact payload returned an invalid HTTP chunk.",
                    );
                }
                const bytes = Buffer.from(chunk.bytes);
                if (bytes.length !== chunk.returnedBytes) {
                    throw new Error(
                        "Artifact payload byte count does not match its content.",
                    );
                }
                const nextOffset = offset + bytes.length;
                if (nextOffset >= exclusiveEnd) {
                    finalBytes = bytes;
                    offset = nextOffset;
                    break;
                }
                if (!response.write(bytes)) {
                    await waitForDrain(response);
                }
                offset = nextOffset;
            }
            // A completed payload read is not a completed HTTP response. Keep
            // the quota reservation until the response actually finishes.
            await finishResponse(response, finalBytes, () => {
                // Register the durable completion synchronously in the HTTP
                // finish callback, before the host can finish shutting down.
                downloadFinished = true;
                return this.#service.finishShareDownload(
                    token,
                    true,
                    {
                        endBytes: exclusiveEnd,
                        range: range !== undefined,
                        startBytes: start,
                    },
                    { consumesQuota },
                );
            });
        } catch (error) {
            if (downloadFinished) {
                // The response has already finished. Persistence failure is
                // handled by the share service; never release the lease twice
                // or pretend an HTTP error can still be sent to the client.
                console.warn(
                    "Artifact download completion could not be recorded:",
                    error,
                );
                return;
            }
            if (response.destroyed) return;
            if (!response.headersSent) {
                sendShareError(response, error);
                return;
            }
            response.destroy(
                error instanceof Error ? error : new Error(String(error)),
            );
        } finally {
            if (!downloadFinished) {
                await this.#service
                    .finishShareDownload(token, false, undefined, {
                        consumesQuota,
                    })
                    .catch(() => undefined);
            }
        }
    }
}

function shareEtag(blake3: string): string {
    return `"blake3-${blake3}"`;
}

async function readWhileConnected<T>(
    response: ServerResponse,
    read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    const controller = new AbortController();
    let onClose!: () => void;
    const disconnected = new Promise<never>((_, reject) => {
        onClose = () => {
            const error = new Error(
                "Client disconnected before artifact download completed.",
            );
            reject(error);
            controller.abort(error);
        };
        response.once("close", onClose);
    });
    try {
        // Release through the handler's existing finally even if the Worker
        // has not settled the read or acknowledged its cancellation yet.
        return await Promise.race([disconnected, read(controller.signal)]);
    } finally {
        response.off("close", onClose);
    }
}

async function finishResponse(
    response: ServerResponse,
    bytes: Buffer | undefined,
    complete: () => Promise<void>,
): Promise<void> {
    if (response.destroyed)
        throw new Error(
            "Client disconnected before artifact download completed.",
        );
    await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
            response.off("finish", onFinish);
            response.off("close", onClose);
            response.off("error", onError);
        };
        const onFinish = () => {
            cleanup();
            try {
                resolve(complete());
            } catch (error) {
                reject(error);
            }
        };
        const onError = (error: Error) => {
            cleanup();
            reject(error);
        };
        const onClose = () => {
            if (response.writableFinished) onFinish();
            else
                onError(
                    new Error(
                        "Client disconnected before artifact download completed.",
                    ),
                );
        };
        response.once("finish", onFinish);
        response.once("close", onClose);
        response.once("error", onError);
        try {
            response.end(bytes);
        } catch (error) {
            cleanup();
            reject(error);
        }
    });
}

async function waitForDrain(response: ServerResponse): Promise<void> {
    if (response.destroyed) {
        throw new Error(
            "Client disconnected before artifact download completed.",
        );
    }
    await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
            cleanup();
            resolve();
        };
        const onClose = () => {
            cleanup();
            reject(
                new Error(
                    "Client disconnected before artifact download completed.",
                ),
            );
        };
        const cleanup = () => {
            response.off("drain", onDrain);
            response.off("close", onClose);
            response.off("error", onClose);
        };
        response.once("drain", onDrain);
        response.once("close", onClose);
        response.once("error", onClose);
    });
}
function resolveRangeHeader(
    rangeHeader: string | undefined,
    ifRangeHeader: string | string[] | undefined,
    etag: string,
): string | undefined {
    if (rangeHeader === undefined) {
        return undefined;
    }
    if (ifRangeHeader === undefined) {
        return rangeHeader;
    }
    const rawIfRange = Array.isArray(ifRangeHeader)
        ? ifRangeHeader[0]
        : ifRangeHeader;
    if (rawIfRange === undefined || rawIfRange.trim() !== etag) {
        return undefined;
    }
    return rangeHeader;
}

function setDownloadHeaders(
    response: ServerResponse,
    share: { downloadName: string; mediaType: string },
    etag: string,
    range: ByteRange | undefined,
    start: number,
    end: number,
    totalBytes: number,
    length: number,
): void {
    response.setHeader("Accept-Ranges", "bytes");
    response.setHeader("Content-Type", share.mediaType);
    response.setHeader(
        "Content-Disposition",
        contentDisposition(share.downloadName),
    );
    response.setHeader("ETag", etag);
    response.setHeader("Content-Length", String(length));
    if (range !== undefined) {
        response.setHeader(
            "Content-Range",
            `bytes ${start}-${end}/${totalBytes}`,
        );
    }
}

export function artifactShareRoute(publicBaseUrl?: string): string {
    if (publicBaseUrl === undefined) {
        return ROUTE_SUFFIX;
    }
    const url = new URL(publicBaseUrl);
    const basePath =
        url.pathname === "/" ? "" : url.pathname.replace(/\/+$/u, "");
    return `${basePath}${ROUTE_SUFFIX}`;
}

function readToken(
    request: IncomingMessage,
    routeBase: string,
): string | undefined {
    if (request.url === undefined) {
        return undefined;
    }
    try {
        const pathname = new URL(request.url, "http://localhost").pathname;
        const prefix = `${routeBase}/`;
        if (!pathname.startsWith(prefix)) {
            return undefined;
        }
        const encoded = pathname.slice(prefix.length);
        if (encoded.length === 0 || encoded.includes("/")) {
            return undefined;
        }
        const token = decodeURIComponent(encoded);
        return token.length > 0 ? token : undefined;
    } catch {
        return undefined;
    }
}

function parseRange(
    header: string | undefined,
    totalBytes: number,
): ByteRange | undefined {
    if (header === undefined) {
        return undefined;
    }
    const trimmed = header.trim();
    const unitMatch = /^bytes=(.+)$/iu.exec(trimmed);
    if (totalBytes <= 0 || unitMatch === null || trimmed.includes(",")) {
        throw new UnsatisfiableRangeError();
    }
    const value = unitMatch[1]!.trim();
    const match = /^(\d*)-(\d*)$/u.exec(value);
    if (match === null || (match[1] === "" && match[2] === "")) {
        throw new UnsatisfiableRangeError();
    }

    if (match[1] === "") {
        const suffixLength = Number(match[2]);
        if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
            throw new UnsatisfiableRangeError();
        }
        return {
            end: totalBytes - 1,
            start: Math.max(totalBytes - suffixLength, 0),
        };
    }

    const start = Number(match[1]);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) {
        throw new UnsatisfiableRangeError();
    }
    if (match[2] === "") {
        return { end: totalBytes - 1, start };
    }
    const requestedEnd = Number(match[2]);
    if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
        throw new UnsatisfiableRangeError();
    }
    return {
        end: Math.min(requestedEnd, totalBytes - 1),
        start,
    };
}

function contentDisposition(name: string): string {
    const fallback =
        name
            .replace(/[\r\n\\/"]/gu, "_")
            .replace(/[^\x20-\x7e]/gu, "_")
            .slice(0, 180) || "download";
    const encoded = encodeURIComponent(name).replace(
        /[!'()*]/gu,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function setSecurityHeaders(response: ServerResponse): void {
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
}

function sendShareError(response: ServerResponse, error: unknown): void {
    const body = toRemoteErrorBody(error);
    const status =
        body?.code === artifactErrorCodes.shareExpired ||
        body?.code === artifactErrorCodes.shareRevoked ||
        body?.code === artifactErrorCodes.shareExhausted
            ? 410
            : body?.code === artifactErrorCodes.shareNotFound
              ? 404
              : 500;
    const message =
        status === 410
            ? "Artifact share is no longer available."
            : status === 404
              ? "Artifact share was not found."
              : "Artifact download failed.";
    sendText(response, status, message);
}

function sendText(
    response: ServerResponse,
    status: number,
    message: string,
): void {
    const body = Buffer.from(`${message}\n`, "utf8");
    response.statusCode = status;
    response.setHeader("Content-Type", "text/plain; charset=utf-8");
    response.setHeader("Content-Length", String(body.length));
    response.end(body);
}
