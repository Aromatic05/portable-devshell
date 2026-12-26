import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";

const JS_SHELL_MARKERS = [
    "please enable javascript",
    "you need to enable javascript",
    "enable javascript to run this app",
    "javascript is required",
    "javascript must be enabled",
    "checking your browser before accessing",
    "just a moment...",
    "attention required! | cloudflare",
    "verify you are human",
];

const SPA_ROOT_PATTERN = /<div\s+id=["'](?:root|app|__next|__nuxt)["'][^>]*>\s*<\/div>/i;
const DEFAULT_MAX_PDF_PAGES = 100;

export function decodeBytes(bytes, contentType = "") {
    const match = /;\s*charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType);
    if (match) {
        try {
            return new TextDecoder(match[1], { fatal: false }).decode(bytes);
        } catch {
            // Fall back to UTF-8 for unknown or unsupported charset labels.
        }
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export function parseMcpEnvelope(raw) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
        const dataLines = trimmed
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .filter(Boolean);
        for (let i = dataLines.length - 1; i >= 0; i -= 1) {
            try {
                return JSON.parse(dataLines[i]);
            } catch {
                // Keep scanning earlier SSE frames.
            }
        }
    }
    return JSON.parse(trimmed);
}

function createTurndown() {
    const td = new TurndownService({
        headingStyle: "atx",
        codeBlockStyle: "fenced",
        bulletListMarker: "-",
    });
    td.remove(["script", "style", "noscript", "iframe", "svg"]);
    return td;
}

