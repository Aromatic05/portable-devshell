import { parseHTML } from "linkedom";
import { safeFetch } from "./Ssrf.mjs";
import { stageSearchArtifact } from "./Staging.mjs";

const EXA_MCP_ENDPOINT = "https://mcp.exa.ai/mcp";
const BRAVE_SEARCH_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
const DDGS_HTML_ENDPOINT = "https://html.duckduckgo.com/html/";
const BING_RSS_ENDPOINT = "https://www.bing.com/search";

const DEFAULT_CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000;

export class SearchCircuitBreaker {
    #openUntil = new Map();

    isOpen(backend, now = Date.now()) {
        const until = this.#openUntil.get(backend);
        if (until === undefined) return false;
        if (now >= until) {
            this.#openUntil.delete(backend);
            return false;
        }
        return true;
    }

    trip(backend, cooldownMs = DEFAULT_CIRCUIT_COOLDOWN_MS, now = Date.now()) {
        this.#openUntil.set(backend, now + cooldownMs);
    }

    reset(backend) {
        if (backend) this.#openUntil.delete(backend);
        else this.#openUntil.clear();
    }
}

export async function runSearch(workDir, args, options = {}) {
    const query = typeof args?.query === "string" ? args.query.trim() : "";
    if (!query) throw new Error("search requires a non-empty query.");
    const limit = Number.isSafeInteger(args?.limit) ? Math.max(1, Math.min(20, args.limit)) : 8;
    const requestedBackend = typeof args?.backend === "string" ? args.backend : "auto";
    const domains = normalizeDomainList(args?.domains);
    const excludeDomains = normalizeDomainList(args?.excludeDomains);
    const freshness = typeof args?.freshness === "string" ? args.freshness : undefined;
    const secrets = args?.secrets && typeof args.secrets === "object" ? args.secrets : {};
    const allowPrivateHosts = Array.isArray(args?.allowPrivateHosts) ? args.allowPrivateHosts : [];
    const breaker = options.breaker ?? new SearchCircuitBreaker();

    const effectiveQuery = buildQueryWithDomains(query, domains, excludeDomains);
    const chain = resolveBackendChain(requestedBackend, {
        braveApiKey: readNonEmpty(secrets.BRAVE_API_KEY),
        exaApiKey: readNonEmpty(secrets.EXA_API_KEY),
        searxngUrl: readNonEmpty(args?.searxngUrl) ?? readNonEmpty(secrets.SEARXNG_URL),
    });

    const attempts = [];
    let selectedBackend = chain[0] ?? "none";
    let finalResults = null;

    for (const backend of chain) {
        if (requestedBackend === "auto" && breaker.isOpen(backend)) {
            attempts.push({ backend, ok: false, skipped: true, reason: "circuit-breaker open" });
            continue;
        }
        const started = Date.now();
        try {
            const rawResults = await invokeSearchBackend(backend, {
                allowPrivateHosts,
                braveApiKey: readNonEmpty(secrets.BRAVE_API_KEY),
                exaApiKey: readNonEmpty(secrets.EXA_API_KEY),
                fetch: options.fetch,
                freshness,
                limit,
                lookup: options.lookup,
                query: effectiveQuery,
                searxngUrl: readNonEmpty(args?.searxngUrl) ?? readNonEmpty(secrets.SEARXNG_URL),
                signal: options.signal,
            });
            const normalized = normalizeSearchResults(
                rawResults,
                backend,
                domains,
                excludeDomains,
                limit,
            );
            attempts.push({
                backend,
                ok: true,
                count: normalized.length,
                durationMs: Date.now() - started,
            });
            if (normalized.length > 0 || requestedBackend !== "auto") {
                selectedBackend = backend;
                finalResults = normalized;
                break;
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (
                error?.status === 429 ||
                /\b429\b/u.test(message) ||
                /\brate limit/iu.test(message)
            ) {
                breaker.trip(backend);
            }
            attempts.push({
                backend,
                ok: false,
                durationMs: Date.now() - started,
                reason: message,
            });
            if (requestedBackend !== "auto") {
                throw new Error(`Search backend "${backend}" failed: ${message}`);
            }
        }
    }

    if (finalResults === null) {
        const summary = attempts.map((a) => `${a.backend}: ${a.reason ?? "0 results"}`).join("; ");
        throw new Error(`All web search backends failed or returned no results (${summary}).`);
    }

    const staged = await stageSearchArtifact(workDir, {
        query,
        backend: selectedBackend,
        fetchedAt: new Date().toISOString(),
        attempts,
        results: finalResults,
    });

    return {
        ...staged,
        results: finalResults,
    };
}

function resolveBackendChain(requested, config) {
    if (requested !== "auto") {
        if (!["searxng", "brave", "exa", "ddgs", "bing-rss"].includes(requested)) {
            throw new Error(`Unsupported search backend: ${requested}.`);
        }
        return [requested];
    }
    const chain = [];
    if (config.searxngUrl) chain.push("searxng");
    if (config.braveApiKey) chain.push("brave");
    chain.push("exa", "ddgs", "bing-rss");
    return chain;
}

async function invokeSearchBackend(backend, ctx) {
    switch (backend) {
        case "searxng":
            return await searchSearxng(ctx);
        case "brave":
            return await searchBrave(ctx);
        case "exa":
            return await searchExaMcp(ctx);
        case "ddgs":
            return await searchDuckDuckGoHtml(ctx);
        case "bing-rss":
            return await searchBingRss(ctx);
        default:
            throw new Error(`Unknown search backend: ${backend}`);
    }
}

async function searchSearxng(ctx) {
    if (!ctx.searxngUrl) throw new Error("SEARXNG_URL is not configured.");
    const url = new URL("/search", ctx.searxngUrl);
    url.searchParams.set("q", ctx.query);
    url.searchParams.set("format", "json");
    const response = await safeFetch(url.toString(), {
        allowPrivateHosts: ctx.allowPrivateHosts,
        fetch: ctx.fetch,
        headers: { accept: "application/json" },
        lookup: ctx.lookup,
        maxBytes: 4 * 1024 * 1024,
        signal: ctx.signal,
        timeoutMs: 10_000,
    });
    assertOkStatus(response, "searxng");
    const parsed = JSON.parse(new TextDecoder().decode(response.bytes));
    const list = Array.isArray(parsed?.results) ? parsed.results : [];
    return list.map((item) => ({
        title: String(item?.title ?? ""),
        url: String(item?.url ?? ""),
        snippet: String(item?.content ?? item?.snippet ?? ""),
        publishedAt: typeof item?.publishedDate === "string" ? item.publishedDate : undefined,
    }));
}

async function searchBrave(ctx) {
    if (!ctx.braveApiKey) throw new Error("BRAVE_API_KEY is not configured.");
    const url = new URL(BRAVE_SEARCH_ENDPOINT);
    url.searchParams.set("q", ctx.query);
    url.searchParams.set("count", String(ctx.limit));
    if (ctx.freshness) url.searchParams.set("freshness", ctx.freshness);
    const response = await safeFetch(url.toString(), {
        allowPrivateHosts: ctx.allowPrivateHosts,
        fetch: ctx.fetch,
        headers: {
            accept: "application/json",
            "x-subscription-token": ctx.braveApiKey,
        },
        lookup: ctx.lookup,
        maxBytes: 4 * 1024 * 1024,
        signal: ctx.signal,
        timeoutMs: 10_000,
    });
    assertOkStatus(response, "brave");
    const parsed = JSON.parse(new TextDecoder().decode(response.bytes));
    const list = Array.isArray(parsed?.web?.results) ? parsed.web.results : [];
    return list.map((item) => ({
        title: String(item?.title ?? ""),
        url: String(item?.url ?? ""),
        snippet: String(item?.description ?? ""),
        publishedAt: typeof item?.age === "string" ? item.age : undefined,
    }));
}

async function searchExaMcp(ctx) {
    const endpoint = ctx.exaApiKey
        ? `${EXA_MCP_ENDPOINT}?exaApiKey=${encodeURIComponent(ctx.exaApiKey)}`
        : EXA_MCP_ENDPOINT;
    const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
            name: "web_search_exa",
            arguments: {
                query: ctx.query,
                numResults: ctx.limit,
            },
        },
    });
    const response = await safeFetch(endpoint, {
        allowPrivateHosts: ctx.allowPrivateHosts,
        body,
        fetch: ctx.fetch,
        headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
        },
        lookup: ctx.lookup,
        maxBytes: 4 * 1024 * 1024,
        method: "POST",
        signal: ctx.signal,
        timeoutMs: 8_000,
    });
    assertOkStatus(response, "exa");
    const raw = new TextDecoder().decode(response.bytes);
    return parseExaMcpPayload(raw);
}

