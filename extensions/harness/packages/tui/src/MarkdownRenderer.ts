import stringWidth from "string-width";

const ESC = "\x1b";
const RESET = `${ESC}[0m`;
const ANSI_SGR_RE = new RegExp(`${ESC}\\[[0-9;]*m`, "gu");
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const MAX_CACHE_ENTRIES_PER_KEY = 16;
const markdownRenderCache = new WeakMap<object, Map<string, readonly string[]>>();

export interface RenderMarkdownOptions {
    readonly cacheKey?: object;
    readonly ansi?: boolean;
}

export interface RenderDiffOptions {
    readonly ansi?: boolean;
}

function shouldUseAnsi(explicit?: boolean): boolean {
    if (explicit !== undefined) {
        return explicit;
    }
    return !(process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "");
}

function style(text: string, sgrCode: string, useAnsi: boolean): string {
    if (!useAnsi || text.length === 0) {
        return text;
    }
    return `${ESC}[${sgrCode}m${text}${RESET}`;
}

function fnv1aHash(text: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16);
}

interface AnsiToken {
    readonly kind: "ansi" | "grapheme";
    readonly value: string;
    readonly width: number;
}

function tokenizeAnsi(text: string): AnsiToken[] {
    const tokens: AnsiToken[] = [];
    ANSI_SGR_RE.lastIndex = 0;
    let lastIndex = 0;

    const pushPlain = (segment: string): void => {
        if (segment.length === 0) {
            return;
        }
        for (const part of graphemeSegmenter.segment(segment)) {
            tokens.push({
                kind: "grapheme",
                value: part.segment,
                width: Math.max(0, stringWidth(part.segment)),
            });
        }
    };

    let match: RegExpExecArray | null;
    while ((match = ANSI_SGR_RE.exec(text)) !== null) {
        if (match.index > lastIndex) {
            pushPlain(text.slice(lastIndex, match.index));
        }
        tokens.push({ kind: "ansi", value: match[0], width: 0 });
        lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) {
        pushPlain(text.slice(lastIndex));
    }
    return tokens;
}

function updateActiveSgr(active: string[], sgr: string): void {
    if (sgr === RESET || sgr === `${ESC}[m`) {
        active.length = 0;
    } else {
        active.push(sgr);
    }
}

function isWhitespaceToken(token: AnsiToken): boolean {
    return token.kind === "grapheme" && /^\s+$/u.test(token.value);
}

function tokensWidth(tokens: readonly AnsiToken[]): number {
    let total = 0;
    for (const token of tokens) {
        total += token.width;
    }
    return total;
}

function tokensToString(tokens: readonly AnsiToken[]): string {
    let out = "";
    for (const token of tokens) {
        out += token.value;
    }
    return out;
}

function trimTrailingWhitespaceTokens(tokens: AnsiToken[]): void {
    while (tokens.length > 0 && isWhitespaceToken(tokens[tokens.length - 1])) {
        tokens.pop();
    }
}

