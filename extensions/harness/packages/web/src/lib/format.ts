import type {
    ApprovalProfile,
    DiffFileRecord,
    DriverKind,
    JsonValue,
    ReasoningEffort,
    RunState,
    StepItem,
    ThreadRecord,
    TurnRecord,
} from "@portable-devshell/harness-contracts";

export interface ThreadTreeNode {
    thread: ThreadRecord;
    depth: number;
    children: ThreadTreeNode[];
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
    | { kind: "work_group"; id: string; turnId?: string; items: StepItem[]; isLive: boolean };

export interface TokenUsageSummary {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
}

export function formatDriverLabel(driver: DriverKind): string {
    switch (driver) {
        case "native":
            return "Native";
        case "claude":
            return "Claude";
        case "codex":
            return "Codex";
        case "acp":
            return "ACP";
    }
}

export function formatApprovalProfileLabel(profile?: ApprovalProfile): string {
    switch (profile) {
        case "plan":
            return "Plan";
        case "workspace-auto":
            return "Workspace Auto";
        case "full-auto":
            return "Full Auto";
        case "supervised":
        default:
            return "Supervised";
    }
}

export function formatReasoningEffortLabel(effort?: ReasoningEffort): string {
    switch (effort) {
        case "none":
            return "None";
        case "low":
            return "Low";
        case "medium":
            return "Medium";
        case "high":
            return "High";
        case "xhigh":
            return "Extra";
        default:
            return "Default";
    }
}

export function getDriverBadgeVariant(driver: DriverKind): "blue" | "violet" | "emerald" | "amber" {
    switch (driver) {
        case "native":
            return "blue";
        case "claude":
            return "amber";
        case "codex":
            return "emerald";
        case "acp":
            return "violet";
    }
}

export function getProjectMonogram(name: string): string {
    const cleaned = name.trim();
    if (cleaned.length === 0) {
        return "WS";
    }
    const parts = cleaned.split(/[-_\s./]+/u).filter((part) => part.length > 0);
    if (parts.length >= 2) {
        return `${parts[0][0] ?? ""}${parts[1][0] ?? ""}`.toUpperCase();
    }
    return cleaned.slice(0, 2).toUpperCase();
}

export function getMonogramTone(name: string): number {
    let hash = 0;
    for (let i = 0; i < name.length; i += 1) {
        hash = (hash * 31 + name.charCodeAt(i)) % 6;
    }
    return Math.abs(hash) % 6;
}

export function getLeafPathName(path: string, fallback?: string): string {
    const trimmed = path.replace(/\/+$/u, "");
    const idx = trimmed.lastIndexOf("/");
    if (idx !== -1 && idx + 1 < trimmed.length) {
        return trimmed.slice(idx + 1);
    }
    return fallback ?? trimmed;
}

export function isThreadActiveRunState(state: RunState): boolean {
    return (
        state === "queued" ||
        state === "starting" ||
        state === "running" ||
        state === "waiting_approval" ||
        state === "settling"
    );
}

export function getRunStateDotClass(state: RunState): string {
    switch (state) {
        case "queued":
        case "starting":
        case "running":
        case "settling":
            return "status-dot status-dot--running";
        case "waiting_approval":
            return "status-dot status-dot--waiting";
        case "completed":
            return "status-dot status-dot--completed";
        case "failed":
        case "aborted":
        case "interrupted":
            return "status-dot status-dot--failed";
        case "idle":
            return "status-dot status-dot--idle";
    }
}

export function formatDurationMs(durationMs?: number): string {
    if (durationMs === undefined) {
        return "";
    }
    if (durationMs < 1000) {
        return `${Math.round(durationMs)}ms`;
    }
    return `${(durationMs / 1000).toFixed(1)}s`;
}

export function formatTimeShort(iso?: string): string {
    if (iso === undefined || iso.length === 0) {
        return "";
    }
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) {
        return "";
    }
    return parsed.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function formatRelativeTime(iso?: string, nowMs: number = Date.now()): string {
    if (iso === undefined || iso.length === 0) {
        return "";
    }
    const parsed = Date.parse(iso);
    if (Number.isNaN(parsed)) {
        return "";
    }
    const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
    if (diffSec < 60) {
        return "now";
    }
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) {
        return `${diffMin}m`;
    }
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) {
        return `${diffHr}h`;
    }
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 14) {
        return `${diffDay}d`;
    }
    return `${Math.floor(diffDay / 7)}w`;
}

