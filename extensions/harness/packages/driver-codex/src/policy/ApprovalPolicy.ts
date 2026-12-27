import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import {
    asRec,
    CODEX_MCP_TOKEN_ENV_VAR,
    CODEX_STRICT_DISABLED_FEATURES,
} from "../process/WarmHandle.js";

export type CodexTurnPolicy = {
    readonly sandboxMode: "read-only" | "workspace-write" | "danger-full-access";
    readonly sandboxPolicy: { readonly type: "readOnly" | "workspaceWrite" | "dangerFullAccess" };
    readonly approvalPolicy: "untrusted" | "on-request" | "never";
    readonly interactionMode: "plan" | "default";
};

export const CODEX_PROFILE_POLICIES = Object.fromEntries(
    (
        [
            ["plan", "read-only", "readOnly", "untrusted", "plan"],
            ["supervised", "read-only", "readOnly", "untrusted", "default"],
            ["workspace-auto", "workspace-write", "workspaceWrite", "on-request", "default"],
            ["full-auto", "danger-full-access", "dangerFullAccess", "never", "default"],
        ] as const
    ).map(([p, sandboxMode, type, approvalPolicy, interactionMode]) => [
        p,
        { sandboxMode, sandboxPolicy: { type }, approvalPolicy, interactionMode },
    ]),
) as Readonly<Record<C.ApprovalProfile, CodexTurnPolicy>>;

const tomlKey = (s: string) => (/^[A-Za-z0-9_-]+$/u.test(s) ? s : JSON.stringify(s));

function collectFlagValues(args: readonly string[] | undefined, ...flags: string[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < (args?.length ?? 0); i += 1) {
        const arg = args![i];
        for (const f of flags) {
            if (arg === f && args![i + 1]) out.push(args![i + 1]);
            else if (arg.startsWith(`${f}=`)) out.push(arg.slice(f.length + 1));
        }
    }
    return out;
}

export const mapApprovalDecisionToCodex = (
    d: C.ApprovalDecision,
): "accept" | "acceptForSession" | "decline" =>
    !Core.isApprovalAllowed(d)
        ? "decline"
        : Core.isSessionScopeApproval(d)
          ? "acceptForSession"
          : "accept";

export function mapApprovalProfileToCodexPolicy(
    profile: C.ApprovalProfile,
    executionMode: C.ExecutionMode,
): CodexTurnPolicy {
    if (executionMode === "devshell-strict") {
        return {
            sandboxMode: "read-only",
            sandboxPolicy: { type: "readOnly" },
            approvalPolicy:
                profile === "plan" || profile === "supervised" ? "untrusted" : "on-request",
            interactionMode: profile === "plan" ? "plan" : "default",
        };
    }
    return CODEX_PROFILE_POLICIES[profile];
}

export function resolveTurnRuntime(
    instance: C.DriverInstanceConfig,
    context: Core.DriverTurnContext,
) {
    const modes = [context.thread.executionMode, context.capabilityBoundary?.executionMode];
    const mode: C.ExecutionMode = modes.includes("devshell-strict")
        ? "devshell-strict"
        : modes.includes("devshell-disabled")
          ? "devshell-disabled"
          : context.thread.executionMode;
    const profile: C.ApprovalProfile =
        context.approvalProfile ??
        context.thread.approvalProfile ??
        instance.defaultApprovalProfile ??
        "supervised";
    const policy = mapApprovalProfileToCodexPolicy(profile, mode);
    const cfgVals = collectFlagValues(instance.args, "-c", "--config");
    const sbCfg = cfgVals
        .map((v) => /^sandbox_mode\s*=\s*"?([^"\s]+)"?$/u.exec(v.trim())?.[1])
        .find(Boolean);
    const reqSandbox = collectFlagValues(instance.args, "-s", "--sandbox").find(Boolean) ?? sbCfg;
    const rawEffort =
        context.reasoningEffort ??
        context.thread.reasoningEffort ??
        instance.defaultReasoningEffort;
    return {
        mode,
        mcp: mode === "devshell-disabled" ? undefined : context.mcpBridge,
        profile,
        policy,
        cfgVals,
        reqSandbox,
        sandbox: mode === "devshell-strict" ? "read-only" : (reqSandbox ?? policy.sandboxMode),
        effort: rawEffort && rawEffort !== "none" ? rawEffort : undefined,
        model: context.thread.model ?? instance.model,
    };
}

export type CodexTurnRuntime = ReturnType<typeof resolveTurnRuntime>;

export function isBridgeMcpPayload(
    payload: Record<string, unknown>,
    rt: CodexTurnRuntime,
): boolean {
    if (rt.mode === "devshell-disabled") return false;
    const names = ["devshell-harness", "devshell_harness"];
    const bName = rt.mcp?.serverName.trim();
    if (bName) names.push(bName, bName.replace(/-/gu, "_"));
    const lower = new Set(names.map((n) => n.toLowerCase()));
    for (const s of [payload, asRec(payload._meta), asRec(payload.item)]) {
        if (!s) continue;
        const srv = Core.pickString(
            s,
            "server",
            "serverName",
            "server_name",
            "mcpServer",
            "mcp_server",
        );
        if (srv && lower.has(srv.toLowerCase())) return true;
        const tool = Core.pickString(s, "toolName", "tool_name", "tool", "name");
        if (tool && names.some((n) => tool.startsWith(`mcp__${n}__`) || tool.startsWith(`${n}.`)))
            return true;
    }
    return false;
}

export function buildConfigArgs(
    instance: C.DriverInstanceConfig,
    rt: CodexTurnRuntime,
    keepWebSearch?: boolean,
): string[] {
    const out: string[] = [];
    const addCfg = (k: string, v: string) => {
        const re = new RegExp(`^${k}\\s*=`, "u");
        if (!rt.cfgVals.some((x) => re.test(x.trim()))) out.push("-c", `${k}=${JSON.stringify(v)}`);
    };
    if (rt.mode === "devshell-strict") {
        const disabled = new Set(collectFlagValues(instance.args, "--disable"));
        for (const f of CODEX_STRICT_DISABLED_FEATURES)
            if (!disabled.has(f)) out.push("--disable", f);
        if (keepWebSearch === false) addCfg("web_search", "disabled");
    }
    if (rt.reqSandbox === undefined) addCfg("sandbox_mode", rt.policy.sandboxMode);
    addCfg("approval_policy", rt.policy.approvalPolicy);
    if (rt.effort) addCfg("model_reasoning_effort", rt.effort);

    if (rt.mcp) {
        const prefix = `mcp_servers.${tomlKey(rt.mcp.serverName)}`;
        const pushMcp = (k: string, v: string) =>
            out.push("-c", `${prefix}.${k}=${JSON.stringify(v)}`);
        pushMcp("url", rt.mcp.endpointUrl);
        pushMcp("bearer_token_env_var", CODEX_MCP_TOKEN_ENV_VAR);
        const headers = Object.entries(rt.mcp.headers ?? {}).filter(
            ([n]) => n.toLowerCase() !== "authorization",
        );
        if (!headers.some(([n]) => n.toLowerCase() === "x-harness-tool-exposure"))
            headers.push(["x-harness-tool-exposure", rt.mcp.exposureMode ?? "deferred-proxy"]);
        for (const [k, v] of headers) pushMcp(`http_headers.${tomlKey(k)}`, v);
    }
    return out;
}
