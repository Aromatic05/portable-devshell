import {
    classifySemanticTool,
    extractToolFilePath,
    formatApprovalProfileLabel as rawFormatApprovalProfileLabel,
    formatExecutionModeLabel as rawFormatExecutionModeLabel,
    resolveFriendlyModelLabel,
    type SemanticToolKind,
} from "@portable-devshell/harness-client-runtime";
import { extractUiPlainText } from "@portable-devshell/harness-contracts";
import type {
    AgentEventStepItem,
    ApprovalProfile,
    ApprovalStepItem,
    AssistantMessageStepItem,
    DiffFileRecord,
    DiffSummaryStepItem,
    DriverKind,
    DriverStatusEntry,
    ExecutionMode,
    JsonValue,
    ReasoningEffort,
    RunState,
    StepItem,
    ThinkingStepItem,
    ThreadBackgroundStatus,
    TimestampFormatMode,
    ToolCallStepItem,
    TurnRecord,
} from "@portable-devshell/harness-contracts";
import { parsePatch } from "diff";
import { getLocale, t } from "./i18n.js";

export { extractThreadActivityFromItems } from "@portable-devshell/harness-contracts";

export {
    buildThreadTree,
    classifySemanticTool,
    computeCacheHitPct,
    countDescendants,
    extractShellCommand,
    extractToolArgPreview,
    extractToolFilePath,
    flattenThreadTree,
    formatCompactNumber,
    formatDriverLabel,
    formatDurationMs,
    formatElapsedDuration,
    formatRelativeTime,
    isThreadActiveRunState,
    isTurnActivelyRunning,
    resolveFriendlyModelLabel,
    treeNodeContains,
    type SemanticToolKind,
    type ThreadTreeNode,
} from "@portable-devshell/harness-client-runtime";

export const formatApprovalProfileLabel = (profile?: ApprovalProfile): string =>
    t(rawFormatApprovalProfileLabel(profile));
export const formatExecutionModeLabel = (
    mode: ExecutionMode,
    style: "compact" | "long" = "compact",
): string => t(rawFormatExecutionModeLabel(mode, style));

export function formatShortModelLabel(
    driver: DriverStatusEntry | undefined,
    modelId?: string,
    fallbackDriverKind?: DriverKind,
): string {
    const full = resolveFriendlyModelLabel(driver, modelId, fallbackDriverKind)
        .replace(/\s*\((?:none|low|medium|high|xhigh|max)\)\s*$/iu, "")
        .trim();
    const stripped = full.replace(/^(?:gemini(?:\s+\d+(?:\.\d+)?)?|claude|openai)\s+/iu, "").trim();
    if (stripped && stripped !== full) return stripped;
    const kebab = /^gemini-(?:\d+(?:\.\d+)?-)?([a-z][a-z0-9.-]*)$/iu.exec(full)?.[1];
    if (kebab) return `${kebab[0]!.toUpperCase()}${kebab.slice(1)}`;
    return full;
}

export type DiffLineKind = "hunk" | "add" | "del" | "context" | "meta";
export interface ParsedDiffLine {
    kind: DiffLineKind;
    oldLine?: number;
    newLine?: number;
    content: string;
    commentLine?: number;
}
export interface SplitDiffCell {
    index: number;
    line: ParsedDiffLine;
}
export interface SplitDiffRow {
    kind: "hunk" | "meta" | "pair";
    hunkLine?: ParsedDiffLine;
    left?: SplitDiffCell;
    right?: SplitDiffCell;
}
export type TranscriptBlock =
    | { kind: "item"; item: StepItem; turn?: TurnRecord; showTurnFooter?: boolean }
    | {
          kind: "work_group";
          id: string;
          turnId?: string;
          turn?: TurnRecord;
          items: StepItem[];
          isLive: boolean;
      };
