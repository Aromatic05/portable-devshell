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
const BEL = "\x07";

/**
 * Matches destructive screen/scrollback clear, cursor positioning, line erase,
 * cursor-up/down erase, and cursor visibility sequences emitted by Ink/log-update.
 * Preserves SGR styling (`...m`) and OSC sequences (e.g. hyperlinks).
 */
const ALT_SCREEN_STRIP_RE = new RegExp(
    `${ESC}\\[(?:[0-3]?J|[0-2]?K|\\d*(?:;\\d*)?[Hf]|\\d*[ABG]|[su]|\\?25[lh])`,
    "gu",
);

const SCROLLBACK_CLEAR_RE = new RegExp(`${ESC}\\[3J`, "gu");

export interface EncodeOsc52Options {
    readonly inTmux?: boolean;
}

export function encodeOsc52Clipboard(text: string, options?: EncodeOsc52Options): string {
    const encoded = Buffer.from(text, "utf8").toString("base64");
    const osc = `${ESC}]52;c;${encoded}${BEL}`;
    if (options?.inTmux) {
        return `${ESC}Ptmux;${ESC}${osc}${ESC}\\`;
    }
    return osc;
}

export function copyToClipboardOsc52(
    text: string,
    stream?: NodeJS.WriteStream,
    env?: NodeJS.ProcessEnv,
): boolean {
    const target = stream ?? process.stdout;
    if (!target || typeof target.write !== "function") {
        return false;
    }
    const resolvedEnv = env ?? process.env;
    const inTmux =
        Boolean(resolvedEnv.TMUX) || (resolvedEnv.TERM ?? "").toLowerCase().startsWith("tmux");
    const sequence = encodeOsc52Clipboard(text, { inTmux });
    try {
        target.write(sequence);
        return true;
    } catch {
        return false;
    }
}

export type TerminalScreenMode = "alt-screen" | "inline";

export interface DiffStdoutTarget {
    write(chunk: string): boolean;
    columns?: number;
    rows?: number;
    isTTY?: boolean;
    on?(event: string, listener: (...args: unknown[]) => void): unknown;
    off?(event: string, listener: (...args: unknown[]) => void): unknown;
    removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface DiffStdoutStreamOptions {
    readonly mode?: TerminalScreenMode;
    readonly columns?: number;
    readonly rows?: number;
}

export interface HardwareCursorPosition {
    readonly row: number;
    readonly col: number;
}

export interface DiffStdoutTelemetry {
    readonly framesRendered: number;
    readonly bytesWritten: number;
    readonly changedRowsTotal: number;
}

export class DiffStdoutStream extends Writable {
    readonly isTTY = true;

    readonly #target: DiffStdoutTarget;
    readonly #mode: TerminalScreenMode;
    readonly #fallbackColumns: number;
    readonly #fallbackRows: number;
    readonly #onTargetResize: () => void;

    #prevLines: string[] = [];
    #lastFrameLines: string[] | null = null;
    #hardwareCursor: HardwareCursorPosition | null = null;
    #lastRenderedCursor: HardwareCursorPosition | null = null;
    #framesRendered = 0;
    #bytesWritten = 0;
    #changedRowsTotal = 0;
    #disposed = false;

    constructor(target: DiffStdoutTarget, options?: DiffStdoutStreamOptions) {
        super();
        this.#target = target;
        this.#mode = options?.mode ?? "alt-screen";
        this.#fallbackColumns = Math.max(1, options?.columns ?? 80);
        this.#fallbackRows = Math.max(1, options?.rows ?? 24);

        this.#onTargetResize = () => {
            this.resetDiff();
            this.emit("resize");
        };
        this.#target.on?.("resize", this.#onTargetResize);
    }

    get mode(): TerminalScreenMode {
        return this.#mode;
    }

    get columns(): number {
        const value = this.#target.columns ?? this.#fallbackColumns;
        return Math.max(1, Math.floor(value));
    }

    get rows(): number {
        const value = this.#target.rows ?? this.#fallbackRows;
        return Math.max(1, Math.floor(value));
    }

    get framesRendered(): number {
        return this.#framesRendered;
    }

    get bytesWritten(): number {
        return this.#bytesWritten;
    }

    get changedRowsTotal(): number {
        return this.#changedRowsTotal;
    }

    get telemetry(): DiffStdoutTelemetry {
        return {
            framesRendered: this.#framesRendered,
            bytesWritten: this.#bytesWritten,
            changedRowsTotal: this.#changedRowsTotal,
        };
    }

    get hardwareCursor(): HardwareCursorPosition | null {
        return this.#hardwareCursor;
    }

    setHardwareCursor(row: number | null, col?: number): void {
        if (row === null) {
            this.#hardwareCursor = null;
            return;
        }
        const safeRow = Math.max(1, Math.min(this.rows, Math.floor(row)));
        const safeCol = Math.max(1, Math.min(this.columns, Math.floor(col ?? 1)));
        this.#hardwareCursor = { row: safeRow, col: safeCol };
    }