function wrapAnsiLine(
    line: string,
    maxWidth: number,
    options?: {
        readonly firstPrefix?: string;
        readonly continuationPrefix?: string;
        readonly useAnsi?: boolean;
    },
): string[] {
    const safeWidth = Math.max(1, Math.floor(maxWidth));
    const useAnsi = options?.useAnsi ?? true;
    const rawFirstPrefix = options?.firstPrefix ?? "";
    const rawContPrefix = options?.continuationPrefix ?? "";

    const firstPrefix =
        stringWidth(rawFirstPrefix) >= safeWidth
            ? truncateAnsiLine(rawFirstPrefix, Math.max(0, safeWidth - 1), useAnsi)
            : rawFirstPrefix;
    const contPrefix =
        stringWidth(rawContPrefix) >= safeWidth
            ? truncateAnsiLine(rawContPrefix, Math.max(0, safeWidth - 1), useAnsi)
            : rawContPrefix;

    const firstBudget = Math.max(1, safeWidth - stringWidth(firstPrefix));
    const contBudget = Math.max(1, safeWidth - stringWidth(contPrefix));

    const expanded = line.replace(/\t/gu, "    ");
    const tokens = tokenizeAnsi(expanded);

    if (tokens.length === 0) {
        return [firstPrefix];
    }

    const lines: string[] = [];
    let currentTokens: AnsiToken[] = [];
    let currentWidth = 0;
    const activeSgr: string[] = [];
    let isFirstLine = true;

    const getBudget = (): number => (isFirstLine ? firstBudget : contBudget);
    const getPrefix = (): string => (isFirstLine ? firstPrefix : contPrefix);

    const emitCurrentLine = (reopenSgr: readonly string[]): void => {
        const prefix = getPrefix();
        const body = tokensToString(currentTokens);
        const suffix = useAnsi && reopenSgr.length > 0 ? RESET : "";
        lines.push(`${prefix}${body}${suffix}`);
        isFirstLine = false;
        currentTokens = [];
        currentWidth = 0;
        if (useAnsi && reopenSgr.length > 0) {
            for (const sgr of reopenSgr) {
                currentTokens.push({ kind: "ansi", value: sgr, width: 0 });
            }
        }
    };

    for (const token of tokens) {
        if (token.kind === "ansi") {
            currentTokens.push(token);
            updateActiveSgr(activeSgr, token.value);
            continue;
        }

        const budget = getBudget();
        if (currentWidth + token.width <= budget) {
            currentTokens.push(token);
            currentWidth += token.width;
            continue;
        }

        // Handle single wide grapheme when line is empty
        if (currentWidth === 0) {
            if (token.width <= budget) {
                currentTokens.push(token);
                currentWidth += token.width;
            } else {
                // Degenerate narrow terminal (e.g. width=1 with width-2 CJK)
                currentTokens.push({ kind: "grapheme", value: "…", width: 1 });
                currentWidth = 1;
            }
            continue;
        }

        if (isWhitespaceToken(token)) {
            trimTrailingWhitespaceTokens(currentTokens);
            emitCurrentLine(activeSgr);
            continue;
        }

        // Try word-boundary break at last whitespace after non-whitespace content
        let breakIndex = -1;
        let sawVisible = false;
        for (let i = 0; i < currentTokens.length; i += 1) {
            const candidate = currentTokens[i];
            if (candidate.kind === "ansi") {
                continue;
            }
            if (isWhitespaceToken(candidate)) {
                if (sawVisible) {
                    breakIndex = i;
                }
            } else {
                sawVisible = true;
            }
        }

        if (breakIndex !== -1) {
            const head = currentTokens.slice(0, breakIndex);
            const tail = currentTokens.slice(breakIndex + 1);
            const tailWidth = tokensWidth(tail);

            if (tailWidth + token.width <= contBudget) {
                // Compute SGR state at end of head
                const headSgr: string[] = [];
                for (const h of head) {
                    if (h.kind === "ansi") {
                        updateActiveSgr(headSgr, h.value);
                    }
                }
                trimTrailingWhitespaceTokens(head);
                const prefix = getPrefix();
                const suffix = useAnsi && headSgr.length > 0 ? RESET : "";
                lines.push(`${prefix}${tokensToString(head)}${suffix}`);
                isFirstLine = false;

                currentTokens = [];
                if (useAnsi && headSgr.length > 0) {
                    for (const sgr of headSgr) {
                        currentTokens.push({ kind: "ansi", value: sgr, width: 0 });
                    }
                }
                for (const t of tail) {
                    currentTokens.push(t);
                }
                currentTokens.push(token);
                currentWidth = tailWidth + token.width;
                continue;
            }
        }

        // Hard break
        emitCurrentLine(activeSgr);
        if (token.width <= getBudget()) {
            currentTokens.push(token);
            currentWidth = token.width;
        } else {
            currentTokens.push({ kind: "grapheme", value: "…", width: 1 });
            currentWidth = 1;
        }
    }

    const prefix = getPrefix();
    const suffix = useAnsi && activeSgr.length > 0 ? RESET : "";
    lines.push(`${prefix}${tokensToString(currentTokens)}${suffix}`);
    return lines;
}