export interface TokenUsageSummary {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
}
export type ProcessSegment =
    | { kind: "thinking"; item: ThinkingStepItem }
    | { kind: "commentary"; item: AssistantMessageStepItem }
    | {
          kind: "tool_group";
          id: string;
          category: SemanticToolKind;
          label: string;
          items: ToolCallStepItem[];
      }
    | { kind: "agent_event"; item: AgentEventStepItem }
    | { kind: "diff_summary"; item: DiffSummaryStepItem }
    | { kind: "approval"; item: ApprovalStepItem };
export interface ToolDiffLine {
    kind: "add" | "del" | "context" | "hunk";
    content: string;
}
export interface ExtractedFileEditDiff {
    path?: string;
    lines: ToolDiffLine[];
    additions: number;
    deletions: number;
}

const EFFORTS: Record<ReasoningEffort, string> = {
    none: "None",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "Extra",
    max: "Max",
};

export const formatReasoningEffortLabel = (e?: ReasoningEffort): string =>
    t(e ? EFFORTS[e] : "Default");

export function getProjectMonogram(name: string): string {
    const cleaned = name.trim();
    if (!cleaned) return "WS";
    const parts = cleaned.split(/[-_\s./]+/u).filter(Boolean);
    return (
        parts.length >= 2 ? `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}` : cleaned.slice(0, 2)
    ).toUpperCase();
}

export function getMonogramTone(name: string): number {
    let h = 0;
    for (let i = 0; i < name.length; i += 1) h = (h * 31 + name.charCodeAt(i)) % 6;
    return Math.abs(h) % 6;
}

export function getLeafPathName(path: string, fallback?: string): string {
    const trimmed = path.replace(/\/+$/u, "");
    const idx = trimmed.lastIndexOf("/");
    return idx !== -1 && idx + 1 < trimmed.length ? trimmed.slice(idx + 1) : (fallback ?? trimmed);
}

export function getRunStateDotClass(state: RunState): string {
    if (state === "waiting_approval") return "status-dot status-dot--waiting";
    if (state === "completed") return "status-dot status-dot--completed";
    if (state === "idle") return "status-dot status-dot--idle";
    if (state === "failed" || state === "aborted" || state === "interrupted")
        return "status-dot status-dot--failed";
    return "status-dot status-dot--running";
}

const RUN_STATE_LABELS: Record<RunState, string> = {
    idle: "Idle",
    queued: "Queued",
    starting: "Starting",
    running: "Running",
    waiting_approval: "Waiting for approval",
    settling: "Settling",
    completed: "Completed",
    failed: "Failed",
    aborted: "Aborted",
    interrupted: "Interrupted",
};

export const formatRunStateLabel = (state: RunState): string => t(RUN_STATE_LABELS[state] ?? state);

export function computeWorkGroupElapsedMs(
    items: readonly StepItem[],
    turn?: TurnRecord,
    nowMs?: number,
): number | undefined {
    if (turn) {
        const s = Date.parse(turn.startedAt);
        if (!Number.isNaN(s)) {
            if (turn.finishedAt) {
                const e = Date.parse(turn.finishedAt);
                if (!Number.isNaN(e)) return Math.max(0, e - s);
            }
            if (nowMs !== undefined) return Math.max(0, nowMs - s);
        }
    }
    let earliest = Infinity;
    let latest = -Infinity;
    let latestExtra = 0;
    let toolTotal = 0;
    for (const item of items) {
        const ts = Date.parse(item.createdAt);
        if (!Number.isNaN(ts)) {
            if (ts < earliest) earliest = ts;
            if (ts >= latest) {
                latest = ts;
                latestExtra = item.kind === "tool_call" ? (item.durationMs ?? 0) : 0;
            }
        }
        if (item.kind === "tool_call" && (item.durationMs ?? 0) > 0)
            toolTotal += item.durationMs ?? 0;
    }
    if (nowMs !== undefined && Number.isFinite(earliest)) return Math.max(0, nowMs - earliest);
    if (Number.isFinite(earliest) && Number.isFinite(latest) && latest > earliest) {
        return Math.max(toolTotal, latest - earliest + latestExtra);
    }
    return toolTotal > 0 ? toolTotal : undefined;
}

export const formatTimeShort = (iso?: string): string => formatTimestamp(iso, "locale");

