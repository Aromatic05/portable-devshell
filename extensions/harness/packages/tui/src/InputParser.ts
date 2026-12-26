import { StringDecoder } from "node:string_decoder";

export type KeyName =
    | "enter"
    | "tab"
    | "escape"
    | "backspace"
    | "delete"
    | "up"
    | "down"
    | "left"
    | "right"
    | "home"
    | "end"
    | "pageup"
    | "pagedown"
    | "space"
    | "f1"
    | "f2"
    | "f3"
    | "f4"
    | (string & {});

export type MouseAction = "wheel_up" | "wheel_down" | "press" | "release";

export type TuiInputEvent =
    | { readonly kind: "text"; readonly text: string }
    | { readonly kind: "paste"; readonly text: string }
    | {
          readonly kind: "key";
          readonly name: KeyName;
          readonly ctrl: boolean;
          readonly alt: boolean;
          readonly shift: boolean;
      }
    | {
          readonly kind: "mouse";
          readonly action: MouseAction;
          readonly button: number;
          readonly col: number;
          readonly row: number;
      };

const ESC = "\x1b";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const MAX_INCOMPLETE_CSI_LEN = 64;

interface ModifierFlags {
    readonly ctrl: boolean;
    readonly alt: boolean;
    readonly shift: boolean;
}

function decodeModifierParam(modValue: number): ModifierFlags {
    if (!Number.isFinite(modValue) || modValue <= 1) {
        return { ctrl: false, alt: false, shift: false };
    }
    const bits = modValue - 1;
    return {
        shift: Boolean(bits & 1),
        alt: Boolean(bits & 2),
        ctrl: Boolean(bits & 4),
    };
}

function makeKeyEvent(
    name: KeyName,
    mods?: Partial<ModifierFlags>,
): Extract<TuiInputEvent, { kind: "key" }> {
    return {
        kind: "key",
        name,
        ctrl: Boolean(mods?.ctrl),
        alt: Boolean(mods?.alt),
        shift: Boolean(mods?.shift),
    };
}

function sanitizePasteText(raw: string): string {
    const normalized = raw.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
    let out = "";
    for (let i = 0; i < normalized.length; i += 1) {
        const code = normalized.charCodeAt(i);
        if (code === 0x0a || code === 0x09) {
            out += normalized[i];
            continue;
        }
        if (code < 0x20 || code === 0x7f) {
            continue;
        }
        out += normalized[i];
    }
    return out;
}

function longestPasteEndPrefixSuffix(str: string): number {
    const maxLen = Math.min(str.length, PASTE_END.length - 1);
    for (let len = maxLen; len > 0; len -= 1) {
        if (str.endsWith(PASTE_END.slice(0, len))) {
            return len;
        }
    }
    return 0;
}

function mapCodepointToKeyName(codepoint: number): KeyName | null {
    switch (codepoint) {
        case 13:
            return "enter";
        case 9:
            return "tab";
        case 27:
            return "escape";
        case 127:
        case 8:
            return "backspace";
        case 32:
            return "space";
        default:
            break;
    }
    if (codepoint >= 33 && codepoint <= 126) {
        return String.fromCharCode(codepoint).toLowerCase();
    }
    if (codepoint >= 0xa0 && codepoint <= 0x10ffff) {
        return String.fromCodePoint(codepoint);
    }
    return null;
}