function truncateAnsiLine(line: string, maxWidth: number, useAnsi: boolean): string {
    const safeWidth = Math.max(0, Math.floor(maxWidth));
    if (safeWidth === 0) {
        return "";
    }
    if (stringWidth(line) <= safeWidth) {
        return line;
    }
    if (safeWidth === 1) {
        return "…";
    }
    const tokens = tokenizeAnsi(line);
    const activeSgr: string[] = [];
    const budget = safeWidth - 1;
    let out = "";
    let used = 0;

    for (const token of tokens) {
        if (token.kind === "ansi") {
            out += token.value;
            updateActiveSgr(activeSgr, token.value);
            continue;
        }
        if (used + token.width > budget) {
            break;
        }
        out += token.value;
        used += token.width;
    }
    const suffix = useAnsi && activeSgr.length > 0 ? RESET : "";
    return `${out}…${suffix}`;
}

function padAnsiRight(line: string, targetWidth: number): string {
    const visible = stringWidth(line);
    if (visible >= targetWidth) {
        return line;
    }
    return `${line}${" ".repeat(targetWidth - visible)}`;
}

function formatInlineMarkdown(text: string, useAnsi: boolean): string {
    if (!useAnsi) {
        return text
            .replace(/`([^`]+)`/gu, "$1")
            .replace(/\*\*([^*]+)\*\*/gu, "$1")
            .replace(/__([^_]+)__/gu, "$1")
            .replace(/(?<!\*)\*([^*]+)\*(?!\*)/gu, "$1")
            .replace(/\[([^\]]+)\]\(([^)]+)\)/gu, "$1 ($2)");
    }

    // First split by inline code spans so formatting inside backticks is untouched.
    const parts = text.split(/(`[^`]+`)/gu);
    return parts
        .map((part) => {
            if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
                return style(part.slice(1, -1), "33", true);
            }
            let formatted = part;
            // Links [label](url)
            formatted = formatted.replace(
                /\[([^\]]+)\]\(([^)]+)\)/gu,
                (_m, label: string, url: string) =>
                    `${ESC}[4;36m${label}${RESET} ${ESC}[2m(${url})${RESET}`,
            );
            // Bold **text** or __text__
            formatted = formatted.replace(
                /\*\*([^*]+)\*\*/gu,
                (_m, inner: string) => `${ESC}[1m${inner}${ESC}[22m`,
            );
            formatted = formatted.replace(
                /__([^_]+)__/gu,
                (_m, inner: string) => `${ESC}[1m${inner}${ESC}[22m`,
            );
            // Italic *text*
            formatted = formatted.replace(
                /(?<!\*)\*([^*\n]+)\*(?!\*)/gu,
                (_m, inner: string) => `${ESC}[3m${inner}${ESC}[23m`,
            );
            return formatted;
        })
        .join("");
}

const CODE_KEYWORDS = new Set([
    "abstract",
    "as",
    "async",
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "def",
    "default",
    "delete",
    "do",
    "elif",
    "else",
    "enum",
    "export",
    "extends",
    "false",
    "False",
    "finally",
    "fn",
    "for",
    "from",
    "function",
    "if",
    "impl",
    "implements",
    "import",
    "in",
    "interface",
    "lambda",
    "let",
    "match",
    "mod",
    "mut",
    "new",
    "None",
    "null",
    "of",
    "package",
    "pass",
    "private",
    "protected",
    "pub",
    "public",
    "readonly",
    "return",
    "static",
    "struct",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "True",
    "try",
    "type",
    "typeof",
    "undefined",
    "use",
    "var",
    "void",
    "while",
    "with",
    "yield",
    "SELECT",
    "FROM",
    "WHERE",
    "INSERT",
    "UPDATE",
    "DELETE",
    "CREATE",
    "TABLE",
]);

