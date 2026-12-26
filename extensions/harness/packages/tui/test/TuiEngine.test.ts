import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import stringWidth from "string-width";
import {
    DISABLE_BRACKETED_PASTE,
    DISABLE_KITTY_KEYBOARD,
    DISABLE_SGR_MOUSE,
    DiffStdoutStream,
    ENABLE_BRACKETED_PASTE,
    ENABLE_KITTY_KEYBOARD,
    ENABLE_SGR_MOUSE,
    ENTER_ALT_SCREEN,
    EXIT_ALT_SCREEN,
    HIDE_CURSOR,
    SHOW_CURSOR,
    SYNC_END,
    SYNC_START,
    TerminalScreenSession,
    copyToClipboardOsc52,
    encodeOsc52Clipboard,
    type DiffStdoutTarget,
} from "../src/TerminalScreen.js";
import { VtInputParser, type TuiInputEvent } from "../src/InputParser.js";
import {
    composerBackspace,
    composerDeleteForward,
    composerDeleteWordBackward,
    composerHistoryNext,
    composerHistoryPrev,
    composerInsertNewline,
    composerInsertText,
    composerKillLineBefore,
    composerMoveDown,
    composerMoveLeft,
    composerMoveLineEnd,
    composerMoveLineStart,
    composerMoveRight,
    composerMoveUp,
    composerPushHistory,
    createComposerState,
    layoutComposerLines,
} from "../src/ComposerState.js";
import { renderMarkdownLines, renderUnifiedDiffLines } from "../src/MarkdownRenderer.js";

class MockStdoutTarget extends EventEmitter implements DiffStdoutTarget {
    columns: number;
    rows: number;
    readonly isTTY = true;
    readonly writes: string[] = [];

    constructor(columns = 80, rows = 6) {
        super();
        this.columns = columns;
        this.rows = rows;
    }

    write(chunk: string): boolean {
        this.writes.push(chunk);
        return true;
    }

    resizeTo(columns: number, rows: number): void {
        this.columns = columns;
        this.rows = rows;
        this.emit("resize");
    }
}

