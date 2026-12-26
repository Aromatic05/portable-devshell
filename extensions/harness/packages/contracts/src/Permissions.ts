import type { DriverKind, ExecutionMode, JsonValue } from "./Domain.js";

export type ApprovalProfile = "plan" | "supervised" | "workspace-auto" | "full-auto";
export type WorkspaceScope = "worktree-only" | "project-root" | "unrestricted";
export type PermissionRuleScope = "session" | "project";

export interface PermissionRule {
    readonly id: string;
    readonly scope: PermissionRuleScope;
    readonly projectId?: string;
    readonly threadId?: string;
    readonly toolName: string;
    readonly pattern?: string;
    readonly action: "allow" | "deny";
    readonly label?: string;
    readonly createdAt: string;
}

export interface SuggestedPermissionRule {
    readonly toolName: string;
    readonly pattern?: string;
    readonly label: string;
}

export interface CapabilityBoundary {
    readonly executionMode: ExecutionMode;
    readonly allowedInstances?: readonly string[];
    readonly workspaceScope: WorkspaceScope;
    readonly canSpawn: boolean;
    readonly allowedDrivers?: readonly DriverKind[];
    readonly maxDepth: number;
    readonly maxAutoWakeups?: number;
}

export interface EffectivePermissionPolicy {
    readonly approvalProfile: ApprovalProfile;
    readonly boundary: CapabilityBoundary;
    readonly rules: readonly PermissionRule[];
}

export const APPROVAL_PROFILE_RANK: Readonly<Record<ApprovalProfile, number>> = {
    plan: 0,
    supervised: 1,
    "workspace-auto": 2,
    "full-auto": 3,
};

export const WORKSPACE_SCOPE_RANK: Readonly<Record<WorkspaceScope, number>> = {
    "worktree-only": 0,
    "project-root": 1,
    unrestricted: 2,
};

function attenuateAllowedList<T>(
    parent: readonly T[] | undefined,
    requested: readonly T[] | undefined,
): readonly T[] | undefined {
    if (parent === undefined) return requested ? [...new Set(requested)] : undefined;
    if (requested === undefined) return [...new Set(parent)];
    const parentSet = new Set(parent);
    return [...new Set(requested.filter((item) => parentSet.has(item)))];
}

export function attenuateApprovalProfile(
    parent: ApprovalProfile,
    requested?: ApprovalProfile,
): ApprovalProfile {
    if (requested === undefined) return parent;
    return APPROVAL_PROFILE_RANK[requested] < APPROVAL_PROFILE_RANK[parent] ? requested : parent;
}

export function attenuateCapabilityBoundary(
    parent: CapabilityBoundary,
    requested?: Partial<CapabilityBoundary>,
): CapabilityBoundary {
    const executionMode: ExecutionMode =
        parent.executionMode === "devshell-strict" || parent.executionMode === "devshell-disabled"
            ? parent.executionMode
            : (requested?.executionMode ?? parent.executionMode);
    const workspaceScope: WorkspaceScope =
        requested?.workspaceScope !== undefined &&
        WORKSPACE_SCOPE_RANK[requested.workspaceScope] < WORKSPACE_SCOPE_RANK[parent.workspaceScope]
            ? requested.workspaceScope
            : parent.workspaceScope;
    const allowedInstances = attenuateAllowedList(
        parent.allowedInstances,
        requested?.allowedInstances,
    );
    const allowedDrivers = attenuateAllowedList(parent.allowedDrivers, requested?.allowedDrivers);
    const maxDepth = Math.max(
        0,
        Math.min(parent.maxDepth - 1, requested?.maxDepth ?? Math.max(0, parent.maxDepth - 1)),
    );
    const maxAutoWakeups =
        parent.maxAutoWakeups !== undefined && requested?.maxAutoWakeups !== undefined
            ? Math.max(0, Math.min(parent.maxAutoWakeups, requested.maxAutoWakeups))
            : parent.maxAutoWakeups !== undefined
              ? Math.max(0, parent.maxAutoWakeups)
              : requested?.maxAutoWakeups !== undefined
                ? Math.max(0, requested.maxAutoWakeups)
                : undefined;

    return {
        executionMode,
        workspaceScope,
        canSpawn: parent.canSpawn && (requested?.canSpawn ?? parent.canSpawn),
        maxDepth,
        ...(allowedInstances !== undefined ? { allowedInstances } : {}),
        ...(allowedDrivers !== undefined ? { allowedDrivers } : {}),
        ...(maxAutoWakeups !== undefined ? { maxAutoWakeups } : {}),
    };
}