function highlightCodeLine(line: string, lang: string, useAnsi: boolean): string {
    if (!useAnsi || line.length === 0) {
        return line;
    }

    const lowerLang = lang.toLowerCase();
    const hashComments =
        lowerLang === "py" ||
        lowerLang === "python" ||
        lowerLang === "sh" ||
        lowerLang === "bash" ||
        lowerLang === "zsh" ||
        lowerLang === "shell" ||
        lowerLang === "yaml" ||
        lowerLang === "yml" ||
        lowerLang === "toml" ||
        lowerLang === "rb" ||
        lowerLang === "ruby";

    let out = "";
    let i = 0;
    while (i < line.length) {
        const ch = line[i];

        // Single-line comments
        if (ch === "/" && line[i + 1] === "/") {
            out += style(line.slice(i), "2;90", true);
            break;
        }
        if (hashComments && ch === "#") {
            out += style(line.slice(i), "2;90", true);
            break;
        }

        // Quoted strings
        if (ch === '"' || ch === "'" || ch === "`") {
            const quote = ch;
            let j = i + 1;
            while (j < line.length) {
                if (line[j] === "\\" && j + 1 < line.length) {
                    j += 2;
                    continue;
                }
                if (line[j] === quote) {
                    j += 1;
                    break;
                }
                j += 1;
            }
            out += style(line.slice(i, j), "32", true);
            i = j;
            continue;
        }

        // Numbers
        if (/[0-9]/u.test(ch) && (i === 0 || !/[A-Za-z0-9_]/u.test(line[i - 1]))) {
            const numMatch = /^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)/u.exec(line.slice(i));
            if (numMatch) {
                out += style(numMatch[0], "33", true);
                i += numMatch[0].length;
                continue;
            }
        }

        // Identifiers / keywords
        if (/[A-Za-z_]/u.test(ch)) {
            let j = i + 1;
            while (j < line.length && /[A-Za-z0-9_]/u.test(line[j])) {
                j += 1;
            }
            const word = line.slice(i, j);
            if (CODE_KEYWORDS.has(word)) {
                out += style(word, "35", true);
            } else {
                out += word;
            }
            i = j;
            continue;
        }

        out += ch;
        i += 1;
    }

    return out;
}

function isTableSeparatorLine(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed.includes("|") || !trimmed.includes("-")) {
        return false;
    }
    const stripped = trimmed.replace(/^\|/u, "").replace(/\|$/u, "");
    const cells = stripped.split("|");
    if (cells.length === 0) {
        return false;
    }
    return cells.every((cell) => /^\s*:?-{1,}:?\s*$/u.test(cell));
}

function parseTableRow(line: string): string[] {
    let trimmed = line.trim();
    if (trimmed.startsWith("|")) {
        trimmed = trimmed.slice(1);
    }
    if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
        trimmed = trimmed.slice(0, -1);
    }

    const cells: string[] = [];
    let current = "";
    for (let i = 0; i < trimmed.length; i += 1) {
        if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
            current += "|";
            i += 1;
            continue;
        }
        if (trimmed[i] === "|") {
            cells.push(current.trim());
            current = "";
            continue;
        }
        current += trimmed[i];
    }
    cells.push(current.trim());
    return cells;
}

function computeTableColumnWidths(
    rows: readonly (readonly string[])[],
    colCount: number,
    availContentWidth: number,
): number[] {
    const natural: number[] = new Array<number>(colCount).fill(1);
    for (const row of rows) {
        for (let c = 0; c < colCount; c += 1) {
            const w = Math.max(1, stringWidth(row[c] ?? ""));
            if (w > natural[c]) {
                natural[c] = w;
            }
        }
    }

    const totalNatural = natural.reduce((sum, w) => sum + w, 0);
    if (totalNatural <= availContentWidth) {
        return natural;
    }

    // Allocate proportionally while guaranteeing >= 1 column per cell
    const widths = new Array<number>(colCount).fill(1);
    const remaining = Math.max(0, availContentWidth - colCount);
    const extraNeeded = natural.map((w) => Math.max(0, w - 1));
    const totalExtra = extraNeeded.reduce((sum, w) => sum + w, 0);

    if (totalExtra > 0 && remaining > 0) {
        let assigned = 0;
        const remainders: { idx: number; frac: number }[] = [];
        for (let c = 0; c < colCount; c += 1) {
            const exact = (extraNeeded[c] / totalExtra) * remaining;
            const whole = Math.min(extraNeeded[c], Math.floor(exact));
            widths[c] += whole;
            assigned += whole;
            remainders.push({ idx: c, frac: exact - whole });
        }
        remainders.sort((a, b) => b.frac - a.frac);
        let leftover = remaining - assigned;
        for (const item of remainders) {
            if (leftover <= 0) {
                break;
            }
            if (widths[item.idx] < natural[item.idx]) {
                widths[item.idx] += 1;
                leftover -= 1;
            }
        }
    }

    // Safety guard: ensure sum(widths) <= availContentWidth
    let sum = widths.reduce((acc, w) => acc + w, 0);
    while (sum > availContentWidth) {
        let widestIdx = 0;
        for (let c = 1; c < colCount; c += 1) {
            if (widths[c] > widths[widestIdx]) {
                widestIdx = c;
            }
        }
        if (widths[widestIdx] <= 1) {
            break;
        }
        widths[widestIdx] -= 1;
        sum -= 1;
    }
    return widths;
}