function parseCsiSequence(params: string, interm: string, final: string): TuiInputEvent | null {
    // SGR mouse: ESC [ < btn ; col ; row M/m
    if (params.startsWith("<") && interm === "" && (final === "M" || final === "m")) {
        const parts = params.slice(1).split(";");
        if (parts.length === 3) {
            const button = Number.parseInt(parts[0], 10);
            const col = Number.parseInt(parts[1], 10);
            const row = Number.parseInt(parts[2], 10);
            if (Number.isFinite(button) && Number.isFinite(col) && Number.isFinite(row)) {
                let action: MouseAction;
                if ((button & 64) !== 0) {
                    action = (button & 3) === 0 ? "wheel_up" : "wheel_down";
                } else if (final === "m") {
                    action = "release";
                } else {
                    action = "press";
                }
                return { kind: "mouse", action, button, col, row };
            }
        }
        return null;
    }

    // Kitty keyboard CSI u: ESC [ <codepoint>[:...] [; <modifiers>[:...]] u
    if (interm === "" && final === "u") {
        const parts = params.split(";");
        const cpStr = parts[0]?.split(":")[0] ?? "";
        const codepoint = Number.parseInt(cpStr, 10);
        if (!Number.isFinite(codepoint)) {
            return null;
        }
        const modStr = parts[1]?.split(":")[0] ?? "1";
        const modValue = Number.parseInt(modStr, 10);
        const mods = decodeModifierParam(modValue);
        const keyName = mapCodepointToKeyName(codepoint);
        if (!keyName) {
            return null;
        }
        return makeKeyEvent(keyName, mods);
    }

    // Shift+Tab (Backtab)
    if (interm === "" && final === "Z") {
        const parts = params.split(";");
        const modValue = parts.length > 1 ? Number.parseInt(parts[1], 10) : 1;
        const mods = decodeModifierParam(modValue);
        return makeKeyEvent("tab", { ...mods, shift: true });
    }

    // CSI ~ sequences: Home/End/Delete/PageUp/PageDown/F1-F4 & modifyOtherKeys
    if (interm === "" && final === "~") {
        const parts = params.split(";");
        const first = Number.parseInt(parts[0] ?? "", 10);
        if (!Number.isFinite(first)) {
            return null;
        }
        // xterm modifyOtherKeys: ESC [ 27 ; <mod> ; <codepoint> ~
        if (first === 27 && parts.length >= 3) {
            const modValue = Number.parseInt(parts[1], 10);
            const codepoint = Number.parseInt(parts[2], 10);
            const keyName = mapCodepointToKeyName(codepoint);
            if (!keyName) {
                return null;
            }
            return makeKeyEvent(keyName, decodeModifierParam(modValue));
        }

        const modValue = parts.length > 1 ? Number.parseInt(parts[1], 10) : 1;
        const mods = decodeModifierParam(modValue);
        switch (first) {
            case 1:
            case 7:
                return makeKeyEvent("home", mods);
            case 3:
                return makeKeyEvent("delete", mods);
            case 4:
            case 8:
                return makeKeyEvent("end", mods);
            case 5:
                return makeKeyEvent("pageup", mods);
            case 6:
                return makeKeyEvent("pagedown", mods);
            case 11:
                return makeKeyEvent("f1", mods);
            case 12:
                return makeKeyEvent("f2", mods);
            case 13:
                return makeKeyEvent("f3", mods);
            case 14:
                return makeKeyEvent("f4", mods);
            default:
                return null;
        }
    }

    // CSI cursor / navigation / function keys: A B C D H F P Q R S
    if (interm === "") {
        const parts = params.length > 0 ? params.split(";") : [];
        const modValue = parts.length > 1 ? Number.parseInt(parts[1], 10) : 1;
        const mods = decodeModifierParam(modValue);
        switch (final) {
            case "A":
                return makeKeyEvent("up", mods);
            case "B":
                return makeKeyEvent("down", mods);
            case "C":
                return makeKeyEvent("right", mods);
            case "D":
                return makeKeyEvent("left", mods);
            case "H":
                return makeKeyEvent("home", mods);
            case "F":
                return makeKeyEvent("end", mods);
            case "P":
                return makeKeyEvent("f1", mods);
            case "Q":
                return makeKeyEvent("f2", mods);
            case "R":
                return makeKeyEvent("f3", mods);
            case "S":
                return makeKeyEvent("f4", mods);
            default:
                return null;
        }
    }

    return null;
}

