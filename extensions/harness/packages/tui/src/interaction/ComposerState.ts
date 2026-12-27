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

export const splitComposerGraphemes = (text: string): string[] =>
    text.length ? Array.from(graphemeSegmenter.segment(text), (p) => p.segment) : [];

export const sanitizeControlChars = (raw: string, expandTabs = true): string => {
    let out = "";
    for (const ch of raw.replace(/\r\n?/gu, "\n")) {
        const c = ch.charCodeAt(0);
        if (c === 0x09) out += expandTabs ? "    " : "\t";
        else if (c === 0x0a || (c >= 0x20 && c !== 0x7f)) out += ch;
    }
    return out;
};
const sanitize = (raw: string) => sanitizeControlChars(raw, true);
const clampCursor = (c: number, len: number) =>
    Number.isFinite(c) ? Math.max(0, Math.min(len, Math.floor(c))) : len;
const prep = (s: ComposerBufferState) => {
    const g = splitComposerGraphemes(s.text);
    return [g, clampCursor(s.cursor, g.length)] as const;
};
const isHorizWs = (g: string) => g !== "\n" && /^\s+$/u.test(g);
const editText = (
    s: ComposerBufferState,
    g: readonly string[],
    start: number,
    end: number,
    ins: readonly string[] = [],
): ComposerBufferState => ({
    ...s,
    text: [...g.slice(0, start), ...ins, ...g.slice(end)].join(""),
    cursor: start + ins.length,
    historyIndex: -1,
    savedDraft: "",
});
const findLineEdge = (g: readonly string[], pos: number, dir: -1 | 1) => {
    let i = pos;
    if (dir < 0) while (i > 0 && g[i - 1] !== "\n") i -= 1;
    else while (i < g.length && g[i] !== "\n") i += 1;
    return i;
};

export function createComposerState(initialText = ""): ComposerBufferState {
    const clean = sanitize(initialText);
    return {
        text: clean,
        cursor: splitComposerGraphemes(clean).length,
        history: [],
        historyIndex: -1,
        savedDraft: "",
    };
}
export function composerInsertText(state: ComposerBufferState, text: string): ComposerBufferState {
    const clean = sanitize(text);
    if (!clean) return state;
    const [g, pos] = prep(state);
    return editText(state, g, pos, pos, splitComposerGraphemes(clean));
}
export const composerInsertNewline = (s: ComposerBufferState) => composerInsertText(s, "\n");
export const composerBackspace = (s: ComposerBufferState) => {
    const [g, pos] = prep(s);
    return pos <= 0 ? s : editText(s, g, pos - 1, pos);
};
export const composerDeleteForward = (s: ComposerBufferState) => {
    const [g, pos] = prep(s);
    return pos >= g.length ? s : editText(s, g, pos, pos + 1);
};
const moveHoriz = (s: ComposerBufferState, d: -1 | 1): ComposerBufferState => {
    const [g, pos] = prep(s);
    const next = pos + d;
    return next < 0 || next > g.length ? s : { ...s, cursor: next };
};
export const composerMoveLeft = (s: ComposerBufferState) => moveHoriz(s, -1);
export const composerMoveRight = (s: ComposerBufferState) => moveHoriz(s, 1);
const moveEdge = (s: ComposerBufferState, d: -1 | 1): ComposerBufferState => {
    const [g, pos] = prep(s);
    const edge = findLineEdge(g, pos, d);
    return edge === pos ? s : { ...s, cursor: edge };
};
export const composerMoveLineStart = (s: ComposerBufferState) => moveEdge(s, -1);
export const composerMoveLineEnd = (s: ComposerBufferState) => moveEdge(s, 1);

function moveVertical(state: ComposerBufferState, delta: -1 | 1) {
    const [g, pos] = prep(state);
    const spans: Array<[number, number]> = [];
    let start = 0;
    for (let i = 0; i < g.length; i += 1) {
        if (g[i] === "\n") {
            spans.push([start, i]);
            start = i + 1;
        }
    }
    spans.push([start, g.length]);
    const lineIdx = spans.findIndex(([s, e]) => pos >= s && pos <= e);
    const target = spans[lineIdx + delta];
    if (lineIdx === -1 || !target) return { state, moved: false };
    let targetW = 0;
    for (let i = spans[lineIdx][0]; i < pos; i += 1) targetW += Math.max(0, stringWidth(g[i]));
    let [acc, nextCursor] = [0, target[1]];
    for (let i = target[0]; i < target[1]; i += 1) {
        const w = Math.max(0, stringWidth(g[i]));
        if (acc + w > targetW) {
            nextCursor = i;
            break;
        }
        acc += w;
    }
    return { state: { ...state, cursor: nextCursor }, moved: true };
}
export const composerMoveUp = (s: ComposerBufferState) => moveVertical(s, -1);
export const composerMoveDown = (s: ComposerBufferState) => moveVertical(s, 1);

