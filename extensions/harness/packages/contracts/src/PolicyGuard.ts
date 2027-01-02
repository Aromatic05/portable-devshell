import type { ApprovalProfile, JsonValue } from "./domain/Primitives.js";
import type {
    CapabilityBoundary,
    PermissionDecision,
    PermissionRule,
    PermissionScope,
} from "./domain/Domains.js";

const READ_ONLY_TOOL_PREFIXES = [
    "read",
    "list",
    "get",
    "search",
    "glob",
    "grep",
    "find",
    "inspect",
    "status",
    "diff",
    "view",
    "ds_file_read",
    "ds_file_glob",
    "ds_file_grep",
    "ds_instance_list",
    "ds_task_inspect",
    "agent_inspect",
    "ui_render",
];

const SCOPE_PRIORITY: Record<PermissionScope, number> = {
    thread: 4,
    session: 3,
    project: 2,
    global: 1,
};

export interface PolicyEvaluationInput {
    readonly toolName: string;
    readonly input?: JsonValue;
    readonly approvalProfile: ApprovalProfile;
    readonly rules: readonly PermissionRule[];
    readonly boundary?: CapabilityBoundary;
    readonly skillAllowedTools?: readonly string[];
    readonly isReadOnlyTool?: boolean;
    readonly isInBandChatReply?: boolean;
    readonly isSessionLocalLowRisk?: boolean;
    readonly outsideWorkspace?: boolean;
    readonly remoteInstance?: boolean;
}

const WORKSPACE_AUTO_ASK_TOOLS = new Set(["ds_bash_run", "ds_code_eval"]);

function hasRemoteInstanceArg(toolName: string, input?: JsonValue): boolean {
    if (!toolName.trim().toLowerCase().startsWith("ds_")) return false;
    if (!input || typeof input !== "object" || Array.isArray(input)) return false;
    const raw = (input as Record<string, unknown>).instance;
    return typeof raw === "string" && raw.trim().length > 0 && raw.trim().toLowerCase() !== "local";
}

export interface PolicyEvaluationResult {
    readonly decision: PermissionDecision;
    readonly reason: string;
    readonly matchedRuleId?: string;
}

export function matchGlob(pattern: string, value: string): boolean {
    const collapsed = pattern.replace(/\*+/gu, "*");
    if (collapsed === "*") return true;
    const escaped = collapsed
        .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
        .replace(/\*/gu, ".*")
        .replace(/\?/gu, ".");
    return new RegExp(`^${escaped}$`, "isu").test(value);
}

/**
 * Conservative check whether glob pattern `a` is guaranteed to cover every string matched by `b`.
 * Only treats `b` as contained in `a` when `a` is "*", `a === b` (case-insensitive), or `b` has
 * no wildcard characters (`*`/`?`) and matches `a`. For prefix wildcards like `a = "ds_*"`,
 * `b = "ds_file_*"`, also checks literal prefix containment.
 */
function globCovers(broad: string, narrow: string): boolean {
    const b1 = broad.replace(/\*+/gu, "*").toLowerCase();
    const n1 = narrow.replace(/\*+/gu, "*").toLowerCase();
    if (b1 === "*" || b1 === n1) return true;
    if (!/[*?]/u.test(n1)) return matchGlob(b1, n1);
    if (b1.endsWith("*") && !b1.slice(0, -1).includes("*") && !b1.slice(0, -1).includes("?")) {
        const prefix = b1.slice(0, -1);
        const narrowLiteralHead = n1.split(/[*?]/u, 1)[0] ?? "";
        return narrowLiteralHead.startsWith(prefix);
    }
    return false;
}

function normalizeAbsolutePath(raw: string): string | undefined {
    const trimmed = raw.trim().replace(/\\/gu, "/");
    if (!trimmed.startsWith("/")) return undefined;
    const parts = trimmed.split("/");
    const stack: string[] = [];
    for (const part of parts) {
        if (!part || part === ".") continue;
        if (part === "..") return undefined;
        stack.push(part);
    }
    return `/${stack.join("/")}`;
}

function pathWithin(parentRaw: string, childRaw: string): boolean {
    const parent = normalizeAbsolutePath(parentRaw);
    const child = normalizeAbsolutePath(childRaw);
    if (!parent || !child) return false;
    if (parent === "/") return true;
    return child === parent || child.startsWith(`${parent}/`);
}

