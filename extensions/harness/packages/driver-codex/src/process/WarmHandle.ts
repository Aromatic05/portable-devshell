import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

export const CODEX_MCP_TOKEN_ENV_VAR = "DEVSHELL_HARNESS_MCP_TOKEN";
export const CODEX_MCP_TOOL_PREFIX = "mcp__devshell_harness__";
export const CODEX_MODES = ["plan", "supervised", "workspace-auto", "full-auto"] as const;
export const CODEX_REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export const CODEX_STRICT_DISABLED_FEATURES: readonly string[] = [
    "shell_tool",
    "unified_exec",
    "multi_agent",
    "browser_use",
    "computer_use",
    "image_generation",
    "sleep_tool",
];

export const CODEX_DEFAULT_SLASH_COMMANDS: readonly C.SlashCommandDescriptor[] = (
    [
        ["compact", "Compact conversation history to free context"],
        ["review", "Review changes in the current workspace"],
        ["plan", "Switch to planning mode before editing files"],
        ["init", "Initialize repository instructions (AGENTS.md)"],
    ] as const
).map(([name, description]) => ({ name, description, source: "provider" }));

export const CODEX_DEFAULT_MODEL_DESCRIPTORS: readonly C.ModelDescriptor[] = (
    [
        ["gpt-5.4", "GPT-5.4", 400_000],
        ["gpt-5.3-codex", "GPT-5.3 Codex", 400_000],
        ["o3", "o3", 200_000],
    ] as const
).map(([id, label, contextWindow]) => ({
    id,
    label,
    contextWindow,
    reasoningLevels: CODEX_REASONING_LEVELS,
    defaultEffort: "medium",
    supportsVision: true,
}));

export const CODEX_DRIVER_CAPABILITIES: C.DriverCapabilities = {
    streaming: true,
    thinking: true,
    resume: true,
    steer: true,
    followUp: true,
    fork: false,
    rollbackConversation: false,
    approvalInterception: true,
    mcpInjection: true,
    disableBuiltinTools: true,
    modelSelection: true,
    reasoningEffort: true,
    planMode: true,
    availableCommands: true,
    vision: true,
};

export const CODEX_INIT_PARAMS = {
    clientInfo: { name: "portable-devshell-harness", version: "0.1.0" },
    capabilities: { experimentalApi: true },
} as const;

export const asRec = (v: unknown): Record<string, unknown> | undefined =>
    Core.isRecord(v) ? v : undefined;

export const extractNestedId = (raw: unknown, nestedKey: string, flatKey: string) => {
    const rec = asRec(raw);
    return rec
        ? (Core.asString(asRec(rec[nestedKey])?.id) ??
              Core.asString(rec[flatKey]) ??
              Core.asString(rec.id))
        : undefined;
};

export const buildTurnResult = (
    status: Core.DriverTurnResult["status"],
    f: {
        error?: string;
        assistantText?: string;
        externalSessionId?: string;
        tokenUsage?: C.TokenUsage;
        rateLimitResetAt?: string;
    },
): Core.DriverTurnResult => ({
    status,
    ...Core.compactObj({ ...f, assistantText: f.assistantText || undefined }),
});

export class WarmCodexProcessHandle extends Core.BaseWarmCliHandle {
    codexThreadId?: string;
    resolvedThreadModel?: string;
    lastTotalUsage?: C.TokenUsage;
    spawnErrCode?: string;
    onProcessExit?: (ev: { readonly error?: Error; readonly detail?: string }) => void;

    constructor(
        child: Core.ManagedChildProcess,
        readonly rpc: Core.StdioJsonRpcClient,
        abortGraceMs: number,
        stderrLimit = 16_384,
    ) {
        super(child, abortGraceMs, stderrLimit);
        child.once("error", (error) => {
            this.exited = true;
            this.spawnErrCode = (error as NodeJS.ErrnoException).code;
            this.rpc.close(error);
            this.onProcessExit?.({ error });
        });
        child.once("close", (code, sig) => {
            this.exited = true;
            const detail = this.formatExit("Codex app-server", code, sig);
            this.rpc.close(new Error(detail));
            this.onProcessExit?.({ detail });
        });
    }

    detachTurnHandlers(): void {
        this.onProcessExit = undefined;
        this.rpc.setNotificationHandler(() => {});
        this.rpc.setRequestHandler(async (m) => {
            throw new Core.JsonRpcError(-32601, `Method not found: ${m}`);
        });
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.detachTurnHandlers();
        this.rpc.close();
        this.terminateIfRunning();
    }
}
