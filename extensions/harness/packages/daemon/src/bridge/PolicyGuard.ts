import { isAbsolute } from "node:path";

import {
    extractRequestedInstance,
    isInstanceAllowed,
} from "@portable-devshell/harness-bridge-devshell";
import {
    evaluatePermissionRules,
    extractCommandOrTargetText,
    suggestPermissionRule,
} from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import {
    asString,
    compactObj,
    formatErrorMessage,
    isPathWithinRootReal,
    isRecord,
} from "@portable-devshell/harness-driver-core";

import type { EventStore } from "../storage/EventStore.js";

import type { BridgeScopeGrant, ScopedBridgeHost } from "./ToolCatalog.js";

export const READ_ONLY_TOOLS = new Set([
    "ds_file_read",
    "ds_file_glob",
    "ds_file_grep",
    "ds_task_inspect",
    "ds_instance_list",
]);
export const WORKSPACE_EDIT_TOOLS = new Set(["ds_file_edit"]);
const MUTATING_NATIVE_BRIDGE_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
    channel: new Set(["send", "reply"]),
    trigger_manage: new Set(["upsert", "delete"]),
    memory: new Set(["upsert", "delete"]),
    board: new Set(["post"]),
};

function isMutatingNativeBridgeCall(toolName: string, input: Record<string, unknown>): boolean {
    if (toolName === "agent_spawn") return true;
    const action = asString(input.action)?.trim();
    return Boolean(action && MUTATING_NATIVE_BRIDGE_ACTIONS[toolName]?.has(action));
}

