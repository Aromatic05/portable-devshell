import stringWidth from "string-width";

const MAX_HISTORY_ENTRIES = 100;

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface ComposerBufferState {
    readonly text: string;
    readonly cursor: number;
    readonly history: readonly string[];
    readonly historyIndex: number;
    readonly savedDraft: string;
}

export interface ComposerMoveVerticalResult {
    readonly state: ComposerBufferState;
    readonly moved: boolean;
}

export interface ComposerLayoutResult {
    readonly lines: readonly string[];
    readonly cursorRow: number;
    readonly cursorCol: number;
    readonly scrollTop: number;
    readonly totalLines: number;
}

export function splitComposerGraphemes(text: string): string[] {
    if (text.length === 0) {
        return [];
    }
    const result: string[] = [];
    for (const part of graphemeSegmenter.segment(text)) {
        result.push(part.segment);
    }
    return result;
}

function sanitizeComposerText(raw: string): string {
    const normalized = raw.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
    let out = "";
    for (let i = 0; i < normalized.length; i += 1) {
        const code = normalized.charCodeAt(i);
        if (code === 0x0a) {
            out += "\n";
            continue;
        }
        if (code === 0x09) {
            out += "    ";
            continue;
        }
        if (code < 0x20 || code === 0x7f) {
            continue;
        }
        out += normalized[i];
    }
    return out;
}

function clampCursor(cursor: number, length: number): number {
    if (!Number.isFinite(cursor)) {
        return length;
    }
    return Math.max(0, Math.min(length, Math.floor(cursor)));
}

function isHorizontalWhitespace(grapheme: string): boolean {
    return grapheme !== "\n" && /^\s+$/u.test(grapheme);
}

export function createComposerState(initialText = ""): ComposerBufferState {
    const clean = sanitizeComposerText(initialText);
    const graphemes = splitComposerGraphemes(clean);
    return {
        text: clean,
        cursor: graphemes.length,
        history: [],
        historyIndex: -1,
        savedDraft: "",
    };
}

export function composerInsertText(state: ComposerBufferState, text: string): ComposerBufferState {
    const clean = sanitizeComposerText(text);
    if (clean.length === 0) {
        return state;
    }
    const graphemes = splitComposerGraphemes(state.text);
    const insertGraphemes = splitComposerGraphemes(clean);
    const pos = clampCursor(state.cursor, graphemes.length);
    const nextGraphemes = [...graphemes.slice(0, pos), ...insertGraphemes, ...graphemes.slice(pos)];
    return {
        ...state,
        text: nextGraphemes.join(""),
        cursor: pos + insertGraphemes.length,
        historyIndex: -1,
        savedDraft: "",
    };
}

export function composerInsertNewline(state: ComposerBufferState): ComposerBufferState {
    return composerInsertText(state, "\n");
}

export function composerBackspace(state: ComposerBufferState): ComposerBufferState {
    const graphemes = splitComposerGraphemes(state.text);
    const pos = clampCursor(state.cursor, graphemes.length);
    if (pos <= 0) {
        return state;
    }
    const nextGraphemes = [...graphemes.slice(0, pos - 1), ...graphemes.slice(pos)];
    return {
        ...state,
        text: nextGraphemes.join(""),
        cursor: pos - 1,
        historyIndex: -1,
        savedDraft: "",
    };
}

export function composerDeleteForward(state: ComposerBufferState): ComposerBufferState {
    const graphemes = splitComposerGraphemes(state.text);
    const pos = clampCursor(state.cursor, graphemes.length);
    if (pos >= graphemes.length) {
        return state;
    }
    const nextGraphemes = [...graphemes.slice(0, pos), ...graphemes.slice(pos + 1)];
    return {
        ...state,
        text: nextGraphemes.join(""),
        cursor: pos,
        historyIndex: -1,
        savedDraft: "",
    };
}

export function composerMoveLeft(state: ComposerBufferState): ComposerBufferState {
    const graphemes = splitComposerGraphemes(state.text);
    const pos = clampCursor(state.cursor, graphemes.length);
    if (pos <= 0) {
        return state;
    }
    return {
        ...state,
        cursor: pos - 1,
    };
}

export function composerMoveRight(state: ComposerBufferState): ComposerBufferState {
    const graphemes = splitComposerGraphemes(state.text);
    const pos = clampCursor(state.cursor, graphemes.length);
    if (pos >= graphemes.length) {
        return state;
    }
    return {
        ...state,
        cursor: pos + 1,
    };
}

