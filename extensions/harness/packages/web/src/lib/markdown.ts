import DOMPurify from "dompurify";
import type { LanguageFn } from "highlight.js";
import hljs from "highlight.js/lib/core";
import { Marked, type TokenizerAndRendererExtension } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";

import type { ResolvedTheme } from "./theme.js";

type KatexModule = typeof import("katex").default;

const HLJS_LOADERS: Readonly<Record<string, () => Promise<{ readonly default: LanguageFn }>>> = {
    bash: () => import("highlight.js/lib/languages/bash"),
    c: () => import("highlight.js/lib/languages/c"),
    cpp: () => import("highlight.js/lib/languages/cpp"),
    csharp: () => import("highlight.js/lib/languages/csharp"),
    css: () => import("highlight.js/lib/languages/css"),
    diff: () => import("highlight.js/lib/languages/diff"),
    dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
    go: () => import("highlight.js/lib/languages/go"),
    graphql: () => import("highlight.js/lib/languages/graphql"),
    ini: () => import("highlight.js/lib/languages/ini"),
    java: () => import("highlight.js/lib/languages/java"),
    javascript: () => import("highlight.js/lib/languages/javascript"),
    json: () => import("highlight.js/lib/languages/json"),
    kotlin: () => import("highlight.js/lib/languages/kotlin"),
    less: () => import("highlight.js/lib/languages/less"),
    lua: () => import("highlight.js/lib/languages/lua"),
    makefile: () => import("highlight.js/lib/languages/makefile"),
    markdown: () => import("highlight.js/lib/languages/markdown"),
    nginx: () => import("highlight.js/lib/languages/nginx"),
    php: () => import("highlight.js/lib/languages/php"),
    plaintext: () => import("highlight.js/lib/languages/plaintext"),
    protobuf: () => import("highlight.js/lib/languages/protobuf"),
    python: () => import("highlight.js/lib/languages/python"),
    ruby: () => import("highlight.js/lib/languages/ruby"),
    rust: () => import("highlight.js/lib/languages/rust"),
    scss: () => import("highlight.js/lib/languages/scss"),
    shell: () => import("highlight.js/lib/languages/shell"),
    sql: () => import("highlight.js/lib/languages/sql"),
    swift: () => import("highlight.js/lib/languages/swift"),
    typescript: () => import("highlight.js/lib/languages/typescript"),
    xml: () => import("highlight.js/lib/languages/xml"),
    yaml: () => import("highlight.js/lib/languages/yaml"),
};

const HLJS_ALIASES: Readonly<Record<string, string>> = {
    ts: "typescript",
    tsx: "typescript",
    mts: "typescript",
    cts: "typescript",
    js: "javascript",
    jsx: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    py: "python",
    sh: "bash",
    zsh: "bash",
    yml: "yaml",
    html: "xml",
    htm: "xml",
    svg: "xml",
    toml: "ini",
    md: "markdown",
    mdx: "markdown",
    txt: "plaintext",
    text: "plaintext",
    rs: "rust",
    cs: "csharp",
    rb: "ruby",
    kt: "kotlin",
    "c++": "cpp",
    cc: "cpp",
    cxx: "cpp",
    h: "c",
    hpp: "cpp",
    docker: "dockerfile",
    gql: "graphql",
    patch: "diff",
    proto: "protobuf",
    make: "makefile",
    mk: "makefile",
};

let hljsVersion = 0;
const hljsLoading = new Set<string>();
const hljsListeners = new Set<() => void>();

export const getHljsVersion = (): number => hljsVersion;
export const subscribeHljs = (fn: () => void): (() => void) => {
    hljsListeners.add(fn);
    return () => {
        hljsListeners.delete(fn);
    };
};

function resolveHljsLang(lang?: string): string {
    const clean = lang?.trim().toLowerCase() ?? "";
    return clean ? (Object.hasOwn(HLJS_ALIASES, clean) ? HLJS_ALIASES[clean]! : clean) : "";
}

export function guessLanguageFromPath(path: string): string | undefined {
    const leaf = path.replace(/\\/gu, "/").split("/").pop()?.toLowerCase() ?? "";
    if (leaf === "dockerfile" || leaf === "makefile") return leaf;
    const dot = leaf.lastIndexOf(".");
    if (dot <= 0) return undefined;
    const canonical = resolveHljsLang(leaf.slice(dot + 1));
    return canonical && Object.hasOwn(HLJS_LOADERS, canonical) ? canonical : undefined;
}