export function parseExaMcpPayload(raw) {
    let envelope;
    const trimmed = raw.trim();
    if (trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
        const dataLines = trimmed
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .filter(Boolean);
        for (let i = dataLines.length - 1; i >= 0; i -= 1) {
            try {
                envelope = JSON.parse(dataLines[i]);
                break;
            } catch {
                // Keep scanning earlier SSE frames.
            }
        }
    } else {
        envelope = JSON.parse(trimmed);
    }
    if (envelope?.error) {
        throw new Error(String(envelope.error.message ?? JSON.stringify(envelope.error)));
    }
    const contentBlocks = Array.isArray(envelope?.result?.content) ? envelope.result.content : [];
    const text = contentBlocks
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("\n\n");
    if (!text) return [];
    // Exa MCP returns structured text blocks separated by "Title: ... URL: ... Text: ..." or JSON.
    try {
        const asJson = JSON.parse(text);
        if (Array.isArray(asJson?.results)) {
            return asJson.results.map((item) => ({
                title: String(item?.title ?? ""),
                url: String(item?.url ?? ""),
                snippet: String(item?.text ?? item?.snippet ?? item?.highlights?.[0] ?? ""),
                publishedAt:
                    typeof item?.publishedDate === "string" ? item.publishedDate : undefined,
            }));
        }
    } catch {
        // Parse Exa's standard text format.
    }
    return parseExaTextResults(text);
}

