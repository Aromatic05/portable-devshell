import type {
    AgentEventStepItem,
    ApprovalProfile,
    ApprovalStepItem,
    AssistantMessageStepItem,
    DiffFileRecord,
    DiffSummaryStepItem,
    DriverKind,
    DriverStatusEntry,
    JsonValue,
    ReasoningEffort,
    RunState,
    StepItem,
    ThinkingStepItem,
    ThreadRecord,
    TimestampFormatMode,
    ToolCallStepItem,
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
        case "max":
            return "Max";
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

export function formatElapsedDuration(elapsedMs: number, options?: { live?: boolean }): string {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
        return "";
    }
    const totalSeconds = Math.floor(elapsedMs / 1000);
    if (totalSeconds >= 3600) {
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;
        if (minutes > 0) {
            return `${hours}h ${minutes}m`;
        }
        return seconds > 0 ? `${hours}h ${seconds}s` : `${hours}h`;
    }
    if (totalSeconds >= 60) {
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
    }
    if (totalSeconds >= 1) {
        return `${totalSeconds}s`;
    }
    if (options?.live === true) {
        return "0s";
    }
    return elapsedMs > 0 ? "<1s" : "0s";
}

export function isTurnActivelyRunning(turn?: TurnRecord): boolean {
    if (turn === undefined || turn.finishedAt !== undefined) {
        return false;
    }
    return (
        turn.state === "running" ||
        turn.state === "waiting_approval" ||
        turn.state === "starting" ||
        turn.state === "queued" ||
        turn.state === "settling"
    );
}

export function computeWorkGroupElapsedMs(
    items: readonly StepItem[],
    turn?: TurnRecord,
    nowMs?: number,
): number | undefined {
    if (turn !== undefined) {
        const turnStartMs = Date.parse(turn.startedAt);
        if (!Number.isNaN(turnStartMs)) {
            if (turn.finishedAt !== undefined) {
                const turnEndMs = Date.parse(turn.finishedAt);
                if (!Number.isNaN(turnEndMs)) {
                    return Math.max(0, turnEndMs - turnStartMs);
                }
            }
            if (nowMs !== undefined) {
                return Math.max(0, nowMs - turnStartMs);
            }
        }
    }

    let earliestMs = Number.POSITIVE_INFINITY;
    let latestMs = Number.NEGATIVE_INFINITY;
    let latestExtraDurationMs = 0;
    let totalToolDurationMs = 0;

    for (const item of items) {
        const parsed = Date.parse(item.createdAt);
        if (!Number.isNaN(parsed)) {
            if (parsed < earliestMs) {
                earliestMs = parsed;
            }
            if (parsed >= latestMs) {
                latestMs = parsed;
                latestExtraDurationMs =
                    item.kind === "tool_call" && item.durationMs !== undefined
                        ? item.durationMs
                        : 0;
            }
        }
        if (item.kind === "tool_call" && item.durationMs !== undefined && item.durationMs > 0) {
            totalToolDurationMs += item.durationMs;
        }
    }

    if (nowMs !== undefined && Number.isFinite(earliestMs)) {
        return Math.max(0, nowMs - earliestMs);
    }
    if (Number.isFinite(earliestMs) && Number.isFinite(latestMs) && latestMs > earliestMs) {
        return Math.max(totalToolDurationMs, latestMs - earliestMs + latestExtraDurationMs);
    }
    if (totalToolDurationMs > 0) {
        return totalToolDurationMs;
    }
    return undefined;
}

export function formatTimeShort(iso?: string): string {
    return formatTimestamp(iso, "locale");
}

export function formatTimestamp(
    iso: string | undefined,
    format: TimestampFormatMode = "locale",
): string {
    if (iso === undefined || iso.length === 0) {
        return "";
    }
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) {
        return "";
    }
    if (format === "12-hour") {
        return parsed.toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit",
            hour12: true,
        });
    }
    if (format === "24-hour") {
        return parsed.toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        });
    }
    return parsed.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function computeCacheHitPct(
    inputTokens?: number,
    cachedTokens?: number,
): number | undefined {
    if (cachedTokens === undefined || cachedTokens <= 0) {
        return undefined;
    }
    const totalPrompt = (inputTokens ?? 0) + cachedTokens;
    if (totalPrompt <= 0) {
        return undefined;
    }
    return Math.min(100, Math.round((cachedTokens / totalPrompt) * 100));
}