export function composerMoveLineStart(state: ComposerBufferState): ComposerBufferState {
    const graphemes = splitComposerGraphemes(state.text);
    const pos = clampCursor(state.cursor, graphemes.length);
    let lineStart = pos;
    while (lineStart > 0 && graphemes[lineStart - 1] !== "\n") {
        lineStart -= 1;
    }
    if (lineStart === pos) {
        return state;
    }
    return {
        ...state,
        cursor: lineStart,
    };
}

export function composerMoveLineEnd(state: ComposerBufferState): ComposerBufferState {
    const graphemes = splitComposerGraphemes(state.text);
    const pos = clampCursor(state.cursor, graphemes.length);
    let lineEnd = pos;
    while (lineEnd < graphemes.length && graphemes[lineEnd] !== "\n") {
        lineEnd += 1;
    }
    if (lineEnd === pos) {
        return state;
    }
    return {
        ...state,
        cursor: lineEnd,
    };
}

interface LogicalLineSpan {
    readonly start: number;
    readonly end: number;
}

function getLogicalLineSpans(graphemes: readonly string[]): LogicalLineSpan[] {
    const spans: LogicalLineSpan[] = [];
    let start = 0;
    for (let i = 0; i < graphemes.length; i += 1) {
        if (graphemes[i] === "\n") {
            spans.push({ start, end: i });
            start = i + 1;
        }
    }
    spans.push({ start, end: graphemes.length });
    return spans;
}

function measureRangeWidth(graphemes: readonly string[], start: number, end: number): number {
    let width = 0;
    for (let i = start; i < end; i += 1) {
        width += Math.max(0, stringWidth(graphemes[i]));
    }
    return width;
}

function findCursorForTargetWidth(
    graphemes: readonly string[],
    span: LogicalLineSpan,
    targetWidth: number,
): number {
    let acc = 0;
    for (let i = span.start; i < span.end; i += 1) {
        const w = Math.max(0, stringWidth(graphemes[i]));
        if (acc + w > targetWidth) {
            return i;
        }
        acc += w;
    }
    return span.end;
}

export function composerMoveUp(state: ComposerBufferState): ComposerMoveVerticalResult {
    const graphemes = splitComposerGraphemes(state.text);
    const pos = clampCursor(state.cursor, graphemes.length);
    const spans = getLogicalLineSpans(graphemes);
    const currentLineIdx = spans.findIndex((span) => pos >= span.start && pos <= span.end);
    if (currentLineIdx <= 0) {
        return { state, moved: false };
    }
    const currentSpan = spans[currentLineIdx];
    const targetSpan = spans[currentLineIdx - 1];
    const targetColWidth = measureRangeWidth(graphemes, currentSpan.start, pos);
    const nextCursor = findCursorForTargetWidth(graphemes, targetSpan, targetColWidth);
    return {
        state: {
            ...state,
            cursor: nextCursor,
        },
        moved: true,
    };
}

export function composerMoveDown(state: ComposerBufferState): ComposerMoveVerticalResult {
    const graphemes = splitComposerGraphemes(state.text);
    const pos = clampCursor(state.cursor, graphemes.length);
    const spans = getLogicalLineSpans(graphemes);
    const currentLineIdx = spans.findIndex((span) => pos >= span.start && pos <= span.end);
    if (currentLineIdx === -1 || currentLineIdx >= spans.length - 1) {
        return { state, moved: false };
    }
    const currentSpan = spans[currentLineIdx];
    const targetSpan = spans[currentLineIdx + 1];
    const targetColWidth = measureRangeWidth(graphemes, currentSpan.start, pos);
    const nextCursor = findCursorForTargetWidth(graphemes, targetSpan, targetColWidth);
    return {
        state: {
            ...state,
            cursor: nextCursor,
        },
        moved: true,
    };
}

export function composerDeleteWordBackward(state: ComposerBufferState): ComposerBufferState {
    const graphemes = splitComposerGraphemes(state.text);
    const pos = clampCursor(state.cursor, graphemes.length);
    if (pos <= 0) {
        return state;
    }

    let cutStart = pos;
    if (graphemes[cutStart - 1] === "\n") {
        cutStart -= 1;
    } else {
        while (cutStart > 0 && isHorizontalWhitespace(graphemes[cutStart - 1])) {
            cutStart -= 1;
        }
        while (
            cutStart > 0 &&
            graphemes[cutStart - 1] !== "\n" &&
            !isHorizontalWhitespace(graphemes[cutStart - 1])
        ) {
            cutStart -= 1;
        }
    }

    const nextGraphemes = [...graphemes.slice(0, cutStart), ...graphemes.slice(pos)];
    return {
        ...state,
        text: nextGraphemes.join(""),
        cursor: cutStart,
        historyIndex: -1,
        savedDraft: "",
    };
}

