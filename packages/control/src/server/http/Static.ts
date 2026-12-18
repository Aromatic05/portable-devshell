import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, relative, resolve, sep } from "node:path";

const STATIC_CSP =
    "default-src 'self'; base-uri 'none'; connect-src 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self'; style-src 'self'";

const MIME_TYPES: Readonly<Record<string, string>> = {
    ".avif": "image/avif",
    ".css": "text/css; charset=utf-8",
    ".gif": "image/gif",
    ".html": "text/html; charset=utf-8",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".otf": "font/otf",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ttf": "font/ttf",
    ".txt": "text/plain; charset=utf-8",
    ".wasm": "application/wasm",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".webp": "image/webp",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".xml": "application/xml",
};

function within(root: string, candidate: string): boolean {
    return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

export function applyStaticSecurityHeaders(res: ServerResponse, filePath?: string): void {
    res.setHeader("content-security-policy", STATIC_CSP);
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");
    if (filePath !== undefined) {
        res.setHeader(
            "cache-control",
            /(?:^|[/\\])assets[/\\].+\.[A-Za-z0-9]+$/u.test(filePath)
                ? "public, max-age=31536000, immutable"
                : "no-cache",
        );
    }
}

export interface ServeStaticOptions {
    awaitFinish?: boolean;
    directory: string;
    encodedRelativePath: string;
    onError?: (statusCode: 400 | 403 | 404) => void;
}

export async function serveContainedStaticFile(
    req: IncomingMessage,
    res: ServerResponse,
    options: ServeStaticOptions,
): Promise<void> {
    const fail = (statusCode: 400 | 403 | 404): void => {
        if (options.onError !== undefined) {
            options.onError(statusCode);
            return;
        }
        res.statusCode = statusCode;
        res.end();
    };
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
        res.setHeader("allow", "GET, HEAD");
        res.statusCode = 405;
        res.end();
        return;
    }
    let relativePath: string;
    try {
        relativePath = decodeURIComponent(options.encodedRelativePath);
        if (relativePath.includes("\0")) throw new URIError("NUL in static file path");
    } catch {
        fail(400);
        return;
    }
    try {
        const root = await realpath(resolve(options.directory));
        const candidate = resolve(root, relativePath.replace(/^\/+/, "") || "index.html");
        if (!within(root, candidate)) {
            fail(403);
            return;
        }
        let file = await realpath(candidate);
        if (!within(root, file)) {
            fail(403);
            return;
        }
        if ((await stat(file)).isDirectory()) file = await realpath(resolve(file, "index.html"));
        if (!within(root, file)) {
            fail(403);
            return;
        }
        const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        let closeHandle = true;
        try {
            if (
                process.platform === "linux" &&
                !within(root, await realpath(`/proc/self/fd/${handle.fd}`))
            ) {
                fail(403);
                return;
            }
            const info = await handle.stat();
            if (!info.isFile()) {
                fail(404);
                return;
            }
            res.statusCode = 200;
            res.setHeader(
                "content-type",
                MIME_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
            );
            applyStaticSecurityHeaders(res, relative(root, file));
            res.setHeader("content-length", info.size);
            if (method === "HEAD") {
                res.end();
                return;
            }
            const stream = handle.createReadStream({ autoClose: true });
            closeHandle = false;
            if (options.awaitFinish) {
                await new Promise<void>((resolveStream, rejectStream) => {
                    const done = (err?: Error) => {
                        stream.off("error", onError);
                        res.off("close", onClose);
                        res.off("finish", onFinish);
                        if (err) rejectStream(err);
                        else resolveStream();
                    };
                    const onError = (err: Error) => {
                        stream.destroy();
                        if (res.headersSent) {
                            res.destroy(err);
                            done();
                        } else done(err);
                    };
                    const onClose = () => {
                        stream.destroy();
                        done();
                    };
                    const onFinish = () => done();
                    stream.once("error", onError);
                    res.once("close", onClose);
                    res.once("finish", onFinish);
                    stream.pipe(res);
                });
            } else {
                stream.once("error", (error) => res.destroy(error));
                res.once("close", () => stream.destroy());
                stream.pipe(res);
            }
        } finally {
            if (closeHandle) await handle.close();
        }
    } catch (error) {
        if (res.headersSent) {
            res.destroy(error instanceof Error ? error : undefined);
            return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        fail(code === "EACCES" || code === "EPERM" || code === "ELOOP" ? 403 : 404);
    }
}