    clearHardwareCursor(): void {
        this.#hardwareCursor = null;
    }

    resetDiff(): void {
        this.#prevLines = [];
        this.#lastRenderedCursor = null;
    }

    repaint(): void {
        if (this.#mode !== "alt-screen" || !this.#lastFrameLines) {
            return;
        }
        this.resetDiff();
        this.#emitAltScreenFrame(this.#lastFrameLines);
    }

    dispose(): void {
        if (this.#disposed) {
            return;
        }
        this.#disposed = true;
        if (this.#target.off) {
            this.#target.off("resize", this.#onTargetResize);
        } else if (this.#target.removeListener) {
            this.#target.removeListener("resize", this.#onTargetResize);
        }
    }

    override _write(
        chunk: Buffer | string,
        encoding: BufferEncoding,
        callback: (error?: Error | null) => void,
    ): void {
        try {
            const text =
                typeof chunk === "string"
                    ? chunk
                    : chunk.toString((encoding as string) === "buffer" ? "utf8" : encoding);

            if (this.#mode === "inline") {
                const sanitized = text.replace(SCROLLBACK_CLEAR_RE, "");
                if (sanitized.length > 0) {
                    this.#writeToTarget(sanitized);
                    this.#framesRendered += 1;
                }
                callback();
                return;
            }

            this.#handleAltScreenWrite(text);
            callback();
        } catch (error) {
            callback(error instanceof Error ? error : new Error(String(error)));
        }
    }

