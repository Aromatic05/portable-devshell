import { Writable } from "node:stream";

export const ENTER_ALT_SCREEN = "\x1b[?1049h";
export const EXIT_ALT_SCREEN = "\x1b[?1049l";
export const ENABLE_BRACKETED_PASTE = "\x1b[?2004h";
export const DISABLE_BRACKETED_PASTE = "\x1b[?2004l";
export const ENABLE_KITTY_KEYBOARD = "\x1b[>1u";
export const DISABLE_KITTY_KEYBOARD = "\x1b[<u";
export const ENABLE_SGR_MOUSE = "\x1b[?1000h\x1b[?1006h";
export const DISABLE_SGR_MOUSE = "\x1b[?1006l\x1b[?1000l";
export const SYNC_START = "\x1b[?2026h";
export const SYNC_END = "\x1b[?2026l";
export const SHOW_CURSOR = "\x1b[?25h";
export const HIDE_CURSOR = "\x1b[?25l";

const ESC = "\x1b";
const ALT_STRIP_RE = new RegExp(
    `${ESC}\\[(?:[0-3]?J|[0-2]?K|\\d*(?:;\\d*)?[Hf]|\\d*[ABG]|[su]|\\?25[lh])`,
    "gu",
);
const SCROLL_CLEAR_RE = new RegExp(`${ESC}\\[3J`, "gu");

