import { extname } from "node:path";
import { safeFetch } from "./Ssrf.mjs";
import { decodeBytes, parseHtmlToMarkdown, parsePdfToMarkdown, parseTextOrJson } from "./Parse.mjs";
import { stageFetchArtifact } from "./Staging.mjs";

const ARXIV_ABS_PATTERN =
    /^https?:\/\/(?:www\.)?arxiv\.org\/abs\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)\/?$/i;
const ARXIV_PDF_PATTERN =
    /^https?:\/\/(?:www\.)?arxiv\.org\/pdf\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)(?:\.pdf)?\/?$/i;

export function normalizeFetchTargets(rawUrl, format = "auto") {
    const absMatch = ARXIV_ABS_PATTERN.exec(rawUrl);
    if (absMatch) {
        const paperId = absMatch[1];
        if (format === "pdf") {
            return [`https://arxiv.org/pdf/${paperId}.pdf`];
        }
        return [
            `https://arxiv.org/html/${paperId}`,
            `https://arxiv.org/pdf/${paperId}.pdf`,
            rawUrl,
        ];
    }
    const pdfMatch = ARXIV_PDF_PATTERN.exec(rawUrl);
    if (pdfMatch && format !== "pdf") {
        const paperId = pdfMatch[1];
        return [`https://arxiv.org/html/${paperId}`, `https://arxiv.org/pdf/${paperId}.pdf`];
    }
    return [rawUrl];
}

function isPdfPayload(contentType, bytes, url) {
    if (contentType.toLowerCase().includes("application/pdf")) return true;
    if (
        bytes.byteLength >= 5 &&
        bytes[0] === 0x25 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x44 &&
        bytes[3] === 0x46 &&
        bytes[4] === 0x2d
    ) {
        return true;
    }
    try {
        return extname(new URL(url).pathname).toLowerCase() === ".pdf";
    } catch {
        return false;
    }
}

function sourceFilenameFor(contentType, isPdf, url) {
    if (isPdf) return "original.pdf";
    const lower = contentType.toLowerCase();
    if (lower.includes("html") || lower.includes("xhtml")) return "original.html";
    if (lower.includes("json")) return "original.json";
    if (lower.includes("xml") || lower.includes("rss") || lower.includes("atom"))
        return "original.xml";
    if (lower.includes("markdown")) return "original.md";
    try {
        const ext = extname(new URL(url).pathname).toLowerCase();
        if (ext && /^\.[a-z0-9]{1,8}$/u.test(ext)) return `original${ext}`;
    } catch {
        // Fallback below.
    }
    return "original.txt";
}

async function stageCachedFetch(workDir, cache, url, variant) {
    const cached = await cache.get(url, variant);
    if (!cached) return undefined;
    return await stageFetchArtifact(workDir, {
        ...cached.meta,
        markdown: cached.markdown,
        sourceBytes: cached.sourceBytes,
        sourceFilename: cached.sourceFilename,
        cached: true,
    });
}

export async function runCachedFetch(workDir, cache, args) {
    const rawUrl = typeof args?.url === "string" ? args.url.trim() : "";
    const variant = typeof args?.variant === "string" ? args.variant : "fetch:browser";
    if (!rawUrl || !cache) return null;
    return (await stageCachedFetch(workDir, cache, rawUrl, variant)) ?? null;
}