export function attenuatePermissionPolicy(
    parent: EffectivePermissionPolicy,
    requested?: {
        readonly approvalProfile?: ApprovalProfile;
        readonly boundary?: Partial<CapabilityBoundary>;
        readonly extraRules?: readonly PermissionRule[];
    },
): EffectivePermissionPolicy {
    const seen = new Set<string>();
    const rules: PermissionRule[] = [];
    for (const rule of [...parent.rules, ...(requested?.extraRules ?? [])]) {
        if (!seen.has(rule.id)) {
            seen.add(rule.id);
            rules.push(rule);
        }
    }
    return {
        approvalProfile: attenuateApprovalProfile(
            parent.approvalProfile,
            requested?.approvalProfile,
        ),
        boundary: attenuateCapabilityBoundary(parent.boundary, requested?.boundary),
        rules,
    };
}

export function matchesGlobPattern(pattern: string, value: string): boolean {
    let p = 0;
    let v = 0;
    let starIdx = -1;
    let matchIdx = 0;
    while (v < value.length) {
        if (p < pattern.length && (pattern[p] === "?" || pattern[p] === value[v])) {
            p += 1;
            v += 1;
        } else if (p < pattern.length && pattern[p] === "*") {
            starIdx = p++;
            matchIdx = v;
        } else if (starIdx !== -1) {
            p = starIdx + 1;
            v = ++matchIdx;
        } else {
            return false;
        }
    }
    while (p < pattern.length && pattern[p] === "*") p += 1;
    return p === pattern.length;
}

const trimString = (v: JsonValue | undefined): string | undefined =>
    typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

export function extractCommandOrTargetText(input: JsonValue | undefined): string {
    if (typeof input === "string") return input.trim();
    if (!input || typeof input !== "object" || Array.isArray(input)) return "";
    for (const key of ["command", "cmd", "path", "filePath", "file_path"] as const) {
        const text = trimString(input[key]);
        if (text) return text;
    }
    const first = Array.isArray(input.files) ? input.files[0] : undefined;
    if (first === undefined) return "";
    const direct = trimString(first);
    if (direct) return direct;
    if (first && typeof first === "object" && !Array.isArray(first)) {
        return (
            trimString(first.path) ??
            trimString(first.filePath) ??
            trimString(first.file_path) ??
            ""
        );
    }
    return "";
}

export function evaluatePermissionRules(
    rules: readonly PermissionRule[],
    toolName: string,
    input?: JsonValue,
): "allow" | "deny" | undefined {
    let targetText: string | undefined;
    let matchedAllow = false;
    for (const rule of rules) {
        if (!matchesGlobPattern(rule.toolName, toolName)) continue;
        if (rule.pattern) {
            targetText ??= extractCommandOrTargetText(input);
            if (!matchesGlobPattern(rule.pattern, targetText)) continue;
        }
        if (rule.action === "deny") return "deny";
        matchedAllow = true;
    }
    return matchedAllow ? "allow" : undefined;
}

const SHELL_TOOLS = new Set(["ds_bash_run", "bash_run", "bash", "shell", "exec", "run_command"]);
const FILE_EDIT_TOOLS = new Set([
    "ds_file_edit",
    "file_edit",
    "edit_file",
    "ds_file_write",
    "file_write",
    "write_file",
    "edit",
    "write",
]);
const FILE_READ_TOOLS = new Set([
    "ds_file_read",
    "file_read",
    "read_file",
    "ds_file_glob",
    "file_glob",
    "ds_file_grep",
    "file_grep",
    "read",
]);
const SAFE_COMMAND_TOKEN_PATTERN = /^[A-Za-z0-9._/@:-]+$/u;

export function suggestPermissionRule(
    toolName: string,
    input?: JsonValue,
): SuggestedPermissionRule {
    const normalized = toolName.toLowerCase();
    if (FILE_EDIT_TOOLS.has(normalized)) return { toolName, label: "Allow workspace file edits" };
    if (FILE_READ_TOOLS.has(normalized)) return { toolName, label: "Allow workspace file reads" };

    const hasCommandInput =
        input !== null &&
        typeof input === "object" &&
        !Array.isArray(input) &&
        (typeof input.command === "string" || typeof input.cmd === "string");
    if (SHELL_TOOLS.has(normalized) || hasCommandInput) {
        const tokens = extractCommandOrTargetText(input).split(/\s+/u).filter(Boolean);
        const firstToken = tokens[0];
        if (firstToken && SAFE_COMMAND_TOKEN_PATTERN.test(firstToken)) {
            const pattern = tokens.length > 1 ? `${firstToken} *` : firstToken;
            return { toolName, pattern, label: `Allow \`${pattern}\` commands` };
        }
        return { toolName, label: `Allow \`${toolName}\` commands` };
    }
    return { toolName, label: `Allow \`${toolName}\` tool calls` };
}