export function extractInputPaths(input: C.JsonValue): string[] {
    if (!isRecord(input)) return [];
    const paths: string[] = [];
    const pushIf = (v: unknown): void => {
        if (typeof v === "string" && v.trim()) paths.push(v.trim());
    };
    const pickKeys = (o: Record<string, unknown>, keys: readonly string[]) => {
        for (const k of keys) pushIf(o[k]);
    };
    pickKeys(input, ["path", "filePath", "file_path", "cwd"]);
    if (Array.isArray(input.files)) {
        for (const f of input.files) {
            if (typeof f === "string") pushIf(f);
            else if (isRecord(f)) pickKeys(f, ["path", "filePath", "file_path"]);
        }
    }
    for (const p of Array.isArray(input.paths) ? input.paths : [input.paths]) pushIf(p);
    for (const raw of [
        input.pattern,
        ...(Array.isArray(input.patterns) ? input.patterns : [input.patterns]),
    ]) {
        if (typeof raw !== "string" || !raw.trim()) continue;
        const t = raw.trim();
        const norm = t.replace(/\\/gu, "/");
        if (
            isAbsolute(t) ||
            norm.startsWith("/") ||
            norm === ".." ||
            norm.startsWith("../") ||
            norm.includes("/../") ||
            norm.endsWith("/..")
        ) {
            paths.push(norm.replace(/[*?[{].*$/u, "") || norm);
        } else {
            const wi = norm.search(/[*?[{]/u);
            const pref = wi === -1 ? norm : norm.slice(0, wi).replace(/\/+$/u, "");
            if (pref) paths.push(pref);
        }
    }
    const patchRe = /^\*\*\*\s+(?:(?:Update|Add|Delete|Rewrite)\s+File|Move\s+to):\s*(.+)$/gmu;
    for (const item of Array.isArray(input.changes)
        ? input.changes
        : input.changes !== undefined
          ? [input.changes]
          : []) {
        if (typeof item === "string") {
            for (const m of item.matchAll(patchRe)) pushIf(m[1]);
        } else if (isRecord(item))
            pickKeys(item, ["path", "filePath", "file_path", "moveTo", "move_to"]);
    }
    return paths;
}

export function resolveEffectivePolicy(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
): C.EffectivePermissionPolicy {
    const fromHost = host.getEffectivePolicy?.(scope);
    if (fromHost) return fromHost;
    const rules = host.store.listEffectivePermissionRules(scope.projectId, scope.threadId);
    if (scope.policy) return { ...scope.policy, rules };
    const thread = host.store.getThread(scope.threadId);
    return {
        approvalProfile: thread?.approvalProfile ?? scope.approvalProfile ?? "workspace-auto",
        boundary: thread?.capabilityBoundary ?? {
            executionMode: scope.executionMode,
            workspaceScope: "project-root",
            canSpawn: scope.canSpawn,
            maxDepth: Math.max(0, scope.maxDepth - scope.currentDepth),
            ...compactObj({ allowedInstances: scope.allowedInstances }),
        },
        rules,
    };
}

async function requestApprovalOrDeny(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    toolName: string,
    label: string,
    summary: string,
    rawInput: C.JsonValue,
): Promise<string | undefined> {
    if (!host.requestBridgeApproval) {
        return `Tool "${label}" requires approval, but approval handler is unavailable.`;
    }
    const decision = await host.requestBridgeApproval(scope, {
        toolName,
        summary,
        input: rawInput,
        suggestedRule: suggestPermissionRule(toolName, rawInput),
    });
    return decision === "deny"
        ? `Execution of "${label}" was denied by approval policy.`
        : undefined;
}

export async function enforceBridgePolicy(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    toolName: string,
    rawInput: C.JsonValue,
): Promise<string | undefined> {
    const policy = resolveEffectivePolicy(host, scope);
    const primary = scope.primaryInstance ?? scope.toolSurface?.session.instance ?? "local";
    let reqInst: string | undefined;
    try {
        reqInst = extractRequestedInstance({ toolName, input: rawInput });
    } catch (e) {
        return formatErrorMessage(e) || "Unknown or unavailable instance.";
    }
    const allowedInst = policy.boundary.allowedInstances ?? scope.allowedInstances;
    if (
        allowedInst &&
        !isInstanceAllowed(reqInst, { allowedInstances: allowedInst, primaryInstance: primary })
    ) {
        return "Unknown or unavailable instance.";
    }
    const targetInst = reqInst ?? primary;
    const isRemote = host.isLocalInstance
        ? !(await host.isLocalInstance(targetInst))
        : scope.isLocalHost !== undefined && (!reqInst || reqInst === primary)
          ? !scope.isLocalHost
          : Boolean(reqInst && reqInst !== primary);
    const mutating = !READ_ONLY_TOOLS.has(toolName);
    if (!isRemote && policy.boundary.workspaceScope !== "unrestricted" && scope.workspacePath) {
        for (const p of extractInputPaths(rawInput)) {
            if (!(await isPathWithinRootReal(scope.workspacePath, p))) {
                return `Path "${p}" escapes the permitted ${policy.boundary.workspaceScope} boundary.`;
            }
        }
    }
    if (policy.approvalProfile === "plan" && mutating)
        return `Plan mode is read-only; tool "${toolName}" is not permitted.`;
    const ruleDec = evaluatePermissionRules(policy.rules, toolName, rawInput);
    if (ruleDec === "deny") return `Tool "${toolName}" is denied by permission policy.`;
    if (!mutating || policy.approvalProfile === "full-auto" || ruleDec === "allow")
        return undefined;
    if (
        policy.approvalProfile === "workspace-auto" &&
        WORKSPACE_EDIT_TOOLS.has(toolName) &&
        !isRemote
    )
        return undefined;
    const targetText = extractCommandOrTargetText(rawInput);
    const summary = targetText
        ? `${toolName}: ${targetText.length > 140 ? `${targetText.slice(0, 140)}...` : targetText}`
        : `Execute bridge tool ${toolName}`;
    return await requestApprovalOrDeny(host, scope, toolName, toolName, summary, rawInput);
}

export async function enforceNativeBridgePolicy(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    toolName: string,
    input: Record<string, unknown>,
    rawInput: C.JsonValue,
): Promise<string | undefined> {
    const policy = resolveEffectivePolicy(host, scope);
    const ruleDec = evaluatePermissionRules(policy.rules, toolName, rawInput);
    if (ruleDec === "deny") return `Tool "${toolName}" is denied by permission policy.`;
    if (!isMutatingNativeBridgeCall(toolName, input)) return undefined;
    const action = asString(input.action)?.trim();
    const label = action ? `${toolName}(${action})` : toolName;
    if (policy.approvalProfile === "plan")
        return `Plan mode is read-only; tool "${label}" is not permitted.`;
    if (policy.approvalProfile !== "supervised" || ruleDec === "allow") return undefined;
    const detail = ["name", "key", "label", "title", "channelId", "bindingId", "text"]
        .map((k) => asString(input[k]))
        .find((v) => v !== undefined);
    const summary = detail
        ? `${label}: ${detail.length > 120 ? `${detail.slice(0, 120)}...` : detail}`
        : `Execute bridge tool ${label}`;
    return await requestApprovalOrDeny(host, scope, toolName, label, summary, rawInput);
}

export interface AuthorizedChannelSendInboundContext {
    readonly channelId: string;
    readonly bindingId: string;
    readonly chatId?: string;
}
export type AuthorizedChannelSendResolution =
    | {
          readonly ok: true;
          readonly binding: C.SessionChannelBinding;
          readonly chatId?: string;
      }
    | {
          readonly ok: false;
          readonly detail: string;
          readonly channelId: string;
          readonly bindingId?: string;
      };

export function resolveAuthorizedChannelSend(
    store: EventStore,
    threadId: string,
    input: {
        readonly bindingId?: string;
        readonly channelId?: string;
        readonly chatId?: string;
        readonly isReply?: boolean;
    },
    inboundCtx?: AuthorizedChannelSendInboundContext,
): AuthorizedChannelSendResolution {
    const bindings = store.listChannelBindings({ threadId });
    const reqBindingId = input.bindingId?.trim() || undefined;
    const reqChannelId = input.channelId?.trim() || undefined;
    const reqChatId = input.chatId?.trim() || undefined;
    const deny = (
        detail: string,
        channelId = reqChannelId ?? "",
        bindingId = reqBindingId,
    ): AuthorizedChannelSendResolution => ({
        ok: false,
        detail,
        channelId,
        ...compactObj({ bindingId }),
    });

    if (input.isReply) {
        if (!inboundCtx) {
            return deny(
                'No active inbound IM/webhook channel context for this turn; use channel(action="send") with an explicit bindingId or channelId.',
            );
        }
        const binding = bindings.find((b) => b.id === inboundCtx.bindingId);
        if (!binding) {
            return deny(
                `Permission denied: inbound binding "${inboundCtx.bindingId}" is no longer bound to this session.`,
                inboundCtx.channelId,
            );
        }
        if (!binding.outboundEnabled) {
            return deny(
                `Permission denied: outbound messaging is disabled for binding "${binding.id}".`,
                binding.channelId,
                binding.id,
            );
        }
        return {
            ok: true,
            binding,
            ...compactObj({ chatId: inboundCtx.chatId ?? binding.targetChatId }),
        };
    }

    let binding: C.SessionChannelBinding | undefined;
    if (reqBindingId) {
        binding = bindings.find((b) => b.id === reqBindingId);
        if (!binding) {
            return deny(
                `Permission denied: channel binding "${reqBindingId}" is not bound to this session.`,
            );
        }
    } else if (reqChannelId) {
        const matching = bindings.filter((b) => b.channelId === reqChannelId);
        if (!matching.length) {
            return deny(
                `Permission denied: channel "${reqChannelId}" is not bound to this session.`,
            );
        }
        binding =
            (reqChatId
                ? matching.find(
                      (b) =>
                          b.outboundEnabled &&
                          (b.targetChatId === reqChatId || b.allowedChatIds?.includes(reqChatId)),
                  )
                : undefined) ??
            matching.find((b) => b.outboundEnabled) ??
            matching[0];
    } else {
        const out = bindings.filter((b) => b.outboundEnabled);
        if (!out.length) {
            return deny(
                "Permission denied: this session has no outbound-enabled channel bindings.",
            );
        }
        if (out.length > 1) {
            return deny(
                "Multiple outbound channel bindings exist on this session; specify bindingId or channelId.",
            );
        }
        binding = out[0];
    }
    if (!binding?.outboundEnabled) {
        return deny(
            `Permission denied: outbound messaging is disabled for binding "${binding?.id ?? reqBindingId ?? reqChannelId ?? ""}".`,
            binding?.channelId ?? reqChannelId ?? "",
            binding?.id ?? reqBindingId,
        );
    }
    if (reqChatId) {
        const byBinding =
            binding.targetChatId === reqChatId ||
            Boolean(binding.allowedChatIds?.includes(reqChatId));
        const byChannel =
            !(binding.targetChatId?.trim() || binding.allowedChatIds?.length) &&
            Boolean(store.getBotConfig(binding.channelId)?.allowedChatIds?.includes(reqChatId));
        if (!byBinding && !byChannel) {
            return deny(
                `Permission denied: chatId "${reqChatId}" is not in the authorized allowlist for channel "${binding.channelId}".`,
                binding.channelId,
                binding.id,
            );
        }
    }
    return { ok: true, binding, ...compactObj({ chatId: reqChatId ?? binding.targetChatId }) };
}