export function isHljsLanguagePending(lang?: string): boolean {
    const canonical = resolveHljsLang(lang);
    return Boolean(
        canonical && Object.hasOwn(HLJS_LOADERS, canonical) && !hljs.getLanguage(canonical),
    );
}

function requestHljsLanguage(canonical: string): void {
    if (hljsLoading.has(canonical) || hljs.getLanguage(canonical)) return;
    if (!Object.hasOwn(HLJS_LOADERS, canonical)) return;
    const loader = HLJS_LOADERS[canonical]!;
    hljsLoading.add(canonical);
    void loader()
        .then((mod) => {
            hljs.registerLanguage(canonical, mod.default);
            hljsCache.clear();
            markdownCache.clear();
            hljsVersion += 1;
            for (const fn of hljsListeners) fn();
        })
        .catch(() => {
            hljsLoading.delete(canonical);
        });
}

let lastMermaidTheme: ResolvedTheme | undefined;
let mermaidSeq = 0;
let activeMathNonce = "";
let loadedKatex: KatexModule | null = null;
let katexLoadPromise: Promise<KatexModule> | null = null;

function generateMathNonce(): string {
    if (typeof globalThis.crypto?.getRandomValues === "function") {
        const bytes = new Uint8Array(12);
        globalThis.crypto.getRandomValues(bytes);
        let hex = "";
        for (const b of bytes) hex += b.toString(16).padStart(2, "0");
        return hex;
    }
    return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export const isKatexLoaded = (): boolean => loadedKatex !== null;

export function loadKatex(): Promise<KatexModule> {
    if (loadedKatex) return Promise.resolve(loadedKatex);
    katexLoadPromise ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")])
        .then(([mod]) => {
            loadedKatex = mod.default;
            markdownCache.clear();
            return loadedKatex;
        })
        .catch((err) => {
            katexLoadPromise = null;
            throw err;
        });
    return katexLoadPromise;
}

export async function renderMermaidSvg(
    source: string,
    theme: ResolvedTheme,
): Promise<
    { readonly ok: true; readonly svg: string } | { readonly ok: false; readonly error: string }
> {
    try {
        const { default: mermaid } = await import("mermaid");
        if (lastMermaidTheme !== theme) {
            lastMermaidTheme = theme;
            mermaid.initialize({
                startOnLoad: false,
                securityLevel: "strict",
                theme: theme === "dark" ? "dark" : "default",
                fontFamily: "var(--font-sans)",
            });
        }
        const { svg } = await mermaid.render(`harness_mmd_${++mermaidSeq}`, source.trim());
        return { ok: true, svg: DOMPurify.sanitize(svg, MERMAID_SVG_SANITIZE_CFG) };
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

const FORBID_ACTIVE_TAGS = ["script", "iframe", "object", "embed"];
const FORBID_TAGS = ["style", ...FORBID_ACTIVE_TAGS];

const HTML_SANITIZE_CFG = {
    USE_PROFILES: { html: true, mathMl: true },
    ALLOW_DATA_ATTR: false,
    FORBID_TAGS,
    FORBID_ATTR: ["style"],
    ADD_TAGS: ["video", "audio", "source", "svg", "path", "line", "rect", "g"],
    ADD_ATTR: [
        "target",
        "rel",
        "loading",
        "controls",
        "aria-hidden",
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
    ],
};

const SVG_SANITIZE_CFG = {
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
    ALLOW_DATA_ATTR: false,
    FORBID_TAGS,
    FORBID_ATTR: ["style"],
};

// Mermaid strict mode emits #id-scoped <style> and inline node styles; strip only active/embedded tags.
const MERMAID_SVG_SANITIZE_CFG = {
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
    FORBID_TAGS: FORBID_ACTIVE_TAGS,
};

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
    const canonical = resolveHljsLang(lang);
    if (!canonical) return escapeHtml(code);
    if (!hljs.getLanguage(canonical)) {
        if (Object.hasOwn(HLJS_LOADERS, canonical)) {
            activeHasPendingHighlight = true;
            requestHljsLanguage(canonical);
        }
        return escapeHtml(code);
    }
    const cacheable = code.length <= CACHE_MAX_SOURCE_CHARS;
    const key = cacheable ? `${canonical}\0${code}` : "";
    if (cacheable) {
        const hit = cacheGet(hljsCache, key);
        if (hit !== undefined) return hit;
    }
    let out: string;
    try {
        out = hljs.highlight(code, { language: canonical, ignoreIllegals: true }).value;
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
    if (!loadedKatex) {
        return `<code class="harness-math-pending">${escapeHtml(tex)}</code>`;
    }
    try {
        return loadedKatex.renderToString(tex.trim(), {
            displayMode,
            throwOnError: false,
            strict: "ignore",
            trust: false,
        });
    } catch {
        return `<code>${escapeHtml(tex)}</code>`;
    }
}

const BLOCK_MATH_RE = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])(?:\n+|$)/u;
const INLINE_MATH_RE = /^(?:\\\(([^\n]+?)\\\)|\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d))/u;