    override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        this.dispose();
        callback(error);
    }

    #handleAltScreenWrite(rawText: string): void {
        const stripped = rawText
            .replace(ALT_SCREEN_STRIP_RE, "")
            .replace(/\r\n/gu, "\n")
            .replace(/\r/gu, "");

        // Ignore pure control-only writes emitted by Ink (e.g. standalone hide/show cursor or erase preamble).
        if (stripped.length === 0 && !rawText.includes("\n")) {
            return;
        }

        const rawLines = stripped.split("\n");
        if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") {
            rawLines.pop();
        }

        const viewportRows = this.rows;
        const nextLines: string[] = new Array<string>(viewportRows);
        for (let y = 0; y < viewportRows; y += 1) {
            nextLines[y] = rawLines[y] ?? "";
        }

        this.#lastFrameLines = nextLines;
        this.#emitAltScreenFrame(nextLines);
    }

    #emitAltScreenFrame(nextLines: readonly string[]): void {
        const viewportRows = this.rows;
        const normalized: string[] = new Array<string>(viewportRows);
        for (let y = 0; y < viewportRows; y += 1) {
            normalized[y] = nextLines[y] ?? "";
        }

        const diffParts: string[] = [];
        let changedRows = 0;

        for (let y = 0; y < viewportRows; y += 1) {
            const line = normalized[y];
            if (this.#prevLines[y] !== line) {
                diffParts.push(`${ESC}[${y + 1};1H${ESC}[2K${line}`);
                changedRows += 1;
            }
        }

        const cursorChanged = !cursorsEqual(this.#hardwareCursor, this.#lastRenderedCursor);
        this.#prevLines = normalized;

        if (changedRows === 0 && !cursorChanged) {
            return;
        }

        let output = `${SYNC_START}${HIDE_CURSOR}${diffParts.join("")}`;
        if (this.#hardwareCursor) {
            const row = Math.max(1, Math.min(viewportRows, this.#hardwareCursor.row));
            const col = Math.max(1, Math.min(this.columns, this.#hardwareCursor.col));
            output += `${ESC}[${row};${col}H${SHOW_CURSOR}`;
            this.#lastRenderedCursor = { row, col };
        } else {
            this.#lastRenderedCursor = null;
        }
        output += SYNC_END;

        this.#writeToTarget(output);
        this.#framesRendered += 1;
        this.#changedRowsTotal += changedRows;
    }

    #writeToTarget(payload: string): void {
        this.#target.write(payload);
        this.#bytesWritten += Buffer.byteLength(payload, "utf8");
    }
}

function cursorsEqual(a: HardwareCursorPosition | null, b: HardwareCursorPosition | null): boolean {
    if (a === b) {
        return true;
    }
    if (!a || !b) {
        return false;
    }
    return a.row === b.row && a.col === b.col;
}

export interface TerminalScreenSessionEnterOptions {
    readonly altScreen?: boolean;
    readonly bracketedPaste?: boolean;
    readonly kittyKeyboard?: boolean;
    readonly mouse?: boolean;
}

export interface TerminalInputStreamLike {
    readonly isRaw?: boolean;
    setRawMode?(mode: boolean): unknown;
}

export interface TerminalScreenSessionOptions {
    readonly stdout?: DiffStdoutTarget;
    readonly stdin?: TerminalInputStreamLike;
    readonly diffStream?: DiffStdoutStream;
}

export class TerminalScreenSession {
    readonly #stdout: DiffStdoutTarget;
    readonly #stdin: TerminalInputStreamLike | undefined;
    readonly #diffStream: DiffStdoutStream | undefined;

    #entered = false;
    #paused = false;
    #altScreen = false;
    #bracketedPaste = false;
    #kittyKeyboard = false;
    #mouseEnabled = false;
    #wasRawMode = false;

    constructor(options?: TerminalScreenSessionOptions) {
        this.#stdout = options?.stdout ?? process.stdout;
        this.#stdin = options?.stdin ?? process.stdin;
        this.#diffStream = options?.diffStream;
    }

    get isEntered(): boolean {
        return this.#entered;
    }

    get isPaused(): boolean {
        return this.#paused;
    }

    get mouseEnabled(): boolean {
        return this.#mouseEnabled;
    }

    enter(options?: TerminalScreenSessionEnterOptions): void {
        if (this.#entered) {
            return;
        }
        this.#altScreen = options?.altScreen ?? true;
        this.#bracketedPaste = options?.bracketedPaste ?? true;
        this.#kittyKeyboard = options?.kittyKeyboard ?? true;
        this.#mouseEnabled = options?.mouse ?? false;
        this.#entered = true;
        this.#paused = false;

        let seq = "";
        if (this.#altScreen) {
            seq += `${ENTER_ALT_SCREEN}${HIDE_CURSOR}`;
        }
        if (this.#bracketedPaste) {
            seq += ENABLE_BRACKETED_PASTE;
        }
        if (this.#kittyKeyboard) {
            seq += ENABLE_KITTY_KEYBOARD;
        }
        if (this.#mouseEnabled) {
            seq += ENABLE_SGR_MOUSE;
        }
        if (seq.length > 0) {
            this.#stdout.write(seq);
        }
    }

    setMouseEnabled(enabled: boolean): void {
        if (this.#mouseEnabled === enabled) {
            return;
        }
        this.#mouseEnabled = enabled;
        if (!this.#entered || this.#paused) {
            return;
        }
        this.#stdout.write(enabled ? ENABLE_SGR_MOUSE : DISABLE_SGR_MOUSE);
    }

    pauseForExternalEditor(): void {
        if (!this.#entered || this.#paused) {
            return;
        }
        this.#paused = true;
        this.#wasRawMode = Boolean(this.#stdin?.isRaw);

        let seq = "";
        if (this.#mouseEnabled) {
            seq += DISABLE_SGR_MOUSE;
        }
        if (this.#kittyKeyboard) {
            seq += DISABLE_KITTY_KEYBOARD;
        }
        if (this.#bracketedPaste) {
            seq += DISABLE_BRACKETED_PASTE;
        }
        seq += SHOW_CURSOR;
        if (this.#altScreen) {
            seq += EXIT_ALT_SCREEN;
        }
        this.#stdout.write(seq);

        if (this.#wasRawMode && typeof this.#stdin?.setRawMode === "function") {
            this.#stdin.setRawMode(false);
        }
    }

    resumeAfterExternalEditor(): void {
        if (!this.#entered || !this.#paused) {
            return;
        }
        this.#paused = false;

        if (this.#wasRawMode && typeof this.#stdin?.setRawMode === "function") {
            this.#stdin.setRawMode(true);
        }

        let seq = "";
        if (this.#altScreen) {
            seq += `${ENTER_ALT_SCREEN}${HIDE_CURSOR}`;
        }
        if (this.#bracketedPaste) {
            seq += ENABLE_BRACKETED_PASTE;
        }
        if (this.#kittyKeyboard) {
            seq += ENABLE_KITTY_KEYBOARD;
        }
        if (this.#mouseEnabled) {
            seq += ENABLE_SGR_MOUSE;
        }
        if (seq.length > 0) {
            this.#stdout.write(seq);
        }

        if (this.#diffStream) {
            this.#diffStream.resetDiff();
            this.#diffStream.repaint();
        }
    }

    leave(): void {
        if (!this.#entered) {
            return;
        }
        const wasPaused = this.#paused;
        this.#entered = false;
        this.#paused = false;

        if (wasPaused) {
            return;
        }

        let seq = "";
        if (this.#mouseEnabled) {
            seq += DISABLE_SGR_MOUSE;
        }
        if (this.#kittyKeyboard) {
            seq += DISABLE_KITTY_KEYBOARD;
        }
        if (this.#bracketedPaste) {
            seq += DISABLE_BRACKETED_PASTE;
        }
        seq += SHOW_CURSOR;
        if (this.#altScreen) {
            seq += EXIT_ALT_SCREEN;
        }
        this.#stdout.write(seq);
    }
}
