import { memo, useEffect, useMemo, useRef, useState } from "react";

import { useHarnessClient, useHarnessSelector, useI18n } from "../../context/HarnessContext.js";
import {
    escapeHtml,
    getHljsVersion,
    isKatexLoaded,
    loadKatex,
    renderMarkdownToHtml,
    renderMermaidSvg,
    subscribeHljs,
} from "../../lib/markdown.js";
import { resolveTheme } from "../../lib/theme.js";
import styles from "../../styles/Chat.module.css";

export interface MarkdownViewProps {
    readonly content: string;
    readonly findQuery?: string;
    readonly sessionId?: string;
    readonly compact?: boolean;
}

const FILE_EXTS = new Set(
    "ts tsx js jsx mjs cjs json jsonc css scss less html htm md mdx yml yaml toml sql sh bash zsh py rs go java kt swift c h cpp hpp rb php vue svelte astro xml svg txt env lock prisma graphql proto ini cfg conf".split(
        " ",
    ),
);
const EXTLESS = new Set(
    "dockerfile makefile readme license .gitignore .env .npmrc .prettierrc .eslintrc".split(" "),
);
const TECH_SKIP = new Set(
    "node.js next.js vue.js react.js three.js express.js bun.js deno.js nuxt.js ember.js d3.js chart.js".split(
        " ",
    ),
);

