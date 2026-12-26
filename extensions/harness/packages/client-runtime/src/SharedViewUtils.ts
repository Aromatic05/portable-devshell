import type {
    ApprovalProfile,
    DriverKind,
    DriverStatusEntry,
    EventMatcher,
    ExecutionMode,
    InstanceStatusEntry,
    JsonObject,
    JsonValue,
    RunState,
    ThreadRecord,
    TurnRecord,
} from "@portable-devshell/harness-contracts";

export interface ThreadTreeNode {
    thread: ThreadRecord;
    depth: number;
    children: ThreadTreeNode[];
}

export type SemanticToolKind =
    "shell" | "file_edit" | "file_read" | "search" | "event_wait" | "trigger" | "channel" | "other";

export function isThreadActiveRunState(state: RunState): boolean {
    return (
        state === "queued" ||
        state === "starting" ||
        state === "running" ||
        state === "waiting_approval" ||
        state === "settling"
    );
}

export function isTurnActivelyRunning(turn?: TurnRecord): boolean {
    return (
        turn !== undefined && turn.finishedAt === undefined && isThreadActiveRunState(turn.state)
    );
}

const DRIVER_LABELS: Record<DriverKind, string> = {
    native: "Native",
    claude: "Claude",
    codex: "Codex",
    acp: "ACP",
};
const APPROVAL_LABELS: Record<ApprovalProfile, string> = {
    plan: "Plan",
    supervised: "Supervised",
    "workspace-auto": "Workspace Auto",
    "full-auto": "Full Auto",
};

export const formatDriverLabel = (driver: DriverKind): string => DRIVER_LABELS[driver];
export const formatApprovalProfileLabel = (profile?: ApprovalProfile): string =>
    APPROVAL_LABELS[profile ?? "supervised"];
export const formatExecutionModeLabel = (
    mode: ExecutionMode,
    style: "compact" | "long" = "compact",
): string =>
    mode === "local-hybrid"
        ? "Hybrid"
        : mode === "devshell-strict"
          ? style === "long"
              ? "Full DevShell"
              : "Strict"
          : style === "long"
            ? "No DevShell"
            : "Off";

export function resolveFriendlyModelLabel(
    activeDriver: DriverStatusEntry | undefined,
    selectedModel?: string,
    fallbackDriverKind?: DriverKind,
): string {
    const models = activeDriver?.models;
    const lookup = (raw?: string): string | undefined => {
        const trimmed = raw?.trim();
        if (!trimmed) return undefined;
        const matched = models?.find((m) => m.id === trimmed);
        return matched?.label?.trim() || trimmed;
    };

    const resolved = lookup(selectedModel) ?? lookup(activeDriver?.config.model);
    if (resolved) return resolved;

    if (models && models.length > 0) {
        const defaultModel = models.find((m) => m.isDefault === true) ?? models[0];
        if (defaultModel) return defaultModel.label?.trim() || defaultModel.id;
    }

    if (activeDriver) {
        return activeDriver.config.name.trim() || formatDriverLabel(activeDriver.config.driver);
    }
    return fallbackDriverKind ? formatDriverLabel(fallbackDriverKind) : "Default";
}

export function formatCompactNumber(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
    if (value >= 1_000) {
        const k = value / 1_000;
        return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(k >= 10 ? 0 : 1)}k`;
    }
    return String(value);
}

export function formatDurationMs(durationMs?: number): string {
    if (durationMs === undefined) return "";
    return durationMs < 1000 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(1)}s`;
}

export function formatElapsedDuration(elapsedMs: number, options?: { live?: boolean }): string {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return "";
    const totalSeconds = Math.floor(elapsedMs / 1000);
    if (totalSeconds >= 3600) {
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;
        if (minutes > 0) return `${hours}h ${minutes}m`;
        return seconds > 0 ? `${hours}h ${seconds}s` : `${hours}h`;
    }
    if (totalSeconds >= 60) {
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
    }
    if (totalSeconds >= 1) return `${totalSeconds}s`;
    if (options?.live === true) return "0s";
    return elapsedMs > 0 ? "<1s" : "0s";
}

