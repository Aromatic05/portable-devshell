import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import stringWidth from "string-width";
import * as TS from "../src/terminal/TerminalScreen.js";
import { VtInputParser, type TuiInputEvent } from "../src/interaction/InputParser.js";
import * as CS from "../src/interaction/ComposerState.js";
import { renderMarkdownLines, renderUnifiedDiffLines } from "../src/terminal/MarkdownRenderer.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const k = (name: string, ctrl = false, alt = false, shift = false): TuiInputEvent => ({
    kind: "key",
    name,
    ctrl,
    alt,
    shift,
});
const fits = (ls: readonly string[], w: number) => ls.forEach((l) => ok(stringWidth(l) <= w));
const hasAll = (s: string, subs: readonly string[]) => subs.forEach((x) => ok(s.includes(x)));

class MockStdout extends EventEmitter implements TS.DiffStdoutTarget {
    readonly isTTY = true;
    readonly writes: string[] = [];
    constructor(
        public columns = 80,
        public rows = 6,
    ) {
        super();
    }
    write = (c: string) => (this.writes.push(c), true);
    resizeTo(c: number, r: number) {
        this.columns = c;
        this.rows = r;
        this.emit("resize");
    }
}

describe("TerminalScreen", () => {
    it("exports exact VT ANSI sequences and encodes OSC 52 clipboard payloads", () => {
        const exp: Record<string, string> = {
            ENTER_ALT_SCREEN: "\x1b[?1049h",
            EXIT_ALT_SCREEN: "\x1b[?1049l",
            ENABLE_BRACKETED_PASTE: "\x1b[?2004h",
            DISABLE_BRACKETED_PASTE: "\x1b[?2004l",
            ENABLE_KITTY_KEYBOARD: "\x1b[>1u",
            DISABLE_KITTY_KEYBOARD: "\x1b[<u",
            ENABLE_SGR_MOUSE: "\x1b[?1000h\x1b[?1006h",
            DISABLE_SGR_MOUSE: "\x1b[?1006l\x1b[?1000l",
            SYNC_START: "\x1b[?2026h",
            SYNC_END: "\x1b[?2026l",
            SHOW_CURSOR: "\x1b[?25h",
            HIDE_CURSOR: "\x1b[?25l",
        };
        for (const [key, val] of Object.entries(exp)) eq((TS as Record<string, unknown>)[key], val);
        const text = "hello 你好";
        const b64 = Buffer.from(text, "utf8").toString("base64");
        const tmux = `\x1bPtmux;\x1b\x1b]52;c;${b64}\x07\x1b\\`;
        eq(TS.encodeOsc52Clipboard(text), `\x1b]52;c;${b64}\x07`);
        eq(TS.encodeOsc52Clipboard(text, { inTmux: true }), tmux);
        const mock = new MockStdout();
        const env = { TMUX: "/tmp/tmux-1000/default,123,0" };
        eq(TS.copyToClipboardOsc52(text, mock as unknown as NodeJS.WriteStream, env), true);
        deq(mock.writes, [tmux]);
    });

    it("DiffStdoutStream diffs rows, strips destructive clears, positions hardware cursor, and supports inline mode", () => {
        const target = new MockStdout(80, 4);
        const st = new TS.DiffStdoutStream(target, { mode: "alt-screen" });
        const rowAt = (r: number, s: string) => `\x1b[${r};1H\x1b[2K${s}`;
        st.write("\x1b[2J\x1b[3J\x1b[H\x1b[?25l\x1b[2K\x1b[2AHeader\nRow 2\nRow 3\nFooter\n");
        const f1 = target.writes[0];
        ok(f1.startsWith(`${TS.SYNC_START}${TS.HIDE_CURSOR}`) && f1.endsWith(TS.SYNC_END));
        eq(f1.includes("\x1b[2J") || f1.includes("\x1b[3J"), false);
        hasAll(f1, [rowAt(1, "Header"), rowAt(2, "Row 2"), rowAt(3, "Row 3"), rowAt(4, "Footer")]);
        deq([target.writes.length, st.framesRendered, st.changedRowsTotal], [1, 1, 4]);
        st.setHardwareCursor(4, 12);
        st.write("Header\nRow 2\nRow 3 updated\nFooter\n");
        const f2 = target.writes[1];
        ok(f2.startsWith(`${TS.SYNC_START}${TS.HIDE_CURSOR}`));
        ok(f2.endsWith(`\x1b[4;12H${TS.SHOW_CURSOR}${TS.SYNC_END}`));
        for (const no of ["\x1b[2J", "\x1b[3J", "Header", "Row 2", "Footer"])
            eq(f2.includes(no), false);
        ok(f2.includes(rowAt(3, "Row 3 updated")) && st.bytesWritten > 0);
        deq([target.writes.length, st.framesRendered, st.changedRowsTotal], [2, 2, 5]);
        st.write("Header\nRow 2\nRow 3 updated\nFooter\n");
        eq(target.writes.length, 2);
        let resizes = 0;
        st.on("resize", () => (resizes += 1));
        target.resizeTo(100, 3);
        deq([resizes, st.columns, st.rows], [1, 100, 3]);
        st.write("Header\nRow 2\nRow 3 updated\n");
        const f3 = target.writes[2];
        eq(f3.includes("\x1b[3J"), false);
        hasAll(f3, [rowAt(1, "Header"), rowAt(2, "Row 2"), rowAt(3, "Row 3 updated")]);
        deq([target.writes.length, st.changedRowsTotal], [3, 8]);
        st.dispose();
        const inT = new MockStdout(80, 24);
        const inS = new TS.DiffStdoutStream(inT, { mode: "inline" });
        inS.write("\x1b[3JHello inline\n");
        deq(inT.writes, ["Hello inline\n"]);
        inS.dispose();
    });

    it("TerminalScreenSession handles enter, mouse toggle, external editor pause/resume, and idempotent leave", () => {
        const target = new MockStdout(80, 3);
        const diffStream = new TS.DiffStdoutStream(target, { mode: "alt-screen" });
        const rawLog: boolean[] = [];
        const stdin = {
            isRaw: true,
            setRawMode: (m: boolean) => ((stdin.isRaw = m), rawLog.push(m)),
        };
        const ses = new TS.TerminalScreenSession({ stdout: target, stdin, diffStream });
        ses.enter({ altScreen: true, bracketedPaste: true, kittyKeyboard: true, mouse: false });
        const enter = `${TS.ENTER_ALT_SCREEN}${TS.HIDE_CURSOR}${TS.ENABLE_BRACKETED_PASTE}${TS.ENABLE_KITTY_KEYBOARD}`;
        deq([ses.isEntered, target.writes[0]], [true, enter]);
        ses.setMouseEnabled(true);
        deq([ses.mouseEnabled, target.writes[1]], [true, TS.ENABLE_SGR_MOUSE]);
        diffStream.write("Line 1\nLine 2\nLine 3\n");
        const nP = target.writes.length;
        ses.pauseForExternalEditor();
        deq([ses.isPaused, rawLog], [true, [false]]);
        const offSeqs = [
            TS.DISABLE_SGR_MOUSE,
            TS.DISABLE_KITTY_KEYBOARD,
            TS.DISABLE_BRACKETED_PASTE,
            TS.SHOW_CURSOR,
            TS.EXIT_ALT_SCREEN,
        ];
        hasAll(target.writes[nP], offSeqs);
        const nR = target.writes.length;
        ses.resumeAfterExternalEditor();
        deq([ses.isPaused, rawLog], [false, [false, true]]);
        ok(target.writes[nR].includes(TS.ENTER_ALT_SCREEN));
        ok(target.writes[nR + 1]?.includes("\x1b[1;1H\x1b[2KLine 1"));
        const nL = target.writes.length;
        ses.leave();
        ses.leave();
        deq([ses.isEntered, target.writes.length], [false, nL + 1]);
        hasAll(target.writes[nL], [TS.EXIT_ALT_SCREEN, TS.SHOW_CURSOR]);
        diffStream.dispose();
    });
});

