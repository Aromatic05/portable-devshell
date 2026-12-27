import type { UiNode, UiRenderSpec, UiStateMap, UiStateValue } from "./domain/UiSpec.js";

type Tok = { k: "num"; v: number } | { k: "str" | "id" | "op"; v: string };

const TOK_RE =
    /\s+|(\d[\d.]*|\.\d[\d.]*)|'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|([A-Za-z_$][A-Za-z0-9_$]*)|(==|!=|<=|>=|&&|\|\||[+\-*/%<>!?:(),.])/guy;
const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const num = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0;
const clampInt = (d: unknown, max: number) => Math.max(0, Math.min(max, Math.trunc(num(d))));
const sumArr = (a: unknown[]) => a.flat().reduce<number>((s, x) => s + num(x), 0);

function tokenize(src: string): Tok[] {
    const out: Tok[] = [];
    for (TOK_RE.lastIndex = 0; TOK_RE.lastIndex < src.length;) {
        const m = TOK_RE.exec(src);
        if (!m) throw new Error(`Unexpected token "${src[TOK_RE.lastIndex]}"`);
        if (m[1] !== undefined) out.push({ k: "num", v: Number(m[1]) });
        else if (m[2] !== undefined || m[3] !== undefined)
            out.push({ k: "str", v: (m[2] ?? m[3])!.replace(/\\(.)/gu, "$1") });
        else if (m[4] !== undefined) out.push({ k: "id", v: m[4] });
        else if (m[5] !== undefined) out.push({ k: "op", v: m[5] });
    }
    return out;
}

const BIN: Record<string, readonly [number, (l: unknown, r: unknown) => unknown]> = {
    "||": [1, (l, r) => l || r],
    "&&": [2, (l, r) => l && r],
    "==": [3, (l, r) => l === r],
    "!=": [3, (l, r) => l !== r],
    "<": [4, (l, r) => num(l) < num(r)],
    "<=": [4, (l, r) => num(l) <= num(r)],
    ">": [4, (l, r) => num(l) > num(r)],
    ">=": [4, (l, r) => num(l) >= num(r)],
    "+": [
        5,
        (l, r) =>
            typeof l === "string" || typeof r === "string"
                ? `${l ?? ""}${r ?? ""}`
                : num(l) + num(r),
    ],
    "-": [5, (l, r) => num(l) - num(r)],
    "*": [6, (l, r) => num(l) * num(r)],
    "/": [6, (l, r) => (num(r) === 0 ? 0 : num(l) / num(r))],
    "%": [6, (l, r) => (num(r) === 0 ? 0 : num(l) % num(r))],
};
const LITS: Record<string, boolean | null> = { true: true, false: false, null: null };
const FUNCS: Record<string, (...a: unknown[]) => unknown> = {
    round: (x, d = 0) => ((f) => Math.round(num(x) * f) / f)(10 ** clampInt(d, 6)),
    fixed: (x, d = 2) => num(x).toFixed(clampInt(d, 6)),
    pct: (x, d = 1) => `${(num(x) * 100).toFixed(clampInt(d, 4))}%`,
    min: (...a) => Math.min(...a.map(num)),
    max: (...a) => Math.max(...a.map(num)),
    sum: (...a) => sumArr(a),
    avg: (...a) => ((f) => (f.length ? sumArr(f) / f.length : 0))(a.flat()),
    clamp: (x, lo, hi) => Math.min(num(hi), Math.max(num(lo), num(x))),
    abs: (x) => Math.abs(num(x)),
    fmt: (x) =>
        typeof x === "number" && Number.isFinite(x) ? x.toLocaleString("en-US") : String(x ?? ""),
};