describe("TerminalScreen", () => {
    it("exports exact VT ANSI sequences", () => {
        assert.equal(ENTER_ALT_SCREEN, "\x1b[?1049h");
        assert.equal(EXIT_ALT_SCREEN, "\x1b[?1049l");
        assert.equal(ENABLE_BRACKETED_PASTE, "\x1b[?2004h");
        assert.equal(DISABLE_BRACKETED_PASTE, "\x1b[?2004l");
        assert.equal(ENABLE_KITTY_KEYBOARD, "\x1b[>1u");
        assert.equal(DISABLE_KITTY_KEYBOARD, "\x1b[<u");
        assert.equal(ENABLE_SGR_MOUSE, "\x1b[?1000h\x1b[?1006h");
        assert.equal(DISABLE_SGR_MOUSE, "\x1b[?1006l\x1b[?1000l");
        assert.equal(SYNC_START, "\x1b[?2026h");
        assert.equal(SYNC_END, "\x1b[?2026l");
        assert.equal(SHOW_CURSOR, "\x1b[?25h");
        assert.equal(HIDE_CURSOR, "\x1b[?25l");
    });

    it("encodes OSC 52 clipboard payloads for standard terminals and tmux passthrough", () => {
        const text = "hello 你好";
        const expectedB64 = Buffer.from(text, "utf8").toString("base64");

        const standard = encodeOsc52Clipboard(text);
        assert.equal(standard, `\x1b]52;c;${expectedB64}\x07`);

        const tmux = encodeOsc52Clipboard(text, { inTmux: true });
        assert.equal(tmux, `\x1bPtmux;\x1b\x1b]52;c;${expectedB64}\x07\x1b\\`);

        const mockTarget = new MockStdoutTarget();
        const ok = copyToClipboardOsc52(text, mockTarget as unknown as NodeJS.WriteStream, {
            TMUX: "/tmp/tmux-1000/default,123,0",
        });
        assert.equal(ok, true);
        assert.equal(mockTarget.writes.length, 1);
        assert.equal(mockTarget.writes[0], tmux);
    });

    it("DiffStdoutStream strips destructive clears, diffs only changed rows, wraps in sync markers, and positions hardware cursor", () => {
        const target = new MockStdoutTarget(80, 4);
        const stream = new DiffStdoutStream(target, { mode: "alt-screen" });

        // Frame 1: includes Ink-style destructive clears & cursor-up erase sequences
        stream.write("\x1b[2J\x1b[3J\x1b[H\x1b[?25l\x1b[2K\x1b[2AHeader\nRow 2\nRow 3\nFooter\n");

        assert.equal(target.writes.length, 1);
        const frame1 = target.writes[0];
        assert.ok(frame1.startsWith(`${SYNC_START}${HIDE_CURSOR}`));
        assert.ok(frame1.endsWith(SYNC_END));
        assert.equal(frame1.includes("\x1b[2J"), false);
        assert.equal(frame1.includes("\x1b[3J"), false);
        assert.ok(frame1.includes("\x1b[1;1H\x1b[2KHeader"));
        assert.ok(frame1.includes("\x1b[2;1H\x1b[2KRow 2"));
        assert.ok(frame1.includes("\x1b[3;1H\x1b[2KRow 3"));
        assert.ok(frame1.includes("\x1b[4;1H\x1b[2KFooter"));
        assert.equal(stream.framesRendered, 1);
        assert.equal(stream.changedRowsTotal, 4);

        // Frame 2: only row 3 changes, plus hardware cursor positioned for IME
        stream.setHardwareCursor(4, 12);
        stream.write("Header\nRow 2\nRow 3 updated\nFooter\n");

        assert.equal(target.writes.length, 2);
        const frame2 = target.writes[1];
        assert.ok(frame2.startsWith(`${SYNC_START}${HIDE_CURSOR}`));
        assert.ok(frame2.endsWith(`\x1b[4;12H${SHOW_CURSOR}${SYNC_END}`));
        assert.equal(frame2.includes("\x1b[2J"), false);
        assert.equal(frame2.includes("\x1b[3J"), false);
        assert.equal(frame2.includes("Header"), false);
        assert.equal(frame2.includes("Row 2"), false);
        assert.equal(frame2.includes("Footer"), false);
        assert.ok(frame2.includes("\x1b[3;1H\x1b[2KRow 3 updated"));
        assert.equal(stream.framesRendered, 2);
        assert.equal(stream.changedRowsTotal, 5);
        assert.ok(stream.bytesWritten > 0);

        // Frame 3: identical content & cursor -> emits zero writes
        stream.write("Header\nRow 2\nRow 3 updated\nFooter\n");
        assert.equal(target.writes.length, 2);

        // Resize clears diff state and emits clean full-viewport sync frame without \x1b[3J
        let resizeEvents = 0;
        stream.on("resize", () => {
            resizeEvents += 1;
        });
        target.resizeTo(100, 3);
        assert.equal(resizeEvents, 1);
        assert.equal(stream.columns, 100);
        assert.equal(stream.rows, 3);

        stream.write("Header\nRow 2\nRow 3 updated\n");
        assert.equal(target.writes.length, 3);
        const frame3 = target.writes[2];
        assert.equal(frame3.includes("\x1b[3J"), false);
        assert.ok(frame3.includes("\x1b[1;1H\x1b[2KHeader"));
        assert.ok(frame3.includes("\x1b[2;1H\x1b[2KRow 2"));
        assert.ok(frame3.includes("\x1b[3;1H\x1b[2KRow 3 updated"));
        assert.equal(stream.changedRowsTotal, 8);

        stream.dispose();
    });

    it("DiffStdoutStream inline mode strips scrollback wipes while passing through text", () => {
        const target = new MockStdoutTarget(80, 24);
        const stream = new DiffStdoutStream(target, { mode: "inline" });

        stream.write("\x1b[3JHello inline\n");
        assert.equal(target.writes.length, 1);
        assert.equal(target.writes[0], "Hello inline\n");
        assert.equal(target.writes[0].includes("\x1b[3J"), false);
        stream.dispose();
    });

    it("TerminalScreenSession handles enter, runtime mouse toggle, external editor pause/resume, and idempotent leave", () => {
        const target = new MockStdoutTarget(80, 3);
        const diffStream = new DiffStdoutStream(target, { mode: "alt-screen" });
        const rawModeLog: boolean[] = [];
        const fakeStdin = {
            isRaw: true,
            setRawMode(mode: boolean) {
                fakeStdin.isRaw = mode;
                rawModeLog.push(mode);
            },
        };

        const session = new TerminalScreenSession({
            stdout: target,
            stdin: fakeStdin,
            diffStream,
        });

        session.enter({
            altScreen: true,
            bracketedPaste: true,
            kittyKeyboard: true,
            mouse: false,
        });
        assert.equal(session.isEntered, true);
        assert.equal(
            target.writes[0],
            `${ENTER_ALT_SCREEN}${HIDE_CURSOR}${ENABLE_BRACKETED_PASTE}${ENABLE_KITTY_KEYBOARD}`,
        );

        // Runtime mouse toggle
        session.setMouseEnabled(true);
        assert.equal(session.mouseEnabled, true);
        assert.equal(target.writes[1], ENABLE_SGR_MOUSE);

        // Render a frame so resume triggers a repaint
        diffStream.write("Line 1\nLine 2\nLine 3\n");
        const writesBeforePause = target.writes.length;

        session.pauseForExternalEditor();
        assert.equal(session.isPaused, true);
        assert.deepEqual(rawModeLog, [false]);
        const pauseSeq = target.writes[writesBeforePause];
        assert.ok(pauseSeq.includes(DISABLE_SGR_MOUSE));
        assert.ok(pauseSeq.includes(DISABLE_KITTY_KEYBOARD));
        assert.ok(pauseSeq.includes(DISABLE_BRACKETED_PASTE));
        assert.ok(pauseSeq.includes(SHOW_CURSOR));
        assert.ok(pauseSeq.includes(EXIT_ALT_SCREEN));

        const writesBeforeResume = target.writes.length;
        session.resumeAfterExternalEditor();
        assert.equal(session.isPaused, false);
        assert.deepEqual(rawModeLog, [false, true]);
        assert.ok(target.writes[writesBeforeResume].includes(ENTER_ALT_SCREEN));
        // Repaint frame written immediately after resume
        assert.ok(target.writes.length > writesBeforeResume + 1);
        assert.ok(target.writes[writesBeforeResume + 1].includes("\x1b[1;1H\x1b[2KLine 1"));

        const writesBeforeLeave = target.writes.length;
        session.leave();
        session.leave(); // idempotent
        assert.equal(session.isEntered, false);
        assert.equal(target.writes.length, writesBeforeLeave + 1);
        assert.ok(target.writes[writesBeforeLeave].includes(EXIT_ALT_SCREEN));
        assert.ok(target.writes[writesBeforeLeave].includes(SHOW_CURSOR));

        diffStream.dispose();
    });
});

