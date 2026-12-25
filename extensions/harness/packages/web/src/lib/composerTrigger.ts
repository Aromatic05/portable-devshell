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

/**
 * CJK, full-width, and Arabic script punctuation marks that act as token boundaries
 * for inline `$` / `:` skill and `@` file triggers (e.g. full-width comma or colon before `$review` or `@src`).
 */
export const SCRIPT_PUNCTUATION =
    /(?=[\u3000-\u303f\uff00-\uffef\u060c\u061b\u061f\u06d4])[\p{P}\p{S}]/u;

// Currency amount detection:
// `$5`, `$9.99`, `$10k`, `$5-10`, `$1,000+`, `$5+tax`, `$20/month`, `$3/1M`, `($5)`.
const CURRENCY_AMOUNT_ATOM = String.raw`\p{Nd}[\p{Nd},._٫٬]*(?![\p{Nd},._٫٬])(?:[kK]|[mMbBtT]n?|[eE]\p{Nd}+)?`;
const CURRENCY_AMOUNT_QUERY = new RegExp(
    String.raw`^[.٫]?${CURRENCY_AMOUNT_ATOM}(?:[-–]\p{Sc}?(?:${CURRENCY_AMOUNT_ATOM})?)?(?:\+[A-Za-z]*|%)?(?:\/(?:\p{Nd}+(?:[.٫]\p{Nd}+)?)?[A-Za-z]*)*[.,;:!?\p{Pe}*~"'«“‘‹’”»›…]*$`,
    "u",
);

const SKILL_DOLLAR_TRIGGER_PATTERN = new RegExp(
    String.raw`(?:^|(?<=${SCRIPT_PUNCTUATION.source}))\$(?!\$)((?:(?!${SCRIPT_PUNCTUATION.source})\S)*)$`,
    "u",
);

const SKILL_COLON_TRIGGER_PATTERN = new RegExp(
    String.raw`(?:^|(?<=${SCRIPT_PUNCTUATION.source})):(?=[\p{L}\p{N}_-]|$)((?:(?!${SCRIPT_PUNCTUATION.source})\S)*)$`,
    "u",
);

const FILE_AT_TRIGGER_PATTERN = new RegExp(
    String.raw`(?:^|(?<=^\()|(?<=${SCRIPT_PUNCTUATION.source}))@((?:(?!${SCRIPT_PUNCTUATION.source}@)\S)*)$`,
    "u",
);

const WHITESPACE_SCAN_CHUNK = 1024;
const WORD_BOUNDARY_SEPARATORS = new Set(["-", "_", "/", ":", ".", " "]);

function clampCaret(text: string, caret: number): number {
    if (!Number.isFinite(caret)) {
        return text.length;
    }
    return Math.max(0, Math.min(text.length, Math.floor(caret)));
}

function isWhitespaceChar(char: string): boolean {
    return /\s/u.test(char);
}

/**
 * A second `/` or `\` anywhere in the whitespace-delimited word makes it a file path
 * (e.g. `/usr/bin/node`), even when the caret sits before the second separator.
 */
export function isPathWord(text: string, wordStart: number, caret: number): boolean {
    let wordEnd = caret;
    while (wordEnd < text.length && !isWhitespaceChar(text[wordEnd] ?? "")) {
        wordEnd += 1;
    }
    return /[/\\]/u.test(text.slice(wordStart + 1, wordEnd));
}

/**
 * Returns true when a `$` query looks like a currency amount rather than a skill name
 * (e.g. `$100`, `$5.99`, `$5-10`, `$20/month`, `$10k`, `($5)`).
 */
export function isCurrencyAmountQuery(query: string): boolean {
    return CURRENCY_AMOUNT_QUERY.test(query);
}

/**
 * Returns true when an `@` query already names a line or line range
 * (e.g. `@App.tsx:42-60` or `@terminal-1:12`).
 */
export function isLineReferenceQuery(query: string): boolean {
    return /[^:]:\d+(?:-\d+)?[^\w/\\]*$/u.test(query);
}

export function isTriggerAtPromptStart(text: string, start: number): boolean {
    return text.slice(0, start).trim().length === 0;
}