export function encodeOsc52Clipboard(
    text: string,
    options?: { readonly inTmux?: boolean },
): string {
    const osc = `${ESC}]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;
    return options?.inTmux ? `${ESC}Ptmux;${ESC}${osc}${ESC}\\` : osc;
}
export function copyToClipboardOsc52(
    text: string,
    stream?: NodeJS.WriteStream,
    env?: NodeJS.ProcessEnv,
): boolean {
    const target = stream ?? process.stdout;
    if (!target || typeof target.write !== "function") return false;
    const e = env ?? process.env;
    const inTmux = Boolean(e.TMUX) || (e.TERM ?? "").toLowerCase().startsWith("tmux");
    try {
        target.write(encodeOsc52Clipboard(text, { inTmux }));
        return true;
    } catch {
        return false;
    }
}

export interface DiffStdoutTarget {
    write(chunk: string): boolean;
    columns?: number;
    rows?: number;
    isTTY?: boolean;
    on?(event: string, listener: (...args: unknown[]) => void): unknown;
    off?(event: string, listener: (...args: unknown[]) => void): unknown;
    removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}
type CursorPos = { readonly row: number; readonly col: number };

export class DiffStdoutStream extends Writable {
    readonly isTTY = true;
    readonly mode: "alt-screen" | "inline";
    framesRendered = 0;
    bytesWritten = 0;
    changedRowsTotal = 0;
    hardwareCursor: CursorPos | null = null;
    readonly #target: DiffStdoutTarget;
    readonly #fbCols: number;
    readonly #fbRows: number;
    readonly #onResize: () => void;
    #prevLines: string[] = [];
    #lastFrame: string[] | null = null;
    #lastCursor: CursorPos | null = null;
    #disposed = false;

    constructor(
        target: DiffStdoutTarget,
        opts?: {
            readonly mode?: "alt-screen" | "inline";
            readonly columns?: number;
            readonly rows?: number;
        },
    ) {
        super();
        this.#target = target;
        this.mode = opts?.mode ?? "alt-screen";
        this.#fbCols = Math.max(1, opts?.columns ?? 80);
        this.#fbRows = Math.max(1, opts?.rows ?? 24);
        this.#onResize = () => {
            this.resetDiff();
            this.emit("resize");
        };
        this.#target.on?.("resize", this.#onResize);
    }
    get columns() {
        return Math.max(1, Math.floor(this.#target.columns ?? this.#fbCols));
    }
    get rows() {
        return Math.max(1, Math.floor(this.#target.rows ?? this.#fbRows));
    }
    get telemetry() {
        return {
            framesRendered: this.framesRendered,
            bytesWritten: this.bytesWritten,
            changedRowsTotal: this.changedRowsTotal,
        };
    }
    setHardwareCursor(row: number | null, col?: number): void {
        this.hardwareCursor =
            row === null
                ? null
                : {
                      row: Math.max(1, Math.min(this.rows, Math.floor(row))),
                      col: Math.max(1, Math.min(this.columns, Math.floor(col ?? 1))),
                  };
    }
    clearHardwareCursor(): void {
        this.hardwareCursor = null;
    }
    resetDiff(): void {
        this.#prevLines = [];
        this.#lastCursor = null;
    }
    repaint(): void {
        if (this.mode !== "alt-screen" || !this.#lastFrame) return;
        this.resetDiff();
        this.#emitFrame(this.#lastFrame);
    }
    dispose(): void {
        if (this.#disposed) return;
        this.#disposed = true;
        if (this.#target.off) this.#target.off("resize", this.#onResize);
        else this.#target.removeListener?.("resize", this.#onResize);
    }
    override _write(
        chunk: Buffer | string,
        encoding: BufferEncoding,
        cb: (err?: Error | null) => void,
    ): void {
        try {
            const text =
                typeof chunk === "string"
                    ? chunk
                    : chunk.toString((encoding as string) === "buffer" ? "utf8" : encoding);
            if (this.mode === "inline") {
                const clean = text.replace(SCROLL_CLEAR_RE, "");
                if (clean) {
                    this.#writeToTarget(clean);
                    this.framesRendered += 1;
                }
            } else {
                const stripped = text
                    .replace(ALT_STRIP_RE, "")
                    .replace(/\r\n/gu, "\n")
                    .replace(/\r/gu, "");
                if (stripped || text.includes("\n")) {
                    const raw = stripped.split("\n");
                    if (raw.length > 1 && raw[raw.length - 1] === "") raw.pop();
                    this.#lastFrame = Array.from({ length: this.rows }, (_, y) => raw[y] ?? "");
                    this.#emitFrame(this.#lastFrame);
                }
            }
            cb();
        } catch (err) {
            cb(err instanceof Error ? err : new Error(String(err)));
        }
    }
    override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
        this.dispose();
        cb(err);
    }
    #emitFrame(nextLines: readonly string[]): void {
        const vpRows = this.rows;
        const norm = Array.from({ length: vpRows }, (_, y) => nextLines[y] ?? "");
        const diff: string[] = [];
        let changed = 0;
        for (let y = 0; y < vpRows; y += 1) {
            if (this.#prevLines[y] !== norm[y]) {
                diff.push(`${ESC}[${y + 1};1H${ESC}[2K${norm[y]}`);
                changed += 1;
            }
        }
        const [a, b] = [this.hardwareCursor, this.#lastCursor];
        const cursorChanged = a !== b && (!a || !b || a.row !== b.row || a.col !== b.col);
        this.#prevLines = norm;
        if (!changed && !cursorChanged) return;
        let out = `${SYNC_START}${HIDE_CURSOR}${diff.join("")}`;
        if (a) {
            const [row, col] = [
                Math.max(1, Math.min(vpRows, a.row)),
                Math.max(1, Math.min(this.columns, a.col)),
            ];
            out += `${ESC}[${row};${col}H${SHOW_CURSOR}`;
            this.#lastCursor = { row, col };
        } else this.#lastCursor = null;
        this.#writeToTarget(`${out}${SYNC_END}`);
        this.framesRendered += 1;
        this.changedRowsTotal += changed;
    }
    #writeToTarget(payload: string): void {
        this.#target.write(payload);
        this.bytesWritten += Buffer.byteLength(payload, "utf8");
    }
}

type RawStdin = { readonly isRaw?: boolean; setRawMode?(mode: boolean): unknown };
export class TerminalScreenSession {
    isEntered = false;
    isPaused = false;
    mouseEnabled = false;
    readonly #stdout: DiffStdoutTarget;
    readonly #stdin?: RawStdin;
    readonly #diffStream?: DiffStdoutStream;
    #altScreen = false;
    #bracketedPaste = false;
    #kittyKeyboard = false;
    #wasRawMode = false;

    constructor(opts?: {
        readonly stdout?: DiffStdoutTarget;
        readonly stdin?: RawStdin;
        readonly diffStream?: DiffStdoutStream;
    }) {
        this.#stdout = opts?.stdout ?? process.stdout;
        this.#stdin = opts?.stdin ?? process.stdin;
        this.#diffStream = opts?.diffStream;
    }
    #seq(entering: boolean): string {
        const layers: readonly (readonly [boolean, string, string])[] = [
            [this.#altScreen, `${ENTER_ALT_SCREEN}${HIDE_CURSOR}`, EXIT_ALT_SCREEN],
            [this.#bracketedPaste, ENABLE_BRACKETED_PASTE, DISABLE_BRACKETED_PASTE],
            [this.#kittyKeyboard, ENABLE_KITTY_KEYBOARD, DISABLE_KITTY_KEYBOARD],
            [this.mouseEnabled, ENABLE_SGR_MOUSE, DISABLE_SGR_MOUSE],
        ];
        if (entering) return layers.map(([on, seq]) => (on ? seq : "")).join("");
        return `${layers
            .slice(1)
            .reverse()
            .map(([on, , seq]) => (on ? seq : ""))
            .join("")}${SHOW_CURSOR}${this.#altScreen ? EXIT_ALT_SCREEN : ""}`;
    }
    enter(opts?: {
        readonly altScreen?: boolean;
        readonly bracketedPaste?: boolean;
        readonly kittyKeyboard?: boolean;
        readonly mouse?: boolean;
    }): void {
        if (this.isEntered) return;
        this.#altScreen = opts?.altScreen ?? true;
        this.#bracketedPaste = opts?.bracketedPaste ?? true;
        this.#kittyKeyboard = opts?.kittyKeyboard ?? true;
        this.mouseEnabled = opts?.mouse ?? false;
        this.isEntered = true;
        this.isPaused = false;
        const seq = this.#seq(true);
        if (seq) this.#stdout.write(seq);
    }
    setMouseEnabled(enabled: boolean): void {
        if (this.mouseEnabled === enabled) return;
        this.mouseEnabled = enabled;
        if (this.isEntered && !this.isPaused)
            this.#stdout.write(enabled ? ENABLE_SGR_MOUSE : DISABLE_SGR_MOUSE);
    }
    pauseForExternalEditor(): void {
        if (!this.isEntered || this.isPaused) return;
        this.isPaused = true;
        this.#wasRawMode = Boolean(this.#stdin?.isRaw);
        this.#stdout.write(this.#seq(false));
        if (this.#wasRawMode) this.#stdin?.setRawMode?.(false);
    }
    resumeAfterExternalEditor(): void {
        if (!this.isEntered || !this.isPaused) return;
        this.isPaused = false;
        if (this.#wasRawMode) this.#stdin?.setRawMode?.(true);
        const seq = this.#seq(true);
        if (seq) this.#stdout.write(seq);
        this.#diffStream?.resetDiff();
        this.#diffStream?.repaint();
    }
    leave(): void {
        if (!this.isEntered) return;
        const wasPaused = this.isPaused;
        this.isEntered = false;
        this.isPaused = false;
        if (!wasPaused) this.#stdout.write(this.#seq(false));
    }
}
