import type { DriverKind, ExecutionMode, JsonValue } from "./domain/Primitives.js";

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
export interface ShellCommandAnalysis {
    readonly segments: readonly string[];
    readonly hasDangerousSubstitution: boolean;
}
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const isShellBoundary = (ch: string | undefined): boolean =>
    ch === undefined || /[\s;|&]/u.test(ch);
function matchBenignRedirection(command: string, idx: number): number {
    // Allow fd duplication 2>&1 and 1>&2 (preceding char is '2' or '1', current char is '>')
    const prev = idx > 0 ? command[idx - 1] : undefined;
    const prevPrev = idx > 1 ? command[idx - 2] : undefined;
    const prevIsStandaloneFd = (prev === "1" || prev === "2") && isShellBoundary(prevPrev);
    if (prevIsStandaloneFd && command[idx] === ">" && command[idx + 1] === "&") {
        const targetFd = command[idx + 2];
        if (
            ((prev === "2" && targetFd === "1") || (prev === "1" && targetFd === "2")) &&
            isShellBoundary(command[idx + 3])
        ) {
            return idx + 3;
        }
    }
    // Allow redirecting to /dev/null: >, >>, >|, &>, &>>, 1>, 2>, etc.
    let j = idx;
    if (command[j] === "&" && command[j + 1] === ">") j += 2;
    else if (command[j] === ">") j += 1;
    else return -1;
    if (command[j] === ">" || command[j] === "|") j += 1;
    while (j < command.length && (command[j] === " " || command[j] === "\t")) j += 1;
    if (command.startsWith("/dev/null", j) && isShellBoundary(command[j + 9])) {
        return j + 9;
    }
    return -1;
}
function hasDynamicCommandToken(segment: string): boolean {
    // Tokenize leading words of a segment (respecting quotes/escapes) to find the command token
    // after any leading VAR=value env assignments, and flag unquoted or double-quoted '$'.
    let i = 0;
    const len = segment.length;
    while (i < len) {
        while (i < len && /\s/u.test(segment[i]!)) i += 1;
        if (i >= len) break;
        let inSingle = false;
        let inDouble = false;
        let escaped = false;
        let hasDollar = false;
        const start = i;
        while (i < len) {
            const ch = segment[i]!;
            if (escaped) {
                escaped = false;
                i += 1;
                continue;
            }
            if (inSingle) {
                if (ch === "'") inSingle = false;
                i += 1;
                continue;
            }
            if (ch === "\\") {
                escaped = true;
                i += 1;
                continue;
            }
            if (inDouble) {
                if (ch === '"') inDouble = false;
                else if (ch === "$") hasDollar = true;
                i += 1;
                continue;
            }
            if (ch === "'") {
                inSingle = true;
                i += 1;
                continue;
            }
            if (ch === '"') {
                inDouble = true;
                i += 1;
                continue;
            }
            if (/\s/u.test(ch)) break;
            if (ch === "$") hasDollar = true;
            i += 1;
        }
        const token = segment.slice(start, i);
        if (ENV_ASSIGNMENT_RE.test(token)) continue;
        return hasDollar;
    }
    return false;
}
export function analyzeShellCommand(command: string): ShellCommandAnalysis {
    const segments: string[] = [];
    let hasDangerousSubstitution = false;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    let cur = "";
    const flush = (requireNonEmpty: boolean): void => {
        const trimmed = cur.trim();
        cur = "";
        if (trimmed) {
            if (hasDynamicCommandToken(trimmed)) hasDangerousSubstitution = true;
            segments.push(trimmed);
        } else if (requireNonEmpty) {
            hasDangerousSubstitution = true;
        }
    };
    for (let i = 0; i < command.length; i += 1) {
        const ch = command[i]!;
        const next = command[i + 1];
        if (escaped) {
            cur += ch;
            escaped = false;
            continue;
        }
        if (inSingle) {
            if (ch === "'") inSingle = false;
            cur += ch;
            continue;
        }
        if (ch === "\\") {
            escaped = true;
            cur += ch;
            continue;
        }
        if (inDouble) {
            if (ch === '"') {
                inDouble = false;
                cur += ch;
                continue;
            }
            if (ch === "`" || (ch === "$" && next === "(")) {
                hasDangerousSubstitution = true;
            }
            cur += ch;
            continue;
        }
        if (ch === "'") {
            inSingle = true;
            cur += ch;
            continue;
        }
        if (ch === '"') {
            inDouble = true;
            cur += ch;
            continue;
        }
        if (ch === "`" || (ch === "$" && next === "(")) {
            hasDangerousSubstitution = true;
            cur += ch;
            continue;
        }
        if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
            hasDangerousSubstitution = true;
            cur += ch;
            continue;
        }
        if (ch === "#" && (i === 0 || isShellBoundary(command[i - 1]))) {
            hasDangerousSubstitution = true;
            cur += ch;
            continue;
        }
        if (ch === "<") {
            if (next === "(" || next === "<" || next === ">") {
                hasDangerousSubstitution = true;
            }
            cur += ch;
            continue;
        }
        if (ch === ">") {
            const benignEnd = matchBenignRedirection(command, i);
            if (benignEnd !== -1) {
                cur += command.slice(i, benignEnd);
                i = benignEnd - 1;
                continue;
            }
            hasDangerousSubstitution = true;
            cur += ch;
            continue;
        }
        if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
            flush(true);
            i += 1;
            continue;
        }
        if (ch === "|") {
            flush(true);
            if (next === "&") i += 1;
            continue;
        }
        if (ch === ";" || ch === "\n" || ch === "\r") {
            flush(false);
            continue;
        }
        if (ch === "&") {
            if (next === ">") {
                const benignEnd = matchBenignRedirection(command, i);
                if (benignEnd !== -1) {
                    cur += command.slice(i, benignEnd);
                    i = benignEnd - 1;
                    continue;
                }
                hasDangerousSubstitution = true;
                cur += ch;
                continue;
            }
            const prev = i > 0 ? command[i - 1] : "";
            if (prev === "<") {
                cur += ch;
                continue;
            }
            flush(true);
            continue;
        }
        cur += ch;
    }
    if (inSingle || inDouble || escaped) hasDangerousSubstitution = true;
    const tail = cur.trim();
    if (tail) {
        if (hasDynamicCommandToken(tail)) hasDangerousSubstitution = true;
        segments.push(tail);
    } else if (
        segments.length > 0 &&
        /(?:&&|\|\||\||\|&|(?<![<>])&)\s*$/u.test(command.trimEnd())
    ) {
        hasDangerousSubstitution = true;
    }
    return { segments, hasDangerousSubstitution };
}
function isShellCommandCall(toolName: string, input?: JsonValue): boolean {
    if (SHELL_TOOLS.has(toolName.toLowerCase())) return true;
    return (
        input !== null &&
        typeof input === "object" &&
        !Array.isArray(input) &&
        (typeof input.command === "string" || typeof input.cmd === "string")
    );
}
export function evaluatePermissionRules(
    rules: readonly PermissionRule[],
    toolName: string,
    input?: JsonValue,
): "allow" | "deny" | undefined {
    const matchingRules = rules.filter((rule) => matchesGlobPattern(rule.toolName, toolName));
    if (matchingRules.length === 0) return undefined;
    const targetText = extractCommandOrTargetText(input);
    const isShell = isShellCommandCall(toolName, input) && targetText.length > 0;
    const shell = isShell ? analyzeShellCommand(targetText) : undefined;
    for (const rule of matchingRules) {
        if (rule.action !== "deny") continue;
        if (!rule.pattern) return "deny";
        if (matchesGlobPattern(rule.pattern, targetText)) return "deny";
        if (shell && shell.segments.some((seg) => matchesGlobPattern(rule.pattern!, seg))) {
            return "deny";
        }
    }
    const allowRules = matchingRules.filter((rule) => rule.action === "allow");
    if (allowRules.length === 0) return undefined;
    if (allowRules.some((rule) => !rule.pattern)) return "allow";
    if (shell) {
        if (shell.hasDangerousSubstitution || shell.segments.length === 0) return undefined;
        const allSegmentsAllowed = shell.segments.every((seg) =>
            allowRules.some((rule) => matchesGlobPattern(rule.pattern!, seg)),
        );
        return allSegmentsAllowed ? "allow" : undefined;
    }
    return allowRules.some((rule) => matchesGlobPattern(rule.pattern!, targetText))
        ? "allow"
        : undefined;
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