function isToolReadOnly(toolName: string, input?: JsonValue): boolean {
    const lower = toolName.trim().toLowerCase();
    if (lower === "memory" || lower === "board" || lower === "trigger_manage") {
        const action =
            input && typeof input === "object" && !Array.isArray(input)
                ? String((input as Record<string, unknown>).action ?? "").toLowerCase()
                : "";
        return action === "list" || action === "get" || action === "search" || action === "read";
    }
    return READ_ONLY_TOOL_PREFIXES.some(
        (prefix) =>
            lower === prefix || lower.startsWith(`${prefix}_`) || lower.startsWith(`${prefix}.`),
    );
}

function extractCommandString(input?: JsonValue): string | undefined {
    if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
    const obj = input as Record<string, unknown>;
    const raw = obj.command ?? obj.cmd ?? obj.script ?? obj.commandLine;
    return typeof raw === "string" ? raw : undefined;
}

function collectPathStrings(input?: JsonValue, out: string[] = []): string[] {
    if (!input || typeof input !== "object") return out;
    if (Array.isArray(input)) {
        for (const item of input) {
            if (typeof item === "string") out.push(item);
            else if (item && typeof item === "object") collectPathStrings(item, out);
        }
        return out;
    }
    const obj = input as Record<string, unknown>;
    for (const key of ["path", "filePath", "targetPath", "cwd"] as const) {
        if (typeof obj[key] === "string") out.push(obj[key] as string);
    }
    for (const key of ["paths", "files", "patterns"] as const) {
        if (Array.isArray(obj[key])) collectPathStrings(obj[key] as JsonValue, out);
    }
    return out;
}

export function evaluatePolicy(snapshot: PolicyEvaluationInput): PolicyEvaluationResult {
    const tool = snapshot.toolName.trim();
    const readOnly = snapshot.isReadOnlyTool ?? isToolReadOnly(tool, snapshot.input);
    const boundary = snapshot.boundary;

    if (boundary?.deniedTools?.some((pattern) => matchGlob(pattern, tool))) {
        return { decision: "deny", reason: `Tool "${tool}" is denied by capability boundary.` };
    }
    if (
        boundary?.allowedTools !== undefined &&
        !boundary.allowedTools.some((pattern) => matchGlob(pattern, tool))
    ) {
        return {
            decision: "deny",
            reason: `Tool "${tool}" is outside capability boundary allowedTools.`,
        };
    }
    const isExplicitChatReply =
        (tool === "chat_send" || tool === "chat_react" || tool === "chat_channels") &&
        Boolean(boundary?.allowedTools?.includes(tool));
    if (boundary?.readOnly && !readOnly && !isExplicitChatReply) {
        return { decision: "deny", reason: `Tool "${tool}" is blocked in read-only boundary.` };
    }
    if (boundary?.allowedPaths !== undefined) {
        for (const targetPath of collectPathStrings(snapshot.input)) {
            if (!boundary.allowedPaths.some((p) => pathWithin(p, targetPath))) {
                return {
                    decision: "deny",
                    reason: `Path "${targetPath}" is outside capability boundary allowedPaths.`,
                };
            }
        }
    }

    const command = extractCommandString(snapshot.input);
    const matchingRules = snapshot.rules
        .filter((rule) => {
            if (!matchGlob(rule.toolPattern, tool)) return false;
            if (rule.commandPattern) {
                if (!command) return false;
                return matchGlob(rule.commandPattern, command);
            }
            return true;
        })
        .sort((a, b) => {
            const scopeDiff = SCOPE_PRIORITY[b.scope] - SCOPE_PRIORITY[a.scope];
            if (scopeDiff !== 0) return scopeDiff;
            const specDiff = (b.commandPattern ? 1 : 0) - (a.commandPattern ? 1 : 0);
            if (specDiff !== 0) return specDiff;
            const decisionWeight = (d: PermissionDecision) =>
                d === "deny" ? 3 : d === "ask" ? 2 : 1;
            return decisionWeight(b.decision) - decisionWeight(a.decision);
        });

    const topRule = matchingRules[0];
    if (topRule) {
        if (
            topRule.decision === "allow" &&
            snapshot.skillAllowedTools !== undefined &&
            !snapshot.skillAllowedTools.some((pattern) => matchGlob(pattern, tool))
        ) {
            return {
                decision: "ask",
                reason: `Tool "${tool}" is not in active skill allowed-tools list.`,
            };
        }
        return {
            decision: topRule.decision,
            reason: topRule.note || `Matched ${topRule.scope} rule (${topRule.toolPattern}).`,
            matchedRuleId: topRule.id,
        };
    }

    if (readOnly) {
        if (
            snapshot.skillAllowedTools !== undefined &&
            !snapshot.skillAllowedTools.some((pattern) => matchGlob(pattern, tool))
        ) {
            return {
                decision: "ask",
                reason: `Tool "${tool}" is not in active skill allowed-tools list.`,
            };
        }
        return { decision: "allow", reason: "Read-only tool allowed." };
    }

    let profileResult: PolicyEvaluationResult;
    switch (snapshot.approvalProfile) {
        case "auto":
            profileResult = { decision: "allow", reason: "Approval profile is auto." };
            break;
        case "plan":
            profileResult = {
                decision: "deny",
                reason: "Mutating tools are blocked in plan profile.",
            };
            break;
        case "workspace-auto":
            if (snapshot.isInBandChatReply) {
                profileResult = {
                    decision: "allow",
                    reason: "In-band reply to triggering chat allowed.",
                };
            } else if (snapshot.isSessionLocalLowRisk) {
                profileResult = {
                    decision: "allow",
                    reason: "Session-local low-risk action allowed.",
                };
            } else if (WORKSPACE_AUTO_ASK_TOOLS.has(tool.toLowerCase())) {
                profileResult = {
                    decision: "ask",
                    reason: `Tool "${tool}" executes arbitrary commands/code and requires approval under workspace-auto.`,
                };
            } else if (snapshot.remoteInstance || hasRemoteInstanceArg(tool, snapshot.input)) {
                profileResult = {
                    decision: "ask",
                    reason: `Tool "${tool}" targets a remote DevShell instance and requires approval under workspace-auto.`,
                };
            } else if (snapshot.outsideWorkspace) {
                profileResult = {
                    decision: "ask",
                    reason: "Path is outside workspace under workspace-auto.",
                };
            } else {
                profileResult = {
                    decision: "allow",
                    reason: "Workspace action allowed under workspace-auto.",
                };
            }
            break;
        case "ask":
        default:
            profileResult = snapshot.isInBandChatReply
                ? { decision: "allow", reason: "In-band reply to triggering chat allowed." }
                : snapshot.isSessionLocalLowRisk
                  ? { decision: "allow", reason: "Session-local low-risk action allowed." }
                  : { decision: "ask", reason: "Approval required by ask profile." };
            break;
    }

    if (
        profileResult.decision === "allow" &&
        snapshot.skillAllowedTools !== undefined &&
        !snapshot.skillAllowedTools.some((pattern) => matchGlob(pattern, tool))
    ) {
        return {
            decision: "ask",
            reason: `Tool "${tool}" is not in active skill allowed-tools list.`,
        };
    }

    return profileResult;
}

