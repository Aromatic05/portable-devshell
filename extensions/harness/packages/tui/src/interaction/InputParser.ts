import { StringDecoder } from "node:string_decoder";
import { sanitizeControlChars } from "./ComposerState.js";

type KeyName = string;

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
          readonly action: "wheel_up" | "wheel_down" | "press" | "release";
          readonly button: number;
          readonly col: number;
          readonly row: number;
      };

const ESC = "\x1b";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const MAX_INCOMPLETE_CSI_LEN = 64;
type Mods = { readonly ctrl: boolean; readonly alt: boolean; readonly shift: boolean };
const decodeMod = (v: number): Mods =>
    !Number.isFinite(v) || v <= 1
        ? { ctrl: false, alt: false, shift: false }
        : { shift: Boolean((v - 1) & 1), alt: Boolean((v - 1) & 2), ctrl: Boolean((v - 1) & 4) };
const keyEv = (name: KeyName, m?: Partial<Mods>): Extract<TuiInputEvent, { kind: "key" }> => ({
    kind: "key",
    name,
    ctrl: Boolean(m?.ctrl),
    alt: Boolean(m?.alt),
    shift: Boolean(m?.shift),
});
const longestPasteEndPrefix = (str: string) => {
    for (let len = Math.min(str.length, PASTE_END.length - 1); len > 0; len -= 1)
        if (str.endsWith(PASTE_END.slice(0, len))) return len;
    return 0;
};
const parsePairs = (spec: string) =>
    Object.fromEntries(spec.split(",").map((s) => s.split(":"))) as Readonly<
        Record<string, KeyName>
    >;
const CODEPOINT_KEYS = parsePairs("8:backspace,9:tab,13:enter,27:escape,32:space,127:backspace");
const CSI_TILDE_KEYS = parsePairs(
    "1:home,3:delete,4:end,5:pageup,6:pagedown,7:home,8:end,11:f1,12:f2,13:f3,14:f4",
);
const CSI_SS3_FINAL_KEYS = parsePairs(
    "A:up,B:down,C:right,D:left,H:home,F:end,P:f1,Q:f2,R:f3,S:f4",
);
const CTRL_SPECIAL: Readonly<Record<number, KeyName>> = {
    0x7f: "backspace",
    0x0d: "enter",
    0x09: "tab",
};
const mapCodepoint = (cp: number): KeyName | null =>
    CODEPOINT_KEYS[cp] ??
    (cp >= 33 && cp <= 126
        ? String.fromCharCode(cp).toLowerCase()
        : cp >= 0xa0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : null);

function parseCsiSequence(params: string, interm: string, final: string): TuiInputEvent | null {
    if (interm !== "") return null;
    if (params.startsWith("<") && (final === "M" || final === "m")) {
        const [b, c, r] = params
            .slice(1)
            .split(";")
            .map((n) => Number.parseInt(n, 10));
        if (!Number.isFinite(b) || !Number.isFinite(c) || !Number.isFinite(r)) return null;
        const action =
            (b & 64) !== 0
                ? (b & 3) === 0
                    ? "wheel_up"
                    : "wheel_down"
                : final === "m"
                  ? "release"
                  : "press";
        return { kind: "mouse", action, button: b, col: c, row: r };
    }
    const parts = params ? params.split(";") : [];
    const mod = (idx: number) =>
        decodeMod(parts.length > idx ? Number.parseInt(parts[idx].split(":")[0] ?? "1", 10) : 1);
    if (final === "u") {
        const cp = Number.parseInt(parts[0]?.split(":")[0] ?? "", 10);
        const name = Number.isFinite(cp) ? mapCodepoint(cp) : null;
        return name ? keyEv(name, mod(1)) : null;
    }
    if (final === "Z") return keyEv("tab", { ...mod(1), shift: true });
    if (final === "~") {
        const first = Number.parseInt(parts[0] ?? "", 10);
        if (!Number.isFinite(first)) return null;
        if (first === 27 && parts.length >= 3) {
            const name = mapCodepoint(Number.parseInt(parts[2], 10));
            return name ? keyEv(name, decodeMod(Number.parseInt(parts[1], 10))) : null;
        }
        return CSI_TILDE_KEYS[first] ? keyEv(CSI_TILDE_KEYS[first], mod(1)) : null;
    }
    return CSI_SS3_FINAL_KEYS[final] ? keyEv(CSI_SS3_FINAL_KEYS[final], mod(1)) : null;
}

