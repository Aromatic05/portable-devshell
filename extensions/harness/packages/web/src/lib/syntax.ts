export type SyntaxTokenKind = "plain" | "kw" | "str" | "com" | "num" | "type" | "op";

export interface SyntaxToken {
    kind: SyntaxTokenKind;
    value: string;
}

const KEYWORDS = new Set(
    "abstract and as async await break case catch class const continue debugger def default defer del delete do elif else enum except export extends false finally fn for from func function go if impl import in instanceof interface is lambda let local match mod mut namespace new nil none not null of or override package pass private protected pub public raise readonly return select self static struct super switch then this throw trait true try type typeof undefined use var void where while with yield fi done esac SELECT FROM WHERE INSERT INTO UPDATE DELETE CREATE TABLE INDEX JOIN LEFT RIGHT ORDER BY GROUP LIMIT".split(
        " ",
    ),
);

const TYPES = new Set(
    "string number boolean unknown never object symbol bigint void Promise Record Array Map Set Readonly ReadonlyArray ReadonlySet Partial Required Pick Omit ReactNode JSX Error Date RegExp URL int float str bool dict list tuple usize isize u8 u16 u32 u64 i32 i64 f64 Option Result Vec String".split(
        " ",
    ),
);

const HASH_LANGS = new Set(
    "sh bash zsh shell py python yml yaml toml rb ruby dockerfile makefile".split(" "),
);

const isIdentStart = (c: string) =>
    (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_" || c === "$" || c === "@";
const isDigit = (c: string) => c >= "0" && c <= "9";
const isIdentChar = (c: string) => isIdentStart(c) || isDigit(c) || c === "-";

function push(tokens: SyntaxToken[], kind: SyntaxTokenKind, value: string): void {
    if (!value) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) prev.value += value;
    else tokens.push({ kind, value });
}

export function tokenizeLine(line: string, lang = ""): SyntaxToken[] {
    if (!line) return [];
    const tokens: SyntaxToken[] = [];
    const lower = lang.toLowerCase();
    const hashComments = HASH_LANGS.has(lower);
    const isJson = lower === "json" || lower === "jsonc";
    let i = 0;

    while (i < line.length) {
        const ch = line[i]!;
        const next = line[i + 1];
        if (
            (ch === "/" && next === "/") ||
            (hashComments && ch === "#") ||
            (lower === "sql" && ch === "-" && next === "-")
        ) {
            push(tokens, "com", line.slice(i));
            break;
        }
        if (ch === "/" && next === "*") {
            const end = line.indexOf("*/", i + 2);
            if (end === -1) {
                push(tokens, "com", line.slice(i));
                break;
            }
            push(tokens, "com", line.slice(i, end + 2));
            i = end + 2;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            let j = i + 1;
            while (j < line.length) {
                if (line[j] === "\\" && j + 1 < line.length) {
                    j += 2;
                    continue;
                }
                if (line[j] === ch) {
                    j += 1;
                    break;
                }
                j += 1;
            }
            let kind: SyntaxTokenKind = "str";
            if (isJson) {
                let k = j;
                while (k < line.length && line[k] === " ") k += 1;
                if (line[k] === ":") kind = "type";
            }
            push(tokens, kind, line.slice(i, j));
            i = j;
            continue;
        }
        if (isDigit(ch) && (i === 0 || !isIdentChar(line[i - 1]!))) {
            let j = i + 1;
            while (j < line.length && /[0-9._xXa-fA-F]/u.test(line[j]!)) j += 1;
            push(tokens, "num", line.slice(i, j));
            i = j;
            continue;
        }
        if (isIdentStart(ch)) {
            let j = i + 1;
            while (j < line.length && isIdentChar(line[j]!) && line[j] !== "-") j += 1;
            const w = line.slice(i, j);
            const kind: SyntaxTokenKind =
                ch === "@"
                    ? "type"
                    : KEYWORDS.has(w)
                      ? "kw"
                      : TYPES.has(w) ||
                          (w.length >= 2 &&
                              w[0]! >= "A" &&
                              w[0]! <= "Z" &&
                              /[a-z]/u.test(w.slice(1)))
                        ? "type"
                        : "plain";
            push(tokens, kind, w);
            i = j;
            continue;
        }
        push(tokens, "=+-*/<>!&|?:;{}()[].,".includes(ch) ? "op" : "plain", ch);
        i += 1;
    }
    return tokens;
}

export function inferLanguageFromPath(filePath: string): string {
    const dot = filePath.lastIndexOf(".");
    if (dot === -1) {
        const l = filePath.toLowerCase();
        return l.endsWith("dockerfile") ? "dockerfile" : l.endsWith("makefile") ? "makefile" : "";
    }
    return filePath.slice(dot + 1).toLowerCase();
}