describe("VtInputParser", () => {
    it("parses bracketed paste in single chunk and split across chunk boundaries", () => {
        const parser = new VtInputParser();

        const single = parser.feed("pre\x1b[200~line1\r\nline2\rline3\x00\x7f\x1b[201~post");
        assert.deepEqual(single, [
            { kind: "text", text: "pre" },
            { kind: "paste", text: "line1\nline2\nline3" },
            { kind: "text", text: "post" },
        ]);

        // Split start marker, body, and end marker across multiple tiny chunks
        const chunks = ["\x1b[20", "0~hello ", "世界\r\n", "next\x1b[20", "1~!"];
        const collected: TuiInputEvent[] = [];
        for (const chunk of chunks) {
            collected.push(...parser.feed(chunk));
        }
        assert.deepEqual(collected, [
            { kind: "paste", text: "hello 世界\nnext" },
            { kind: "text", text: "!" },
        ]);
    });

    it("parses Kitty keyboard CSI u sequences including Shift+Enter, Escape, Shift+Tab, and modified keys", () => {
        const parser = new VtInputParser();

        assert.deepEqual(parser.feed("\x1b[13;2u"), [
            { kind: "key", name: "enter", ctrl: false, alt: false, shift: true },
        ]);
        assert.deepEqual(parser.feed("\x1b[27u"), [
            { kind: "key", name: "escape", ctrl: false, alt: false, shift: false },
        ]);
        assert.deepEqual(parser.feed("\x1b[9;2u"), [
            { kind: "key", name: "tab", ctrl: false, alt: false, shift: true },
        ]);
        assert.deepEqual(parser.feed("\x1b[97;5u"), [
            { kind: "key", name: "a", ctrl: true, alt: false, shift: false },
        ]);
        assert.deepEqual(parser.feed("\x1b[109;3u"), [
            { kind: "key", name: "m", ctrl: false, alt: true, shift: false },
        ]);
    });

    it("parses coalesced backspace bursts, Ctrl keys, Alt shortcuts, and never leaks control bytes into text", () => {
        const parser = new VtInputParser();

        // Coalesced backspace burst
        assert.deepEqual(parser.feed("\x7f\x7f"), [
            { kind: "key", name: "backspace", ctrl: false, alt: false, shift: false },
            { kind: "key", name: "backspace", ctrl: false, alt: false, shift: false },
        ]);

        // Alt+1..4, Alt+m, Alt+Enter
        assert.deepEqual(parser.feed("\x1b1\x1b2\x1b3\x1b4\x1bm\x1b\r"), [
            { kind: "key", name: "1", ctrl: false, alt: true, shift: false },
            { kind: "key", name: "2", ctrl: false, alt: true, shift: false },
            { kind: "key", name: "3", ctrl: false, alt: true, shift: false },
            { kind: "key", name: "4", ctrl: false, alt: true, shift: false },
            { kind: "key", name: "m", ctrl: false, alt: true, shift: false },
            { kind: "key", name: "enter", ctrl: false, alt: true, shift: false },
        ]);

        // Ctrl+A, W, U, K, O, G, Y, D, J + Enter + Tab
        const ctrlBytes = "\x01\x17\x15\x0b\x0f\x07\x19\x04\x0a\x0d\x09";
        assert.deepEqual(parser.feed(ctrlBytes), [
            { kind: "key", name: "a", ctrl: true, alt: false, shift: false },
            { kind: "key", name: "w", ctrl: true, alt: false, shift: false },
            { kind: "key", name: "u", ctrl: true, alt: false, shift: false },
            { kind: "key", name: "k", ctrl: true, alt: false, shift: false },
            { kind: "key", name: "o", ctrl: true, alt: false, shift: false },
            { kind: "key", name: "g", ctrl: true, alt: false, shift: false },
            { kind: "key", name: "y", ctrl: true, alt: false, shift: false },
            { kind: "key", name: "d", ctrl: true, alt: false, shift: false },
            { kind: "key", name: "j", ctrl: true, alt: false, shift: false },
            { kind: "key", name: "enter", ctrl: false, alt: false, shift: false },
            { kind: "key", name: "tab", ctrl: false, alt: false, shift: false },
        ]);

        // Verify zero raw \r or \x7f leakage into text events
        const mixed = parser.feed("abc\rdef\x7fghi\x00jkl");
        for (const ev of mixed) {
            if (ev.kind === "text") {
                for (let i = 0; i < ev.text.length; i += 1) {
                    const code = ev.text.charCodeAt(i);
                    assert.ok(code >= 0x20 && code !== 0x7f, `Unexpected control char ${code}`);
                }
            }
        }
    });

    it("parses SGR mouse wheel/press/release and standard VT navigation/function keys", () => {
        const parser = new VtInputParser();

        assert.deepEqual(parser.feed("\x1b[<64;15;9M\x1b[<65;15;10M\x1b[<0;3;4M\x1b[<0;3;4m"), [
            { kind: "mouse", action: "wheel_up", button: 64, col: 15, row: 9 },
            { kind: "mouse", action: "wheel_down", button: 65, col: 15, row: 10 },
            { kind: "mouse", action: "press", button: 0, col: 3, row: 4 },
            { kind: "mouse", action: "release", button: 0, col: 3, row: 4 },
        ]);

        assert.deepEqual(
            parser.feed(
                "\x1b[A\x1bOB\x1b[1;5C\x1b[H\x1b[4~\x1b[3~\x1b[5~\x1b[6~\x1b[Z\x1bOP\x1bOS",
            ),
            [
                { kind: "key", name: "up", ctrl: false, alt: false, shift: false },
                { kind: "key", name: "down", ctrl: false, alt: false, shift: false },
                { kind: "key", name: "right", ctrl: true, alt: false, shift: false },
                { kind: "key", name: "home", ctrl: false, alt: false, shift: false },
                { kind: "key", name: "end", ctrl: false, alt: false, shift: false },
                { kind: "key", name: "delete", ctrl: false, alt: false, shift: false },
                { kind: "key", name: "pageup", ctrl: false, alt: false, shift: false },
                { kind: "key", name: "pagedown", ctrl: false, alt: false, shift: false },
                { kind: "key", name: "tab", ctrl: false, alt: false, shift: true },
                { kind: "key", name: "f1", ctrl: false, alt: false, shift: false },
                { kind: "key", name: "f4", ctrl: false, alt: false, shift: false },
            ],
        );

        // Standalone Escape flushed via flushPendingEscape()
        assert.deepEqual(parser.feed("\x1b"), []);
        assert.equal(parser.hasPendingEscape, true);
        assert.deepEqual(parser.flushPendingEscape(), [
            { kind: "key", name: "escape", ctrl: false, alt: false, shift: false },
        ]);
        assert.equal(parser.hasPendingEscape, false);
    });

    it("reassembles multi-byte CJK and emoji UTF-8 split across Buffer chunks", () => {
        const parser = new VtInputParser();
        const bytes = Buffer.from("你好🚀世界", "utf8");
        const events: TuiInputEvent[] = [];

        // Feed 1 byte at a time to stress-test multi-byte UTF-8 reassembly
        for (let i = 0; i < bytes.length; i += 1) {
            events.push(...parser.feed(bytes.subarray(i, i + 1)));
        }

        const combined = events
            .filter((ev): ev is Extract<TuiInputEvent, { kind: "text" }> => ev.kind === "text")
            .map((ev) => ev.text)
            .join("");
        assert.equal(combined, "你好🚀世界");
    });
});

