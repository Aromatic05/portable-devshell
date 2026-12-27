import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import graphql from "highlight.js/lib/languages/graphql";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

export type SyntaxTokenKind = "plain" | "kw" | "str" | "com" | "num" | "type" | "fn" | "op";
export interface SyntaxToken {
    kind: SyntaxTokenKind;
    value: string;
}

const LANGS = {
    bash,
    c,
    cpp,
    css,
    diff,
    dockerfile,
    go,
    graphql,
    ini,
    java,
    javascript,
    json,
    kotlin,
    markdown,
    plaintext,
    python,
    rust,
    scss,
    sql,
    typescript,
    xml,
    yaml,
};
for (const [name, grammar] of Object.entries(LANGS)) hljs.registerLanguage(name, grammar);

const ALIAS_GROUPS: ReadonlyArray<readonly [string, string]> = [
    ["typescript", "ts tsx mts cts"],
    ["javascript", "js jsx mjs cjs"],
    ["xml", "html htm svg vue svelte astro xhtml"],
    ["json", "jsonc"],
    ["bash", "sh zsh shell console"],
    ["python", "py"],
    ["rust", "rs"],
    ["go", "golang"],
    ["kotlin", "kt kts"],
    ["c", "h"],
    ["cpp", "cc cxx hpp hxx c++"],
    ["scss", "less"],
    ["yaml", "yml"],
    ["markdown", "md mdx"],
    ["diff", "patch"],
    ["dockerfile", "docker"],
    ["ini", "toml cfg conf env"],
    ["graphql", "gql"],
    ["plaintext", "text txt mermaid"],
];
const LANG_ALIASES = new Map<string, string>(
    ALIAS_GROUPS.flatMap(([target, names]) => names.split(" ").map((n) => [n, target] as const)),
);

const MAX_HIGHLIGHT_CHARS = 200_000;
const MAX_HIGHLIGHT_CACHE_ENTRIES = 300;
const MAX_HIGHLIGHT_CACHE_KEY_CHARS = 32_000;
const highlightCache = new Map<string, SyntaxToken[][]>();
const ENTITIES: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#x27;": "'",
    "&#39;": "'",
};
const decodeEntities = (raw: string) =>
    raw.includes("&")
        ? raw.replace(/&(?:amp|lt|gt|quot|#x27|#39);/gu, (m) => ENTITIES[m] ?? m)
        : raw;

function mapHljsClass(cls: string): SyntaxTokenKind {
    if (/(?:^| )hljs-(?:comment|quote|doctag)\b/u.test(cls)) return "com";
    if (/(?:^| )hljs-(?:string|regexp|template-variable|addition|char)\b/u.test(cls)) return "str";
    if (/(?:^| )(?:hljs-(?:number|literal|symbol|bullet)|constant_)\b/u.test(cls)) return "num";
    if (/(?:^| )(?:function_|hljs-section)\b/u.test(cls)) return "fn";
    if (/(?:^| )hljs-(?:keyword|selector-tag|meta|template-tag|deletion)\b/u.test(cls)) return "kw";
    if (
        /(?:^| )(?:hljs-(?:type|built_in|title|attr|attribute|tag|name|property|selector-class|selector-id)|class_)\b/u.test(
            cls,
        )
    )
        return "type";
    if (/(?:^| )hljs-(?:operator|punctuation|subst)\b/u.test(cls)) return "op";
    return "plain";
}

function resolveLanguage(lang: string): string | undefined {
    const key = lang.trim().toLowerCase();
    const mapped = LANG_ALIASES.get(key) ?? key;
    return mapped && mapped !== "plaintext" && hljs.getLanguage(mapped) ? mapped : undefined;
}

const plainLines = (code: string): SyntaxToken[][] =>
    code.split("\n").map((line) => (line ? [{ kind: "plain", value: line }] : []));

export function highlightLines(code: string, lang = ""): SyntaxToken[][] {
    if (!code) return [[]];
    const resolved = resolveLanguage(lang);
    if (!resolved || code.length > MAX_HIGHLIGHT_CHARS) return plainLines(code);
    const cacheable = code.length <= MAX_HIGHLIGHT_CACHE_KEY_CHARS;
    const cacheKey = cacheable ? `${resolved}\0${code}` : "";
    if (cacheable) {
        const cached = highlightCache.get(cacheKey);
        if (cached !== undefined) {
            highlightCache.delete(cacheKey);
            highlightCache.set(cacheKey, cached);
            return cached;
        }
    }
    let html: string;
    try {
        html = hljs.highlight(code, { language: resolved, ignoreIllegals: true }).value;
    } catch {
        return plainLines(code);
    }
    const lines: SyntaxToken[][] = [[]];
    const stack: SyntaxTokenKind[] = ["plain"];
    const emit = (raw: string) => {
        if (!raw) return;
        const kind = stack[stack.length - 1] ?? "plain";
        const parts = decodeEntities(raw).split("\n");
        for (let i = 0; i < parts.length; i += 1) {
            if (i > 0) lines.push([]);
            const value = parts[i]!;
            if (!value) continue;
            const cur = lines[lines.length - 1]!;
            const prev = cur[cur.length - 1];
            if (prev && prev.kind === kind) prev.value += value;
            else cur.push({ kind, value });
        }
    };
    const tagRe = /<span class="([^"]+)">|<\/span>/gu;
    let last = 0;
    for (let m = tagRe.exec(html); m !== null; m = tagRe.exec(html)) {
        if (m.index > last) emit(html.slice(last, m.index));
        if (m[1] !== undefined) stack.push(mapHljsClass(m[1]));
        else if (stack.length > 1) stack.pop();
        last = tagRe.lastIndex;
    }
    if (last < html.length) emit(html.slice(last));
    if (cacheable) {
        highlightCache.set(cacheKey, lines);
        if (highlightCache.size > MAX_HIGHLIGHT_CACHE_ENTRIES) {
            const oldest = highlightCache.keys().next().value;
            if (oldest !== undefined) highlightCache.delete(oldest);
        }
    }
    return lines;
}

export function tokenizeLine(line: string, lang = ""): SyntaxToken[] {
    return line ? (highlightLines(line, lang)[0] ?? [{ kind: "plain", value: line }]) : [];
}

export function inferLanguageFromPath(filePath: string): string {
    const dot = filePath.lastIndexOf(".");
    if (dot === -1) {
        const l = filePath.toLowerCase();
        return l.endsWith("dockerfile") ? "dockerfile" : l.endsWith("makefile") ? "bash" : "";
    }
    return filePath.slice(dot + 1).toLowerCase();
}
