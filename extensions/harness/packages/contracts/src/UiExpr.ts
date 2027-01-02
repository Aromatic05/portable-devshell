import type { JsonObject, JsonValue } from "./domain/Primitives.js";

const MAX_EXPR_DEPTH = 32;
const CMP_OPS = new Set(["===", "!==", "==", "!=", ">=", "<=", ">", "<"]);
const OPS = ["===", "!==", "||", "&&", "==", "!=", ">=", "<=", "!", ">", "<"] as const;
const LITERALS: Readonly<Record<string, JsonValue>> = { true: true, false: false, null: null };

type Token =
    | { readonly kind: "literal"; readonly value: JsonValue }
    | { readonly kind: "ident"; readonly value: string }
    | { readonly kind: "op"; readonly value: string }
    | { readonly kind: "lparen" }
    | { readonly kind: "rparen" };

function resolvePath(data: JsonObject, path: string): JsonValue | undefined {
    let cur: unknown = data;
    for (const seg of path.split(".")) {
        if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
        if (!Object.hasOwn(cur as object, seg)) return undefined;
        cur = (cur as Record<string, unknown>)[seg];
    }
    return cur as JsonValue | undefined;
}

const isIdentStart = (ch: string): boolean => /[a-zA-Z_$]/u.test(ch);
const isIdentChar = (ch: string): boolean => /[a-zA-Z0-9_$.]/u.test(ch);
const isDigit = (ch: string): boolean => ch >= "0" && ch <= "9";

function tokenize(input: string): Token[] | null {
    const tokens: Token[] = [];
    for (let i = 0; i < input.length;) {
        const ch = input[i]!;
        if (/\s/u.test(ch)) {
            i += 1;
            continue;
        }
        if (ch === "(" || ch === ")") {
            tokens.push({ kind: ch === "(" ? "lparen" : "rparen" });
            i += 1;
            continue;
        }
        const op = OPS.find((candidate) => input.startsWith(candidate, i));
        if (op) {
            tokens.push({ kind: "op", value: op });
            i += op.length;
            continue;
        }
        if (ch === '"' || ch === "'") {
            let value = "";
            let closed = false;
            for (i += 1; i < input.length;) {
                const c = input[i]!;
                if (c === "\\" && i + 1 < input.length) {
                    value += input[i + 1]!;
                    i += 2;
                } else if (c === ch) {
                    closed = true;
                    i += 1;
                    break;
                } else {
                    value += c;
                    i += 1;
                }
            }
            if (!closed) return null;
            tokens.push({ kind: "literal", value });
            continue;
        }
        if (isDigit(ch) || (ch === "-" && i + 1 < input.length && isDigit(input[i + 1]!))) {
            const m = /^-?\d+(?:\.\d+)?/u.exec(input.slice(i));
            if (!m) return null;
            const num = Number(m[0]);
            if (!Number.isFinite(num)) return null;
            tokens.push({ kind: "literal", value: num });
            i += m[0].length;
            continue;
        }
        if (isIdentStart(ch)) {
            const start = i;
            for (i += 1; i < input.length && isIdentChar(input[i]!); i += 1);
            const raw = input.slice(start, i);
            if (raw.endsWith(".") || raw.includes("..")) return null;
            tokens.push(
                Object.hasOwn(LITERALS, raw)
                    ? { kind: "literal", value: LITERALS[raw]! }
                    : { kind: "ident", value: raw },
            );
            continue;
        }
        return null;
    }
    return tokens;
}

class ExprParser {
    private pos = 0;

    constructor(
        private readonly tokens: readonly Token[],
        private readonly data: JsonObject,
    ) {}

    parse(): boolean {
        const val = this.parseOr(0);
        if (this.pos !== this.tokens.length) throw new Error("Unexpected trailing token");
        return Boolean(val);
    }

    private matchOp(op: string): boolean {
        const tok = this.tokens[this.pos];
        if (tok?.kind === "op" && tok.value === op) {
            this.pos += 1;
            return true;
        }
        return false;
    }

    private parseOr(depth: number): JsonValue | undefined {
        if (depth > MAX_EXPR_DEPTH) throw new Error("depth");
        let left = this.parseAnd(depth + 1);
        while (this.matchOp("||")) {
            const right = this.parseAnd(depth + 1);
            left = Boolean(left) || Boolean(right);
        }
        return left;
    }

    private parseAnd(depth: number): JsonValue | undefined {
        if (depth > MAX_EXPR_DEPTH) throw new Error("depth");
        let left = this.parseCmp(depth + 1);
        while (this.matchOp("&&")) {
            const right = this.parseCmp(depth + 1);
            left = Boolean(left) && Boolean(right);
        }
        return left;
    }

    private parseCmp(depth: number): JsonValue | undefined {
        if (depth > MAX_EXPR_DEPTH) throw new Error("depth");
        const left = this.parseUnary(depth + 1);
        const tok = this.tokens[this.pos];
        if (tok?.kind !== "op" || !CMP_OPS.has(tok.value)) return left;
        this.pos += 1;
        const right = this.parseUnary(depth + 1);
        if (tok.value === "===" || tok.value === "==") return left === right;
        if (tok.value === "!==" || tok.value === "!=") return left !== right;
        if (typeof left !== "number" || typeof right !== "number") return false;
        return tok.value === ">"
            ? left > right
            : tok.value === ">="
              ? left >= right
              : tok.value === "<"
                ? left < right
                : left <= right;
    }

    private parseUnary(depth: number): JsonValue | undefined {
        let neg = 0;
        while (this.matchOp("!")) {
            if (++neg > MAX_EXPR_DEPTH) throw new Error("depth");
        }
        const val = this.parsePrimary(depth + 1);
        return neg === 0 ? val : neg % 2 === 1 ? !val : Boolean(val);
    }

    private parsePrimary(depth: number): JsonValue | undefined {
        if (depth > MAX_EXPR_DEPTH) throw new Error("depth");
        const tok = this.tokens[this.pos++];
        if (!tok) throw new Error("eof");
        if (tok.kind === "literal") return tok.value;
        if (tok.kind === "ident") return resolvePath(this.data, tok.value);
        if (tok.kind === "lparen") {
            const val = this.parseOr(depth + 1);
            if (this.tokens[this.pos++]?.kind !== "rparen") throw new Error("rparen");
            return val;
        }
        throw new Error("token");
    }
}

export function evaluateUiExpr(expr: string, data: JsonObject = {}): boolean {
    const trimmed = expr.trim();
    if (!trimmed) return true;
    const tokens = tokenize(trimmed);
    if (!tokens || tokens.length === 0) return false;
    try {
        return new ExprParser(tokens, data).parse();
    } catch {
        return false;
    }
}

export function interpolateUiText(template: string, data: JsonObject = {}): string {
    return template.replace(/\{\{\s*([a-zA-Z0-9_$.]+)\s*\}\}/gu, (_match, path: string) => {
        const v = resolvePath(data, path);
        return v === undefined || v === null ? "" : String(v);
    });
}