export function evalUiExpr(expr: string, state: Readonly<UiStateMap> = {}): unknown {
    const trimmed = expr.trim();
    if (!trimmed) return "";
    try {
        const toks = tokenize(trimmed);
        let p = 0;
        const eat = (op: string) =>
            toks[p]?.k === "op" && toks[p]!.v === op ? ((p += 1), true) : false;
        const parseTernary = (): unknown => {
            const c = parseBin(1);
            if (!eat("?")) return c;
            const a = parseTernary();
            if (!eat(":")) throw new Error("Expected ':'");
            return c ? a : parseTernary();
        };
        const parseBin = (minPrec: number): unknown => {
            let l = parseUnary();
            for (;;) {
                const t = toks[p];
                const op = t?.k === "op" && hasOwn(BIN, t.v) ? BIN[t.v] : undefined;
                if (!op || op[0] < minPrec) return l;
                p += 1;
                l = op[1](l, parseBin(op[0] + 1));
            }
        };
        const parseUnary = (): unknown =>
            eat("!")
                ? !parseUnary()
                : eat("-")
                  ? -num(parseUnary())
                  : eat("+")
                    ? num(parseUnary())
                    : parsePrimary();
        const parsePrimary = (): unknown => {
            const t = toks[p];
            if (!t) return undefined;
            if (t.k === "num" || t.k === "str") return ((p += 1), t.v);
            if (eat("(")) {
                const v = parseTernary();
                return (eat(")"), v);
            }
            if (t.k !== "id") return undefined;
            p += 1;
            if (hasOwn(LITS, t.v)) return LITS[t.v];
            if (eat("(")) {
                const args: unknown[] = [];
                while (toks[p] && !eat(")")) {
                    args.push(parseTernary());
                    if (!eat(",")) {
                        eat(")");
                        break;
                    }
                }
                return hasOwn(FUNCS, t.v) ? FUNCS[t.v]!(...args) : undefined;
            }
            let key = t.v;
            if ((key === "$state" || key === "state") && eat(".") && toks[p]?.k === "id")
                key = String(toks[p++]!.v);
            while (eat(".") && toks[p]?.k === "id") key += `.${toks[p++]!.v}`;
            return hasOwn(state, key) ? state[key] : undefined;
        };
        return parseTernary();
    } catch {
        return undefined;
    }
}

export const interpolateUiText = (template: string, state: Readonly<UiStateMap> = {}): string =>
    template.includes("{{")
        ? template.replace(/\{\{([^}]+)\}\}/gu, (_, expr: string) => {
              const v = evalUiExpr(expr, state);
              return v == null
                  ? ""
                  : typeof v === "number" && !Number.isInteger(v)
                    ? String(Math.round(v * 10_000) / 10_000)
                    : String(v);
          })
        : template;

export const evalUiVisible = (
    visible: string | undefined,
    state: Readonly<UiStateMap> = {},
): boolean => !visible?.trim() || Boolean(evalUiExpr(visible, state));

export const resolveUiActionValue = (
    value: UiStateValue | undefined,
    expr: string | undefined,
    state: Readonly<UiStateMap>,
): UiStateValue | undefined => {
    const v = expr ? evalUiExpr(expr, state) : undefined;
    return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : value;
};

const TEXT_FIELDS = ["title", "text", "subtitle", "alt", "caption", "label"] as const;

export function extractUiPlainText(spec: UiRenderSpec): string {
    const [parts, st] = [[] as string[], spec.state ?? {}];
    const push = (s?: string | number | boolean | null) => {
        const txt = s == null ? "" : interpolateUiText(String(s), st).trim();
        if (txt) parts.push(txt);
    };
    push(spec.title);
    push(spec.summary);
    const walk = (n: UiNode | undefined, d: number) => {
        if (!n || d > 12) return;
        const rec = n as unknown as Record<string, unknown>;
        for (const k of TEXT_FIELDS) if (typeof rec[k] === "string") push(rec[k]);
        if (n.type === "metric") {
            push(n.value);
            push(n.delta);
        } else if (n.type === "code") push(n.code.slice(0, 600));
        else if (n.type === "table") {
            push(n.columns.map((c) => c.label).join(" | "));
            for (const r of n.rows.slice(0, 50))
                push(n.columns.map((c) => r[c.key] ?? "").join(" | "));
        } else if (n.type === "chart") {
            push(n.labels?.join(", "));
            for (const s of n.series) push(`${s.name}: ${s.values.join(", ")}`);
        } else if (n.type === "html" || n.type === "svg")
            push(
                n.content
                    .replace(/<(script|style)[\s\S]*?<\/\1>|<[^>]+>/giu, " ")
                    .replace(/\s+/gu, " ")
                    .slice(0, 2_000),
            );
        else if (n.type === "tabs")
            for (const t of n.tabs) {
                push(t.label);
                t.children.forEach((c) => walk(c, d + 1));
            }
        else if ("children" in n && n.children) n.children.forEach((c) => walk(c, d + 1));
    };
    walk(spec.root, 0);
    return parts.join("\n").slice(0, 8_000);
}