function isMockDriverEntry(entry: DriverStatusEntry): boolean {
    const id = entry.config.id.toLowerCase();
    const model = (entry.config.model ?? "").toLowerCase();
    const name = entry.config.name.toLowerCase();
    return (
        entry.config.apiProtocol === "mock" ||
        model === "native-mock" ||
        id === "native-mock" ||
        id.includes("mock") ||
        name === "native mock"
    );
}

function driverDefaultPriority(entry: DriverStatusEntry): number {
    const id = entry.config.id.toLowerCase();
    const name = entry.config.name.toLowerCase();
    const cmd = (entry.config.command ?? "").toLowerCase();
    const hint = `${id} ${name} ${cmd}`;
    if (id === "agy-acp" || hint.includes("agy-acp") || hint.includes("antigravity")) {
        return 0;
    }
    if (id === "codex-cli" || entry.config.driver === "codex" || hint.includes("codex")) {
        return 1;
    }
    if (id === "claude-code" || entry.config.driver === "claude" || hint.includes("claude")) {
        return 2;
    }
    return 3;
}

export function pickBestDefaultDriver(
    drivers: readonly DriverStatusEntry[],
): DriverStatusEntry | undefined {
    if (drivers.length === 0) {
        return undefined;
    }
    const sortByPriority = (list: readonly DriverStatusEntry[]): DriverStatusEntry[] =>
        [...list].sort((a, b) => driverDefaultPriority(a) - driverDefaultPriority(b));

    const readyNonMock = sortByPriority(
        drivers.filter((d) => d.config.enabled && d.available && !isMockDriverEntry(d)),
    );
    if (readyNonMock.length > 0) {
        return readyNonMock[0];
    }

    const enabledNonMock = sortByPriority(
        drivers.filter((d) => d.config.enabled && !isMockDriverEntry(d)),
    );
    if (enabledNonMock.length > 0) {
        return enabledNonMock[0];
    }

    const readyAny = drivers.find((d) => d.config.enabled && d.available);
    if (readyAny !== undefined) {
        return readyAny;
    }

    const enabledAny = drivers.find((d) => d.config.enabled);
    if (enabledAny !== undefined) {
        return enabledAny;
    }

    return drivers[0];
}

export function pickBestDefaultDriverId(drivers: readonly DriverStatusEntry[]): string {
    return pickBestDefaultDriver(drivers)?.config.id ?? "";
}

export function resolveFriendlyModelLabel(
    activeDriver: DriverStatusEntry | undefined,
    selectedModel?: string,
    fallbackDriverKind?: DriverKind,
): string {
    const models = activeDriver?.models;
    const trimmedSelected = selectedModel?.trim() ?? "";
    if (trimmedSelected.length > 0) {
        const matched = models?.find((m) => m.id === trimmedSelected);
        return matched?.label !== undefined && matched.label.trim().length > 0
            ? matched.label
            : trimmedSelected;
    }

    const configuredModel = activeDriver?.config.model?.trim() ?? "";
    if (configuredModel.length > 0) {
        const matched = models?.find((m) => m.id === configuredModel);
        return matched?.label !== undefined && matched.label.trim().length > 0
            ? matched.label
            : configuredModel;
    }

    if (models !== undefined && models.length > 0) {
        const defaultModel = models.find((m) => m.isDefault === true) ?? models[0];
        if (defaultModel !== undefined) {
            return defaultModel.label !== undefined && defaultModel.label.trim().length > 0
                ? defaultModel.label
                : defaultModel.id;
        }
    }

    if (activeDriver !== undefined) {
        if (activeDriver.config.name.trim().length > 0) {
            return activeDriver.config.name;
        }
        return formatDriverLabel(activeDriver.config.driver);
    }

    if (fallbackDriverKind !== undefined) {
        return formatDriverLabel(fallbackDriverKind);
    }

    return "Default";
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

export function summarizeWorkGroupCounts(items: readonly StepItem[]): string {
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
        return `${thinkingCount} ${thinkingCount === 1 ? "reasoning step" : "reasoning steps"}`;
    }
    if (parts.length === 0) {
        return `${items.length} ${items.length === 1 ? "step" : "steps"}`;
    }
    return parts.join(", ");
}

export type SemanticToolKind =
    "command" | "read" | "search" | "edit" | "event_wait" | "trigger" | "channel" | "other";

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

