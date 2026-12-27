import { evalUiExpr, evalUiVisible, interpolateUiText } from "@portable-devshell/harness-contracts";
import type * as K from "@portable-devshell/harness-contracts";
import * as CR from "@portable-devshell/harness-client-runtime";

import * as VM from "./ViewModel.js";

export type StepTone = "default" | "accent" | "muted" | "success" | "warning" | "error";
type ToolKind = "shell" | "event_wait" | "trigger_manage" | "channel" | "other";

const field = (o: K.JsonObject | undefined, ...ks: string[]) => {
    for (const k of ks) {
        const v = o?.[k];
        if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
};

const ANSI_ESC_RE = new RegExp(
    `\x1b(?:\\[[0-?]*[ -/]*[@-~]|\\][^\x07\x1b]*(?:\x07|\x1b\\\\)|[@-Z\\\\-_])`,
    "gu",
);
const SUBKIND_TOOLS = VM.aliasMap<ToolKind>([
    ["trigger_manage", "trigger_manage"],
    ["channel", "channel send_channel bot_send"],
]);
export const classifyTuiToolKind = (toolName: string): ToolKind => {
    const sem = CR.classifySemanticTool(toolName);
    if (sem === "shell" || sem === "event_wait") return sem;
    return sem === "trigger" || sem === "channel"
        ? (SUBKIND_TOOLS[CR.normalizeToolBaseName(toolName)] ?? "other")
        : "other";
};

function sanitizeOutput(raw: string): string[] {
    const lines = raw
        .replace(/\r\n/gu, "\n")
        .split("\n")
        .map((l) => (l.includes("\r") ? (l.split("\r").reverse().find(Boolean) ?? "") : l))
        .map((l) => l.replace(ANSI_ESC_RE, "").replace(/\t/gu, "    "));
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines;
}
const tailPrev = (out?: string) => {
    const last = out?.trim()
        ? sanitizeOutput(out)
              .reverse()
              .find((l) => l.trim())
        : undefined;
    return last ? VM.prev(last, 64) : "";
};
const TOOL_GLYPH = { completed: "✓", failed: "✗", cancelled: "⊘", running: "●" } as const;
const WAIT_VERB = {
    running: "waiting for",
    completed: "waited for",
    cancelled: "cancelled wait for",
    failed: "wait failed for",
} as const;

export function formatCollapsedStepSummary(item: K.ToolCallStepItem | K.ThinkingStepItem): string {
    if (item.kind === "thinking") {
        const p = VM.prev(item.text, 72);
        return `~ ${item.streaming ? "thinking…" : "thinking"}${p ? ` · ${p}` : ""}`;
    }
    const g = TOOL_GLYPH[item.status] ?? "●";
    const meta = [
        item.durationMs !== undefined && `${item.durationMs}ms`,
        item.exitCode && `exit ${item.exitCode}`,
    ].filter(Boolean);
    const mStr = meta.length ? ` (${meta.join(", ")})` : "";
    const inp = VM.isObj(item.input) ? item.input : undefined;
    const err = item.error?.trim() ? VM.prev(item.error, 64) : "";
    const outDet = err || (item.status === "running" ? "" : tailPrev(item.output));
    const listTail = err || tailPrev(item.output);
    const done = (base: string, d = err) => (d ? `${base} — ${d}` : base);
    const kind = classifyTuiToolKind(item.toolName);
    if (kind === "shell") {
        const cmd = VM.ws(CR.extractShellCommand(item.input));
        if (cmd) return done(`${g} $ ${VM.prev(cmd, 72)}${mStr}`, outDet);
    }
    if (kind === "event_wait") {
        const mode = field(inp, "match") ?? "any";
        const arr = Array.isArray(inp?.events) ? inp.events : [];
        const clause = arr.length ? `${mode} (${VM.fmtMatchers(arr, 3, ", ")})` : mode;
        const to =
            typeof inp?.timeoutMs === "number" ? ` [timeout ${VM.fmtDur(inp.timeoutMs)}]` : "";
        return done(`${g} ${kind}${mStr} · ${WAIT_VERB[item.status]} ${clause}${to}`, outDet);
    }
    if (kind === "trigger_manage") {
        const act = field(inp, "action") ?? "list";
        if (act === "list")
            return done(`${g} trigger_manage:list${mStr} · list triggers`, listTail);
        if (act === "delete") {
            const tid = field(inp, "triggerId", "id");
            return done(
                `${g} trigger_manage:delete${mStr} · delete trigger${tid ? ` ${tid}` : ""}`,
            );
        }
        const [lbl, ms, cron] = [
            field(inp, "label"),
            Array.isArray(inp?.matchers) ? inp.matchers : [],
            field(inp, "cronExpr"),
        ];
        const tags = [
            ms.length ? VM.fmtMatchers(ms, 2, ",") : cron ? `cron:${cron}` : "",
            field(inp, "deliveryMode"),
            inp?.once === true && "once",
            inp?.enabled === false && "disabled",
        ].filter(Boolean);
        return done(
            `${g} trigger_manage:${act}${mStr} · ${lbl ? `"${VM.prev(lbl, 48)}"` : "trigger"}${tags.length ? ` [${tags.join(", ")}]` : ""}`,
        );
    }
    if (kind === "channel") {
        const act = field(inp, "action") ?? "send";
        if (act === "list") return done(`${g} channel:list${mStr} · list bound channels`, listTail);
        if (act === "reply") {
            const msg = field(inp, "text", "message");
            return done(`${g} channel:reply${mStr} · reply${msg ? `: "${VM.prev(msg, 60)}"` : ""}`);
        }
        const [tgt, c, msg] = [
            field(inp, "channelId", "bindingId") ?? "channel",
            field(inp, "chatId"),
            field(inp, "text", "message"),
        ];
        return done(
            `${g} channel:${act}${mStr} · -> ${tgt}${c ? ` (${c})` : ""}${msg ? `: "${VM.prev(msg, 56)}"` : ""}`,
        );
    }
    const ip = VM.prevJson(item.input, 60);
    return done(
        `${g} ${item.toolName}${mStr}`,
        err || (item.output?.trim() ? VM.prev(item.output, 64) : ip !== "{}" ? ip : ""),
    );
}

export function formatToolLiveTailLines(item: K.ToolCallStepItem, width: number, maxLines = 4) {
    if (item.status !== "running" || !item.output) return [];
    const kind = classifyTuiToolKind(item.toolName);
    if (kind !== "shell" && kind !== "event_wait") return [];
    const clean = sanitizeOutput(item.output);
    if (!clean.length) return [];
    const [cap, w] = [
        Math.max(1, Math.min(8, Math.floor(maxLines))),
        Math.max(8, Math.floor(width)),
    ];
    const omit = Math.max(0, clean.length - cap);
    const hdr = omit
        ? [VM.truncateToWidth(`  │ … (+${omit} earlier ${omit === 1 ? "line" : "lines"})`, w)]
        : [];
    return [...hdr, ...clean.slice(-cap).map((l) => VM.truncateToWidth(`  │ ${l}`, w))];
}

export function formatExpandedStepLines(
    item: K.ToolCallStepItem | K.ThinkingStepItem,
    width: number,
) {
    const bw = Math.max(8, Math.floor(width) - 2);
    if (item.kind === "thinking")
        return [
            item.streaming ? "~ [thinking…]" : "~ [thinking]",
            ...VM.wrapLinesToWidth(item.text.split(/\r?\n/u), bw).map((l) => `  ${l}`),
        ];
    const out = [formatCollapsedStepSummary(item)];
    const sec = (title: string, raw: readonly string[]) =>
        out.push(title, ...VM.wrapLinesToWidth(raw, bw - 2).map((l) => `    ${l}`));
    try {
        const p = JSON.stringify(item.input, null, 2);
        if (p && p !== "{}") sec("  args:", p.split(/\r?\n/u));
    } catch {
        // Ignore non-serializable tool input
    }
    if (item.output?.trim()) {
        const clean = sanitizeOutput(item.output);
        const omit = Math.max(0, clean.length - 60);
        out.push("  output:");
        if (omit) out.push(`    … (${omit} earlier ${omit === 1 ? "line" : "lines"} omitted)`);
        out.push(
            ...VM.wrapLinesToWidth(omit ? clean.slice(-60) : clean, bw - 2).map((l) => `    ${l}`),
        );
    }
    if (item.error?.trim()) sec("  error:", item.error.split(/\r?\n/u));
    return out;
}

export const formatApprovalInputPreview = (input: K.JsonValue | undefined, maxChars = 80) => {
    const p = input === undefined ? "" : VM.prevJson(input, maxChars);
    return p === "{}" ? "" : p;
};

const STEP_TONES = VM.aliasMap<StepTone>([
    ["error", "failed denied error"],
    ["success", "completed approved"],
    ["warning", "pending interrupted warning running cancelled"],
]);
export function formatStepLine(item: K.StepItem) {
    const mk = (
        prefix: string,
        header: string,
        tone: StepTone,
        body?: string,
        sum = body,
        sep = " ",
    ) => ({
        id: item.id,
        kind: item.kind,
        prefix,
        header,
        ...(body !== undefined ? { body } : {}),
        line: sum ? `${prefix} ${header}${sep}${sum}` : `${prefix} ${header}`,
        tone,
    });
    if (item.kind === "user_message") {
        const n = item.attachments?.length ?? 0;
        return mk(
            ">",
            `[user]${n ? ` (${n} attachment${n === 1 ? "" : "s"})` : ""}`,
            "accent",
            item.text,
            VM.prev(item.text),
        );
    }
    if (item.kind === "assistant_message")
        return mk(
            "<",
            item.streaming ? "[assistant…]" : "[assistant]",
            "default",
            item.text,
            VM.prev(item.text),
        );
    if (item.kind === "thinking")
        return mk(
            "~",
            item.streaming ? "[thinking…]" : "[thinking]",
            "muted",
            VM.prev(item.text, 100),
        );
    if (item.kind === "tool_call") {
        const raw = item.error
            ? VM.prev(item.error, 100)
            : item.output
              ? VM.prev(item.output, 100)
              : VM.prevJson(item.input, 80);
        const d = raw && raw !== "{}" ? raw : undefined;
        return mk(
            "*",
            `[tool:${item.source}:${item.status}] ${item.toolName}${item.durationMs !== undefined ? ` (${item.durationMs}ms)` : ""}`,
            STEP_TONES[item.status] ?? "warning",
            d,
            d,
            " — ",
        );
    }
    if (item.kind === "agent_event") {
        const s = VM.prev(item.summary, 100);
        return mk(
            "@",
            `[agent:${item.eventKind}] ${item.targetPath}`,
            STEP_TONES[item.eventKind] ?? "accent",
            s,
            s,
            " — ",
        );
    }
    if (item.kind === "diff_summary") {
        const [add, del] = [
            item.files.reduce((s, f) => s + f.additions, 0),
            item.files.reduce((s, f) => s + f.deletions, 0),
        ];
        const h = `[diff] ${item.files.length} file${item.files.length === 1 ? "" : "s"} (+${add} -${del})${item.checkpointRef ? ` [${item.checkpointRef}]` : ""}`;
        const ns = item.files
            .slice(0, 4)
            .map((f) => f.path)
            .join(", ");
        const b =
            (item.files.length > 4 ? `${ns}, +${item.files.length - 4} more` : ns) || undefined;
        return mk("±", h, "accent", b, b, ": ");
    }
    if (item.kind === "approval") {
        const s = VM.prev(item.summary, 100);
        return mk(
            "!",
            `[approval:${item.status}] ${item.source}:${item.toolName}${item.decision ? ` (${item.decision})` : ""}`,
            STEP_TONES[item.status] ?? "error",
            s,
            s,
            " — ",
        );
    }
    if (item.kind === "ui_render") {
        const b = item.plainText ? VM.prev(item.plainText, 100) : undefined;
        return mk(
            "◈",
            `[ui] ${item.spec.title?.trim() || item.spec.summary?.trim() || "Interactive UI"}`,
            "accent",
            b,
            b,
            " — ",
        );
    }
    return mk(
        "#",
        `[notice:${item.level}]`,
        STEP_TONES[item.level] ?? "muted",
        item.text,
        VM.prev(item.text, 120),
    );
}

const SPARK = "▁▂▃▄▅▆▇█";
const TREND = { up: "▲", down: "▼", flat: "▸" } as const;
const spark = (vs: readonly number[]) => {
    if (!vs.length) return "";
    const [lo, hi] = [Math.min(...vs), Math.max(...vs)];
    return vs
        .map((v) => SPARK[Math.min(7, Math.max(0, Math.round(((v - lo) / (hi - lo || 1)) * 7)))])
        .join("");
};
const bar = (ratio: number, len = 10) => {
    const k = Math.round(Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0)) * len);
    return `[${"█".repeat(k)}${"░".repeat(len - k)}]`;
};