export function formatTimestamp(
    iso: string | undefined,
    format: TimestampFormatMode = "locale",
): string {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString(
        [],
        format === "12-hour"
            ? { hour: "numeric", minute: "2-digit", hour12: true }
            : format === "24-hour"
              ? { hour: "2-digit", minute: "2-digit", hour12: false }
              : { hour: "2-digit", minute: "2-digit" },
    );
}

const isMock = (e: DriverStatusEntry) =>
    e.config.apiProtocol === "mock" ||
    (e.config.model ?? "").toLowerCase() === "native-mock" ||
    e.config.id.toLowerCase().includes("mock") ||
    e.config.name.toLowerCase() === "native mock";

function driverPrio(e: DriverStatusEntry): number {
    const h = `${e.config.id} ${e.config.name} ${e.config.command ?? ""}`.toLowerCase();
    return h.includes("agy-acp") || h.includes("antigravity")
        ? 0
        : e.config.driver === "codex" || h.includes("codex")
          ? 1
          : e.config.driver === "claude" || h.includes("claude")
            ? 2
            : 3;
}

export function pickBestDefaultDriver(
    drivers: readonly DriverStatusEntry[],
): DriverStatusEntry | undefined {
    const best = (list: readonly DriverStatusEntry[]) =>
        [...list].sort((a, b) => driverPrio(a) - driverPrio(b))[0];
    return (
        best(drivers.filter((d) => d.config.enabled && d.available && !isMock(d))) ??
        best(drivers.filter((d) => d.config.enabled && !isMock(d))) ??
        drivers.find((d) => d.config.enabled && d.available) ??
        drivers.find((d) => d.config.enabled) ??
        drivers[0]
    );
}
export const pickBestDefaultDriverId = (drivers: readonly DriverStatusEntry[]): string =>
    pickBestDefaultDriver(drivers)?.config.id ?? "";