describe("ComposerState", () => {
    it("handles CJK and multi-codepoint emoji grapheme editing accurately", () => {
        let state = createComposerState("你好👨‍👩‍👧‍👦!");
        assert.equal(state.cursor, 4);

        // Move left past "!", then delete the entire family emoji in a single backspace
        state = composerMoveLeft(state);
        assert.equal(state.cursor, 3);
        state = composerBackspace(state);
        assert.equal(state.text, "你好!");
        assert.equal(state.cursor, 2);

        // Move left to between "你" and "好" and delete forward
        state = composerMoveLeft(state);
        assert.equal(state.cursor, 1);
        state = composerDeleteForward(state);
        assert.equal(state.text, "你!");
        assert.equal(state.cursor, 1);

        // Insert text at cursor and move right
        state = composerInsertText(state, "世");
        assert.equal(state.text, "你世!");
        assert.equal(state.cursor, 2);
        state = composerMoveRight(state);
        assert.equal(state.cursor, 3);
    });

    it("supports multiline paste normalization, vertical movement, and readline shortcuts (Ctrl+A/E/W/U)", () => {
        let state = createComposerState();
        state = composerInsertText(state, "first line\r\nsecond line\rthird\x00 line");
        assert.equal(state.text, "first line\nsecond line\nthird line");

        // Down on last line reports moved: false
        const downEnd = composerMoveDown(state);
        assert.equal(downEnd.moved, false);

        // Up moves to second line, then first line, then reports moved: false
        const up1 = composerMoveUp(state);
        assert.equal(up1.moved, true);
        state = up1.state;
        const up2 = composerMoveUp(state);
        assert.equal(up2.moved, true);
        state = up2.state;
        const upTop = composerMoveUp(state);
        assert.equal(upTop.moved, false);

        // Ctrl+A / Ctrl+E move to start/end of current line
        state = composerMoveLineStart(state);
        assert.equal(state.cursor, 0);
        state = composerMoveLineEnd(state);
        assert.equal(state.cursor, 10); // end of "first line"

        // Ctrl+W deletes previous word ("line")
        state = composerDeleteWordBackward(state);
        assert.equal(state.text, "first \nsecond line\nthird line");
        assert.equal(state.cursor, 6);

        // Ctrl+U kills remaining text before cursor on current line ("first ")
        state = composerKillLineBefore(state);
        assert.equal(state.text, "\nsecond line\nthird line");
        assert.equal(state.cursor, 0);

        // Insert newline
        state = composerInsertNewline(state);
        assert.equal(state.text, "\n\nsecond line\nthird line");
        assert.equal(state.cursor, 1);
    });

    it("manages history deduplication, 100-entry cap, and draft preservation", () => {
        let state = createComposerState();
        state = composerPushHistory(state, "first cmd");
        state = composerPushHistory(state, "first cmd"); // consecutive duplicate ignored
        state = composerPushHistory(state, "second cmd");
        assert.deepEqual(state.history, ["first cmd", "second cmd"]);
        assert.equal(state.text, "");
        assert.equal(state.cursor, 0);

        // Type draft, recall prev twice, then return to draft
        state = composerInsertText(state, "my draft");
        state = composerHistoryPrev(state);
        assert.equal(state.text, "second cmd");
        state = composerHistoryPrev(state);
        assert.equal(state.text, "first cmd");
        state = composerHistoryNext(state);
        assert.equal(state.text, "second cmd");
        state = composerHistoryNext(state);
        assert.equal(state.text, "my draft");
        assert.equal(state.historyIndex, -1);

        // Cap at 100 entries
        for (let i = 0; i < 120; i += 1) {
            state = composerPushHistory(state, `cmd-${i}`);
        }
        assert.equal(state.history.length, 100);
        assert.equal(state.history[0], "cmd-20");
        assert.equal(state.history[99], "cmd-119");
    });

    it("layoutComposerLines computes exact CJK double-width cursor column and viewport scrolling", () => {
        // "你好a" in width 4: row 0 = "你好" (width 4), row 1 = "a" (width 1)
        let state = createComposerState("你好a");
        const atEnd = layoutComposerLines(state, 4, 3);
        assert.deepEqual(atEnd.lines, ["你好", "a"]);
        assert.equal(atEnd.cursorRow, 1);
        assert.equal(atEnd.cursorCol, 1);
        assert.equal(atEnd.totalLines, 2);

        // Cursor after "你" (grapheme index 1) -> col 2 on row 0
        state = { ...state, cursor: 1 };
        const afterNi = layoutComposerLines(state, 10, 3);
        assert.equal(afterNi.cursorRow, 0);
        assert.equal(afterNi.cursorCol, 2);

        // Cursor after "你好" (grapheme index 2) in wide box -> col 4 on row 0
        state = { ...state, cursor: 2 };
        const afterNiHao = layoutComposerLines(state, 10, 3);
        assert.equal(afterNiHao.cursorRow, 0);
        assert.equal(afterNiHao.cursorCol, 4);

        // Multiline scroll window: 5 lines with maxVisibleRows = 2, cursor at bottom
        const scrolled = layoutComposerLines(createComposerState("L1\nL2\nL3\nL4\nL5"), 20, 2);
        assert.equal(scrolled.totalLines, 5);
        assert.equal(scrolled.scrollTop, 3);
        assert.deepEqual(scrolled.lines, ["L4", "L5"]);
        assert.equal(scrolled.cursorRow, 1);
        assert.equal(scrolled.cursorCol, 2);
    });
});