export function formatRelativeTime(iso?: string, nowMs: number = Date.now()): string {
    if (!iso) return "";
    const parsed = Date.parse(iso);
    if (Number.isNaN(parsed)) return "";
    const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
    if (diffSec < 60) return "now";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h`;
    const diffDay = Math.floor(diffHr / 24);
    return diffDay < 14 ? `${diffDay}d` : `${Math.floor(diffDay / 7)}w`;
}

export function computeCacheHitPct(
    inputTokens?: number,
    cachedTokens?: number,
): number | undefined {
    if (cachedTokens === undefined || cachedTokens <= 0) return undefined;
    const totalPrompt = Math.max(inputTokens ?? 0, cachedTokens);
    return totalPrompt > 0
        ? Math.min(100, Math.round((cachedTokens / totalPrompt) * 100))
        : undefined;
}

export function normalizeToolBaseName(toolName: string): string {
    const lower = toolName.trim().toLowerCase();
    const afterMcp = lower.includes("__") ? lower.slice(lower.lastIndexOf("__") + 2) : lower;
    const afterColon = afterMcp.includes(":")
        ? afterMcp.slice(afterMcp.lastIndexOf(":") + 1)
        : afterMcp;
    return afterColon.startsWith("ds_") ? afterColon.slice(3) : afterColon;
}

const TOOL_KIND_RULES: readonly [SemanticToolKind, readonly string[]][] = [
    ["event_wait", ["event_wait", "wait_event", "wait_for_event", "agent_poll"]],
    ["trigger", ["trigger", "schedule"]],
    [
        "channel",
        [
            "channel_send",
            "channel_reply",
            "channel_list",
            "send_channel",
            "channel_binding",
            "bot_send",
        ],
    ],
    ["shell", ["bash", "shell", "exec", "command", "terminal"]],
    ["file_edit", ["edit", "write", "patch", "replace", "create_file", "delete_file"]],
    ["search", ["grep", "glob", "search", "find", "codegraph"]],
    ["file_read", ["read", "view_file", "open_file", "list_dir", "list_files", "cat"]],
];

export function classifySemanticTool(toolName: string): SemanticToolKind {
    const lower = normalizeToolBaseName(toolName);
    for (const [kind, keys] of TOOL_KIND_RULES) {
        if (keys.some((k) => lower.includes(k))) return kind;
        if (kind === "shell" && (lower === "run" || lower.endsWith("_run"))) return "shell";
    }
    return "other";
}

function isPlainJsonObj(value: JsonValue | undefined): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractToolFilePath(input: JsonValue | undefined): string | undefined {
    if (!isPlainJsonObj(input)) return undefined;
    for (const key of [
        "path",
        "filePath",
        "file_path",
        "Path",
        "TargetFile",
        "targetPath",
    ] as const) {
        const val = input[key];
        if (typeof val === "string" && val.trim().length > 0) return val.trim();
    }
    return undefined;
}

export function extractShellCommand(input: JsonValue | undefined): string {
    if (typeof input === "string") return input;
    if (!isPlainJsonObj(input)) return "";
    for (const key of ["command", "cmd", "CommandLine", "script", "code"] as const) {
        const val = input[key];
        if (typeof val === "string" && val.trim().length > 0) return val;
    }
    return "";
}

const PREVIEW_KEYS = [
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

export function extractToolArgPreview(toolName: string, input: JsonValue | undefined): string {
    if (typeof input === "string") return input.replace(/\s+/gu, " ").trim().slice(0, 72);
    if (!isPlainJsonObj(input)) return "";
    for (const key of PREVIEW_KEYS) {
        const val = input[key];
        if (typeof val === "string" && val.trim().length > 0) {
            const cleaned = val.replace(/\s+/gu, " ").trim();
            return cleaned.length > 72 ? `${cleaned.slice(0, 71)}…` : cleaned;
        }
    }
    if (toolName.toLowerCase().includes("edit") && Array.isArray(input.files)) {
        const first = input.files[0];
        if (typeof first === "string") return first;
    }
    return "";
}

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
            if (parentByPath && parentByPath.id !== thread.id) parentId = parentByPath.id;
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
            if (aPinned !== bPinned) return bPinned - aPinned;
            if (a.sid === b.sid && a.path !== b.path) return a.path.localeCompare(b.path);
            return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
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
    for (const child of node.children) total += 1 + countDescendants(child);
    return total;
}

export function treeNodeContains(
    node: ThreadTreeNode,
    predicate: (thread: ThreadRecord) => boolean,
): boolean {
    return node.children.some(
        (child) => predicate(child.thread) || treeNodeContains(child, predicate),
    );
}

export function flattenThreadTree(nodes: readonly ThreadTreeNode[]): ThreadTreeNode[] {
    const out: ThreadTreeNode[] = [];
    const visit = (list: readonly ThreadTreeNode[]): void => {
        for (const node of list) {
            out.push(node);
            if (node.children.length > 0) visit(node.children);
        }
    };
    visit(nodes);
    return out;
}

export function formatEventMatcherSummary(matcher: EventMatcher | JsonObject): string {
    const r = matcher as Record<string, unknown>;
    const kind = typeof r.kind === "string" ? r.kind : "event";
    const s = (k: string) => (typeof r[k] === "string" ? r[k].trim() || undefined : undefined);
    const on = s("on") ? `(${s("on")})` : "";
    if (kind === "task") return `task:${s("taskId") ?? "?"}${on}`;
    if (kind === "agent") return `agent:${s("agent") ?? s("threadId") ?? "any"}${on}`;
    if (kind === "timer")
        return s("cron")
            ? `cron:${s("cron")}`
            : typeof r.afterMs === "number"
              ? `timer:${formatDurationMs(r.afterMs)}`
              : s("at")
                ? `at:${s("at")}`
                : "timer";
    if (kind === "callback") return `callback:${s("callbackId") ?? "auto"}`;
    if (kind === "channel")
        return `channel:${s("channelId") ?? s("bindingId") ?? "any"}${s("from") ? ` from:${s("from")}` : ""}`;
    return kind === "board" ? `board${s("topic") ? `:${s("topic")}` : ""}` : kind;
}

export function pickPreferredInstanceName(
    instances: readonly InstanceStatusEntry[],
    preferred?: string,
): string {
    const pref = preferred?.trim();
    if (pref && instances.some((e) => e.name === pref)) return pref;
    return (
        instances.find((e) => e.ready && e.kind === "local")?.name ??
        instances.find((e) => e.ready)?.name ??
        instances.find((e) => e.kind === "local")?.name ??
        instances[0]?.name ??
        pref ??
        "local"
    );
}

export function pickPreferredDriverId(drivers: readonly DriverStatusEntry[]): string {
    return (
        drivers.find((e) => e.config.enabled && e.available)?.config.id ??
        drivers.find((e) => e.config.enabled)?.config.id ??
        ""
    );
}
