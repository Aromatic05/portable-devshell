import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_DRIVER_CAPABILITIES: C.DriverCapabilities = {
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

export const PROFILE_MODES: Readonly<Record<C.ApprovalProfile, readonly string[]>> = {
    plan: ["plan"],
    supervised: ["default", "ask"],
    "workspace-auto": ["auto_edit", "accept-edits", "acceptEdits", "accept_edits"],
    "full-auto": ["auto", "yolo", "bypass-permissions", "bypassPermissions"],
};

export type AcpChoice = { id: string; name?: string; description?: string; contextWindow?: number };
export type AcpConfigOpt = {
    id: string;
    category?: string;
    currentValue?: string;
    options: readonly AcpChoice[];
};
export type AcpSessionState = {
    currentModelId?: string;
    availableModels: readonly AcpChoice[];
    hasModelsField: boolean;
    currentModeId?: string;
    availableModes: readonly string[];
    configOptions: readonly AcpConfigOpt[];
};
export type AcpToolId = { toolName: string; source: C.ToolCallSource; summary: string };
export type ToolTrack = {
    identity: AcpToolId;
    started: boolean;
    startedAt?: number;
    ended: boolean;
    progress: string;
    planSig?: string;
};

export const EMPTY_STATE: AcpSessionState = {
    availableModels: [],
    hasModelsField: false,
    availableModes: [],
    configOptions: [],
};

export function pickRec(obj: unknown, ...keys: string[]): Record<string, unknown> | undefined {
    if (!Core.isRecord(obj)) return undefined;
    for (const k of keys) if (Core.isRecord(obj[k])) return obj[k];
    return undefined;
}

export const findCfg = (opts: readonly AcpConfigOpt[], ...names: string[]) =>
    opts.find(
        (o) => (o.category !== undefined && names.includes(o.category)) || names.includes(o.id),
    );

export const emitNotice = (
    ctx: Core.DriverTurnContext,
    level: "info" | "warning",
    text: string,
): void => ctx.emit({ type: "notice", level, text });

export class WarmAcpProcessHandle extends Core.BaseWarmCliHandle {
    sessionId?: string;
    canSteer = false;
    supportsImagePrompt = false;
    agentCapabilities: Record<string, unknown> = {};
    sessionState: AcpSessionState = EMPTY_STATE;
    currentModeId?: string;
    onProcessExit?: (error: Error) => void;

    constructor(
        child: Core.ManagedChildProcess,
        readonly rpc: Core.StdioJsonRpcClient,
        public isAgySession: boolean,
        abortGraceMs: number,
    ) {
        super(child, abortGraceMs);
        const fail = (err: Error): void => {
            this.exited = true;
            this.onProcessExit?.(err);
            this.rpc.close(err);
        };
        child.once("error", fail);
        child.once("close", (code, sig) =>
            fail(new Error(this.formatExit("ACP process", code, sig))),
        );
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.onProcessExit = undefined;
        this.rpc.close();
        this.terminateIfRunning();
    }
}

export class TurnState {
    readonly abortCtrl = new AbortController();
    readonly tools = new Map<string, ToolTrack>();
    readonly seg: [number, number] = [0, 0];
    readonly dirty: [boolean, boolean] = [false, false];
    readonly steers: Array<Promise<unknown>> = [];
    promptInFlight = false;
    assistantText = "";
    tokenUsage?: C.TokenUsage;
    turnUsage?: C.TokenUsage;
    contextUsed?: number;
    contextWindow?: number;
    emittedContextWindow?: number;
    aborted = false;
    suppress = false;
    pendingApprovals = 0;
    hasBackgroundWork = false;
    idle?: (pause?: boolean) => void;

    get hasActiveWork(): boolean {
        if (this.pendingApprovals > 0 || this.hasBackgroundWork) return true;
        for (const t of this.tools.values()) if (t.started && !t.ended) return true;
        return false;
    }

    constructor(
        readonly handle: WarmAcpProcessHandle,
        readonly ctx: Core.DriverTurnContext,
        readonly inst: C.DriverInstanceConfig,
        readonly cwd: string,
        readonly execMode: Core.DriverTurnContext["thread"]["executionMode"],
        readonly mcp: Core.DriverMcpInjection | undefined,
        readonly profile: C.ApprovalProfile | undefined,
        readonly homeDir?: string,
    ) {}
}