function parseExaTextResults(text) {
    const blocks = text.split(/\n(?=Title:\s)/u);
    const results = [];
    for (const block of blocks) {
        const titleMatch = /^Title:\s*(.+)$/mu.exec(block);
        const urlMatch = /^URL:\s*(https?:\/\/\S+)$/mu.exec(block);
        if (!urlMatch) continue;
        const publishedMatch = /^Published(?:\s+Date)?:\s*(.+)$/mu.exec(block);
        const textIndex = block.search(/^Text:\s*/mu);
        const snippet =
            textIndex >= 0
                ? block
                      .slice(textIndex)
                      .replace(/^Text:\s*/u, "")
                      .trim()
                      .slice(0, 500)
                : "";
        results.push({
            title: titleMatch ? titleMatch[1].trim() : urlMatch[1].trim(),
            url: urlMatch[1].trim(),
            snippet,
            publishedAt: publishedMatch ? publishedMatch[1].trim() : undefined,
        });
    }
    return results;
}

async function searchDuckDuckGoHtml(ctx) {
    const url = new URL(DDGS_HTML_ENDPOINT);
    url.searchParams.set("q", ctx.query);
    const response = await safeFetch(url.toString(), {
        allowPrivateHosts: ctx.allowPrivateHosts,
        fetch: ctx.fetch,
        headers: {
            accept: "text/html",
        },
        lookup: ctx.lookup,
        maxBytes: 4 * 1024 * 1024,
        signal: ctx.signal,
        timeoutMs: 10_000,
    });
    assertOkStatus(response, "ddgs");
    const html = new TextDecoder().decode(response.bytes);
    return parseDuckDuckGoHtml(html);
}

export function parseDuckDuckGoHtml(html) {
    const { document } = parseHTML(html);
    const items = [];
    for (const node of document.querySelectorAll(".result")) {
        const link = node.querySelector("a.result__a") ?? node.querySelector("h2 a");
        if (!link) continue;
        const href = link.getAttribute("href") ?? "";
        const resolvedUrl = unwrapDuckDuckGoRedirect(href);
        if (!resolvedUrl) continue;
        const title = (link.textContent ?? "").replace(/\s+/g, " ").trim();
        const snippetNode = node.querySelector(".result__snippet");
        const snippet = (snippetNode?.textContent ?? "").replace(/\s+/g, " ").trim();
        items.push({ title: title || resolvedUrl, url: resolvedUrl, snippet });
    }
    return items;
}