interface MathSlotEntry {
    readonly marker: string;
    readonly tex: string;
    readonly displayMode: boolean;
}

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
        renderer(tok) {
            const marker = `\uE000HM_${activeMathNonce}_${activeMathSlots.length}\uE001`;
            activeMathSlots.push({ marker, tex: String(tok.text ?? ""), displayMode: true });
            return `<div class="harness-math-block">${marker}</div>\n`;
        },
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
        renderer(tok) {
            const marker = `\uE000HM_${activeMathNonce}_${activeMathSlots.length}\uE001`;
            activeMathSlots.push({ marker, tex: String(tok.text ?? ""), displayMode: false });
            return marker;
        },
    },
];

export interface RenderedMarkdownResult {
    readonly html: string;
    readonly hasMath: boolean;
    readonly hasPendingHighlight: boolean;
    readonly mermaidBlocks: readonly { readonly id: string; readonly source: string }[];
}

let activeMermaidBlocks: { readonly id: string; readonly source: string }[] = [];
let activeMathSlots: MathSlotEntry[] = [];
let activeCopyLabel = "Copy";
let activeHasPendingHighlight = false;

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
            return `<div class="harness-code-block"><div class="harness-code-header"><span class="harness-code-lang">${escapeHtml(lbl)}</span><button type="button" class="harness-code-copy">${escapeHtml(activeCopyLabel)}</button></div><pre><code class="hljs language-${escapeHtml(lbl)}">${highlightCodeHtml(text, norm)}</code></pre></div>`;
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
    const safeSource = source.replace(/[\uE000\uE001]/gu, "");
    const cacheable = safeSource.length <= CACHE_MAX_SOURCE_CHARS;
    const cacheKey = cacheable ? `${copyLabel}\0${loadedKatex ? "k1" : "k0"}\0${safeSource}` : "";
    if (cacheable) {
        const hit = cacheGet(markdownCache, cacheKey);
        if (hit !== undefined) return hit;
    }
    const mermaidBlocks: { readonly id: string; readonly source: string }[] = [];
    const mathSlots: MathSlotEntry[] = [];
    const prevBlocks = activeMermaidBlocks;
    const prevMathSlots = activeMathSlots;
    const prevCopyLabel = activeCopyLabel;
    const prevMathNonce = activeMathNonce;
    const prevPendingHighlight = activeHasPendingHighlight;
    activeMermaidBlocks = mermaidBlocks;
    activeMathSlots = mathSlots;
    activeCopyLabel = copyLabel;
    activeMathNonce = generateMathNonce();
    activeHasPendingHighlight = false;
    let html: string;
    let hasPendingHighlight = false;
    try {
        html = sanitizeHtml(SHARED_MARKED.parse(safeSource, { async: false }), false);
        hasPendingHighlight = activeHasPendingHighlight;
    } finally {
        activeMermaidBlocks = prevBlocks;
        activeMathSlots = prevMathSlots;
        activeCopyLabel = prevCopyLabel;
        activeMathNonce = prevMathNonce;
        activeHasPendingHighlight = prevPendingHighlight;
    }
    for (const slot of mathSlots) {
        html = html.replace(slot.marker, () => renderKatexSafe(slot.tex, slot.displayMode));
    }
    const result: RenderedMarkdownResult = {
        html,
        hasMath: mathSlots.length > 0,
        hasPendingHighlight,
        mermaidBlocks,
    };
    if (cacheable && !hasPendingHighlight) cacheSet(markdownCache, cacheKey, result);
    return result;
}