function renderMarkdownTable(
    headerCells: readonly string[],
    bodyRows: readonly (readonly string[])[],
    width: number,
    useAnsi: boolean,
): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const colCount = Math.max(headerCells.length, ...bodyRows.map((row) => row.length), 1);

    const normalizeRow = (row: readonly string[]): string[] => {
        const out: string[] = new Array<string>(colCount);
        for (let c = 0; c < colCount; c += 1) {
            out[c] = formatInlineMarkdown(row[c] ?? "", useAnsi);
        }
        return out;
    };

    const normHeader = normalizeRow(headerCells);
    const normBody = bodyRows.map(normalizeRow);
    const allRows = [normHeader, ...normBody];

    // Standard padded borders: "│ " + cell + " │ " + ... + " │" -> overhead = 3 * colCount + 1
    // Compact borders: cell + "│" + cell -> overhead = colCount - 1
    const paddedOverhead = 3 * colCount + 1;
    const compactOverhead = colCount - 1;

    if (safeWidth < compactOverhead + colCount) {
        // Extremely narrow viewport: render rows stacked cleanly so width invariant always holds
        const fallback: string[] = [];
        for (const row of allRows) {
            const joined = row.join(" | ");
            fallback.push(...wrapAnsiLine(joined, safeWidth, { useAnsi }));
        }
        return fallback;
    }

    const usePadded = safeWidth >= paddedOverhead + colCount;
    const availContentWidth = safeWidth - (usePadded ? paddedOverhead : compactOverhead);
    const colWidths = computeTableColumnWidths(allRows, colCount, availContentWidth);

    const borderPipe = style("│", "2", useAnsi);
    const renderRowLines = (cells: readonly string[], isHeader: boolean): string[] => {
        const wrappedCells = cells.map((cell, idx) =>
            wrapAnsiLine(cell, colWidths[idx], { useAnsi }).map((part) => {
                const styledPart = isHeader ? style(part, "1", useAnsi) : part;
                const fitted =
                    stringWidth(styledPart) > colWidths[idx]
                        ? truncateAnsiLine(styledPart, colWidths[idx], useAnsi)
                        : styledPart;
                return padAnsiRight(fitted, colWidths[idx]);
            }),
        );
        const rowHeight = Math.max(1, ...wrappedCells.map((col) => col.length));
        const rendered: string[] = [];
        for (let r = 0; r < rowHeight; r += 1) {
            const slice = wrappedCells.map((col, idx) => col[r] ?? " ".repeat(colWidths[idx]));
            if (usePadded) {
                rendered.push(`${borderPipe} ${slice.join(` ${borderPipe} `)} ${borderPipe}`);
            } else {
                rendered.push(slice.join(borderPipe));
            }
        }
        return rendered;
    };

    const sepLine = usePadded
        ? style(`├${colWidths.map((w) => "─".repeat(w + 2)).join("┼")}┤`, "2", useAnsi)
        : style(colWidths.map((w) => "─".repeat(w)).join("┼"), "2", useAnsi);

    const topBorder = usePadded
        ? style(`┌${colWidths.map((w) => "─".repeat(w + 2)).join("┬")}┐`, "2", useAnsi)
        : null;
    const bottomBorder = usePadded
        ? style(`└${colWidths.map((w) => "─".repeat(w + 2)).join("┴")}┘`, "2", useAnsi)
        : null;

    const output: string[] = [];
    if (topBorder) {
        output.push(topBorder);
    }
    output.push(...renderRowLines(normHeader, true));
    output.push(sepLine);
    for (const row of normBody) {
        output.push(...renderRowLines(row, false));
    }
    if (bottomBorder) {
        output.push(bottomBorder);
    }
    return output;
}