export function composerDeleteWordBackward(state: ComposerBufferState): ComposerBufferState {
    const [g, pos] = prep(state);
    if (pos <= 0) return state;
    let cut = pos;
    if (g[cut - 1] === "\n") cut -= 1;
    else {
        while (cut > 0 && isHorizWs(g[cut - 1])) cut -= 1;
        while (cut > 0 && g[cut - 1] !== "\n" && !isHorizWs(g[cut - 1])) cut -= 1;
    }
    return editText(state, g, cut, pos);
}
export function composerKillLineBefore(state: ComposerBufferState): ComposerBufferState {
    const [g, pos] = prep(state);
    const lineStart = findLineEdge(g, pos, -1);
    return lineStart === pos ? state : editText(state, g, lineStart, pos);
}
export function composerPushHistory(
    state: ComposerBufferState,
    submittedText: string,
): ComposerBufferState {
    const clean = sanitize(submittedText);
    const history =
        clean.trim() && state.history[state.history.length - 1] !== clean
            ? [...state.history, clean].slice(-MAX_HISTORY_ENTRIES)
            : state.history;
    return { text: "", cursor: 0, history, historyIndex: -1, savedDraft: "" };
}
function stepHistory(state: ComposerBufferState, delta: -1 | 1): ComposerBufferState {
    const fresh = state.historyIndex === -1;
    if (delta < 0) {
        if (!state.history.length || (!fresh && state.historyIndex <= 0)) return state;
        const nextIdx = fresh ? state.history.length - 1 : state.historyIndex - 1;
        const text = state.history[nextIdx];
        return {
            ...state,
            text,
            cursor: splitComposerGraphemes(text).length,
            historyIndex: nextIdx,
            ...(fresh ? { savedDraft: state.text } : {}),
        };
    }
    if (fresh) return state;
    const nextIdx = state.historyIndex + 1;
    const restore = nextIdx >= state.history.length;
    const text = restore ? state.savedDraft : state.history[nextIdx];
    return {
        ...state,
        text,
        cursor: splitComposerGraphemes(text).length,
        historyIndex: restore ? -1 : nextIdx,
        ...(restore ? { savedDraft: "" } : {}),
    };
}
export const composerHistoryPrev = (s: ComposerBufferState) => stepHistory(s, -1);
export const composerHistoryNext = (s: ComposerBufferState) => stepHistory(s, 1);

export function layoutComposerLines(
    state: ComposerBufferState,
    innerWidth: number,
    maxVisibleRows: number,
) {
    const [safeW, safeRows] = [
        Math.max(1, Math.floor(innerWidth)),
        Math.max(1, Math.floor(maxVisibleRows)),
    ];
    const [g, cursorPos] = prep(state);
    const allLines: string[] = [];
    let [cur, col, absRow, absCol, recorded] = ["", 0, 0, 0, false];
    const mark = () => ([absRow, absCol, recorded] = [allLines.length, col, true]);
    const pushLine = () => {
        allLines.push(cur);
        [cur, col] = ["", 0];
    };
    for (let i = 0; i < g.length; i += 1) {
        const ch = g[i];
        if (ch === "\n") {
            if (i === cursorPos) mark();
            pushLine();
            continue;
        }
        const w = Math.max(0, stringWidth(ch));
        if (col > 0 && col + w > safeW) pushLine();
        if (i === cursorPos) mark();
        cur += ch;
        col += w;
    }
    if (!recorded) mark();
    allLines.push(cur);
    const totalLines = allLines.length;
    const scrollTop =
        totalLines > safeRows
            ? Math.max(0, Math.min(absRow - safeRows + 1, totalLines - safeRows))
            : 0;
    return {
        lines: allLines.slice(scrollTop, scrollTop + safeRows),
        cursorRow: absRow - scrollTop,
        cursorCol: absCol,
        scrollTop,
        totalLines,
    };
}