export function composerKillLineBefore(state: ComposerBufferState): ComposerBufferState {
    const graphemes = splitComposerGraphemes(state.text);
    const pos = clampCursor(state.cursor, graphemes.length);
    let lineStart = pos;
    while (lineStart > 0 && graphemes[lineStart - 1] !== "\n") {
        lineStart -= 1;
    }
    if (lineStart === pos) {
        return state;
    }
    const nextGraphemes = [...graphemes.slice(0, lineStart), ...graphemes.slice(pos)];
    return {
        ...state,
        text: nextGraphemes.join(""),
        cursor: lineStart,
        historyIndex: -1,
        savedDraft: "",
    };
}

export function composerPushHistory(
    state: ComposerBufferState,
    submittedText: string,
): ComposerBufferState {
    const clean = sanitizeComposerText(submittedText);
    let nextHistory = state.history;
    if (clean.trim().length > 0) {
        const last = state.history[state.history.length - 1];
        if (last !== clean) {
            const appended = [...state.history, clean];
            nextHistory =
                appended.length > MAX_HISTORY_ENTRIES
                    ? appended.slice(appended.length - MAX_HISTORY_ENTRIES)
                    : appended;
        }
    }
    return {
        text: "",
        cursor: 0,
        history: nextHistory,
        historyIndex: -1,
        savedDraft: "",
    };
}

export function composerHistoryPrev(state: ComposerBufferState): ComposerBufferState {
    if (state.history.length === 0) {
        return state;
    }
    if (state.historyIndex === -1) {
        const nextIndex = state.history.length - 1;
        const entry = state.history[nextIndex];
        return {
            ...state,
            text: entry,
            cursor: splitComposerGraphemes(entry).length,
            historyIndex: nextIndex,
            savedDraft: state.text,
        };
    }
    if (state.historyIndex <= 0) {
        return state;
    }
    const nextIndex = state.historyIndex - 1;
    const entry = state.history[nextIndex];
    return {
        ...state,
        text: entry,
        cursor: splitComposerGraphemes(entry).length,
        historyIndex: nextIndex,
    };
}

export function composerHistoryNext(state: ComposerBufferState): ComposerBufferState {
    if (state.historyIndex === -1) {
        return state;
    }
    if (state.historyIndex >= state.history.length - 1) {
        return {
            ...state,
            text: state.savedDraft,
            cursor: splitComposerGraphemes(state.savedDraft).length,
            historyIndex: -1,
            savedDraft: "",
        };
    }
    const nextIndex = state.historyIndex + 1;
    const entry = state.history[nextIndex];
    return {
        ...state,
        text: entry,
        cursor: splitComposerGraphemes(entry).length,
        historyIndex: nextIndex,
    };
}

export function layoutComposerLines(
    state: ComposerBufferState,
    innerWidth: number,
    maxVisibleRows: number,
): ComposerLayoutResult {
    const safeWidth = Math.max(1, Math.floor(innerWidth));
    const safeVisibleRows = Math.max(1, Math.floor(maxVisibleRows));
    const graphemes = splitComposerGraphemes(state.text);
    const cursorPos = clampCursor(state.cursor, graphemes.length);

    const allLines: string[] = [];
    let currentLine = "";
    let currentCol = 0;
    let absCursorRow = 0;
    let absCursorCol = 0;
    let cursorRecorded = false;

    for (let i = 0; i < graphemes.length; i += 1) {
        const g = graphemes[i];
        if (g === "\n") {
            if (i === cursorPos) {
                absCursorRow = allLines.length;
                absCursorCol = currentCol;
                cursorRecorded = true;
            }
            allLines.push(currentLine);
            currentLine = "";
            currentCol = 0;
            continue;
        }

        const w = Math.max(0, stringWidth(g));
        if (currentCol > 0 && currentCol + w > safeWidth) {
            allLines.push(currentLine);
            currentLine = "";
            currentCol = 0;
        }

        if (i === cursorPos) {
            absCursorRow = allLines.length;
            absCursorCol = currentCol;
            cursorRecorded = true;
        }

        currentLine += g;
        currentCol += w;
    }

    if (!cursorRecorded) {
        absCursorRow = allLines.length;
        absCursorCol = currentCol;
    }
    allLines.push(currentLine);

    const totalLines = allLines.length;
    let scrollTop = 0;
    if (totalLines > safeVisibleRows) {
        scrollTop = Math.max(
            0,
            Math.min(absCursorRow - safeVisibleRows + 1, totalLines - safeVisibleRows),
        );
    }

    const lines = allLines.slice(scrollTop, scrollTop + safeVisibleRows);
    const cursorRow = absCursorRow - scrollTop;
    const cursorCol = absCursorCol;

    return {
        lines,
        cursorRow,
        cursorCol,
        scrollTop,
        totalLines,
    };
}