describe("VtInputParser", () => {
    it("parses bracketed paste, UTF-8 split bytes, Kitty CSI u, Ctrl/Alt/mouse/VT keys, and pending Escape", () => {
        const p = new VtInputParser();
        deq(p.feed("pre\x1b[200~line1\r\nline2\rline3\x00\x7f\x1b[201~post"), [
            { kind: "text", text: "pre" },
            { kind: "paste", text: "line1\nline2\nline3" },
            { kind: "text", text: "post" },
        ]);
        const chunked = ["\x1b[20", "0~hello ", "世界\r\n", "next\x1b[20", "1~!"].flatMap((c) =>
            p.feed(c),
        );
        deq(chunked, [
            { kind: "paste", text: "hello 世界\nnext" },
            { kind: "text", text: "!" },
        ]);
        const bytes = Buffer.from("你好🚀世界", "utf8");
        const utf8 = Array.from({ length: bytes.length }, (_, i) =>
            p.feed(bytes.subarray(i, i + 1)),
        ).flat();
        const txt = utf8
            .filter((e) => e.kind === "text")
            .map((e) => e.text)
            .join("");
        eq(txt, "你好🚀世界");
        for (const [seq, exp] of [
            ["\x1b[13;2u", k("enter", false, false, true)],
            ["\x1b[27u", k("escape")],
            ["\x1b[9;2u", k("tab", false, false, true)],
            ["\x1b[97;5u", k("a", true)],
            ["\x1b[109;3u", k("m", false, true)],
        ] as const) {
            deq(p.feed(seq), [exp]);
        }
        deq(p.feed("\x7f\x7f"), [k("backspace"), k("backspace")]);
        deq(p.feed("\x1b1\x1b2\x1b3\x1b4\x1bm\x1b\r"), [
            ..."1234m".split("").map((c) => k(c, false, true)),
            k("enter", false, true),
        ]);
        deq(p.feed("\x01\x17\x15\x0b\x0f\x07\x19\x04\x0a\x0d\x09"), [
            ..."awukogydj".split("").map((c) => k(c, true)),
            k("enter"),
            k("tab"),
        ]);
        for (const ev of p.feed("abc\rdef\x7fghi\x00jkl")) {
            if (ev.kind === "text") {
                for (let i = 0; i < ev.text.length; i += 1) {
                    const c = ev.text.charCodeAt(i);
                    ok(c >= 0x20 && c !== 0x7f, `Control leak ${c}`);
                }
            }
        }
        deq(p.feed("\x1b[<64;15;9M\x1b[<65;15;10M\x1b[<0;3;4M\x1b[<0;3;4m"), [
            { kind: "mouse", action: "wheel_up", button: 64, col: 15, row: 9 },
            { kind: "mouse", action: "wheel_down", button: 65, col: 15, row: 10 },
            { kind: "mouse", action: "press", button: 0, col: 3, row: 4 },
            { kind: "mouse", action: "release", button: 0, col: 3, row: 4 },
        ]);
        const nav = "\x1b[A\x1bOB\x1b[1;5C\x1b[H\x1b[4~\x1b[3~\x1b[5~\x1b[6~\x1b[Z\x1bOP\x1bOS";
        deq(p.feed(nav), [
            k("up"),
            k("down"),
            k("right", true),
            ..."home,end,delete,pageup,pagedown".split(",").map((n) => k(n)),
            k("tab", false, false, true),
            k("f1"),
            k("f4"),
        ]);
        deq(p.feed("\x1b"), []);
        eq(p.hasPendingEscape, true);
        deq(p.flushPendingEscape(), [k("escape")]);
        eq(p.hasPendingEscape, false);
    });
});