export function attenuateBoundary(
    parent: CapabilityBoundary | undefined,
    requested: CapabilityBoundary | undefined,
): CapabilityBoundary | undefined {
    if (!parent && !requested) return undefined;
    if (!parent || parent.propagateToChildren === false) return requested;
    if (!requested) {
        return {
            ...parent,
            ...(parent.maxDepth !== undefined
                ? { maxDepth: Math.max(0, parent.maxDepth - 1) }
                : {}),
        };
    }

    const deniedTools = Array.from(
        new Set([...(parent.deniedTools ?? []), ...(requested.deniedTools ?? [])]),
    );

    let allowedTools: readonly string[] | undefined;
    if (parent.allowedTools !== undefined && requested.allowedTools !== undefined) {
        const intersected = new Set<string>();
        for (const req of requested.allowedTools) {
            if (parent.allowedTools.some((p) => globCovers(p, req))) {
                intersected.add(req);
            }
        }
        for (const p of parent.allowedTools) {
            if (requested.allowedTools.some((req) => globCovers(req, p))) {
                intersected.add(p);
            }
        }
        allowedTools = Array.from(intersected);
    } else {
        allowedTools = requested.allowedTools ?? parent.allowedTools;
    }

    let allowedPaths: readonly string[] | undefined;
    if (parent.allowedPaths !== undefined && requested.allowedPaths !== undefined) {
        allowedPaths = requested.allowedPaths.filter((reqPath) =>
            parent.allowedPaths!.some((p) => pathWithin(p, reqPath)),
        );
    } else {
        allowedPaths = requested.allowedPaths ?? parent.allowedPaths;
    }

    const readOnly = Boolean(parent.readOnly || requested.readOnly);
    const parentDepth =
        parent.maxDepth !== undefined ? Math.max(0, parent.maxDepth - 1) : undefined;
    const maxDepth =
        parentDepth !== undefined && requested.maxDepth !== undefined
            ? Math.min(parentDepth, requested.maxDepth)
            : (parentDepth ?? requested.maxDepth);

    return {
        ...(allowedTools !== undefined ? { allowedTools } : {}),
        ...(deniedTools.length > 0 ? { deniedTools } : {}),
        ...(allowedPaths !== undefined ? { allowedPaths } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        ...(maxDepth !== undefined ? { maxDepth } : {}),
        propagateToChildren: requested.propagateToChildren ?? true,
    };
}
