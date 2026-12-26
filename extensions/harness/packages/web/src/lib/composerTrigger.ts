export type DetectedTriggerKind = "/" | "$" | "@";
export type TriggerChar = "/" | "$" | ":" | "@";
export type TriggerSourceGroup = "built-in" | "provider" | "skill" | "file";

export interface DetectedComposerTrigger {
    readonly kind: DetectedTriggerKind;
    readonly triggerChar: TriggerChar;
    readonly query: string;
    readonly start: number;
    readonly end: number;
    readonly isAtPromptStart: boolean;
}

export interface RankableTriggerItem {
    readonly name: string;
    readonly description?: string;
    readonly searchAliases?: readonly string[];
    readonly sourceGroup?: TriggerSourceGroup;
}

export const SCRIPT_PUNCTUATION =
    /(?=[\u3000-\u303f\uff00-\uffef\u060c\u061b\u061f\u06d4])[\p{P}\p{S}]/u;

const CURRENCY_ATOM = String.raw`\p{Nd}[\p{Nd},._٫٬]*(?![\p{Nd},._٫٬])(?:[kK]|[mMbBtT]n?|[eE]\p{Nd}+)?`;
const CURRENCY_QUERY = new RegExp(
    String.raw`^[.٫]?${CURRENCY_ATOM}(?:[-–]\p{Sc}?(?:${CURRENCY_ATOM})?)?(?:\+[A-Za-z]*|%)?(?:\/(?:\p{Nd}+(?:[.٫]\p{Nd}+)?)?[A-Za-z]*)*[.,;:!?\p{Pe}*~"'«“‘‹’”»›…]*$`,
    "u",
);
const DOLLAR_RE = new RegExp(
    String.raw`(?:^|(?<=${SCRIPT_PUNCTUATION.source}))\$(?!\$)((?:(?!${SCRIPT_PUNCTUATION.source})\S)*)$`,
    "u",
);
const COLON_RE = new RegExp(
    String.raw`(?:^|(?<=${SCRIPT_PUNCTUATION.source})):(?=[\p{L}\p{N}_-]|$)((?:(?!${SCRIPT_PUNCTUATION.source})\S)*)$`,
    "u",
);
const AT_RE = new RegExp(
    String.raw`(?:^|(?<=^\()|(?<=${SCRIPT_PUNCTUATION.source}))@((?:(?!${SCRIPT_PUNCTUATION.source}@)\S)*)$`,
    "u",
);

const BOUNDARY_SEPS = new Set(["-", "_", "/", ":", ".", " "]);
const GROUP_RANK: Record<TriggerSourceGroup, number> = {
    "built-in": 0,
    provider: 1,
    skill: 2,
    file: 3,
};

export function isPathWord(text: string, wordStart: number, caret: number): boolean {
    let end = caret;
    while (end < text.length && !/\s/u.test(text[end] ?? "")) end += 1;
    return /[/\\]/u.test(text.slice(wordStart + 1, end));
}

export const isCurrencyAmountQuery = (q: string): boolean => CURRENCY_QUERY.test(q);
export const isLineReferenceQuery = (q: string): boolean => /[^:]:\d+(?:-\d+)?[^\w/\\]*$/u.test(q);
export const isTriggerAtPromptStart = (text: string, start: number): boolean =>
    text.slice(0, start).trim().length === 0;

export function detectComposerTrigger(
    text: string,
    caretInput: number,
): DetectedComposerTrigger | undefined {
    const caret = Number.isFinite(caretInput)
        ? Math.max(0, Math.min(text.length, Math.floor(caretInput)))
        : text.length;
    let idx = caret - 1;
    while (idx >= 1023 && !/\s/u.test(text.slice(idx - 1023, idx + 1))) idx -= 1024;
    while (idx >= 0 && !/\s/u.test(text[idx] ?? "")) idx -= 1;
    const tokenStart = idx + 1;
    const token = text.slice(tokenStart, caret);
    if (!token) return undefined;

    const hit = (
        kind: DetectedTriggerKind,
        triggerChar: TriggerChar,
        query: string,
        start: number,
    ): DetectedComposerTrigger => ({
        kind,
        triggerChar,
        query,
        start,
        end: caret,
        isAtPromptStart: isTriggerAtPromptStart(text, start),
    });

    if (token.startsWith("/")) {
        return isPathWord(text, tokenStart, caret)
            ? undefined
            : hit("/", "/", token.slice(1), tokenStart);
    }
    const colon = COLON_RE.exec(token);
    if (colon) return hit("$", ":", colon[1] ?? "", tokenStart + colon.index);

    const dollar = DOLLAR_RE.exec(token);
    if (dollar) {
        const q = dollar[1] ?? "";
        return isCurrencyAmountQuery(q) ? undefined : hit("$", "$", q, tokenStart + dollar.index);
    }

    const file = AT_RE.exec(token);
    if (file) {
        const q = file[1] ?? "";
        if (
            isLineReferenceQuery(q) ||
            (token[file.index - 1] === "(" && q.split(")").length > q.split("(").length)
        ) {
            return undefined;
        }
        return hit("@", "@", q, tokenStart + file.index);
    }
    return undefined;
}