export function detectComposerTrigger(
    text: string,
    caretInput: number,
): DetectedComposerTrigger | undefined {
    const caret = clampCaret(text, caretInput);
    let tokenIdx = caret - 1;

    while (
        tokenIdx >= WHITESPACE_SCAN_CHUNK - 1 &&
        !/\s/u.test(text.slice(tokenIdx - WHITESPACE_SCAN_CHUNK + 1, tokenIdx + 1))
    ) {
        tokenIdx -= WHITESPACE_SCAN_CHUNK;
    }
    while (tokenIdx >= 0 && !isWhitespaceChar(text[tokenIdx] ?? "")) {
        tokenIdx -= 1;
    }

    const tokenStart = tokenIdx + 1;
    const token = text.slice(tokenStart, caret);
    if (token.length === 0) {
        return undefined;
    }

    // 1. `/` slash trigger (suppressed on file paths like `/usr/bin/node`)
    if (token.startsWith("/")) {
        if (isPathWord(text, tokenStart, caret)) {
            return undefined;
        }
        return {
            kind: "/",
            triggerChar: "/",
            query: token.slice(1),
            start: tokenStart,
            end: caret,
            isAtPromptStart: isTriggerAtPromptStart(text, tokenStart),
        };
    }

    // 2. `:` or `$` skill trigger (suppressed on currency amounts like `$100`, `$5.99`, `$20/month`)
    const colonMatch = SKILL_COLON_TRIGGER_PATTERN.exec(token);
    if (colonMatch !== null) {
        const query = colonMatch[1] ?? "";
        const start = tokenStart + colonMatch.index;
        return {
            kind: "$",
            triggerChar: ":",
            query,
            start,
            end: caret,
            isAtPromptStart: isTriggerAtPromptStart(text, start),
        };
    }

    const dollarMatch = SKILL_DOLLAR_TRIGGER_PATTERN.exec(token);
    if (dollarMatch !== null) {
        const query = dollarMatch[1] ?? "";
        if (isCurrencyAmountQuery(query)) {
            return undefined;
        }
        const start = tokenStart + dollarMatch.index;
        return {
            kind: "$",
            triggerChar: "$",
            query,
            start,
            end: caret,
            isAtPromptStart: isTriggerAtPromptStart(text, start),
        };
    }

    // 3. `@` workspace file trigger (supports `(@src/foo.ts)` and CJK punctuation; suppresses `@App.tsx:42-60`)
    const fileMatch = FILE_AT_TRIGGER_PATTERN.exec(token);
    if (fileMatch !== null) {
        const query = fileMatch[1] ?? "";
        if (isLineReferenceQuery(query)) {
            return undefined;
        }
        if (
            token[fileMatch.index - 1] === "(" &&
            query.split(")").length > query.split("(").length
        ) {
            return undefined;
        }
        const start = tokenStart + fileMatch.index;
        return {
            kind: "@",
            triggerChar: "@",
            query,
            start,
            end: caret,
            isAtPromptStart: isTriggerAtPromptStart(text, start),
        };
    }

    return undefined;
}

const SOURCE_GROUP_RANK: Readonly<Record<TriggerSourceGroup, number>> = {
    "built-in": 0,
    provider: 1,
    skill: 2,
    file: 3,
};

function getSourceGroupRank(group?: TriggerSourceGroup): number {
    return group === undefined ? 1 : SOURCE_GROUP_RANK[group];
}

function stripLeadingSigil(value: string): string {
    if (value.startsWith("/skill:")) {
        return value.slice("/skill:".length);
    }
    if (
        value.startsWith("/") ||
        value.startsWith("$") ||
        value.startsWith(":") ||
        value.startsWith("@")
    ) {
        return value.slice(1);
    }
    return value;
}

interface MatchScore {
    readonly tier: number;
    readonly secondary: number;
}

function scoreCandidateString(candidate: string, needle: string): MatchScore | undefined {
    const lower = candidate.toLowerCase();
    if (lower === needle) {
        return { tier: 0, secondary: 0 };
    }
    if (lower.startsWith(needle)) {
        return { tier: 1, secondary: lower.length - needle.length };
    }

    // Word-boundary prefix match after `-`, `_`, `/`, `:`, `.`, or space
    for (let i = 1; i < lower.length; i += 1) {
        const prev = lower[i - 1] ?? "";
        if (WORD_BOUNDARY_SEPARATORS.has(prev) && lower.startsWith(needle, i)) {
            return { tier: 2, secondary: i };
        }
    }

    const includesIdx = lower.indexOf(needle);
    if (includesIdx >= 0) {
        return { tier: 3, secondary: includesIdx };
    }

    // Fuzzy subsequence match
    let qIdx = 0;
    let firstMatch = -1;
    let lastMatch = -1;
    let gaps = 0;
    for (let i = 0; i < lower.length && qIdx < needle.length; i += 1) {
        if (lower[i] === needle[qIdx]) {
            if (firstMatch < 0) {
                firstMatch = i;
            } else if (i > lastMatch + 1) {
                gaps += i - lastMatch - 1;
            }
            lastMatch = i;
            qIdx += 1;
        }
    }
    if (qIdx === needle.length) {
        return { tier: 4, secondary: gaps * 10 + Math.max(0, firstMatch) };
    }

    return undefined;
}

