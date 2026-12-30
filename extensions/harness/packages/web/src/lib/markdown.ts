import DOMPurify from "dompurify";
import hljs from "highlight.js";
import katex from "katex";
import { Marked, type TokenizerAndRendererExtension } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import mermaid from "mermaid";

import type { ResolvedTheme } from "./theme.js";

let lastMermaidTheme: ResolvedTheme | undefined;
let mermaidSeq = 0;

export function ensureMermaidTheme(theme: ResolvedTheme): void {
    if (lastMermaidTheme === theme) return;
    lastMermaidTheme = theme;
    mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: theme === "dark" ? "dark" : "default",
        fontFamily: "var(--font-sans)",
    });
}

export async function renderMermaidSvg(
    source: string,
    theme: ResolvedTheme,
): Promise<
    { readonly ok: true; readonly svg: string } | { readonly ok: false; readonly error: string }
> {
    try {
        ensureMermaidTheme(theme);
        const { svg } = await mermaid.render(`harness_mmd_${++mermaidSeq}`, source.trim());
        return { ok: true, svg };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export const escapeHtml = (s: string): string =>
    s
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");

const HTML_SANITIZE_CFG = {
    USE_PROFILES: { html: true, mathMl: true },
    ADD_TAGS: ["video", "audio", "source", "svg", "path", "line", "rect", "g"],
    ADD_ATTR: [
        "target",
        "rel",
        "loading",
        "controls",
        "aria-hidden",
        "data-copy-code",
        "data-mermaid-id",
        "data-file-href",
        "data-media-url",
        "viewBox",
        "preserveAspectRatio",
        "d",
        "width",
        "height",
        "x",
        "y",
        "x1",
        "y1",
        "x2",
        "y2",
        "fill",
        "stroke",
        "stroke-width",
        "style",
    ],
};
const SVG_SANITIZE_CFG = { USE_PROFILES: { html: true, svg: true, svgFilters: true } };

export const sanitizeHtml = (html: string, allowSvg = false): string =>
    DOMPurify.sanitize(html, allowSvg ? SVG_SANITIZE_CFG : HTML_SANITIZE_CFG);

const CACHE_MAX_ENTRIES = 400;
const CACHE_MAX_SOURCE_CHARS = 200_000;
const hljsCache = new Map<string, string>();
const markdownCache = new Map<string, RenderedMarkdownResult>();

function cacheGet<V>(cache: Map<string, V>, key: string): V | undefined {
    const val = cache.get(key);
    if (val === undefined) return undefined;
    cache.delete(key);
    cache.set(key, val);
    return val;
}

function cacheSet<V>(cache: Map<string, V>, key: string, val: V): void {
    if (cache.has(key)) cache.delete(key);
    else if (cache.size >= CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, val);
}

export function highlightCodeHtml(code: string, lang?: string): string {
    const clean = lang?.trim().toLowerCase() ?? "";
    const cacheable = code.length <= CACHE_MAX_SOURCE_CHARS;
    const key = cacheable ? `${clean}\0${code}` : "";
    if (cacheable) {
        const hit = cacheGet(hljsCache, key);
        if (hit !== undefined) return hit;
    }
    let out: string;
    try {
        out =
            clean && hljs.getLanguage(clean)
                ? hljs.highlight(code, { language: clean, ignoreIllegals: true }).value
                : escapeHtml(code);
    } catch {
        out = escapeHtml(code);
    }
    if (cacheable) cacheSet(hljsCache, key, out);
    return out;
}

const IMAGE_RE = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico)(?:\?.*)?$/iu;
const UNSUP_RE =
    /\.(?:heic|heif|tiff?|psd|ai|eps|avi|mkv|mov|wmv|flv|pdf|docx?|xlsx?|pptx?)(?:\?.*)?$/iu;
const AUDIO_RE = /\.(?:mp3|wav|ogg|m4a|flac|aac)(?:\?.*)?$/iu;
const VIDEO_RE = /\.(?:mp4|webm)(?:\?.*)?$/iu;

export function classifyMediaUrl(
    url: string,
): "image" | "audio" | "video" | "unsupported" | "link" {
    if (url.startsWith("data:image/") || IMAGE_RE.test(url)) return "image";
    if (AUDIO_RE.test(url)) return "audio";
    if (VIDEO_RE.test(url)) return "video";
    return UNSUP_RE.test(url) ? "unsupported" : "link";
}

function renderKatexSafe(tex: string, displayMode: boolean): string {
    try {
        return katex.renderToString(tex.trim(), {
            displayMode,
            throwOnError: false,
            strict: "ignore",
        });
    } catch {
        return `<code>${escapeHtml(tex)}</code>`;
    }
}

const BLOCK_MATH_RE = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])(?:\n+|$)/u;
const INLINE_MATH_RE = /^(?:\\\(([^\n]+?)\\\)|\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d))/u;

