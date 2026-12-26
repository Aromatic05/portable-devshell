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

function dedupeValues<T>(values: readonly T[]): readonly T[] {
    const seen = new Set<T>();
    const result: T[] = [];
    for (const value of values) {
        if (!seen.has(value)) {
            seen.add(value);
            result.push(value);
        }
    }
    return result;
}

function attenuateAllowedList<T>(
    parent: readonly T[] | undefined,
    requested: readonly T[] | undefined,
): readonly T[] | undefined {
    if (parent !== undefined) {
        if (requested === undefined) {
            return dedupeValues(parent);
        }
        const parentSet = new Set(parent);
        return dedupeValues(requested.filter((item) => parentSet.has(item)));
    }
    if (requested !== undefined) {
        return dedupeValues(requested);
    }
    return undefined;
}

export function attenuateApprovalProfile(
    parent: ApprovalProfile,
    requested?: ApprovalProfile,
): ApprovalProfile {
    if (requested === undefined) {
        return parent;
    }
    return APPROVAL_PROFILE_RANK[requested] < APPROVAL_PROFILE_RANK[parent] ? requested : parent;
}

export function attenuateCapabilityBoundary(
    parent: CapabilityBoundary,
    requested?: Partial<CapabilityBoundary>,
): CapabilityBoundary {
    const executionMode: ExecutionMode =
        parent.executionMode === "devshell-strict"
            ? "devshell-strict"
            : parent.executionMode === "devshell-disabled"
              ? "devshell-disabled"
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

    const canSpawn = parent.canSpawn && (requested?.canSpawn ?? parent.canSpawn);

    const allowedDrivers = attenuateAllowedList(parent.allowedDrivers, requested?.allowedDrivers);

    const decrementedDepth = Math.max(0, parent.maxDepth - 1);
    const maxDepth = Math.max(
        0,
        Math.min(parent.maxDepth - 1, requested?.maxDepth ?? decrementedDepth),
    );

    let maxAutoWakeups: number | undefined;
    if (parent.maxAutoWakeups !== undefined && requested?.maxAutoWakeups !== undefined) {
        maxAutoWakeups = Math.max(0, Math.min(parent.maxAutoWakeups, requested.maxAutoWakeups));
    } else if (parent.maxAutoWakeups !== undefined) {
        maxAutoWakeups = Math.max(0, parent.maxAutoWakeups);
    } else if (requested?.maxAutoWakeups !== undefined) {
        maxAutoWakeups = Math.max(0, requested.maxAutoWakeups);
    }

    return {
        executionMode,
        ...(allowedInstances !== undefined ? { allowedInstances } : {}),
        workspaceScope,
        canSpawn,
        ...(allowedDrivers !== undefined ? { allowedDrivers } : {}),
        maxDepth,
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
    const approvalProfile = attenuateApprovalProfile(
        parent.approvalProfile,
        requested?.approvalProfile,
    );
    const boundary = attenuateCapabilityBoundary(parent.boundary, requested?.boundary);

    const seenRuleIds = new Set<string>();
    const rules: PermissionRule[] = [];
    for (const rule of parent.rules) {
        if (!seenRuleIds.has(rule.id)) {
            seenRuleIds.add(rule.id);
            rules.push(rule);
        }
    }
    if (requested?.extraRules !== undefined) {
        for (const rule of requested.extraRules) {
            if (!seenRuleIds.has(rule.id)) {
                seenRuleIds.add(rule.id);
                rules.push(rule);
            }
        }
    }

    return {
        approvalProfile,
        boundary,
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
            starIdx = p;
            matchIdx = v;
            p += 1;
        } else if (starIdx !== -1) {
            p = starIdx + 1;
            matchIdx += 1;
            v = matchIdx;
        } else {
            return false;
        }
    }

    while (p < pattern.length && pattern[p] === "*") {
        p += 1;
    }

    return p === pattern.length;
}

function asNonEmptyTrimmedString(value: JsonValue | undefined): string | undefined {
    if (typeof value !== "string") {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

export function extractCommandOrTargetText(input: JsonValue | undefined): string {
    if (input === undefined || input === null) {
        return "";
    }
    if (typeof input === "string") {
        return input.trim();
    }
    if (typeof input !== "object" || Array.isArray(input)) {
        return "";
    }

    const directCandidates: readonly (JsonValue | undefined)[] = [
        input.command,
        input.cmd,
        input.path,
        input.filePath,
        input.file_path,
    ];
    for (const candidate of directCandidates) {
        const text = asNonEmptyTrimmedString(candidate);
        if (text !== undefined) {
            return text;
        }
    }

    const files = input.files;
    if (Array.isArray(files) && files.length > 0) {
        const first = files[0];
        const directFile = asNonEmptyTrimmedString(first);
        if (directFile !== undefined) {
            return directFile;
        }
        if (first !== null && typeof first === "object" && !Array.isArray(first)) {
            const nestedFile =
                asNonEmptyTrimmedString(first.path) ??
                asNonEmptyTrimmedString(first.filePath) ??
                asNonEmptyTrimmedString(first.file_path);
            if (nestedFile !== undefined) {
                return nestedFile;
            }
        }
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
        if (!matchesGlobPattern(rule.toolName, toolName)) {
            continue;
        }
        if (rule.pattern !== undefined && rule.pattern.length > 0) {
            if (targetText === undefined) {
                targetText = extractCommandOrTargetText(input);
            }
            if (!matchesGlobPattern(rule.pattern, targetText)) {
                continue;
            }
        }
        if (rule.action === "deny") {
            return "deny";
        }
        matchedAllow = true;
    }

    return matchedAllow ? "allow" : undefined;
}

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
    "ds_bash_run",
    "bash_run",
    "bash",
    "shell",
    "exec",
    "run_command",
]);

const FILE_EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
    "ds_file_edit",
    "file_edit",
    "edit_file",
    "ds_file_write",
    "file_write",
    "write_file",
    "edit",
    "write",
]);

const FILE_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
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

    if (FILE_EDIT_TOOL_NAMES.has(normalized)) {
        return {
            toolName,
            label: "Allow workspace file edits",
        };
    }

    if (FILE_READ_TOOL_NAMES.has(normalized)) {
        return {
            toolName,
            label: "Allow workspace file reads",
        };
    }

    const hasCommandInput =
        input !== null &&
        typeof input === "object" &&
        !Array.isArray(input) &&
        (typeof input.command === "string" || typeof input.cmd === "string");

    if (SHELL_TOOL_NAMES.has(normalized) || hasCommandInput) {
        const commandText = extractCommandOrTargetText(input);
        if (commandText.length > 0) {
            const tokens = commandText.split(/\s+/u).filter((token) => token.length > 0);
            const firstToken = tokens[0];
            if (firstToken !== undefined && SAFE_COMMAND_TOKEN_PATTERN.test(firstToken)) {
                const pattern = tokens.length > 1 ? `${firstToken} *` : firstToken;
                return {
                    toolName,
                    pattern,
                    label: `Allow \`${pattern}\` commands`,
                };
            }
        }
        return {
            toolName,
            label: `Allow \`${toolName}\` commands`,
        };
    }

    return {
        toolName,
        label: `Allow \`${toolName}\` tool calls`,
    };
}