export function formatJsonPayload(value: JsonValue | undefined): string {
    if (value === undefined) return "";
    if (typeof value === "string") return value;
    try {
        return JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
}

function recountHunkHeaders(norm: string): string {
    const lines = norm.split("\n");
    const out: string[] = [];
    for (let i = 0; i < lines.length;) {
        const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/u.exec(lines[i]!);
        if (!m) {
            out.push(lines[i++]!);
            continue;
        }
        const body: string[] = [];
        let oldC = 0,
            newC = 0;
        for (
            i += 1;
            i < lines.length && !/^(?:@@ |diff --git |--- |\+\+\+ )/u.test(lines[i]!);
            i += 1
        ) {
            const bl = lines[i]!;
            if (bl === "" && i === lines.length - 1) continue;
            if (bl.startsWith("-")) oldC += 1;
            else if (bl.startsWith("+")) newC += 1;
            else if (!bl.startsWith("\\")) {
                oldC += 1;
                newC += 1;
            }
            body.push(bl);
        }
        out.push(`@@ -${m[1]},${oldC} +${m[2]},${newC} @@${m[3] ?? ""}`, ...body);
    }
    return out.join("\n");
}

export function parseUnifiedPatch(patch: string): ParsedDiffLine[] {
    if (!patch.trim()) return [];
    const norm = patch.replace(/\r\n/gu, "\n");
    const rawHeaders = norm.split("\n").filter((l) => l.startsWith("@@"));
    let parsed: ReturnType<typeof parsePatch>;
    try {
        parsed = parsePatch(norm);
    } catch {
        try {
            parsed = parsePatch(recountHunkHeaders(norm));
        } catch {
            return [];
        }
    }
    const out: ParsedDiffLine[] = [];
    let headerIdx = 0;
    for (const file of parsed) {
        for (const hunk of file.hunks) {
            out.push({
                kind: "hunk",
                content:
                    rawHeaders[headerIdx++] ??
                    `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
            });
            let oldL = hunk.oldStart,
                newL = hunk.newStart;
            for (const raw of hunk.lines) {
                if (raw.startsWith("\\")) out.push({ kind: "meta", content: raw });
                else if (raw.startsWith("+")) {
                    const c = newL > 0 ? newL++ : out.length + 1;
                    out.push({ kind: "add", newLine: c, commentLine: c, content: raw });
                } else if (raw.startsWith("-")) {
                    const c = oldL > 0 ? oldL++ : out.length + 1;
                    out.push({ kind: "del", oldLine: c, commentLine: c, content: raw });
                } else {
                    const co = oldL > 0 ? oldL++ : undefined,
                        cn = newL > 0 ? newL++ : undefined;
                    out.push({
                        kind: "context",
                        oldLine: co,
                        newLine: cn,
                        commentLine: cn ?? co ?? out.length + 1,
                        content: raw,
                    });
                }
            }
        }
    }
    return out;
}

export function buildSplitDiffRows(lines: readonly ParsedDiffLine[]): SplitDiffRow[] {
    const rows: SplitDiffRow[] = [];
    for (let i = 0; i < lines.length;) {
        const line = lines[i]!;
        if (line.kind === "hunk" || line.kind === "meta") {
            rows.push({ kind: line.kind, hunkLine: line });
            i += 1;
        } else if (line.kind === "context") {
            const cell = { index: i++, line };
            rows.push({ kind: "pair", left: cell, right: cell });
        } else {
            const dels: SplitDiffCell[] = [];
            const adds: SplitDiffCell[] = [];
            while (i < lines.length && lines[i]!.kind === "del")
                dels.push({ index: i, line: lines[i++]! });
            while (i < lines.length && lines[i]!.kind === "add")
                adds.push({ index: i, line: lines[i++]! });
            for (let k = 0; k < Math.max(dels.length, adds.length); k += 1) {
                rows.push({ kind: "pair", left: dels[k], right: adds[k] });
            }
        }
    }
    return rows;
}

export function extractDiffFilesFromItems(items: readonly StepItem[]): DiffFileRecord[] {
    const byPath = new Map<string, DiffFileRecord>();
    for (const item of items) {
        if (item.kind !== "diff_summary") continue;
        for (const f of item.files) {
            const p = f.patch ?? "";
            const status: DiffFileRecord["status"] =
                p.includes("--- /dev/null") ||
                (f.additions > 0 && !f.deletions && p.includes("@@ -0,0"))
                    ? "added"
                    : p.includes("+++ /dev/null") ||
                        (f.deletions > 0 && !f.additions && p.includes("+0,0 @@"))
                      ? "deleted"
                      : "modified";
            byPath.set(f.path, {
                path: f.path,
                status,
                additions: f.additions,
                deletions: f.deletions,
                patch: p,
            });
        }
    }
    return [...byPath.values()];
}

export function computeTokenUsageSummary(turns: readonly TurnRecord[]): TokenUsageSummary {
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let totalTokens = 0;
    for (const t of turns) {
        if (!t.tokenUsage) continue;
        inputTokens += t.tokenUsage.inputTokens;
        outputTokens += t.tokenUsage.outputTokens;
        cachedTokens += t.tokenUsage.cachedTokens ?? 0;
        totalTokens +=
            t.tokenUsage.totalTokens ?? t.tokenUsage.inputTokens + t.tokenUsage.outputTokens;
    }
    return { inputTokens, outputTokens, cachedTokens, totalTokens };
}

const isInternalWorkItem = (i: StepItem) =>
    i.kind === "thinking" ||
    i.kind === "tool_call" ||
    i.kind === "agent_event" ||
    i.kind === "diff_summary" ||
    i.kind === "approval";

export function extractReasoningPreview(text: string): string {
    for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
        const c = raw
            .replace(/^#{1,6}\s+|^[-*+]\s+|^\d+\.\s+/u, "")
            .replace(/\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`/gu, "$1$2$3")
            .replace(/\s+/gu, " ")
            .trim();
        if (c) return c.length > 96 ? `${c.slice(0, 95)}…` : c;
    }
    return "";
}

const firstStr = (obj: Record<string, JsonValue>, keys: readonly string[]) => {
    for (const k of keys) if (typeof obj[k] === "string") return obj[k];
    return undefined;
};

export function extractFileEditDiffLines(input: JsonValue | undefined): ExtractedFileEditDiff {
    const path = extractToolFilePath(input);
    if (!input || typeof input !== "object" || Array.isArray(input))
        return { path, lines: [], additions: 0, deletions: 0 };
    const lines: ToolDiffLine[] = [];
    let additions = 0;
    let deletions = 0;
    const pushRep = (o: string, n: string) => {
        if (o)
            for (const l of o.replace(/\r\n/g, "\n").split("\n")) {
                lines.push({ kind: "del", content: l });
                deletions += 1;
            }
        if (n)
            for (const l of n.replace(/\r\n/g, "\n").split("\n")) {
                lines.push({ kind: "add", content: l });
                additions += 1;
            }
    };
    const patchVal = firstStr(input, ["patch", "diff"]);
    if (patchVal?.trim()) {
        for (const p of parseUnifiedPatch(patchVal)) {
            if (p.kind === "add") {
                lines.push({ kind: "add", content: p.content.replace(/^\+/u, "") });
                additions += 1;
            } else if (p.kind === "del") {
                lines.push({ kind: "del", content: p.content.replace(/^-/u, "") });
                deletions += 1;
            } else if (p.kind === "hunk") lines.push({ kind: "hunk", content: p.content });
            else if (p.kind === "context")
                lines.push({ kind: "context", content: p.content.replace(/^ /u, "") });
        }
        return { path, lines, additions, deletions };
    }
    const oldK = ["Target", "old_string", "oldText", "TargetContent"];
    const newK = ["Replacement", "new_string", "newText", "ReplacementContent"];
    const edits = Array.isArray(input.Edits)
        ? input.Edits
        : Array.isArray(input.edits)
          ? input.edits
          : undefined;
    if (edits?.length) {
        edits.forEach((e, idx) => {
            if (!e || typeof e !== "object" || Array.isArray(e)) return;
            if (idx > 0 && lines.length > 0)
                lines.push({ kind: "hunk", content: `@@ edit ${idx + 1} @@` });
            pushRep(firstStr(e, oldK) ?? "", firstStr(e, newK) ?? "");
        });
        return { path, lines, additions, deletions };
    }
    const os = firstStr(input, oldK);
    const ns = firstStr(input, newK);
    if (os !== undefined || ns !== undefined) {
        pushRep(os ?? "", ns ?? "");
        return { path, lines, additions, deletions };
    }
    const w = firstStr(input, ["Content", "content", "CodeContent"]);
    if (w) pushRep("", w);
    return { path, lines, additions, deletions };
}

const SUBGROUP_VERB: Record<SemanticToolKind, [string, string, string]> = {
    shell: ["Ran", "command", "commands"],
    file_read: ["Read", "file", "files"],
    search: ["Searched", "time", "times"],
    file_edit: ["Edited", "file", "files"],
    event_wait: ["Waited for", "event", "events"],
    trigger: ["Managed", "trigger", "triggers"],
    channel: ["Sent", "message", "messages"],
    other: ["Ran", "action", "actions"],
};
export const formatToolSubGroupLabel = (cat: SemanticToolKind, n: number): string => {
    const [v, one, many] = SUBGROUP_VERB[cat];
    return t(`${v} {n} ${n === 1 ? one : many}`, { n });
};

export function groupProcessSegments(items: readonly StepItem[]): ProcessSegment[] {
    const segs: ProcessSegment[] = [];
    let run: ToolCallStepItem[] = [];
    let cat: SemanticToolKind | undefined;
    const flush = () => {
        if (!run.length || !cat) return;
        segs.push({
            kind: "tool_group",
            id: `tgrp-${run[0]!.id}`,
            category: cat,
            label: formatToolSubGroupLabel(cat, run.length),
            items: run,
        });
        run = [];
        cat = undefined;
    };
    for (const item of items) {
        if (item.kind === "tool_call") {
            const c = classifySemanticTool(item.toolName);
            if (cat && cat !== c) flush();
            cat = c;
            run.push(item);
            continue;
        }
        flush();
        if (item.kind === "thinking") segs.push({ kind: "thinking", item });
        else if (item.kind === "assistant_message") segs.push({ kind: "commentary", item });
        else if (item.kind === "agent_event") segs.push({ kind: "agent_event", item });
        else if (item.kind === "diff_summary") segs.push({ kind: "diff_summary", item });
        else if (item.kind === "approval") segs.push({ kind: "approval", item });
    }
    flush();
    return segs;
}

export function summarizeWorkGroupSemantic(items: readonly StepItem[]): string {
    let cmds = 0,
        editC = 0,
        readC = 0,
        searches = 0,
        others = 0,
        agents = 0,
        diffs = 0,
        approvals = 0,
        thinks = 0;
    const edited = new Set<string>(),
        read = new Set<string>();
    for (const item of items) {
        if (item.kind === "tool_call") {
            const c = classifySemanticTool(item.toolName);
            const fp = extractToolFilePath(item.input);
            if (c === "shell") cmds += 1;
            else if (c === "file_edit") {
                editC += 1;
                if (fp) edited.add(fp);
            } else if (c === "file_read") {
                readC += 1;
                if (fp) read.add(fp);
            } else if (c === "search") searches += 1;
            else others += 1;
        } else if (item.kind === "agent_event") agents += 1;
        else if (item.kind === "diff_summary") diffs += item.files.length;
        else if (item.kind === "approval") approvals += 1;
        else if (item.kind === "thinking") thinks += 1;
    }
    const zh = getLocale() === "zh-CN";
    const cl = (key: string, n: number, enMany: string) =>
        zh
            ? t(key, { n })
            : key
                  .replace("{n}", String(n))
                  .replace(/ \w+$/u, ` ${n === 1 ? key.split(" ").pop()! : enMany}`);
    const clauses: string[] = [];
    if (cmds) clauses.push(cl("ran {n} command", cmds, "commands"));
    const editN = edited.size || editC;
    if (editN) clauses.push(cl("edited {n} file", editN, "files"));
    else if (diffs) clauses.push(cl("changed {n} file", diffs, "files"));
    const readN = read.size || readC;
    if (readN) clauses.push(cl("read {n} file", readN, "files"));
    if (searches) clauses.push(cl("searched {n} time", searches, "times"));
    const comb = others + agents + approvals;
    if (comb) {
        clauses.push(
            clauses.length
                ? cl("{n} other action", comb, "actions")
                : agents && !others && !approvals
                  ? cl("coordinated {n} subagent", agents, "subagents")
                  : approvals && !others && !agents
                    ? cl("checked {n} approval", approvals, "approvals")
                    : cl("ran {n} action", comb, "actions"),
        );
    }
    if (!clauses.length && thinks) clauses.push(cl("reasoned through {n} step", thinks, "steps"));
    if (!clauses.length) return "";
    if (zh) return clauses.join("，");
    const j =
        clauses.length === 1
            ? clauses[0]!
            : clauses.length === 2
              ? `${clauses[0]} and ${clauses[1]}`
              : `${clauses.slice(0, -1).join(", ")}, and ${clauses[clauses.length - 1]}`;
    return `${j[0]!.toUpperCase()}${j.slice(1)}`;
}

export function summarizeWorkGroup(
    items: readonly StepItem[],
    isLive: boolean,
    elapsed?: string,
): string {
    const think = items.length > 0 && items.every((i) => i.kind === "thinking");
    if (think)
        return isLive
            ? elapsed
                ? t("Thinking · {elapsed}", { elapsed })
                : t("Thinking")
            : elapsed
              ? t("Thought for {elapsed}", { elapsed })
              : t("Thought");
    return isLive
        ? elapsed
            ? t("Working · {elapsed}", { elapsed })
            : t("Working")
        : elapsed
          ? t("Worked for {elapsed}", { elapsed })
          : t("Worked");
}

export function groupTranscriptBlocks(
    items: readonly StepItem[],
    turns: readonly TurnRecord[],
    isRunning: boolean,
): TranscriptBlock[] {
    const turnById = new Map(turns.map((t) => [t.id, t]));
    const hasWork = new Set<string>();
    const lastWork = new Map<string, number>();
    const lastAsst = new Map<string, number>();
    const lastAsstId = new Map<string, string>();
    items.forEach((item, idx) => {
        if (isInternalWorkItem(item) && "turnId" in item && item.turnId) {
            hasWork.add(item.turnId);
            lastWork.set(item.turnId, idx);
        } else if (item.kind === "assistant_message") {
            lastAsst.set(item.turnId, idx);
            lastAsstId.set(item.turnId, item.id);
        }
    });
    const blocks: TranscriptBlock[] = [];
    let cur: StepItem[] = [];
    let curTid: string | undefined;
    const flush = (tail: boolean) => {
        if (!cur.length) return;
        const first = cur[0]!;
        const streaming = cur.some(
            (e) =>
                ((e.kind === "thinking" || e.kind === "assistant_message") && e.streaming) ||
                (e.kind === "tool_call" && e.status === "running"),
        );
        const turnId = curTid ?? ("turnId" in first ? first.turnId : undefined);
        blocks.push({
            kind: "work_group",
            id: `work-${first.id}`,
            turnId,
            turn: turnId ? turnById.get(turnId) : undefined,
            items: cur,
            isLive: streaming || (tail && isRunning),
        });
        cur = [];
        curTid = undefined;
    };
    items.forEach((item, idx) => {
        const interAsst =
            item.kind === "assistant_message" &&
            hasWork.has(item.turnId) &&
            (idx < (lastWork.get(item.turnId) ?? -1) || idx < (lastAsst.get(item.turnId) ?? -1));
        if (isInternalWorkItem(item) || interAsst) {
            const tid = "turnId" in item ? item.turnId : undefined;
            if (cur.length && curTid && tid && curTid !== tid) flush(false);
            if (!cur.length) curTid = tid;
            cur.push(item);
        } else {
            flush(false);
            const turn =
                item.kind === "assistant_message" ||
                item.kind === "ui_render" ||
                item.kind === "user_message"
                    ? turnById.get(item.turnId)
                    : undefined;
            blocks.push({
                kind: "item",
                item,
                turn,
                showTurnFooter:
                    item.kind === "assistant_message" &&
                    turn !== undefined &&
                    lastAsstId.get(item.turnId) === item.id,
            });
        }
    });
    flush(true);
    return blocks;
}

export function getStepItemSearchableText(item: StepItem): string {
    if (item.kind === "tool_call")
        return `${item.toolName} ${formatJsonPayload(item.input)} ${item.output ?? ""} ${item.error ?? ""}`;
    if (item.kind === "agent_event") return `${item.targetPath} ${item.summary}`;
    if (item.kind === "diff_summary") return item.files.map((f) => f.path).join(" ");
    if (item.kind === "approval") return `${item.toolName} ${item.summary}`;
    if (item.kind === "ui_render") return item.plainText ?? extractUiPlainText(item.spec);
    return item.text;
}

export function getBackgroundStatusDotClass(status: ThreadBackgroundStatus): string {
    if (status === "running") return "status-dot status-dot--running";
    if (status === "waiting" || status === "queued") return "status-dot status-dot--waiting";
    if (status === "failed") return "status-dot status-dot--failed";
    return "status-dot status-dot--completed";
}

export function getBackgroundStatusTagVariant(
    status: ThreadBackgroundStatus,
): "blue" | "amber" | "rose" | "emerald" {
    if (status === "running") return "blue";
    if (status === "waiting" || status === "queued") return "amber";
    if (status === "failed") return "rose";
    return "emerald";
}

const BG_STATUS_LABELS: Record<ThreadBackgroundStatus, string> = {
    running: "Running",
    waiting: "Waiting",
    queued: "Queued",
    done: "Done",
    failed: "Failed",
};

export const formatBackgroundStatusLabel = (status: ThreadBackgroundStatus): string =>
    t(BG_STATUS_LABELS[status] ?? status);