describe("ComposerState", () => {
    it("handles CJK/emoji editing, multiline/readline shortcuts, history dedup/cap, and CJK layout scrolling", () => {
        let s = CS.createComposerState("你好👨‍👩‍👧‍👦!");
        eq(s.cursor, 4);
        s = CS.composerBackspace(CS.composerMoveLeft(s));
        deq([s.text, s.cursor], ["你好!", 2]);
        s = CS.composerDeleteForward(CS.composerMoveLeft(s));
        deq([s.text, s.cursor], ["你!", 1]);
        s = CS.composerMoveRight(CS.composerInsertText(s, "世"));
        deq([s.text, s.cursor], ["你世!", 3]);

        const raw = "first line\r\nsecond line\rthird\x00 line";
        s = CS.composerInsertText(CS.createComposerState(), raw);
        eq(s.text, "first line\nsecond line\nthird line");
        eq(CS.composerMoveDown(s).moved, false);
        const u1 = CS.composerMoveUp(s);
        const u2 = CS.composerMoveUp(u1.state);
        deq([u1.moved, u2.moved, CS.composerMoveUp(u2.state).moved], [true, true, false]);
        s = CS.composerMoveLineStart(u2.state);
        eq(s.cursor, 0);
        s = CS.composerMoveLineEnd(s);
        eq(s.cursor, 10);
        s = CS.composerDeleteWordBackward(s);
        deq([s.text, s.cursor], ["first \nsecond line\nthird line", 6]);
        s = CS.composerKillLineBefore(s);
        deq([s.text, s.cursor], ["\nsecond line\nthird line", 0]);
        s = CS.composerInsertNewline(s);
        deq([s.text, s.cursor], ["\n\nsecond line\nthird line", 1]);
        s = CS.composerPushHistory(CS.createComposerState(), "first cmd");
        s = CS.composerPushHistory(CS.composerPushHistory(s, "first cmd"), "second cmd");
        deq([s.history, s.text, s.cursor], [["first cmd", "second cmd"], "", 0]);
        s = CS.composerHistoryPrev(CS.composerInsertText(s, "my draft"));
        eq(s.text, "second cmd");
        s = CS.composerHistoryPrev(s);
        eq(s.text, "first cmd");
        s = CS.composerHistoryNext(s);
        eq(s.text, "second cmd");
        s = CS.composerHistoryNext(s);
        deq([s.text, s.historyIndex], ["my draft", -1]);
        for (let i = 0; i < 120; i += 1) s = CS.composerPushHistory(s, `cmd-${i}`);
        deq([s.history.length, s.history[0], s.history[99]], [100, "cmd-20", "cmd-119"]);
        const base = CS.createComposerState("你好a");
        const end = CS.layoutComposerLines(base, 4, 3);
        deq([end.lines, end.cursorRow, end.cursorCol, end.totalLines], [["你好", "a"], 1, 1, 2]);
        eq(CS.layoutComposerLines({ ...base, cursor: 1 }, 10, 3).cursorCol, 2);
        eq(CS.layoutComposerLines({ ...base, cursor: 2 }, 10, 3).cursorCol, 4);
        const sc = CS.layoutComposerLines(CS.createComposerState("L1\nL2\nL3\nL4\nL5"), 20, 2);
        deq([sc.totalLines, sc.scrollTop, sc.cursorRow, sc.cursorCol], [5, 3, 1, 2]);
        deq(sc.lines, ["L4", "L5"]);
    });
});