export function renderUiSpecLines(spec: K.UiRenderSpec, width: number): string[] {
    const [st, w, out] = [spec.state ?? {}, Math.max(16, Math.floor(width)), [] as string[]];
    const t = (v?: string | number | boolean | null) =>
        v == null ? "" : interpolateUiText(String(v), st);
    const emit = (s: string, d = 0) =>
        void out.push(VM.truncateToWidth(`${"  ".repeat(d)}${s}`, w));
    if (spec.title || spec.summary)
        emit(`◈ ${t(spec.title ?? "UI")}${spec.summary ? ` — ${t(spec.summary)}` : ""}`);
    const walk = (n: K.UiNode, d: number): void => {
        if (d > 10 || !evalUiVisible(n.visible, st)) return;
        const rule = "─".repeat(Math.max(4, Math.min(w - d * 2 - 2, 48)));
        if (n.type === "box" || n.type === "grid") {
            const b = n.type === "box" && Boolean(n.border);
            if (b) emit(`┌${rule}`, d);
            n.children?.forEach((c) => walk(c, d + (b ? 1 : 0)));
            return void (b && emit(`└${rule}`, d));
        }
        if (n.type === "tabs" || n.type === "collapsible") {
            const act =
                n.type === "tabs"
                    ? (n.tabs.find((x) => x.id === n.defaultTab) ?? n.tabs[0])
                    : undefined;
            emit(
                n.type === "tabs"
                    ? n.tabs.map((x) => (x === act ? `[${t(x.label)}]` : t(x.label))).join(" | ")
                    : `${n.defaultOpen ? "▾" : "▸"} ${t(n.title)}`,
                d,
            );
            return void (n.type === "tabs" ? act?.children : n.children)?.forEach((c) =>
                walk(c, d + 1),
            );
        }
        if (n.type === "text")
            return void t(n.text)
                .split(/\r?\n/u)
                .forEach((l) => emit(l, d));
        if (n.type === "code")
            return void [
                `\`\`\`${n.language ?? ""}`,
                ...n.code
                    .split(/\r?\n/u)
                    .slice(0, 12)
                    .map((l) => `  ${l}`),
                "```",
            ].forEach((l) => emit(l, d));
        if (n.type === "table") {
            const rows = n.rows.slice(0, 20).map((r) => n.columns.map((c) => t(r[c.key] ?? "")));
            const cw = n.columns.map((c, i) =>
                Math.min(24, Math.max(t(c.label).length, ...rows.map((r) => r[i].length))),
            );
            const fmt = (cs: string[]) =>
                cs.map((v, i) => v.slice(0, cw[i]).padEnd(cw[i])).join(" | ");
            return void [
                fmt(n.columns.map((c) => t(c.label))),
                cw.map((k) => "─".repeat(k)).join("─┼─"),
                ...rows.map(fmt),
            ].forEach((l) => emit(l, d));
        }
        if (n.type === "chart") {
            if (n.title) emit(`📊 ${t(n.title)}`, d);
            const [u, maxV] = [
                n.unit ?? "",
                Math.max(1, ...n.series.flatMap((s) => s.values).map(Math.abs)),
            ];
            return n.series.length === 1 && n.labels?.length
                ? void n.series[0].values
                      .slice(0, 12)
                      .forEach((v, i) =>
                          emit(
                              `${(n.labels?.[i] ?? `#${i + 1}`).slice(0, 10).padEnd(10)} ${bar(v / maxV, 12)} ${v}${u}`,
                              d + 1,
                          ),
                      )
                : void n.series.forEach((s) =>
                      emit(
                          `${s.name}: ${spark(s.values)} (${s.values
                              .slice(0, 6)
                              .map((v) => `${v}${u}`)
                              .join(", ")})`,
                          d + 1,
                      ),
                  );
        }
        const line = (() => {
            switch (n.type) {
                case "heading":
                    return `${"#".repeat(n.level ?? 2)} ${t(n.text)}${n.subtitle ? ` — ${t(n.subtitle)}` : ""}`;
                case "badge":
                    return `[${t(n.text)}]`;
                case "callout":
                    return `┃ ${n.title ? `${t(n.title)}: ` : ""}${t(n.text)}`;
                case "image":
                    return `[image: ${t(n.alt ?? n.caption ?? n.src)}]`;
                case "divider":
                    return rule;
                case "checkbox":
                    return `[${st[n.bind] ? "x" : " "}] ${t(n.label)} (${n.bind})`;
                case "button":
                    return `[btn: ${t(n.label)}]`;
                case "metric": {
                    const tr = n.trend ? TREND[n.trend] : "";
                    return `${t(n.label)}: ${t(n.value)}${n.delta ? ` (${tr}${t(n.delta)})` : tr ? ` ${tr}` : ""}${n.sparkline?.length ? ` ${spark(n.sparkline)}` : ""}`;
                }
                case "progress": {
                    const rv =
                        typeof n.value === "number"
                            ? n.value
                            : Number(evalUiExpr(n.value.replace(/^\{\{|\}\}$/gu, ""), st)) || 0;
                    const ratio = rv / (n.max && n.max > 0 ? n.max : 100);
                    return `${n.label ? `${t(n.label)} ` : ""}${bar(ratio, 10)} ${Math.max(0, Math.min(100, Math.round(ratio * 100)))}%`;
                }
                case "slider":
                case "input":
                case "select": {
                    const val =
                        n.type === "slider"
                            ? `${st[n.bind] ?? n.min}${n.unit ?? ""} (${n.min}..${n.max})`
                            : n.type === "input"
                              ? `${st[n.bind] ?? n.placeholder ?? ""}`
                              : ((cur) => n.options.find((o) => o.value === cur)?.label ?? cur)(
                                    String(st[n.bind] ?? n.options[0]?.value ?? ""),
                                );
                    return `[${n.type} ${n.bind}] ${n.label ? `${t(n.label)}: ` : ""}${val}`;
                }
                default: {
                    const plain = VM.ws(n.content.replace(/<[^>]+>/gu, " "));
                    return `[${n.type}${n.title ? `: ${t(n.title)}` : ""}] ${plain ? VM.prev(plain, 64) : "(view in Web UI)"}`;
                }
            }
        })();
        emit(line, d);
    };
    walk(spec.root, 0);
    return out;
}