const MATH_EXTS: readonly TokenizerAndRendererExtension[] = [
    {
        name: "blockMath",
        level: "block",
        start: (s) => /(?:\$\$|\\\[)/u.exec(s)?.index,
        tokenizer(s) {
            const m = BLOCK_MATH_RE.exec(s);
            return m
                ? { type: "blockMath", raw: m[0], text: (m[1] ?? m[2] ?? "").trim() }
                : undefined;
        },
        renderer: (tok) =>
            `<div class="harness-math-block">${renderKatexSafe(String(tok.text ?? ""), true)}</div>\n`,
    },
    {
        name: "inlineMath",
        level: "inline",
        start: (s) => /(?:\$|\\\()/u.exec(s)?.index,
        tokenizer(s) {
            const m = INLINE_MATH_RE.exec(s);
            return m
                ? { type: "inlineMath", raw: m[0], text: (m[1] ?? m[2] ?? "").trim() }
                : undefined;
        },
        renderer: (tok) => renderKatexSafe(String(tok.text ?? ""), false),
    },
];

export interface RenderedMarkdownResult {
    readonly html: string;
    readonly mermaidBlocks: readonly { readonly id: string; readonly source: string }[];
}

let activeMermaidBlocks: { readonly id: string; readonly source: string }[] = [];
let activeCopyLabel = "Copy";

const SHARED_MARKED = new Marked(markedCjkFriendly());
SHARED_MARKED.setOptions({ gfm: true, breaks: true });
SHARED_MARKED.use({
    extensions: [...MATH_EXTS],
    renderer: {
        code({ text, lang }) {
            const norm = (lang ?? "").trim().split(/\s+/u)[0]?.toLowerCase() ?? "";
            if (norm === "mermaid") {
                const id = `mmd-slot-${activeMermaidBlocks.length}`;
                activeMermaidBlocks.push({ id, source: text });
                return `<div class="harness-mermaid-slot" data-mermaid-id="${id}"></div>`;
            }
            const lbl = norm || "text";
            return `<div class="harness-code-block"><div class="harness-code-header"><span class="harness-code-lang">${escapeHtml(lbl)}</span><button type="button" class="harness-code-copy" data-copy-code="${encodeURIComponent(text)}">${escapeHtml(activeCopyLabel)}</button></div><pre><code class="hljs language-${escapeHtml(lbl)}">${highlightCodeHtml(text, norm)}</code></pre></div>`;
        },
        image({ href, title, text }) {
            const url = href ?? "";
            const alt = escapeHtml(text || title || "image");
            if (url.startsWith("file://"))
                return `<span class="harness-file-media" title="${escapeHtml(url)}">📎 ${alt || escapeHtml(url.slice(7))}</span>`;
            const kind = classifyMediaUrl(url);
            if (kind === "unsupported")
                return `<div class="harness-media-unsupported" data-media-url="${escapeHtml(url)}">⚠ ${alt} (${escapeHtml(url)})</div>`;
            if (kind === "video")
                return `<video class="harness-md-media" controls src="${escapeHtml(url)}"></video>`;
            if (kind === "audio")
                return `<audio class="harness-md-audio" controls src="${escapeHtml(url)}"></audio>`;
            return `<img class="harness-md-img" src="${escapeHtml(url)}" alt="${alt}" loading="lazy" />`;
        },
        link({ href, title, tokens }) {
            const url = href ?? "";
            const label = this.parser.parseInline(tokens);
            if (url.startsWith("file://"))
                return `<span class="harness-file-link" data-file-href="${escapeHtml(url)}" title="${escapeHtml(url.slice(7))}">${label}</span>`;
            return `<a href="${escapeHtml(url)}"${title ? ` title="${escapeHtml(title)}"` : ""} target="_blank" rel="noopener noreferrer">${label}</a>`;
        },
    },
});

export function renderMarkdownToHtml(source: string, copyLabel = "Copy"): RenderedMarkdownResult {
    const cacheable = source.length <= CACHE_MAX_SOURCE_CHARS;
    const cacheKey = cacheable ? `${copyLabel}\0${source}` : "";
    if (cacheable) {
        const hit = cacheGet(markdownCache, cacheKey);
        if (hit !== undefined) return hit;
    }
    const mermaidBlocks: { readonly id: string; readonly source: string }[] = [];
    const prevBlocks = activeMermaidBlocks;
    const prevCopyLabel = activeCopyLabel;
    activeMermaidBlocks = mermaidBlocks;
    activeCopyLabel = copyLabel;
    let html: string;
    try {
        html = sanitizeHtml(SHARED_MARKED.parse(source, { async: false }), false);
    } finally {
        activeMermaidBlocks = prevBlocks;
        activeCopyLabel = prevCopyLabel;
    }
    const result: RenderedMarkdownResult = { html, mermaidBlocks };
    if (cacheable) cacheSet(markdownCache, cacheKey, result);
    return result;
}
