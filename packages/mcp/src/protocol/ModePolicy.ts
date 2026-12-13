import type { ControlMcpContextMode } from "@portable-devshell/shared";

export type McpResultFormat = "structured" | "lightweight";

export const DEFAULT_LIGHTWEIGHT_MAX_SYNC_WAIT_MS = 45_000;

export interface McpModePolicy {
    readonly mode: ControlMcpContextMode;
    /** Whether clients must explicitly pass `ctxId` on non-bootstrap tool calls. */
    readonly requiresExplicitContextId: boolean;
    /** Whether this mode runs without a Context (stateless execution). */
    readonly stateless: boolean;
    /** External session/conversation metadata key used to bind Context authority. */
    readonly externalBindingKind?: string;
    /** Whether `ctxId` is hidden from model-facing tool schemas and results. */
    readonly hideContextId: boolean;
    /** Whether stray client-supplied `ctxId` arguments are stripped before dispatch. */
    readonly stripClientCtxId: boolean;
    /** Whether this mode allows MCP App UI resources and widgets. */
    readonly appEnabled: boolean;
    /** Whether this mode uses the lightweight tool catalog (no MCP App, outputSchema, or _meta). */
    readonly lightweight: boolean;
    /** Whether model-facing tool schemas expose provenance fields (`purpose`, `explanation`). */
    readonly exposeProvenance: boolean;
    /** Wire format for `tools/call` responses (`"structured"` vs `"lightweight"`). */
    readonly resultFormat: McpResultFormat;
    /** Default `resultDetail` injected on `file_edit` calls when omitted by the caller. */
    readonly defaultFileEditResultDetail?: "diff" | "summary";
    /** Default soft cap on synchronous tool wait durations to stay safely inside ~60s MCP client deadlines. */
    readonly defaultMaxSyncWaitMs?: number;
    /** Server-level MCP `instructions` advertised during initialization. */
    readonly instructions: string;
}

export const MCP_MODE_POLICIES: Readonly<
    Record<ControlMcpContextMode, McpModePolicy>
> = {
    "openai-session": {
        mode: "openai-session",
        requiresExplicitContextId: false,
        stateless: false,
        externalBindingKind: "openai/session",
        hideContextId: true,
        stripClientCtxId: true,
        appEnabled: true,
        lightweight: false,
        exposeProvenance: true,
        resultFormat: "structured",
        instructions:
            "Call environ_info with the user's absolute workspace path before other tools. The client session binds the Context automatically; do not pass ctxId.",
    },
    "agy-session": {
        mode: "agy-session",
        requiresExplicitContextId: false,
        stateless: false,
        externalBindingKind: "antigravity.google/conversation_id",
        hideContextId: true,
        stripClientCtxId: true,
        appEnabled: false,
        lightweight: true,
        exposeProvenance: false,
        resultFormat: "lightweight",
        defaultFileEditResultDetail: "diff",
        defaultMaxSyncWaitMs: DEFAULT_LIGHTWEIGHT_MAX_SYNC_WAIT_MS,
        instructions:
            "Call environ_info with the user's absolute workspace path before other tools. The client conversation binds the Context automatically; do not pass ctxId. Results are available as text; no MCP App.",
    },
    explicit: {
        mode: "explicit",
        requiresExplicitContextId: true,
        stateless: false,
        hideContextId: false,
        stripClientCtxId: false,
        appEnabled: false,
        lightweight: true,
        exposeProvenance: false,
        resultFormat: "lightweight",
        defaultFileEditResultDetail: "diff",
        defaultMaxSyncWaitMs: DEFAULT_LIGHTWEIGHT_MAX_SYNC_WAIT_MS,
        instructions:
            "Call environ_info with the user's absolute workspace path. Retain the returned ctxId and pass it to subsequent context-bound tools. No MCP App.",
    },
    stateless: {
        mode: "stateless",
        requiresExplicitContextId: false,
        stateless: true,
        hideContextId: true,
        stripClientCtxId: true,
        appEnabled: false,
        lightweight: true,
        exposeProvenance: false,
        resultFormat: "lightweight",
        defaultFileEditResultDetail: "diff",
        defaultMaxSyncWaitMs: DEFAULT_LIGHTWEIGHT_MAX_SYNC_WAIT_MS,
        instructions:
            "Call bash_run, file_read, file_edit, file_glob, file_grep and task_input, task_inspect, task_manage directly using absolute Worker paths. bash_run and task_manage create require absolute cwd. Use returned cursors and task IDs for follow-up calls. No workspace initialization or ctxId.",
    },
};

export function getMcpModePolicy(mode: ControlMcpContextMode): McpModePolicy {
    return MCP_MODE_POLICIES[mode];
}

export function resolveMcpMaxSyncWaitMs(
    mode: ControlMcpContextMode,
    explicit?: number,
    env: NodeJS.ProcessEnv = process.env,
): number | undefined {
    if (explicit !== undefined) {
        if (!Number.isSafeInteger(explicit) || explicit < 0) {
            throw new TypeError("MCP maxSyncWaitMs must be a non-negative safe integer.");
        }
        return explicit === 0 ? undefined : explicit;
    }
    const raw = env.DEVSHELL_MCP_MAX_SYNC_WAIT_MS?.trim();
    if (raw !== undefined && raw.length > 0 && /^\d+$/u.test(raw)) {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isSafeInteger(parsed)) {
            return parsed === 0 ? undefined : parsed;
        }
    }
    return MCP_MODE_POLICIES[mode].defaultMaxSyncWaitMs;
}