function parseSs3Final(final: string): TuiInputEvent | null {
    switch (final) {
        case "A":
            return makeKeyEvent("up");
        case "B":
            return makeKeyEvent("down");
        case "C":
            return makeKeyEvent("right");
        case "D":
            return makeKeyEvent("left");
        case "H":
            return makeKeyEvent("home");
        case "F":
            return makeKeyEvent("end");
        case "P":
            return makeKeyEvent("f1");
        case "Q":
            return makeKeyEvent("f2");
        case "R":
            return makeKeyEvent("f3");
        case "S":
            return makeKeyEvent("f4");
        default:
            return null;
    }
}

export class VtInputParser {
    readonly #utf8Decoder = new StringDecoder("utf8");
    #pending = "";
    #inPaste = false;
    #pasteBuffer = "";

    get hasPendingEscape(): boolean {
        return !this.#inPaste && this.#pending === ESC;
    }

    get isInPaste(): boolean {
        return this.#inPaste;
    }

    feed(chunk: Buffer | string): TuiInputEvent[] {
        const decoded = Buffer.isBuffer(chunk) ? this.#utf8Decoder.write(chunk) : chunk;
        if (decoded.length === 0 && this.#pending.length === 0) {
            return [];
        }

        const buf = this.#pending + decoded;
        this.#pending = "";

        const events: TuiInputEvent[] = [];
        let textRun = "";

        const flushTextRun = (): void => {
            if (textRun.length > 0) {
                events.push({ kind: "text", text: textRun });
                textRun = "";
            }
        };

        let i = 0;
        while (i < buf.length) {
            if (this.#inPaste) {
                const rest = buf.slice(i);
                const endIdx = rest.indexOf(PASTE_END);
                if (endIdx !== -1) {
                    this.#pasteBuffer += rest.slice(0, endIdx);
                    events.push({
                        kind: "paste",
                        text: sanitizePasteText(this.#pasteBuffer),
                    });
                    this.#pasteBuffer = "";
                    this.#inPaste = false;
                    i += endIdx + PASTE_END.length;
                    continue;
                }
                const keepLen = longestPasteEndPrefixSuffix(rest);
                if (keepLen > 0) {
                    this.#pasteBuffer += rest.slice(0, rest.length - keepLen);
                    this.#pending = rest.slice(rest.length - keepLen);
                } else {
                    this.#pasteBuffer += rest;
                }
                break;
            }

            const code = buf.charCodeAt(i);

            // ESC sequences
            if (code === 0x1b) {
                flushTextRun();
                if (i + 1 >= buf.length) {
                    this.#pending = ESC;
                    break;
                }

                const next = buf[i + 1];
                const nextCode = buf.charCodeAt(i + 1);

                // CSI sequence: ESC [
                if (next === "[") {
                    let j = i + 2;
                    while (j < buf.length) {
                        const c = buf.charCodeAt(j);
                        if (c >= 0x30 && c <= 0x3f) {
                            j += 1;
                            continue;
                        }
                        break;
                    }
                    const params = buf.slice(i + 2, j);
                    const intermStart = j;
                    while (j < buf.length) {
                        const c = buf.charCodeAt(j);
                        if (c >= 0x20 && c <= 0x2f) {
                            j += 1;
                            continue;
                        }
                        break;
                    }
                    const interm = buf.slice(intermStart, j);

                    if (j >= buf.length) {
                        if (j - i <= MAX_INCOMPLETE_CSI_LEN) {
                            this.#pending = buf.slice(i);
                            break;
                        }
                        // Malformed overly long CSI: drop ESC and continue.
                        i += 1;
                        continue;
                    }

                    const finalCode = buf.charCodeAt(j);
                    if (finalCode >= 0x40 && finalCode <= 0x7e) {
                        const final = buf[j];
                        const fullSeq = buf.slice(i, j + 1);
                        i = j + 1;

                        if (fullSeq === PASTE_START) {
                            this.#inPaste = true;
                            this.#pasteBuffer = "";
                            continue;
                        }
                        if (fullSeq === PASTE_END) {
                            continue;
                        }

                        const parsed = parseCsiSequence(params, interm, final);
                        if (parsed) {
                            events.push(parsed);
                        }
                        continue;
                    }

                    // Unexpected byte terminating CSI: consume ESC [
                    i += 2;
                    continue;
                }

                // SS3 sequence: ESC O <final>
                if (next === "O") {
                    if (i + 2 >= buf.length) {
                        this.#pending = buf.slice(i);
                        break;
                    }
                    const parsed = parseSs3Final(buf[i + 2]);
                    if (parsed) {
                        events.push(parsed);
                    }
                    i += 3;
                    continue;
                }

                // Double ESC -> emit escape, leave second ESC for next iteration
                if (nextCode === 0x1b) {
                    events.push(makeKeyEvent("escape"));
                    i += 1;
                    continue;
                }

                // Alt+Enter
                if (nextCode === 0x0d || nextCode === 0x0a) {
                    events.push(makeKeyEvent("enter", { alt: true }));
                    i += 2;
                    continue;
                }

                // Alt+Backspace
                if (nextCode === 0x7f || nextCode === 0x08) {
                    events.push(makeKeyEvent("backspace", { alt: true }));
                    i += 2;
                    continue;
                }

                // Alt+Tab
                if (nextCode === 0x09) {
                    events.push(makeKeyEvent("tab", { alt: true }));
                    i += 2;
                    continue;
                }

                // Alt+Ctrl+a..z
                if (nextCode >= 0x01 && nextCode <= 0x1a) {
                    events.push(
                        makeKeyEvent(String.fromCharCode(nextCode + 96), {
                            ctrl: true,
                            alt: true,
                        }),
                    );
                    i += 2;
                    continue;
                }

                // Alt+Space
                if (nextCode === 0x20) {
                    events.push(makeKeyEvent("space", { alt: true }));
                    i += 2;
                    continue;
                }

                // Alt+<printable ASCII>
                if (nextCode >= 0x21 && nextCode <= 0x7e) {
                    const isUpper = nextCode >= 0x41 && nextCode <= 0x5a;
                    events.push(
                        makeKeyEvent(isUpper ? next.toLowerCase() : next, {
                            alt: true,
                            shift: isUpper,
                        }),
                    );
                    i += 2;
                    continue;
                }

                // Fallback: lone escape
                events.push(makeKeyEvent("escape"));
                i += 1;
                continue;
            }

            // Control bytes (< 0x20 or 0x7f)
            if (code < 0x20 || code === 0x7f) {
                flushTextRun();
                if (code === 0x7f) {
                    events.push(makeKeyEvent("backspace"));
                } else if (code === 0x0d) {
                    events.push(makeKeyEvent("enter"));
                } else if (code === 0x09) {
                    events.push(makeKeyEvent("tab"));
                } else if (code >= 0x01 && code <= 0x1a) {
                    // Includes 0x0a (Ctrl+J) so raw-mode Ctrl+J cleanly inserts newline
                    events.push(makeKeyEvent(String.fromCharCode(code + 96), { ctrl: true }));
                }
                // Other control bytes (0x00, 0x1c..0x1f) are safely dropped.
                i += 1;
                continue;
            }

            // Skip C1 control bytes (0x80..0x9f)
            if (code >= 0x80 && code <= 0x9f) {
                flushTextRun();
                i += 1;
                continue;
            }

            textRun += buf[i];
            i += 1;
        }

        flushTextRun();
        return events;
    }

    flushPendingEscape(): TuiInputEvent[] {
        if (!this.#inPaste && this.#pending === ESC) {
            this.#pending = "";
            return [makeKeyEvent("escape")];
        }
        return [];
    }
}