function renderMarkdownUncached(markdown: string, width: number, useAnsi: boolean): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const sourceLines = markdown.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").split("\n");
    const out: string[] = [];

    let i = 0;
    while (i < sourceLines.length) {
        const line = sourceLines[i];
        const trimmed = line.trim();

        // Blank line
        if (trimmed.length === 0) {
            out.push("");
            i += 1;
            continue;
        }

        // Fenced code block
        const fenceMatch = /^(`{3,}|~{3,})\s*([^\s`~]*)/u.exec(trimmed);
        if (fenceMatch) {
            const fenceChar = fenceMatch[1][0];
            const fenceLen = fenceMatch[1].length;
            const lang = fenceMatch[2] ?? "";
            const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`, "u");

            const headerLabel = lang.length > 0 ? `─ ${lang} ` : "─ code ";
            const headerBar =
                stringWidth(headerLabel) >= safeWidth
                    ? truncateAnsiLine(headerLabel, safeWidth, useAnsi)
                    : `${headerLabel}${"─".repeat(safeWidth - stringWidth(headerLabel))}`;
            out.push(style(headerBar, "2;36", useAnsi));

            i += 1;
            while (i < sourceLines.length && !closeRe.test(sourceLines[i].trim())) {
                const highlighted = highlightCodeLine(sourceLines[i], lang, useAnsi);
                out.push(
                    ...wrapAnsiLine(highlighted, safeWidth, {
                        firstPrefix: safeWidth >= 4 ? "  " : "",
                        continuationPrefix: safeWidth >= 4 ? "  " : "",
                        useAnsi,
                    }),
                );
                i += 1;
            }
            if (i < sourceLines.length) {
                i += 1; // consume closing fence
            }
            out.push(style("─".repeat(safeWidth), "2", useAnsi));
            continue;
        }

        // Headings (# .. ######)
        const headingMatch = /^(#{1,6})\s+(.+)$/u.exec(trimmed);
        if (headingMatch) {
            const level = headingMatch[1].length;
            const content = formatInlineMarkdown(headingMatch[2].trim(), useAnsi);
            const headingSgr = level === 1 ? "1;96" : level === 2 ? "1;36" : "1;34";
            const wrapped = wrapAnsiLine(content, safeWidth, { useAnsi });
            for (const row of wrapped) {
                out.push(style(row, headingSgr, useAnsi));
            }
            i += 1;
            continue;
        }

        // Horizontal rule
        if (/^(?:-{3,}|\*{3,}|_{3,})$/u.test(trimmed)) {
            out.push(style("─".repeat(safeWidth), "2", useAnsi));
            i += 1;
            continue;
        }

        // Markdown pipe table (header + separator row)
        if (
            line.includes("|") &&
            i + 1 < sourceLines.length &&
            isTableSeparatorLine(sourceLines[i + 1])
        ) {
            const headerCells = parseTableRow(line);
            i += 2; // skip header & separator
            const bodyRows: string[][] = [];
            while (
                i < sourceLines.length &&
                sourceLines[i].trim().length > 0 &&
                sourceLines[i].includes("|")
            ) {
                bodyRows.push(parseTableRow(sourceLines[i]));
                i += 1;
            }
            out.push(...renderMarkdownTable(headerCells, bodyRows, safeWidth, useAnsi));
            continue;
        }

        // Blockquote
        if (trimmed.startsWith(">")) {
            const quoteText = trimmed.replace(/^>\s?/u, "");
            const formatted = formatInlineMarkdown(quoteText, useAnsi);
            const prefix = style("│ ", "2;36", useAnsi);
            out.push(
                ...wrapAnsiLine(formatted, safeWidth, {
                    firstPrefix: prefix,
                    continuationPrefix: prefix,
                    useAnsi,
                }),
            );
            i += 1;
            continue;
        }

        // Unordered list item
        const ulMatch = /^(\s*)[-*+]\s+(.+)$/u.exec(line);
        if (ulMatch) {
            const rawIndent = Math.min(ulMatch[1].length, Math.max(0, safeWidth - 4));
            const indent = " ".repeat(rawIndent);
            const marker = style("•", "36", useAnsi);
            const firstPrefix = `${indent}${marker} `;
            const contPrefix = `${indent}  `;
            const formatted = formatInlineMarkdown(ulMatch[2], useAnsi);
            out.push(
                ...wrapAnsiLine(formatted, safeWidth, {
                    firstPrefix,
                    continuationPrefix: contPrefix,
                    useAnsi,
                }),
            );
            i += 1;
            continue;
        }

        // Ordered list item
        const olMatch = /^(\s*)(\d+[.)])\s+(.+)$/u.exec(line);
        if (olMatch) {
            const rawIndent = Math.min(olMatch[1].length, Math.max(0, safeWidth - 5));
            const indent = " ".repeat(rawIndent);
            const numLabel = olMatch[2];
            const firstPrefix = `${indent}${style(numLabel, "36", useAnsi)} `;
            const contPrefix = `${indent}${" ".repeat(numLabel.length + 1)}`;
            const formatted = formatInlineMarkdown(olMatch[3], useAnsi);
            out.push(
                ...wrapAnsiLine(formatted, safeWidth, {
                    firstPrefix,
                    continuationPrefix: contPrefix,
                    useAnsi,
                }),
            );
            i += 1;
            continue;
        }

        // Standard paragraph line
        const formatted = formatInlineMarkdown(line, useAnsi);
        out.push(...wrapAnsiLine(formatted, safeWidth, { useAnsi }));
        i += 1;
    }

    return out;
}

export function renderMarkdownLines(
    markdown: string,
    width: number,
    options?: RenderMarkdownOptions,
): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const useAnsi = shouldUseAnsi(options?.ansi);
    const cacheKey = options?.cacheKey;

    if (cacheKey) {
        let entryMap = markdownRenderCache.get(cacheKey);
        if (!entryMap) {
            entryMap = new Map<string, readonly string[]>();
            markdownRenderCache.set(cacheKey, entryMap);
        }
        const key = `${safeWidth}:${useAnsi ? 1 : 0}:${markdown.length}:${fnv1aHash(markdown)}`;
        const cached = entryMap.get(key);
        if (cached) {
            return cached;
        }
        const rendered = renderMarkdownUncached(markdown, safeWidth, useAnsi);
        if (entryMap.size >= MAX_CACHE_ENTRIES_PER_KEY) {
            const oldestKey = entryMap.keys().next().value;
            if (oldestKey !== undefined) {
                entryMap.delete(oldestKey);
            }
        }
        entryMap.set(key, rendered);
        return rendered;
    }

    return renderMarkdownUncached(markdown, safeWidth, useAnsi);
}

export function renderUnifiedDiffLines(
    patch: string,
    width: number,
    options?: RenderDiffOptions,
): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const useAnsi = shouldUseAnsi(options?.ansi);
    if (patch.length === 0) {
        return [];
    }

    const lines = patch.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").split("\n");
    const out: string[] = [];

    for (const rawLine of lines) {
        let styledLine: string;
        if (
            rawLine.startsWith("diff --git ") ||
            rawLine.startsWith("+++ ") ||
            rawLine.startsWith("--- ")
        ) {
            styledLine = style(rawLine, "1;2", useAnsi);
        } else if (
            rawLine.startsWith("index ") ||
            rawLine.startsWith("new file mode") ||
            rawLine.startsWith("deleted file mode") ||
            rawLine.startsWith("rename from ") ||
            rawLine.startsWith("rename to ")
        ) {
            styledLine = style(rawLine, "2", useAnsi);
        } else if (rawLine.startsWith("@@")) {
            styledLine = style(rawLine, "36", useAnsi);
        } else if (rawLine.startsWith("+")) {
            styledLine = style(rawLine, "32", useAnsi);
        } else if (rawLine.startsWith("-")) {
            styledLine = style(rawLine, "31", useAnsi);
        } else {
            styledLine = rawLine;
        }

        out.push(...wrapAnsiLine(styledLine, safeWidth, { useAnsi }));
    }

    return out;
}