function detectInlineFilePath(raw: string): string | null {
    const t = raw.trim();
    if (t.length < 3 || t.length > 260 || /[\s"'`\\|&;$*?<>()[\]{}]|:\/\/|^\/\//u.test(t))
        return null;
    const lineMatch = t.match(/(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/iu);
    const lineNum = lineMatch ? Number(lineMatch[1] ?? lineMatch[2]) : undefined;
    const path = lineMatch ? t.slice(0, lineMatch.index) : t;
    if (!path || path.endsWith("/") || /^v?\d+(?:\.\d+)+$/iu.test(path)) return null;
    const slash = path.lastIndexOf("/");
    const name = slash === -1 ? path : path.slice(slash + 1);
    const low = name.toLowerCase();
    const dot = name.lastIndexOf(".");
    if (!name) return null;
    const result = lineNum && lineNum > 0 ? `${path}:${lineNum}` : path;
    if (slash !== -1) {
        return /^(?:\.{1,2}\/|\/)?(?:@?[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+$/u.test(path) &&
            (EXTLESS.has(low) ||
                (dot > 0 &&
                    dot < name.length - 1 &&
                    /^[A-Za-z][A-Za-z0-9]{0,9}$/u.test(name.slice(dot + 1))))
            ? result
            : null;
    }
    return !TECH_SKIP.has(low) &&
        (EXTLESS.has(low) ||
            (dot > 0 && dot < name.length - 1 && FILE_EXTS.has(low.slice(dot + 1))))
        ? result
        : null;
}

function decorateInlineFileChips(root: HTMLElement): void {
    for (const el of root.querySelectorAll<HTMLElement>("code:not(pre code)")) {
        if (el.closest(".harness-file-link, .katex, .harness-mermaid-slot, a")) continue;
        const path = detectInlineFilePath(el.textContent ?? "");
        if (!path) continue;
        el.classList.add("harness-file-link");
        el.dataset.fileHref = path;
        el.tabIndex = 0;
        el.setAttribute("role", "button");
        el.title = `Open ${path}`;
    }
}

function applyFindHighlights(root: HTMLElement, query: string): void {
    for (const mark of root.querySelectorAll("mark.harness-find-hit")) {
        const parent = mark.parentNode;
        if (parent) {
            parent.replaceChild(document.createTextNode(mark.textContent ?? ""), mark);
            parent.normalize();
        }
    }
    const trimmed = query.trim();
    if (!trimmed) return;
    const lowerQuery = trimmed.toLowerCase();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            const parent = node.parentElement;
            if (
                !parent ||
                parent.closest(".katex, .harness-mermaid-slot, .harness-code-header, button")
            )
                return NodeFilter.FILTER_REJECT;
            return node.nodeValue?.toLowerCase().includes(lowerQuery)
                ? NodeFilter.FILTER_ACCEPT
                : NodeFilter.FILTER_SKIP;
        },
    });
    const matches: Text[] = [];
    for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) matches.push(cur as Text);
    for (const textNode of matches) {
        const raw = textNode.nodeValue ?? "";
        const lower = raw.toLowerCase();
        const frag = document.createDocumentFragment();
        let cursor = 0;
        for (
            let idx = lower.indexOf(lowerQuery);
            idx !== -1;
            idx = lower.indexOf(lowerQuery, cursor)
        ) {
            if (idx > cursor) frag.appendChild(document.createTextNode(raw.slice(cursor, idx)));
            const mark = document.createElement("mark");
            mark.className = "harness-find-hit";
            mark.textContent = raw.slice(idx, idx + trimmed.length);
            frag.appendChild(mark);
            cursor = idx + trimmed.length;
        }
        if (cursor < raw.length) frag.appendChild(document.createTextNode(raw.slice(cursor)));
        textNode.parentNode?.replaceChild(frag, textNode);
    }
}

export const MarkdownView = memo(function MarkdownView({
    content,
    findQuery,
    sessionId,
    compact = false,
}: MarkdownViewProps) {
    const { openFileInSheet } = useHarnessClient();
    const resolvedTheme = useHarnessSelector((s) => resolveTheme(s.server.settings.theme));
    const { t } = useI18n();
    const containerRef = useRef<HTMLDivElement | null>(null);
    const [katexReady, setKatexReady] = useState(isKatexLoaded);
    const [hljsVer, setHljsVer] = useState(getHljsVersion);
    const copyLabel = t("Copy");
    const rendered = useMemo(() => {
        void katexReady;
        void hljsVer;
        return renderMarkdownToHtml(content, copyLabel);
    }, [content, copyLabel, katexReady, hljsVer]);

    useEffect(() => {
        if (!rendered.hasPendingHighlight) return undefined;
        const latest = getHljsVersion();
        if (latest !== hljsVer) {
            setHljsVer(latest);
            return undefined;
        }
        return subscribeHljs(() => setHljsVer(getHljsVersion()));
    }, [rendered.hasPendingHighlight, hljsVer]);

    useEffect(() => {
        if (!rendered.hasMath || katexReady) return undefined;
        let cancelled = false;
        void loadKatex()
            .then(() => {
                if (!cancelled) setKatexReady(true);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [rendered.hasMath, katexReady]);

    useEffect(() => {
        const container = containerRef.current;
        if (!container || rendered.mermaidBlocks.length === 0) return;
        let cancelled = false;
        for (const block of rendered.mermaidBlocks) {
            const slot = container.querySelector<HTMLElement>(`[data-mermaid-id="${block.id}"]`);
            if (!slot) continue;
            void renderMermaidSvg(block.source, resolvedTheme).then((res) => {
                if (cancelled || !slot.isConnected) return;
                slot.innerHTML = res.ok
                    ? res.svg
                    : `<div class="harness-mermaid-err">${escapeHtml(t("Mermaid render failed; showing source"))}: ${escapeHtml(res.error)}</div><pre class="harness-mermaid-fallback"><code>${escapeHtml(block.source)}</code></pre>`;
            });
        }
        return () => {
            cancelled = true;
        };
    }, [rendered, resolvedTheme, t]);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;
        if (sessionId) decorateInlineFileChips(container);
        applyFindHighlights(container, findQuery ?? "");
    }, [rendered.html, findQuery, sessionId]);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;
        const openFileEl = (fileLink: HTMLElement) => {
            if (!sessionId) return;
            const raw = (fileLink.dataset.fileHref ?? "").replace(/^file:\/\//u, "");
            // Preserve :line / #Lline suffixes; only strip non-line hash fragments
            const path = /#L\d+(?:-L?\d+)?$/iu.test(raw) ? raw : raw.replace(/#.*$/u, "");
            if (path) openFileInSheet(sessionId, path);
        };
        const onClick = (ev: MouseEvent) => {
            const target = ev.target as HTMLElement | null;
            if (!target) return;
            const copyBtn = target.closest<HTMLButtonElement>(
                ".harness-code-header > button.harness-code-copy",
            );
            if (copyBtn) {
                const codeEl = copyBtn
                    .closest(".harness-code-block")
                    ?.querySelector<HTMLElement>("pre > code");
                const codeText = codeEl?.textContent ?? "";
                void navigator.clipboard?.writeText(codeText).then(() => {
                    copyBtn.textContent = t("Copied");
                    window.setTimeout(() => {
                        if (copyBtn.isConnected) copyBtn.textContent = t("Copy");
                    }, 1400);
                });
                return;
            }
            const fileLink = target.closest<HTMLElement>("[data-file-href]");
            if (fileLink) openFileEl(fileLink);
        };
        const onKeyDown = (ev: KeyboardEvent) => {
            if (ev.key !== "Enter" && ev.key !== " ") return;
            const fileLink = (ev.target as HTMLElement | null)?.closest<HTMLElement>(
                "[data-file-href]",
            );
            if (fileLink) {
                ev.preventDefault();
                openFileEl(fileLink);
            }
        };
        const onError = (ev: Event) => {
            const img = ev.target;
            if (!(img instanceof HTMLImageElement) || !img.classList.contains("harness-md-img"))
                return;
            const placeholder = document.createElement("div");
            placeholder.className = "harness-media-unsupported";
            placeholder.textContent = `⚠ ${t("Unsupported media format")}: ${img.alt || img.src}`;
            img.replaceWith(placeholder);
        };
        container.addEventListener("click", onClick);
        container.addEventListener("keydown", onKeyDown);
        container.addEventListener("error", onError, true);
        return () => {
            container.removeEventListener("click", onClick);
            container.removeEventListener("keydown", onKeyDown);
            container.removeEventListener("error", onError, true);
        };
    }, [openFileInSheet, sessionId, t]);

    return (
        <div
            ref={containerRef}
            className={compact ? `${styles.markdown} ${styles.markdownCompact}` : styles.markdown}
            dangerouslySetInnerHTML={{ __html: rendered.html }}
        />
    );
});