export function extractOutlineFromMarkdown(markdown, maxEntries = 60) {
    const outline = [];
    let inFence = false;
    for (const line of markdown.split(/\r?\n/u)) {
        if (/^\s*```/u.test(line)) {
            inFence = !inFence;
            continue;
        }
        if (inFence) continue;
        const match = /^(#{1,4})\s+(.+?)\s*#*$/u.exec(line);
        if (!match) continue;
        const text = match[2].trim();
        if (!text) continue;
        outline.push({ level: match[1].length, text });
        if (outline.length >= maxEntries) break;
    }
    return outline;
}

function detectNeedsBrowser(rawHtml, extractedText, status) {
    const trimmedText = extractedText.trim();
    const lowerHtml = rawHtml.toLowerCase();
    const lowerText = trimmedText.toLowerCase();

    if (status === 403 || status === 503) {
        for (const marker of JS_SHELL_MARKERS) {
            if (lowerHtml.includes(marker) || lowerText.includes(marker)) {
                return {
                    needsBrowser: true,
                    reason: `HTTP ${status} anti-bot or JS challenge detected (${marker}).`,
                };
            }
        }
    }
    if (trimmedText.length < 400) {
        for (const marker of JS_SHELL_MARKERS) {
            if (lowerHtml.includes(marker) || lowerText.includes(marker)) {
                return {
                    needsBrowser: true,
                    reason: `Page appears to require JavaScript rendering (${marker}).`,
                };
            }
        }
    }
    const scriptCount = (rawHtml.match(/<script\b/gi) ?? []).length;
    if (trimmedText.length < 200 && scriptCount >= 2 && SPA_ROOT_PATTERN.test(rawHtml)) {
        return {
            needsBrowser: true,
            reason: "Empty client-side SPA root container with minimal static text.",
        };
    }
    if (trimmedText.length < 80 && rawHtml.length > 8_000 && scriptCount >= 3) {
        return {
            needsBrowser: true,
            reason: "Very low static text ratio compared to HTML/script payload.",
        };
    }
    return { needsBrowser: false, reason: undefined };
}

export function parseHtmlToMarkdown(html, url, status = 200) {
    const { document } = parseHTML(html);
    try {
        Object.defineProperty(document, "baseURI", { value: url, configurable: true });
    } catch {
        // Ignore if linkedom's baseURI is non-configurable in a given version.
    }

    const rawTitle = (document.querySelector("title")?.textContent ?? "").trim();
    let article = null;
    try {
        article = new Readability(document, { charThreshold: 80 }).parse();
    } catch {
        article = null;
    }

    const td = createTurndown();
    let title = (article?.title ?? rawTitle ?? "").trim();
    let byline = (article?.byline ?? "").trim() || undefined;
    let siteName = (article?.siteName ?? "").trim() || undefined;
    let excerpt = (article?.excerpt ?? "").trim() || undefined;
    let markdown = "";
    let plainText = "";

    if (article?.content) {
        markdown = td.turndown(article.content).trim();
        plainText = (article.textContent ?? "").trim();
    } else {
        const fallbackDoc = parseHTML(html).document;
        for (const node of fallbackDoc.querySelectorAll(
            "script, style, noscript, nav, footer, header, aside",
        )) {
            node.remove();
        }
        const root =
            fallbackDoc.querySelector("main") ??
            fallbackDoc.querySelector("article") ??
            fallbackDoc.body ??
            fallbackDoc.documentElement;
        const fallbackHtml = root?.innerHTML ?? "";
        markdown = fallbackHtml ? td.turndown(fallbackHtml).trim() : "";
        plainText = (root?.textContent ?? "").replace(/\s+/g, " ").trim();
    }

    markdown = normalizeMarkdown(markdown);
    if (!title) {
        const firstHeading = extractOutlineFromMarkdown(markdown, 1)[0]?.text;
        title = firstHeading || new URL(url).hostname;
    }

    const browserCheck = detectNeedsBrowser(html, plainText || markdown, status);
    const outline = extractOutlineFromMarkdown(markdown);

    return {
        parser: article?.content ? "readability+turndown" : "dom+turndown",
        title,
        byline,
        siteName,
        excerpt,
        markdown,
        textLength: (plainText || markdown).length,
        outline,
        needsBrowser: browserCheck.needsBrowser,
        needsBrowserReason: browserCheck.reason,
    };
}

export async function parsePdfToMarkdown(bytes, url, options = {}) {
    const maxPages =
        Number.isSafeInteger(options?.maxPages) && options.maxPages > 0
            ? options.maxPages
            : DEFAULT_MAX_PDF_PAGES;
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loadingTask = pdfjs.getDocument({
        data: new Uint8Array(bytes),
        useSystemFonts: true,
        disableFontFace: true,
        isEvalSupported: false,
        verbosity: 0,
    });
    const doc = await loadingTask.promise;
    try {
        const metadata = await doc.getMetadata().catch(() => null);
        const info = metadata?.info ?? {};
        const title =
            (typeof info.Title === "string" && info.Title.trim()) ||
            decodeURIComponent(new URL(url).pathname.split("/").pop() || "document.pdf");
        const author =
            typeof info.Author === "string" && info.Author.trim() ? info.Author.trim() : undefined;

        const sections = [];
        const outline = [];
        const pageLimit = Math.min(doc.numPages, maxPages);
        for (let pageNumber = 1; pageNumber <= pageLimit; pageNumber += 1) {
            const page = await doc.getPage(pageNumber);
            const textContent = await page.getTextContent();
            const lines = [];
            let currentLine = "";
            for (const item of textContent.items) {
                if (typeof item.str !== "string") continue;
                currentLine += item.str;
                if (item.hasEOL) {
                    lines.push(currentLine.trimEnd());
                    currentLine = "";
                } else if (item.str.length > 0 && !item.str.endsWith(" ")) {
                    currentLine += " ";
                }
            }
            if (currentLine.trim().length > 0) lines.push(currentLine.trimEnd());
            const pageText = lines
                .join("\n")
                .replace(/[ \t]+\n/g, "\n")
                .replace(/\n{3,}/g, "\n\n")
                .trim();
            outline.push({ level: 2, text: `Page ${pageNumber}` });
            sections.push(
                `## Page ${pageNumber}\n\n${pageText || "_(no extractable text on this page)_"}`,
            );
        }
        if (doc.numPages > pageLimit) {
            sections.push(
                `_Note: truncated after ${pageLimit} of ${doc.numPages} pages (maxPages=${maxPages})._`,
            );
        }
        const markdown = normalizeMarkdown(`# ${title}\n\n${sections.join("\n\n")}`);
        return {
            parser: "pdfjs-dist",
            title,
            byline: author,
            siteName: undefined,
            excerpt: undefined,
            pageCount: doc.numPages,
            markdown,
            textLength: markdown.length,
            outline,
            needsBrowser: false,
            needsBrowserReason: undefined,
        };
    } finally {
        await doc.destroy().catch(() => {});
    }
}

export function parseTextOrJson(bytes, contentType, url) {
    const rawText = decodeBytes(bytes, contentType);
    const lowerType = contentType.toLowerCase();
    const isJson = lowerType.includes("json");
    const isMarkdown = lowerType.includes("markdown") || /\.md$/i.test(new URL(url).pathname);
    let markdown;
    let parser;
    if (isJson) {
        parser = "json";
        try {
            const formatted = JSON.stringify(JSON.parse(rawText), null, 2);
            markdown = `\`\`\`json\n${formatted}\n\`\`\``;
        } catch {
            markdown = `\`\`\`\n${rawText}\n\`\`\``;
        }
    } else if (isMarkdown) {
        parser = "markdown";
        markdown = normalizeMarkdown(rawText);
    } else {
        parser = "text";
        markdown = normalizeMarkdown(rawText);
    }
    const outline = extractOutlineFromMarkdown(markdown);
    const title =
        outline[0]?.text ||
        decodeURIComponent(new URL(url).pathname.split("/").pop() || new URL(url).hostname);
    return {
        parser,
        title,
        byline: undefined,
        siteName: undefined,
        excerpt: undefined,
        markdown,
        textLength: rawText.length,
        outline,
        needsBrowser: false,
        needsBrowserReason: undefined,
    };
}

function normalizeMarkdown(value) {
    return value
        .replace(/\r\n/g, "\n")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}