describe("MarkdownRenderer", () => {
    it("renders markdown, syntax-highlighted code, pipe tables, WeakMap caching, and unified diffs", () => {
        const md =
            "# Title Heading\n## Sub Heading\n### Detail Heading\n\n" +
            "Paragraph with **bold**, *italic*, and `inlineCode`.\n\n> Quoted wisdom line\n\n" +
            "- First bullet item with enough text to wrap cleanly across columns\n1. Numbered step one\n\n" +
            '```ts\nconst count = 42; // answer\nreturn "ok";\n```';
        const lines = renderMarkdownLines(md, 44, { ansi: true });
        ok(lines.length > 10);
        fits(lines, 44);
        const toks =
            '\x1b[1;96m|\x1b[1;36m|\x1b[1;34m|─ ts |\x1b[35mconst\x1b[0m|\x1b[33m42\x1b[0m|\x1b[32m"ok"\x1b[0m|\x1b[2;90m// answer\x1b[0m'.split(
                "|",
            );
        hasAll(lines.join("\n"), toks);
        const table =
            "| Module | Responsibility | Status | Notes |\n| --- | --- | --- | --- |\n" +
            "| TerminalScreen.ts | DiffStdoutStream + OSC 52 + AltScreen | Ready | Supports 中文寬字元 |\n" +
            "| InputParser.ts | Bracketed paste, Kitty CSI u, SGR mouse | Ready | Zero control leaks |";
        for (const w of [80, 50, 30]) {
            const tl = renderMarkdownLines(table, w, { ansi: true });
            ok(tl.length >= 4 && tl.join("\n").includes("│") && tl.join("\n").includes("─"));
            fits(tl, w);
        }
        const key = { id: "step-1" };
        const sample = "# Hello\n\nSome **cached** markdown.";
        const c1 = renderMarkdownLines(sample, 60, { cacheKey: key, ansi: true });
        assert.strictEqual(c1, renderMarkdownLines(sample, 60, { cacheKey: key, ansi: true }));
        assert.notStrictEqual(c1, renderMarkdownLines(sample, 80, { cacheKey: key, ansi: true }));
        const c3 = renderMarkdownLines(`${sample} More`, 60, { cacheKey: key, ansi: true });
        assert.notStrictEqual(c1, c3);
        const patch =
            "diff --git a/src/App.tsx b/src/App.tsx\nindex 1111111..2222222 100644\n" +
            "--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -10,4 +10,5 @@ export function App() {\n const unchanged = true;\n" +
            "-const oldValue = 'deprecated very long string value to verify wrapping';\n" +
            "+const newValue = 'replacement with 中文 characters and long suffix to wrap';";
        const diffLines = renderUnifiedDiffLines(patch, 48, { ansi: true });
        ok(diffLines.length >= 8);
        fits(diffLines, 48);
        const dToks = [
            "\x1b[1;2mdiff --git",
            "\x1b[36m@@",
            "\x1b[31m-const oldValue",
            "\x1b[32m+const newValue",
        ];
        hasAll(diffLines.join("\n"), dToks);
    });
});
