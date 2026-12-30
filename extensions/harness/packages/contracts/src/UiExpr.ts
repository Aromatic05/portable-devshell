import type { JsonObject, JsonValue } from "./domain/Primitives.js";

const IDENT_RE = /^[a-zA-Z_$][a-zA-Z0-9_$.]*$/u;

function resolvePath(data: JsonObject, path: string): JsonValue | undefined {
    const segments = path.split(".");
    let cur: unknown = data;
    for (const seg of segments) {
        if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
        if (!Object.hasOwn(cur as object, seg)) return undefined;
        cur = (cur as Record<string, unknown>)[seg];
    }
    return cur as JsonValue | undefined;
}

function parseLiteralOrPath(raw: string, data: JsonObject): JsonValue | undefined {
    const token = raw.trim();
    if (!token) return undefined;
    if (token === "true") return true;
    if (token === "false") return false;
    if (token === "null") return null;
    if (/^-?\d+(?:\.\d+)?$/u.test(token)) return Number(token);
    if (
        (token.startsWith('"') && token.endsWith('"')) ||
        (token.startsWith("'") && token.endsWith("'"))
    ) {
        return token.slice(1, -1);
    }
    if (IDENT_RE.test(token)) {
        return resolvePath(data, token);
    }
    return undefined;
}

function splitTopLevel(input: string, op: "||" | "&&"): string[] {
    const parts: string[] = [];
    let quote: string | undefined;
    let start = 0;
    for (let i = 0; i < input.length; i++) {
        const ch = input[i]!;
        if (quote) {
            if (ch === "\\" && i + 1 < input.length) {
                i += 1;
            } else if (ch === quote) {
                quote = undefined;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (input.slice(i, i + 2) === op) {
            parts.push(input.slice(start, i));
            start = i + 2;
            i += 1;
        }
    }
    parts.push(input.slice(start));
    return parts;
}

export function evaluateUiExpr(expr: string, data: JsonObject = {}): boolean {
    const trimmed = expr.trim();
    if (!trimmed) return true;
    const orParts = splitTopLevel(trimmed, "||");
    if (orParts.length > 1) {
        return orParts.some((part) => evaluateUiExpr(part, data));
    }
    const andParts = splitTopLevel(trimmed, "&&");
    if (andParts.length > 1) {
        return andParts.every((part) => evaluateUiExpr(part, data));
    }
    if (trimmed.startsWith("!")) {
        return !evaluateUiExpr(trimmed.slice(1), data);
    }
    const cmp = trimmed.match(/^(.+?)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/u);
    if (cmp) {
        const left = parseLiteralOrPath(cmp[1]!, data);
        const op = cmp[2]!;
        const right = parseLiteralOrPath(cmp[3]!, data);
        switch (op) {
            case "===":
            case "==":
                return left === right;
            case "!==":
            case "!=":
                return left !== right;
            case ">":
                return typeof left === "number" && typeof right === "number" && left > right;
            case ">=":
                return typeof left === "number" && typeof right === "number" && left >= right;
            case "<":
                return typeof left === "number" && typeof right === "number" && left < right;
            case "<=":
                return typeof left === "number" && typeof right === "number" && left <= right;
        }
    }
    const val = parseLiteralOrPath(trimmed, data);
    return Boolean(val);
}

export function interpolateUiText(template: string, data: JsonObject = {}): string {
    return template.replace(/\{\{\s*([a-zA-Z0-9_$.]+)\s*\}\}/gu, (_match, path: string) => {
        const v = resolvePath(data, path);
        return v === undefined || v === null ? "" : String(v);
    });
}