describe("MarkdownRenderer", () => {
    it("renders headings, syntax-highlighted fenced code blocks, lists, blockquotes, and inline styles", () => {
        const md = [
            "# Title Heading",
            "## Sub Heading",
            "### Detail Heading",
            "",
            "Paragraph with **bold**, *italic*, and `inlineCode`.",
            "",
            "> Quoted wisdom line",
            "",
            "- First bullet item with enough text to wrap cleanly across columns",
            "1. Numbered step one",
            "",
            "```ts",
            "const count = 42; // answer",
            'return "ok";',
            "```",
        ].join("\n");

        const width = 44;
        const lines = renderMarkdownLines(md, width, { ansi: true });
        assert.ok(lines.length > 10);

        for (const line of lines) {
            assert.ok(
                stringWidth(line) <= width,
                `Line exceeded width ${width} (got ${stringWidth(line)}): ${JSON.stringify(line)}`,
            );
        }

        const joined = lines.join("\n");
        // Heading ANSI bold cyan/blue
        assert.ok(joined.includes("\x1b[1;96m"));
        assert.ok(joined.includes("\x1b[1;36m"));
        assert.ok(joined.includes("\x1b[1;34m"));
        // Code header bar and syntax highlighting (keyword magenta, number yellow, string green, comment gray)
        assert.ok(joined.includes("─ ts "));
        assert.ok(joined.includes("\x1b[35mconst\x1b[0m"));
        assert.ok(joined.includes("\x1b[33m42\x1b[0m"));
        assert.ok(joined.includes('\x1b[32m"ok"\x1b[0m'));
        assert.ok(joined.includes("\x1b[2;90m// answer\x1b[0m"));
    });

    it("renders pipe tables fitting cleanly within 80 cols and narrow viewports", () => {
        const tableMd = [
            "| Module | Responsibility | Status | Notes |",
            "| --- | --- | --- | --- |",
            "| TerminalScreen.ts | DiffStdoutStream + OSC 52 + AltScreen | Ready | Supports 中文寬字元 |",
            "| InputParser.ts | Bracketed paste, Kitty CSI u, SGR mouse | Ready | Zero control leaks |",
        ].join("\n");

        for (const width of [80, 50, 30]) {
            const lines = renderMarkdownLines(tableMd, width, { ansi: true });
            assert.ok(lines.length >= 4);
            for (const line of lines) {
                assert.ok(
                    stringWidth(line) <= width,
                    `Table line exceeded width ${width} (got ${stringWidth(line)}): ${JSON.stringify(line)}`,
                );
            }
            const joined = lines.join("\n");
            assert.ok(joined.includes("│"));
            assert.ok(joined.includes("─"));
        }
    });

    it("caches rendered output in WeakMap by cacheKey and invalidates on width or content change", () => {
        const stepObj = { id: "step-1" };
        const md = "# Hello\n\nSome **cached** markdown.";

        const first = renderMarkdownLines(md, 60, { cacheKey: stepObj, ansi: true });
        const second = renderMarkdownLines(md, 60, { cacheKey: stepObj, ansi: true });
        assert.strictEqual(first, second);

        const wider = renderMarkdownLines(md, 80, { cacheKey: stepObj, ansi: true });
        assert.notStrictEqual(first, wider);

        const updated = renderMarkdownLines(`${md} More`, 60, { cacheKey: stepObj, ansi: true });
        assert.notStrictEqual(first, updated);
    });

    it("colorizes unified diffs and wraps every line within target width", () => {
        const patch = [
            "diff --git a/src/App.tsx b/src/App.tsx",
            "index 1111111..2222222 100644",
            "--- a/src/App.tsx",
            "+++ b/src/App.tsx",
            "@@ -10,4 +10,5 @@ export function App() {",
            " const unchanged = true;",
            "-const oldValue = 'deprecated very long string value to verify wrapping';",
            "+const newValue = 'replacement with 中文 characters and long suffix to wrap';",
        ].join("\n");

        const width = 48;
        const lines = renderUnifiedDiffLines(patch, width, { ansi: true });
        assert.ok(lines.length >= 8);

        for (const line of lines) {
            assert.ok(
                stringWidth(line) <= width,
                `Diff line exceeded width ${width} (got ${stringWidth(line)}): ${JSON.stringify(line)}`,
            );
        }

        const joined = lines.join("\n");
        assert.ok(joined.includes("\x1b[1;2mdiff --git"));
        assert.ok(joined.includes("\x1b[36m@@"));
        assert.ok(joined.includes("\x1b[31m-const oldValue"));
        assert.ok(joined.includes("\x1b[32m+const newValue"));
    });
});