export function extractToolFilePath(input: JsonValue | undefined): string | undefined {
    if (
        input === undefined ||
        input === null ||
        typeof input !== "object" ||
        Array.isArray(input)
    ) {
        return undefined;
    }
    for (const key of [
        "path",
        "filePath",
        "file_path",
        "Path",
        "TargetFile",
        "targetPath",
    ] as const) {
        const val = input[key];
        if (typeof val === "string" && val.trim().length > 0) {
            return val.trim();
        }
    }
    return undefined;
}

export function extractShellCommand(input: JsonValue | undefined): string {
    if (input === undefined || input === null) {
        return "";
    }
    if (typeof input === "string") {
        return input;
    }
    if (typeof input !== "object" || Array.isArray(input)) {
        return "";
    }
    for (const key of ["command", "cmd", "CommandLine", "script", "code"] as const) {
        const val = input[key];
        if (typeof val === "string" && val.trim().length > 0) {
            return val;
        }
    }
    return "";
}

export function extractReasoningPreview(text: string): string {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    for (const rawLine of lines) {
        const cleaned = rawLine
            .replace(/^#{1,6}\s+/u, "")
            .replace(/^[-*+]\s+/u, "")
            .replace(/^\d+\.\s+/u, "")
            .replace(/\*\*([^*]+)\*\*/gu, "$1")
            .replace(/__([^_]+)__/gu, "$1")
            .replace(/`([^`]+)`/gu, "$1")
            .replace(/\s+/gu, " ")
            .trim();
        if (cleaned.length > 0) {
            return cleaned.length > 96 ? `${cleaned.slice(0, 95)}…` : cleaned;
        }
    }
    return "";
}

export function extractFileEditDiffLines(input: JsonValue | undefined): ExtractedFileEditDiff {
    const path = extractToolFilePath(input);
    if (
        input === undefined ||
        input === null ||
        typeof input !== "object" ||
        Array.isArray(input)
    ) {
        return { path, lines: [], additions: 0, deletions: 0 };
    }

    const lines: ToolDiffLine[] = [];
    let additions = 0;
    let deletions = 0;

    const pushReplacement = (oldStr: string, newStr: string): void => {
        if (oldStr.length > 0) {
            for (const l of oldStr.replace(/\r\n/g, "\n").split("\n")) {
                lines.push({ kind: "del", content: l });
                deletions += 1;
            }
        }
        if (newStr.length > 0) {
            for (const l of newStr.replace(/\r\n/g, "\n").split("\n")) {
                lines.push({ kind: "add", content: l });
                additions += 1;
            }
        }
    };

    const patchVal =
        typeof input.patch === "string"
            ? input.patch
            : typeof input.diff === "string"
              ? input.diff
              : undefined;
    if (patchVal !== undefined && patchVal.trim().length > 0) {
        const parsed = parseUnifiedPatch(patchVal);
        for (const p of parsed) {
            if (p.kind === "add") {
                lines.push({
                    kind: "add",
                    content: p.content.startsWith("+") ? p.content.slice(1) : p.content,
                });
                additions += 1;
            } else if (p.kind === "del") {
                lines.push({
                    kind: "del",
                    content: p.content.startsWith("-") ? p.content.slice(1) : p.content,
                });
                deletions += 1;
            } else if (p.kind === "hunk") {
                lines.push({ kind: "hunk", content: p.content });
            } else if (p.kind === "context") {
                lines.push({
                    kind: "context",
                    content: p.content.startsWith(" ") ? p.content.slice(1) : p.content,
                });
            }
        }
        return { path, lines, additions, deletions };
    }

    const editsList = Array.isArray(input.Edits)
        ? input.Edits
        : Array.isArray(input.edits)
          ? input.edits
          : undefined;
    if (editsList !== undefined && editsList.length > 0) {
        for (let idx = 0; idx < editsList.length; idx += 1) {
            const entry = editsList[idx];
            if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
                continue;
            }
            if (idx > 0 && lines.length > 0) {
                lines.push({ kind: "hunk", content: `@@ edit ${idx + 1} @@` });
            }
            const oldText =
                typeof entry.Target === "string"
                    ? entry.Target
                    : typeof entry.old_string === "string"
                      ? entry.old_string
                      : typeof entry.oldText === "string"
                        ? entry.oldText
                        : typeof entry.TargetContent === "string"
                          ? entry.TargetContent
                          : "";
            const newText =
                typeof entry.Replacement === "string"
                    ? entry.Replacement
                    : typeof entry.new_string === "string"
                      ? entry.new_string
                      : typeof entry.newText === "string"
                        ? entry.newText
                        : typeof entry.ReplacementContent === "string"
                          ? entry.ReplacementContent
                          : "";
            pushReplacement(oldText, newText);
        }
        return { path, lines, additions, deletions };
    }

    const oldSingle =
        typeof input.Target === "string"
            ? input.Target
            : typeof input.old_string === "string"
              ? input.old_string
              : typeof input.oldText === "string"
                ? input.oldText
                : typeof input.TargetContent === "string"
                  ? input.TargetContent
                  : undefined;
    const newSingle =
        typeof input.Replacement === "string"
            ? input.Replacement
            : typeof input.new_string === "string"
              ? input.new_string
              : typeof input.newText === "string"
                ? input.newText
                : typeof input.ReplacementContent === "string"
                  ? input.ReplacementContent
                  : undefined;

    if (oldSingle !== undefined || newSingle !== undefined) {
        pushReplacement(oldSingle ?? "", newSingle ?? "");
        return { path, lines, additions, deletions };
    }

    const writeContent =
        typeof input.Content === "string"
            ? input.Content
            : typeof input.content === "string"
              ? input.content
              : typeof input.CodeContent === "string"
                ? input.CodeContent
                : undefined;
    if (writeContent !== undefined && writeContent.length > 0) {
        pushReplacement("", writeContent);
    }

    return { path, lines, additions, deletions };
}

export function classifySemanticTool(toolName: string): SemanticToolKind {
    const lower = toolName.toLowerCase();
    if (
        lower.includes("event_wait") ||
        lower.includes("wait_event") ||
        lower.includes("wait_for_event") ||
        lower.includes("agent_poll")
    ) {
        return "event_wait";
    }
    if (lower.includes("trigger") || lower.includes("schedule")) {
        return "trigger";
    }
    if (
        lower.includes("channel_send") ||
        lower.includes("send_channel") ||
        lower.includes("channel_binding") ||
        lower.includes("bot_send")
    ) {
        return "channel";
    }
    if (
        lower.includes("bash") ||
        lower.includes("shell") ||
        lower.includes("exec") ||
        lower.includes("command") ||
        lower.includes("terminal") ||
        lower === "run" ||
        lower.endsWith("_run")
    ) {
        return "command";
    }
    if (
        lower.includes("edit") ||
        lower.includes("write") ||
        lower.includes("patch") ||
        lower.includes("replace") ||
        lower.includes("create_file") ||
        lower.includes("delete_file")
    ) {
        return "edit";
    }
    if (
        lower.includes("grep") ||
        lower.includes("glob") ||
        lower.includes("search") ||
        lower.includes("find") ||
        lower.includes("codegraph")
    ) {
        return "search";
    }
    if (
        lower.includes("read") ||
        lower.includes("view_file") ||
        lower.includes("open_file") ||
        lower.includes("list_dir") ||
        lower.includes("list_files") ||
        lower.includes("cat")
    ) {
        return "read";
    }
    return "other";
}

export function formatToolSubGroupLabel(category: SemanticToolKind, count: number): string {
    switch (category) {
        case "command":
            return `Ran ${count} ${count === 1 ? "command" : "commands"}`;
        case "read":
            return `Read ${count} ${count === 1 ? "file" : "files"}`;
        case "search":
            return `Searched ${count} ${count === 1 ? "time" : "times"}`;
        case "edit":
            return `Edited ${count} ${count === 1 ? "file" : "files"}`;
        case "event_wait":
            return `Waited for ${count} ${count === 1 ? "event" : "events"}`;
        case "trigger":
            return `Managed ${count} ${count === 1 ? "trigger" : "triggers"}`;
        case "channel":
            return `Sent ${count} ${count === 1 ? "message" : "messages"}`;
        case "other":
            return `Ran ${count} ${count === 1 ? "action" : "actions"}`;
    }
}

export function groupProcessSegments(items: readonly StepItem[]): ProcessSegment[] {
    const segments: ProcessSegment[] = [];
    let toolRun: ToolCallStepItem[] = [];
    let toolRunCategory: SemanticToolKind | undefined;

    const flushToolRun = (): void => {
        if (toolRun.length === 0 || toolRunCategory === undefined) {
            return;
        }
        segments.push({
            kind: "tool_group",
            id: `tgrp-${toolRun[0].id}`,
            category: toolRunCategory,
            label: formatToolSubGroupLabel(toolRunCategory, toolRun.length),
            items: toolRun,
        });
        toolRun = [];
        toolRunCategory = undefined;
    };

    for (const item of items) {
        if (item.kind === "tool_call") {
            const category = classifySemanticTool(item.toolName);
            if (toolRunCategory !== undefined && toolRunCategory !== category) {
                flushToolRun();
            }
            toolRunCategory = category;
            toolRun.push(item);
            continue;
        }

        flushToolRun();

        switch (item.kind) {
            case "thinking":
                segments.push({ kind: "thinking", item });
                break;
            case "assistant_message":
                segments.push({ kind: "commentary", item });
                break;
            case "agent_event":
                segments.push({ kind: "agent_event", item });
                break;
            case "diff_summary":
                segments.push({ kind: "diff_summary", item });
                break;
            case "approval":
                segments.push({ kind: "approval", item });
                break;
            default:
                break;
        }
    }

    flushToolRun();
    return segments;
}

function joinNaturalClauses(clauses: readonly string[]): string {
    if (clauses.length === 0) {
        return "";
    }
    const formatted =
        clauses.length === 1
            ? clauses[0]
            : clauses.length === 2
              ? `${clauses[0]} and ${clauses[1]}`
              : `${clauses.slice(0, -1).join(", ")}, and ${clauses[clauses.length - 1]}`;
    return formatted.length > 0 ? `${formatted[0].toUpperCase()}${formatted.slice(1)}` : "";
}

export function summarizeWorkGroupSemantic(items: readonly StepItem[]): string {
    let commandCount = 0;
    let editCallCount = 0;
    const editedFiles = new Set<string>();
    let readCallCount = 0;
    const readFiles = new Set<string>();
    let searchCount = 0;
    let otherActionCount = 0;
    let agentCount = 0;
    let diffFileCount = 0;
    let approvalCount = 0;
    let thinkingCount = 0;

    for (const item of items) {
        switch (item.kind) {
            case "tool_call": {
                const action = classifySemanticTool(item.toolName);
                const filePath = extractToolFilePath(item.input);
                if (action === "command") {
                    commandCount += 1;
                } else if (action === "edit") {
                    editCallCount += 1;
                    if (filePath !== undefined) {
                        editedFiles.add(filePath);
                    }
                } else if (action === "read") {
                    readCallCount += 1;
                    if (filePath !== undefined) {
                        readFiles.add(filePath);
                    }
                } else if (action === "search") {
                    searchCount += 1;
                } else {
                    otherActionCount += 1;
                }
                break;
            }
            case "agent_event":
                agentCount += 1;
                break;
            case "diff_summary":
                diffFileCount += item.files.length;
                break;
            case "approval":
                approvalCount += 1;
                break;
            case "thinking":
                thinkingCount += 1;
                break;
            default:
                break;
        }
    }

    const clauses: string[] = [];
    if (commandCount > 0) {
        clauses.push(`ran ${commandCount} ${commandCount === 1 ? "command" : "commands"}`);
    }
    const editedCount = editedFiles.size > 0 ? editedFiles.size : editCallCount;
    if (editedCount > 0) {
        clauses.push(`edited ${editedCount} ${editedCount === 1 ? "file" : "files"}`);
    } else if (diffFileCount > 0) {
        clauses.push(`changed ${diffFileCount} ${diffFileCount === 1 ? "file" : "files"}`);
    }
    const readCount = readFiles.size > 0 ? readFiles.size : readCallCount;
    if (readCount > 0) {
        clauses.push(`read ${readCount} ${readCount === 1 ? "file" : "files"}`);
    }
    if (searchCount > 0) {
        clauses.push(`searched ${searchCount} ${searchCount === 1 ? "time" : "times"}`);
    }

    const combinedOther = otherActionCount + agentCount + approvalCount;
    if (combinedOther > 0) {
        if (clauses.length > 0) {
            clauses.push(`${combinedOther} other ${combinedOther === 1 ? "action" : "actions"}`);
        } else if (agentCount > 0 && otherActionCount === 0 && approvalCount === 0) {
            clauses.push(
                `coordinated ${agentCount} ${agentCount === 1 ? "subagent" : "subagents"}`,
            );
        } else if (approvalCount > 0 && otherActionCount === 0 && agentCount === 0) {
            clauses.push(
                `checked ${approvalCount} ${approvalCount === 1 ? "approval" : "approvals"}`,
            );
        } else {
            clauses.push(`ran ${combinedOther} ${combinedOther === 1 ? "action" : "actions"}`);
        }
    }

    if (clauses.length === 0 && thinkingCount > 0) {
        clauses.push(`reasoned through ${thinkingCount} ${thinkingCount === 1 ? "step" : "steps"}`);
    }

    return joinNaturalClauses(clauses);
}

export function summarizeWorkGroup(
    items: readonly StepItem[],
    isLive: boolean,
    elapsedText?: string,
): string {
    const hasOnlyThinking = items.length > 0 && items.every((item) => item.kind === "thinking");
    if (hasOnlyThinking) {
        if (isLive) {
            return elapsedText !== undefined && elapsedText.length > 0
                ? `Thinking · ${elapsedText}`
                : "Thinking";
        }
        return elapsedText !== undefined && elapsedText.length > 0
            ? `Thought for ${elapsedText}`
            : "Thought";
    }

    if (isLive) {
        return elapsedText !== undefined && elapsedText.length > 0
            ? `Working · ${elapsedText}`
            : "Working";
    }
    return elapsedText !== undefined && elapsedText.length > 0
        ? `Worked for ${elapsedText}`
        : "Worked";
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

    const hasWorkInTurn = new Set<string>();
    const lastWorkIndexByTurn = new Map<string, number>();
    const lastAssistantIndexByTurn = new Map<string, number>();
    const lastAssistantIdByTurn = new Map<string, string>();

    for (let idx = 0; idx < items.length; idx += 1) {
        const item = items[idx];
        if (isInternalWorkItem(item) && "turnId" in item && item.turnId !== undefined) {
            hasWorkInTurn.add(item.turnId);
            lastWorkIndexByTurn.set(item.turnId, idx);
        } else if (item.kind === "assistant_message") {
            lastAssistantIndexByTurn.set(item.turnId, idx);
            lastAssistantIdByTurn.set(item.turnId, item.id);
        }
    }

    const isIntermediateAssistant = (item: StepItem, idx: number): boolean => {
        if (item.kind !== "assistant_message") {
            return false;
        }
        if (!hasWorkInTurn.has(item.turnId)) {
            return false;
        }
        const lastWorkIdx = lastWorkIndexByTurn.get(item.turnId) ?? -1;
        const lastAssistantIdx = lastAssistantIndexByTurn.get(item.turnId) ?? -1;
        return idx < lastWorkIdx || idx < lastAssistantIdx;
    };

    const blocks: TranscriptBlock[] = [];
    let currentWork: StepItem[] = [];
    let currentWorkTurnId: string | undefined;

    const flushWork = (atTail: boolean): void => {
        if (currentWork.length === 0) {
            return;
        }
        const first = currentWork[0];
        const hasStreaming = currentWork.some(
            (entry) =>
                (entry.kind === "thinking" && entry.streaming === true) ||
                (entry.kind === "assistant_message" && entry.streaming === true) ||
                (entry.kind === "tool_call" && entry.status === "running"),
        );
        const turnId = currentWorkTurnId ?? ("turnId" in first ? first.turnId : undefined);
        const turn = turnId !== undefined ? turnById.get(turnId) : undefined;
        blocks.push({
            kind: "work_group",
            id: `work-${first.id}`,
            turnId,
            turn,
            items: currentWork,
            isLive: hasStreaming || (atTail && isThreadRunning),
        });
        currentWork = [];
        currentWorkTurnId = undefined;
    };

    for (let idx = 0; idx < items.length; idx += 1) {
        const item = items[idx];
        if (isInternalWorkItem(item) || isIntermediateAssistant(item, idx)) {
            const itemTurnId = "turnId" in item ? item.turnId : undefined;
            if (
                currentWork.length > 0 &&
                currentWorkTurnId !== undefined &&
                itemTurnId !== undefined &&
                currentWorkTurnId !== itemTurnId
            ) {
                flushWork(false);
            }
            if (currentWork.length === 0) {
                currentWorkTurnId = itemTurnId;
            }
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