export async function runFetch(workDir, cache, args, options = {}) {
    const rawUrl = typeof args?.url === "string" ? args.url.trim() : "";
    if (!rawUrl) throw new Error("fetch requires a non-empty url.");
    const format = typeof args?.format === "string" ? args.format : "auto";
    const render = typeof args?.render === "string" ? args.render : "auto";
    const noCache = args?.noCache === true;
    const timeoutMs = Number.isSafeInteger(args?.timeoutMs)
        ? Math.max(1000, Math.min(60_000, args.timeoutMs))
        : 20_000;
    const maxBytes = Number.isSafeInteger(args?.maxBytes)
        ? Math.max(16 * 1024, Math.min(32 * 1024 * 1024, args.maxBytes))
        : 15 * 1024 * 1024;
    const allowPrivateHosts = Array.isArray(args?.allowPrivateHosts) ? args.allowPrivateHosts : [];

    const cacheVariant = `fetch:${format}`;
    if (!noCache && cache) {
        const cached =
            (await stageCachedFetch(workDir, cache, rawUrl, cacheVariant)) ??
            (render !== "http" && format !== "pdf"
                ? await stageCachedFetch(workDir, cache, rawUrl, "fetch:browser")
                : undefined);
        if (cached) return cached;
    }

    const targets = normalizeFetchTargets(rawUrl, format);
    let response;
    let lastError;
    for (let i = 0; i < targets.length; i += 1) {
        const target = targets[i];
        try {
            const candidate = await safeFetch(target, {
                allowPrivateHosts,
                fetch: options.fetch,
                lookup: options.lookup,
                maxBytes,
                signal: options.signal,
                timeoutMs,
            });
            if (candidate.status === 404 && i < targets.length - 1) {
                continue;
            }
            response = candidate;
            break;
        } catch (error) {
            lastError = error;
            if (i === targets.length - 1) throw error;
        }
    }
    if (!response) {
        throw lastError instanceof Error ? lastError : new Error(`Failed to fetch ${rawUrl}.`);
    }

    const pdf = isPdfPayload(response.contentType, response.bytes, response.finalUrl);
    let parsed;
    if (pdf) {
        parsed = await parsePdfToMarkdown(response.bytes, response.finalUrl);
    } else if (
        response.contentType.toLowerCase().includes("html") ||
        response.contentType.toLowerCase().includes("xhtml")
    ) {
        const html = decodeBytes(response.bytes, response.contentType);
        parsed = parseHtmlToMarkdown(html, response.finalUrl, response.status);
    } else {
        parsed = parseTextOrJson(response.bytes, response.contentType, response.finalUrl);
    }

    const sourceFilename = sourceFilenameFor(response.contentType, pdf, response.finalUrl);
    const fetchedAt = new Date().toISOString();
    const record = {
        url: rawUrl,
        finalUrl: response.finalUrl,
        status: response.status,
        contentType: response.contentType,
        title: parsed.title,
        byline: parsed.byline,
        siteName: parsed.siteName,
        excerpt: parsed.excerpt,
        parser: parsed.parser,
        pageCount: parsed.pageCount,
        fetchedAt,
        redirects: response.redirects,
        needsBrowser: parsed.needsBrowser,
        needsBrowserReason: parsed.needsBrowserReason,
        renderedByBrowser: false,
        cached: false,
        markdown: parsed.markdown,
        outline: parsed.outline,
        sourceBytes: response.bytes,
        sourceFilename,
    };

    if (
        !noCache &&
        cache &&
        response.status >= 200 &&
        response.status < 300 &&
        !parsed.needsBrowser
    ) {
        await cache
            .set(rawUrl, cacheVariant, {
                meta: {
                    url: record.url,
                    finalUrl: record.finalUrl,
                    status: record.status,
                    contentType: record.contentType,
                    title: record.title,
                    byline: record.byline,
                    siteName: record.siteName,
                    excerpt: record.excerpt,
                    parser: record.parser,
                    pageCount: record.pageCount,
                    fetchedAt: record.fetchedAt,
                    redirects: record.redirects,
                    needsBrowser: record.needsBrowser,
                    needsBrowserReason: record.needsBrowserReason,
                    renderedByBrowser: false,
                    outline: record.outline,
                },
                markdown: record.markdown,
                sourceBytes: record.sourceBytes,
                sourceFilename: record.sourceFilename,
            })
            .catch(() => {});
    }

    return await stageFetchArtifact(workDir, record);
}

export async function runStageRenderedHtml(workDir, cache, args) {
    const rawUrl = typeof args?.url === "string" ? args.url.trim() : "";
    const finalUrl =
        typeof args?.finalUrl === "string" && args.finalUrl.trim() ? args.finalUrl.trim() : rawUrl;
    const html = typeof args?.html === "string" ? args.html : "";
    const status = Number.isSafeInteger(args?.status) ? args.status : 200;
    if (!rawUrl || !html) throw new Error("stage-rendered-html requires url and html.");

    const parsed = parseHtmlToMarkdown(html, finalUrl, status);
    const title = (typeof args?.title === "string" && args.title.trim()) || parsed.title;
    const sourceBytes = new TextEncoder().encode(html);
    const fetchedAt = new Date().toISOString();

    const record = {
        url: rawUrl,
        finalUrl,
        status,
        contentType: "text/html; charset=utf-8",
        title,
        byline: parsed.byline,
        siteName: parsed.siteName,
        excerpt: parsed.excerpt,
        parser: parsed.parser,
        fetchedAt,
        redirects: Array.isArray(args?.redirects) ? args.redirects : [],
        needsBrowser: false,
        needsBrowserReason: undefined,
        renderedByBrowser: true,
        cached: false,
        markdown: parsed.markdown,
        outline: parsed.outline,
        sourceBytes,
        sourceFilename: "original.html",
    };

    if (cache && args?.noCache !== true && status >= 200 && status < 300) {
        await cache
            .set(rawUrl, "fetch:browser", {
                meta: {
                    url: record.url,
                    finalUrl: record.finalUrl,
                    status: record.status,
                    contentType: record.contentType,
                    title: record.title,
                    byline: record.byline,
                    siteName: record.siteName,
                    excerpt: record.excerpt,
                    parser: record.parser,
                    fetchedAt: record.fetchedAt,
                    redirects: record.redirects,
                    needsBrowser: false,
                    renderedByBrowser: true,
                    outline: record.outline,
                },
                markdown: record.markdown,
                sourceBytes,
                sourceFilename: "original.html",
            })
            .catch(() => {});
    }

    return await stageFetchArtifact(workDir, record);
}