function unwrapDuckDuckGoRedirect(href) {
    if (!href) return undefined;
    try {
        const parsed = new URL(
            href.startsWith("//") ? `https:${href}` : href,
            "https://duckduckgo.com",
        );
        const uddg = parsed.searchParams.get("uddg");
        if (uddg && /^https?:\/\//i.test(uddg)) return uddg;
        if (/^https?:\/\//i.test(parsed.toString()) && parsed.hostname !== "duckduckgo.com") {
            return parsed.toString();
        }
    } catch {
        // Ignore invalid links.
    }
    return undefined;
}

async function searchBingRss(ctx) {
    const url = new URL(BING_RSS_ENDPOINT);
    url.searchParams.set("q", ctx.query);
    url.searchParams.set("format", "rss");
    url.searchParams.set("count", String(ctx.limit));
    const response = await safeFetch(url.toString(), {
        allowPrivateHosts: ctx.allowPrivateHosts,
        fetch: ctx.fetch,
        headers: { accept: "application/rss+xml, application/xml, text/xml" },
        lookup: ctx.lookup,
        maxBytes: 4 * 1024 * 1024,
        signal: ctx.signal,
        timeoutMs: 10_000,
    });
    assertOkStatus(response, "bing-rss");
    const xml = new TextDecoder().decode(response.bytes);
    return parseBingRssXml(xml);
}

export function parseBingRssXml(xml) {
    const items = [];
    const itemMatches = xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi);
    for (const match of itemMatches) {
        const block = match[1];
        const title = decodeXmlEntities(extractTag(block, "title"));
        const link = decodeXmlEntities(extractTag(block, "link"));
        const snippet = decodeXmlEntities(extractTag(block, "description"));
        const publishedAt = decodeXmlEntities(extractTag(block, "pubDate")) || undefined;
        if (!link || !/^https?:\/\//i.test(link)) continue;
        items.push({ title: title || link, url: link, snippet, publishedAt });
    }
    return items;
}

function extractTag(block, tag) {
    const match = new RegExp(
        `<${tag}\\b[^>]*>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))<\\/${tag}>`,
        "i",
    ).exec(block);
    return (match?.[1] ?? match?.[2] ?? "").trim();
}

function decodeXmlEntities(text) {
    return text
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/\s+/g, " ")
        .trim();
}

function normalizeSearchResults(rawResults, source, domains, excludeDomains, limit) {
    const seen = new Set();
    const out = [];
    for (const raw of rawResults) {
        if (!raw || typeof raw.url !== "string") continue;
        let parsed;
        try {
            parsed = new URL(raw.url.trim());
        } catch {
            continue;
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
        const domain = parsed.hostname.toLowerCase().replace(/^www\./, "");
        if (domains.length > 0 && !domains.some((d) => domain === d || domain.endsWith(`.${d}`))) {
            continue;
        }
        if (excludeDomains.some((d) => domain === d || domain.endsWith(`.${d}`))) {
            continue;
        }
        const canonical = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "") || "/"}${parsed.search}`;
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        out.push({
            rank: out.length + 1,
            title: (raw.title || parsed.toString()).replace(/\s+/g, " ").trim(),
            url: parsed.toString(),
            snippet: (raw.snippet || "").replace(/\s+/g, " ").trim(),
            domain,
            ...(raw.publishedAt ? { publishedAt: raw.publishedAt } : {}),
            source,
        });
        if (out.length >= limit) break;
    }
    return out;
}

function normalizeDomainList(value) {
    if (!Array.isArray(value)) return [];
    return value
        .filter((item) => typeof item === "string")
        .map(
            (item) =>
                item
                    .trim()
                    .toLowerCase()
                    .replace(/^https?:\/\//, "")
                    .replace(/^www\./, "")
                    .split("/")[0],
        )
        .filter(Boolean);
}

function buildQueryWithDomains(query, domains, excludeDomains) {
    const parts = [query];
    if (domains.length === 1) parts.push(`site:${domains[0]}`);
    for (const domain of excludeDomains.slice(0, 4)) {
        parts.push(`-site:${domain}`);
    }
    return parts.join(" ");
}

function assertOkStatus(response, backend) {
    if (response.status >= 200 && response.status < 300) return;
    const error = new Error(`${backend} returned HTTP ${response.status}`);
    error.status = response.status;
    throw error;
}

function readNonEmpty(value) {
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
