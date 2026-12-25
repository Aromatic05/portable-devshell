import type {
    DriverKind,
    JsonValue,
    RunState,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";

export interface ThreadTreeNode {
    thread: ThreadRecord;
    depth: number;
    children: ThreadTreeNode[];
}

export type DiffLineKind = "hunk" | "add" | "del" | "context";

export interface ParsedDiffLine {
    kind: DiffLineKind;
    oldLine?: number;
    newLine?: number;
    content: string;
    commentLine?: number;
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

export function buildThreadTree(threads: readonly ThreadRecord[]): ThreadTreeNode[] {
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
            if (a.path !== b.path && a.sid === b.sid) {
                return a.path.localeCompare(b.path);
            }
            return b.updatedAt.localeCompare(a.updatedAt);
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
        if (raw.startsWith("diff --git") || raw.startsWith("index ")) {
            continue;
        }
        if (raw.startsWith("--- ") || raw.startsWith("+++ ")) {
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
                commentLine: newLine > 0 ? newLine : currentOld,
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