export function formatCompactNumber(value: number): string {
    if (value >= 1_000_000) {
        return `${(value / 1_000_000).toFixed(1)}M`;
    }
    if (value >= 1_000) {
        const k = value / 1_000;
        return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(k >= 10 ? 0 : 1)}k`;
    }
    return String(value);
}

export function formatJsonPayload(value: JsonValue | undefined): string {
    if (value === undefined) {
        return "";
    }
    if (typeof value === "string") {
        return value;
    }
    try {
        return JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
}

export type ToolCategory = "terminal" | "file" | "search" | "other";

export function getToolCategory(toolName: string): ToolCategory {
    const lower = toolName.toLowerCase();
    if (
        lower.includes("bash") ||
        lower.includes("shell") ||
        lower.includes("exec") ||
        lower.includes("command") ||
        lower.includes("terminal") ||
        lower.includes("run")
    ) {
        return "terminal";
    }
    if (
        lower.includes("grep") ||
        lower.includes("glob") ||
        lower.includes("search") ||
        lower.includes("find")
    ) {
        return "search";
    }
    if (
        lower.includes("file") ||
        lower.includes("read") ||
        lower.includes("edit") ||
        lower.includes("write") ||
        lower.includes("patch")
    ) {
        return "file";
    }
    return "other";
}

export function extractToolArgPreview(toolName: string, input: JsonValue | undefined): string {
    if (input === undefined || input === null) {
        return "";
    }
    if (typeof input === "string") {
        return input.replace(/\s+/gu, " ").trim().slice(0, 72);
    }
    if (typeof input !== "object" || Array.isArray(input)) {
        return "";
    }
    const keys = [
        "command",
        "cmd",
        "path",
        "filePath",
        "file_path",
        "pattern",
        "query",
        "glob",
        "url",
        "agent",
        "name",
        "key",
    ] as const;
    for (const key of keys) {
        const val = input[key];
        if (typeof val === "string" && val.trim().length > 0) {
            const cleaned = val.replace(/\s+/gu, " ").trim();
            return cleaned.length > 72 ? `${cleaned.slice(0, 71)}…` : cleaned;
        }
    }
    if (toolName.toLowerCase().includes("edit") && Array.isArray(input.files)) {
        const first = input.files[0];
        if (typeof first === "string") {
            return first;
        }
    }
    return "";
}

/**
 * Builds a stable thread tree sorted by pinned state, then creation time (NOT updatedAt)
 * so background streaming threads never reorder and cause layout shift.
 */
export function buildThreadTree(
    threads: readonly ThreadRecord[],
    pinnedIds?: ReadonlySet<string>,
): ThreadTreeNode[] {
    const byId = new Map<string, ThreadRecord>();
    const byPath = new Map<string, ThreadRecord>();
    for (const thread of threads) {
        byId.set(thread.id, thread);
        byPath.set(thread.path, thread);
    }

    const childrenByParent = new Map<string, ThreadRecord[]>();
    const roots: ThreadRecord[] = [];

    for (const thread of threads) {
        let parentId: string | undefined;
        if (thread.parentThreadId !== undefined && byId.has(thread.parentThreadId)) {
            parentId = thread.parentThreadId;
        } else if (thread.parentPath !== undefined) {
            const parentByPath = byPath.get(thread.parentPath);
            if (parentByPath !== undefined && parentByPath.id !== thread.id) {
                parentId = parentByPath.id;
            }
        }

        if (parentId !== undefined) {
            const list = childrenByParent.get(parentId) ?? [];
            list.push(thread);
            childrenByParent.set(parentId, list);
        } else {
            roots.push(thread);
        }
    }

    const sortThreads = (list: ThreadRecord[]): ThreadRecord[] =>
        [...list].sort((a, b) => {
            const aPinned = a.pinned === true || pinnedIds?.has(a.id) === true ? 1 : 0;
            const bPinned = b.pinned === true || pinnedIds?.has(b.id) === true ? 1 : 0;
            if (aPinned !== bPinned) {
                return bPinned - aPinned;
            }
            if (a.sid === b.sid && a.path !== b.path) {
                return a.path.localeCompare(b.path);
            }
            const createdDiff = b.createdAt.localeCompare(a.createdAt);
            if (createdDiff !== 0) {
                return createdDiff;
            }
            return a.id.localeCompare(b.id);
        });

    const visited = new Set<string>();
    const buildNode = (thread: ThreadRecord, depth: number): ThreadTreeNode => {
        visited.add(thread.id);
        const childRecords = sortThreads(childrenByParent.get(thread.id) ?? []).filter(
            (child) => !visited.has(child.id),
        );
        return {
            thread,
            depth,
            children: childRecords.map((child) => buildNode(child, depth + 1)),
        };
    };

    return sortThreads(roots).map((root) => buildNode(root, 0));
}

export function countDescendants(node: ThreadTreeNode): number {
    let total = 0;
    for (const child of node.children) {
        total += 1 + countDescendants(child);
    }
    return total;
}

export function treeNodeContains(
    node: ThreadTreeNode,
    predicate: (thread: ThreadRecord) => boolean,
): boolean {
    for (const child of node.children) {
        if (predicate(child.thread) || treeNodeContains(child, predicate)) {
            return true;
        }
    }
    return false;
}

export function flattenThreadTree(nodes: readonly ThreadTreeNode[]): ThreadTreeNode[] {
    const out: ThreadTreeNode[] = [];
    const visit = (list: readonly ThreadTreeNode[]): void => {
        for (const node of list) {
            out.push(node);
            if (node.children.length > 0) {
                visit(node.children);
            }
        }
    };
    visit(nodes);
    return out;
}

export function parseUnifiedPatch(patch: string): ParsedDiffLine[] {
    if (patch.trim().length === 0) {
        return [];
    }
    const rawLines = patch.replace(/\r\n/g, "\n").split("\n");
    const parsed: ParsedDiffLine[] = [];
    let oldLine = 0;
    let newLine = 0;

    for (const raw of rawLines) {
        if (
            raw.startsWith("diff --git") ||
            raw.startsWith("index ") ||
            raw.startsWith("new file mode") ||
            raw.startsWith("deleted file mode") ||
            raw.startsWith("old mode") ||
            raw.startsWith("new mode") ||
            raw.startsWith("similarity index") ||
            raw.startsWith("rename from") ||
            raw.startsWith("rename to")
        ) {
            continue;
        }
        if (raw.startsWith("--- ") || raw.startsWith("+++ ")) {
            continue;
        }
        if (raw.startsWith("\\ No newline at end of file")) {
            parsed.push({
                kind: "meta",
                content: raw,
            });
            continue;
        }
        if (raw.startsWith("@@")) {
            const match = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(raw);
            if (match !== null) {
                oldLine = Number.parseInt(match[1], 10);
                newLine = Number.parseInt(match[2], 10);
            }
            parsed.push({
                kind: "hunk",
                content: raw,
            });
            continue;
        }
        if (raw.startsWith("+")) {
            const currentNew = newLine > 0 ? newLine : parsed.length + 1;
            parsed.push({
                kind: "add",
                newLine: currentNew,
                commentLine: currentNew,
                content: raw,
            });
            if (newLine > 0) {
                newLine += 1;
            }
            continue;
        }
        if (raw.startsWith("-")) {
            const currentOld = oldLine > 0 ? oldLine : parsed.length + 1;
            parsed.push({
                kind: "del",
                oldLine: currentOld,
                commentLine: currentOld,
                content: raw,
            });
            if (oldLine > 0) {
                oldLine += 1;
            }
            continue;
        }
        if (raw.length === 0 && parsed.length > 0) {
            continue;
        }
        const currentOld = oldLine > 0 ? oldLine : undefined;
        const currentNew = newLine > 0 ? newLine : undefined;
        parsed.push({
            kind: "context",
            oldLine: currentOld,
            newLine: currentNew,
            commentLine: currentNew ?? currentOld ?? parsed.length + 1,
            content: raw,
        });
        if (oldLine > 0) {
            oldLine += 1;
        }
        if (newLine > 0) {
            newLine += 1;
        }
    }

    return parsed;
}

export function buildSplitDiffRows(lines: readonly ParsedDiffLine[]): SplitDiffRow[] {
    const rows: SplitDiffRow[] = [];
    let i = 0;

    while (i < lines.length) {
        const line = lines[i];
        if (line.kind === "hunk" || line.kind === "meta") {
            rows.push({ kind: line.kind, hunkLine: line });
            i += 1;
            continue;
        }
        if (line.kind === "context") {
            const cell: SplitDiffCell = { index: i, line };
            rows.push({ kind: "pair", left: cell, right: cell });
            i += 1;
            continue;
        }
        const dels: SplitDiffCell[] = [];
        const adds: SplitDiffCell[] = [];
        while (i < lines.length && lines[i].kind === "del") {
            dels.push({ index: i, line: lines[i] });
            i += 1;
        }
        while (i < lines.length && lines[i].kind === "add") {
            adds.push({ index: i, line: lines[i] });
            i += 1;
        }
        const count = Math.max(dels.length, adds.length);
        for (let k = 0; k < count; k += 1) {
            rows.push({ kind: "pair", left: dels[k], right: adds[k] });
        }
    }

    return rows;
}

export function extractDiffFilesFromItems(items: readonly StepItem[]): DiffFileRecord[] {
    const byPath = new Map<string, DiffFileRecord>();
    for (const item of items) {
        if (item.kind !== "diff_summary") {
            continue;
        }
        for (const file of item.files) {
            const patch = file.patch ?? "";
            let status: DiffFileRecord["status"] = "modified";
            if (
                patch.includes("--- /dev/null") ||
                (file.additions > 0 && file.deletions === 0 && patch.includes("@@ -0,0"))
            ) {
                status = "added";
            } else if (
                patch.includes("+++ /dev/null") ||
                (file.deletions > 0 && file.additions === 0 && patch.includes("+0,0 @@"))
            ) {
                status = "deleted";
            }
            byPath.set(file.path, {
                path: file.path,
                status,
                additions: file.additions,
                deletions: file.deletions,
                patch,
            });
        }
    }
    return Array.from(byPath.values());
}

export function computeTokenUsageSummary(turns: readonly TurnRecord[]): TokenUsageSummary {
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    for (const turn of turns) {
        if (turn.tokenUsage !== undefined) {
            inputTokens += turn.tokenUsage.inputTokens;
            outputTokens += turn.tokenUsage.outputTokens;
            cachedTokens += turn.tokenUsage.cachedTokens ?? 0;
        }
    }
    return {
        inputTokens,
        outputTokens,
        cachedTokens,
        totalTokens: inputTokens + outputTokens,
    };
}

function isInternalWorkItem(item: StepItem): boolean {
    return (
        item.kind === "thinking" ||
        item.kind === "tool_call" ||
        item.kind === "agent_event" ||
        item.kind === "diff_summary" ||
        item.kind === "approval"
    );
}

export function summarizeWorkGroup(items: readonly StepItem[], isLive: boolean): string {
    let thinkingCount = 0;
    let toolCount = 0;
    let agentCount = 0;
    let diffFileCount = 0;
    let approvalCount = 0;

    for (const item of items) {
        switch (item.kind) {
            case "thinking":
                thinkingCount += 1;
                break;
            case "tool_call":
                toolCount += 1;
                break;
            case "agent_event":
                agentCount += 1;
                break;
            case "diff_summary":
                diffFileCount += item.files.length;
                break;
            case "approval":
                approvalCount += 1;
                break;
            default:
                break;
        }
    }

    const parts: string[] = [];
    if (toolCount > 0) {
        parts.push(`${toolCount} ${toolCount === 1 ? "tool" : "tools"}`);
    }
    if (diffFileCount > 0) {
        parts.push(`${diffFileCount} ${diffFileCount === 1 ? "file changed" : "files changed"}`);
    }
    if (agentCount > 0) {
        parts.push(`${agentCount} ${agentCount === 1 ? "subagent" : "subagents"}`);
    }
    if (approvalCount > 0) {
        parts.push(`${approvalCount} ${approvalCount === 1 ? "approval" : "approvals"}`);
    }

    if (parts.length === 0 && thinkingCount > 0) {
        return isLive
            ? "Reasoning..."
            : `Reasoning · ${thinkingCount} ${thinkingCount === 1 ? "step" : "steps"}`;
    }

    const prefix = isLive ? "Working" : "Worked";
    if (parts.length === 0) {
        return `${prefix} · ${items.length} ${items.length === 1 ? "step" : "steps"}`;
    }
    return `${prefix} · ${parts.join(", ")}`;
}

export function groupTranscriptBlocks(
    items: readonly StepItem[],
    turns: readonly TurnRecord[],
    isThreadRunning: boolean,
): TranscriptBlock[] {
    const turnById = new Map<string, TurnRecord>();
    for (const turn of turns) {
        turnById.set(turn.id, turn);
    }

    const lastAssistantIdByTurn = new Map<string, string>();
    for (const item of items) {
        if (item.kind === "assistant_message") {
            lastAssistantIdByTurn.set(item.turnId, item.id);
        }
    }

    const blocks: TranscriptBlock[] = [];
    let currentWork: StepItem[] = [];

    const flushWork = (atTail: boolean): void => {
        if (currentWork.length === 0) {
            return;
        }
        const first = currentWork[0];
        const hasStreaming = currentWork.some(
            (entry) =>
                (entry.kind === "thinking" && entry.streaming === true) ||
                (entry.kind === "tool_call" && entry.status === "running"),
        );
        const turnId = "turnId" in first ? first.turnId : undefined;
        blocks.push({
            kind: "work_group",
            id: `work-${first.id}`,
            turnId,
            items: currentWork,
            isLive: hasStreaming || (atTail && isThreadRunning),
        });
        currentWork = [];
    };

    for (const item of items) {
        if (isInternalWorkItem(item)) {
            currentWork.push(item);
        } else {
            flushWork(false);
            if (item.kind === "assistant_message") {
                const turn = turnById.get(item.turnId);
                const showTurnFooter =
                    turn !== undefined && lastAssistantIdByTurn.get(item.turnId) === item.id;
                blocks.push({ kind: "item", item, turn, showTurnFooter });
            } else {
                blocks.push({ kind: "item", item });
            }
        }
    }

    flushWork(true);
    return blocks;
}

export function getStepItemSearchableText(item: StepItem): string {
    switch (item.kind) {
        case "user_message":
        case "assistant_message":
        case "thinking":
        case "system_notice":
            return item.text;
        case "tool_call":
            return [
                item.toolName,
                formatJsonPayload(item.input),
                item.output ?? "",
                item.error ?? "",
            ].join(" ");
        case "agent_event":
            return `${item.targetPath} ${item.summary}`;
        case "diff_summary":
            return item.files.map((file) => file.path).join(" ");
        case "approval":
            return `${item.toolName} ${item.summary}`;
    }
}