function parseAltByte(next: string, code: number): TuiInputEvent | null {
    if (code === 0x0d || code === 0x0a) return keyEv("enter", { alt: true });
    if (code === 0x7f || code === 0x08) return keyEv("backspace", { alt: true });
    if (code === 0x09) return keyEv("tab", { alt: true });
    if (code === 0x20) return keyEv("space", { alt: true });
    if (code >= 0x01 && code <= 0x1a)
        return keyEv(String.fromCharCode(code + 96), { ctrl: true, alt: true });
    if (code >= 0x21 && code <= 0x7e) {
        const upper = code >= 0x41 && code <= 0x5a;
        return keyEv(upper ? next.toLowerCase() : next, { alt: true, shift: upper });
    }
    return null;
}

export class VtInputParser {
    readonly #utf8Decoder = new StringDecoder("utf8");
    #pending = "";
    #inPaste = false;
    #pasteBuffer = "";
    get hasPendingEscape() {
        return !this.#inPaste && this.#pending === ESC;
    }
    get isInPaste() {
        return this.#inPaste;
    }
    feed(chunk: Buffer | string): TuiInputEvent[] {
        const decoded = Buffer.isBuffer(chunk) ? this.#utf8Decoder.write(chunk) : chunk;
        if (!decoded && !this.#pending) return [];
        const buf = this.#pending + decoded;
        this.#pending = "";
        const events: TuiInputEvent[] = [];
        let textRun = "";
        const flushText = () => {
            if (!textRun) return;
            events.push({ kind: "text", text: textRun });
            textRun = "";
        };
        for (let i = 0; i < buf.length;) {
            if (this.#inPaste) {
                const rest = buf.slice(i);
                const endIdx = rest.indexOf(PASTE_END);
                if (endIdx !== -1) {
                    events.push({
                        kind: "paste",
                        text: sanitizeControlChars(
                            this.#pasteBuffer + rest.slice(0, endIdx),
                            false,
                        ),
                    });
                    [this.#pasteBuffer, this.#inPaste] = ["", false];
                    i += endIdx + PASTE_END.length;
                    continue;
                }
                const keep = longestPasteEndPrefix(rest);
                this.#pasteBuffer += keep > 0 ? rest.slice(0, rest.length - keep) : rest;
                if (keep > 0) this.#pending = rest.slice(rest.length - keep);
                break;
            }
            const code = buf.charCodeAt(i);
            if (code === 0x1b) {
                flushText();
                if (i + 1 >= buf.length) {
                    this.#pending = ESC;
                    break;
                }
                const [next, nextCode] = [buf[i + 1], buf.charCodeAt(i + 1)];
                if (next === "[") {
                    let j = i + 2;
                    while (j < buf.length && buf.charCodeAt(j) >= 0x30 && buf.charCodeAt(j) <= 0x3f)
                        j += 1;
                    const [params, intermStart] = [buf.slice(i + 2, j), j];
                    while (j < buf.length && buf.charCodeAt(j) >= 0x20 && buf.charCodeAt(j) <= 0x2f)
                        j += 1;
                    if (j >= buf.length) {
                        if (j - i <= MAX_INCOMPLETE_CSI_LEN) {
                            this.#pending = buf.slice(i);
                            break;
                        }
                        i += 1;
                        continue;
                    }
                    const fc = buf.charCodeAt(j);
                    if (fc >= 0x40 && fc <= 0x7e) {
                        const [fullSeq, interm] = [buf.slice(i, j + 1), buf.slice(intermStart, j)];
                        i = j + 1;
                        if (fullSeq === PASTE_START)
                            [this.#inPaste, this.#pasteBuffer] = [true, ""];
                        else if (fullSeq !== PASTE_END) {
                            const parsed = parseCsiSequence(params, interm, buf[j]);
                            if (parsed) events.push(parsed);
                        }
                        continue;
                    }
                    i += 2;
                    continue;
                }
                if (next === "O") {
                    if (i + 2 >= buf.length) {
                        this.#pending = buf.slice(i);
                        break;
                    }
                    const k = CSI_SS3_FINAL_KEYS[buf[i + 2]];
                    if (k) events.push(keyEv(k));
                    i += 3;
                    continue;
                }
                const altEv = nextCode === 0x1b ? null : parseAltByte(next, nextCode);
                events.push(altEv ?? keyEv("escape"));
                i += altEv ? 2 : 1;
                continue;
            }
            if (code < 0x20 || code === 0x7f) {
                flushText();
                if (CTRL_SPECIAL[code]) events.push(keyEv(CTRL_SPECIAL[code]));
                else if (code >= 0x01 && code <= 0x1a)
                    events.push(keyEv(String.fromCharCode(code + 96), { ctrl: true }));
                i += 1;
                continue;
            }
            if (code >= 0x80 && code <= 0x9f) {
                flushText();
                i += 1;
                continue;
            }
            textRun += buf[i++];
        }
        flushText();
        return events;
    }
    flushPendingEscape(): TuiInputEvent[] {
        if (this.#inPaste || this.#pending !== ESC) return [];
        this.#pending = "";
        return [keyEv("escape")];
    }
}