function scoreCandidate(candidate: string, needle: string): [number, number] | undefined {
    const low = candidate.toLowerCase();
    if (low === needle) return [0, 0];
    if (low.startsWith(needle)) return [1, low.length - needle.length];
    for (let i = 1; i < low.length; i += 1) {
        if (BOUNDARY_SEPS.has(low[i - 1] ?? "") && low.startsWith(needle, i)) return [2, i];
    }
    const inc = low.indexOf(needle);
    if (inc >= 0) return [3, inc];
    let qi = 0;
    let first = -1;
    let last = -1;
    let gaps = 0;
    for (let i = 0; i < low.length && qi < needle.length; i += 1) {
        if (low[i] === needle[qi]) {
            if (first < 0) first = i;
            else if (i > last + 1) gaps += i - last - 1;
            last = i;
            qi += 1;
        }
    }
    return qi === needle.length ? [4, gaps * 10 + Math.max(0, first)] : undefined;
}

function scoreItem(item: RankableTriggerItem, needle: string): [number, number] | undefined {
    const cands = [item.name];
    const bare = item.name.startsWith("/skill:")
        ? item.name.slice(7)
        : /^[/\$:@]/u.test(item.name)
          ? item.name.slice(1)
          : item.name;
    if (bare && bare !== item.name) cands.push(bare);
    if (item.name.startsWith("/skill:")) cands.push(item.name.slice(1));
    if (item.searchAliases) cands.push(...item.searchAliases);

    let best: [number, number] | undefined;
    for (const c of cands) {
        const s = scoreCandidate(c, needle);
        if (s && (!best || s[0] < best[0] || (s[0] === best[0] && s[1] < best[1]))) best = s;
    }
    if (best) return best;
    const di = item.description ? item.description.toLowerCase().indexOf(needle) : -1;
    return di >= 0 ? [5, di] : undefined;
}

export function rankTriggerItems<T extends RankableTriggerItem>(
    items: readonly T[],
    query: string,
): T[] {
    const needle = query.trim().toLowerCase();
    const gRank = (g?: TriggerSourceGroup) => (g === undefined ? 1 : GROUP_RANK[g]);
    if (!needle) {
        return items
            .map((item, i) => ({ item, i, g: gRank(item.sourceGroup) }))
            .sort((a, b) => a.g - b.g || a.i - b.i)
            .map((e) => e.item);
    }
    return items
        .flatMap((item, i) => {
            const s = scoreItem(item, needle);
            return s ? [{ item, i, s, g: gRank(item.sourceGroup) }] : [];
        })
        .sort(
            (a, b) =>
                a.s[0] - b.s[0] ||
                a.g - b.g ||
                a.s[1] - b.s[1] ||
                a.item.name.localeCompare(b.item.name) ||
                a.i - b.i,
        )
        .map((e) => e.item);
}

const HISTORY_KEY = (scope?: string) =>
    `devshell.harness.promptHistory.${scope?.trim() || "global"}`;

export function loadPromptHistory(scopeKey?: string): string[] {
    try {
        const parsed: unknown = JSON.parse(
            globalThis.localStorage?.getItem(HISTORY_KEY(scopeKey)) || "[]",
        );
        return Array.isArray(parsed)
            ? parsed
                  .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
                  .slice(-50)
            : [];
    } catch {
        return [];
    }
}

export function pushPromptHistory(prompt: string, scopeKey?: string): string[] {
    const trimmed = prompt.trim();
    const cur = loadPromptHistory(scopeKey);
    if (!trimmed || cur[cur.length - 1] === trimmed) return cur;
    const next = [...cur, trimmed].slice(-50);
    try {
        globalThis.localStorage?.setItem(HISTORY_KEY(scopeKey), JSON.stringify(next));
    } catch {
        // ignore storage errors
    }
    return next;
}