function scoreTriggerItem(item: RankableTriggerItem, needle: string): MatchScore | undefined {
    const candidates: string[] = [item.name];
    const bare = stripLeadingSigil(item.name);
    if (bare !== item.name && bare.length > 0) {
        candidates.push(bare);
    }
    if (item.name.startsWith("/skill:")) {
        candidates.push(item.name.slice(1)); // `skill:<name>`
    }
    if (item.searchAliases !== undefined) {
        for (const alias of item.searchAliases) {
            candidates.push(alias);
        }
    }

    let best: MatchScore | undefined;
    for (const candidate of candidates) {
        const score = scoreCandidateString(candidate, needle);
        if (score === undefined) {
            continue;
        }
        if (
            best === undefined ||
            score.tier < best.tier ||
            (score.tier === best.tier && score.secondary < best.secondary)
        ) {
            best = score;
        }
    }

    if (best !== undefined) {
        return best;
    }

    if (item.description !== undefined && item.description.length > 0) {
        const descIdx = item.description.toLowerCase().indexOf(needle);
        if (descIdx >= 0) {
            return { tier: 5, secondary: descIdx };
        }
    }

    return undefined;
}

/**
 * Ranks trigger suggestions deterministically:
 * exact > prefix > word-boundary (`-`, `_`, `/`, `:`) > includes > fuzzy > description match,
 * with deterministic tie-breakers (`built-in` < `provider` < `skill` < `file`, then original order).
 */
export function rankTriggerItems<T extends RankableTriggerItem>(
    items: readonly T[],
    query: string,
): T[] {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) {
        return items
            .map((item, index) => ({
                item,
                index,
                groupRank: getSourceGroupRank(item.sourceGroup),
            }))
            .sort((a, b) => a.groupRank - b.groupRank || a.index - b.index)
            .map((entry) => entry.item);
    }

    const scored: {
        readonly item: T;
        readonly index: number;
        readonly score: MatchScore;
        readonly groupRank: number;
    }[] = [];

    for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item === undefined) {
            continue;
        }
        const score = scoreTriggerItem(item, needle);
        if (score !== undefined) {
            scored.push({
                item,
                index: i,
                score,
                groupRank: getSourceGroupRank(item.sourceGroup),
            });
        }
    }

    scored.sort((a, b) => {
        if (a.score.tier !== b.score.tier) {
            return a.score.tier - b.score.tier;
        }
        if (a.groupRank !== b.groupRank) {
            return a.groupRank - b.groupRank;
        }
        if (a.score.secondary !== b.score.secondary) {
            return a.score.secondary - b.score.secondary;
        }
        return a.item.name.localeCompare(b.item.name) || a.index - b.index;
    });

    return scored.map((entry) => entry.item);
}

const PROMPT_HISTORY_PREFIX = "devshell.harness.promptHistory.";
const MAX_PROMPT_HISTORY = 50;

function promptHistoryStorageKey(scopeKey?: string): string {
    const normalized =
        scopeKey !== undefined && scopeKey.trim().length > 0 ? scopeKey.trim() : "global";
    return `${PROMPT_HISTORY_PREFIX}${normalized}`;
}

export function loadPromptHistory(scopeKey?: string): string[] {
    try {
        const raw = globalThis.localStorage?.getItem(promptHistoryStorageKey(scopeKey));
        if (raw === null || raw === undefined || raw.length === 0) {
            return [];
        }
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
            return [];
        }
        return parsed
            .filter(
                (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
            )
            .slice(-MAX_PROMPT_HISTORY);
    } catch {
        return [];
    }
}

export function pushPromptHistory(prompt: string, scopeKey?: string): string[] {
    const trimmed = prompt.trim();
    const current = loadPromptHistory(scopeKey);
    if (trimmed.length === 0) {
        return current;
    }
    if (current[current.length - 1] === trimmed) {
        return current;
    }
    const next = [...current, trimmed].slice(-MAX_PROMPT_HISTORY);
    try {
        globalThis.localStorage?.setItem(promptHistoryStorageKey(scopeKey), JSON.stringify(next));
    } catch {
        // Ignore storage quota / restriction errors
    }
    return next;
}
