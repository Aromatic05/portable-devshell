import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";

import { isPathWithinRoot } from "@portable-devshell/harness-driver-core";

import { acceptsEncoding, headerStr } from "./HttpUtils.js";

const STATIC_COMPRESS_MIN_BYTES = 1024;
const STATIC_CACHE_MAX_ENTRIES = 128;
const STATIC_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const STATIC_CACHE_MAX_FILE_BYTES = 8 * 1024 * 1024;
const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);
const COMPRESSIBLE_EXTS = new Set([
    ".html",
    ".js",
    ".mjs",
    ".css",
    ".json",
    ".svg",
    ".txt",
    ".map",
]);
const MIME_TYPES: Readonly<Record<string, string>> = Object.fromEntries(
    ".html:text/html; charset=utf-8|.js:text/javascript; charset=utf-8|.mjs:text/javascript; charset=utf-8|.css:text/css; charset=utf-8|.json:application/json; charset=utf-8|.svg:image/svg+xml|.png:image/png|.jpg:image/jpeg|.jpeg:image/jpeg|.webp:image/webp|.ico:image/x-icon|.woff2:font/woff2|.woff:font/woff|.map:application/json; charset=utf-8|.txt:text/plain; charset=utf-8"
        .split("|")
        .map((e) => e.split(":") as [string, string]),
);

interface StaticCacheEntry {
    readonly mtimeMs: number;
    readonly raw: Buffer;
    br?: Buffer;
    gzip?: Buffer;
}

function injectBaseHref(html: string, baseHref: string): string {
    if (/<base\b/iu.test(html)) return html;
    const tag = `<base href="${baseHref}" />`;
    if (/<head\b[^>]*>/iu.test(html)) return html.replace(/<head\b[^>]*>/iu, (m) => `${m}${tag}`);
    if (/<html\b[^>]*>/iu.test(html))
        return html.replace(/<html\b[^>]*>/iu, (m) => `${m}<head>${tag}</head>`);
    return `${tag}${html}`;
}

export class StaticAssetServer {
    readonly #rootDir: string;
    readonly #cache = new Map<string, StaticCacheEntry>();
    #cacheBytes = 0;

    constructor(rootDir: string) {
        this.#rootDir = resolve(rootDir);
    }

    clear(): void {
        this.#cache.clear();
        this.#cacheBytes = 0;
    }

    async serve(
        req: IncomingMessage,
        route: string,
        headOnly: boolean,
        res: ServerResponse,
        fwdPrefix?: string,
    ): Promise<boolean> {
        const rel = route === "/" ? "index.html" : route.replace(/^\/+/u, "");
        const candidate = resolve(this.#rootDir, rel);
        if (!isPathWithinRoot(this.#rootDir, candidate)) return false;
        const statFile = (p: string) =>
            stat(p)
                .then((s) => (s.isFile() ? s : undefined))
                .catch(() => undefined);
        let target: string | undefined;
        let fileStat = await statFile(candidate);
        if (fileStat) {
            target = candidate;
        } else if (!extname(rel)) {
            const fb = join(this.#rootDir, "index.html");
            fileStat = await statFile(fb);
            if (fileStat) target = fb;
        }
        if (!target || !fileStat) return false;
        const ext = extname(target).toLowerCase();
        const cacheKey = ext === ".html" ? `${target}\0${fwdPrefix ?? ""}` : target;
        let entry = this.#cache.get(cacheKey);
        const cacheable = fileStat.size <= STATIC_CACHE_MAX_FILE_BYTES;
        if (entry && entry.mtimeMs === fileStat.mtimeMs) {
            this.#cache.delete(cacheKey);
            this.#cache.set(cacheKey, entry);
        } else {
            let raw: Buffer = await readFile(target);
            if (ext === ".html")
                raw = Buffer.from(
                    injectBaseHref(raw.toString("utf8"), fwdPrefix ? `${fwdPrefix}/` : "/"),
                    "utf8",
                );
            entry = { mtimeMs: fileStat.mtimeMs, raw };
            if (cacheable) this.#put(cacheKey, entry);
        }
        const compressible =
            COMPRESSIBLE_EXTS.has(ext) && entry.raw.byteLength >= STATIC_COMPRESS_MIN_BYTES;
        let encoding: "br" | "gzip" | undefined;
        let body = entry.raw;
        if (compressible) {
            const ae = headerStr(req, "accept-encoding");
            const wanted = acceptsEncoding(ae, "br")
                ? "br"
                : acceptsEncoding(ae, "gzip")
                  ? "gzip"
                  : undefined;
            if (wanted) {
                let compressed = entry[wanted];
                if (!compressed) {
                    compressed =
                        wanted === "br"
                            ? await brotliAsync(entry.raw, {
                                  params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
                              })
                            : await gzipAsync(entry.raw, { level: 6 });
                    entry[wanted] = compressed;
                    if (cacheable && this.#cache.get(cacheKey) === entry) {
                        this.#cacheBytes += compressed.byteLength;
                        this.#evict();
                    }
                }
                if (compressed.byteLength < entry.raw.byteLength) {
                    encoding = wanted;
                    body = compressed;
                }
            }
        }
        res.writeHead(200, {
            "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
            "content-length": body.byteLength,
            "cache-control": target.includes("/assets/")
                ? "public, max-age=31536000, immutable"
                : "no-cache",
            ...(compressible ? { vary: "Accept-Encoding" } : {}),
            ...(encoding ? { "content-encoding": encoding } : {}),
        });
        if (headOnly) res.end();
        else res.end(body);
        return true;
    }

    #entryBytes = (e: StaticCacheEntry): number =>
        e.raw.byteLength + (e.br?.byteLength ?? 0) + (e.gzip?.byteLength ?? 0);

    #evict(): void {
        while (
            this.#cache.size > STATIC_CACHE_MAX_ENTRIES ||
            this.#cacheBytes > STATIC_CACHE_MAX_BYTES
        ) {
            const oldestKey = this.#cache.keys().next().value as string | undefined;
            if (oldestKey === undefined) break;
            const evicted = this.#cache.get(oldestKey);
            this.#cache.delete(oldestKey);
            if (evicted) this.#cacheBytes -= this.#entryBytes(evicted);
        }
    }

    #put(key: string, entry: StaticCacheEntry): void {
        const prev = this.#cache.get(key);
        if (prev) {
            this.#cacheBytes -= this.#entryBytes(prev);
            this.#cache.delete(key);
        }
        this.#cache.set(key, entry);
        this.#cacheBytes += this.#entryBytes(entry);
        this.#evict();
    }
}
