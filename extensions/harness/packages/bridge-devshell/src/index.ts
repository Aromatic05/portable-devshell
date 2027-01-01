export {
    DevShellPool,
    type CallProjectedToolOptions,
    type DevShellPoolOptions,
    type ExecTarget,
} from "./DevShellPool.js";
export {
    WorkerManagedProcess,
    normalizeWorkerEnv,
    type WorkerSpawnOptions,
} from "./WorkerProcess.js";
export {
    ControlOfflineError,
    InstanceAccessDeniedError,
    ToolUnavailableError,
    isAbortError,
    isControlOfflineError,
    waitWithAbort,
    waitWithTimeout,
} from "./Errors.js";
export {
    buildMergedProcessEnv,
    execLocalCommand,
    formatShellCommand,
    serializeRemoteEnv,
    shellQuoteArg,
    type ExecCommandOptions,
    type ExecCommandResult,
} from "./LocalExec.js";
export {
    BRIDGE_CODE_EVAL_TOOL,
    BRIDGE_INSTANCE_LIST_TOOL,
    BRIDGE_TOOL_PREFIX,
    assertInstanceAllowed,
    formatProjectedToolResult,
    fromBridgeToolName,
    prepareProjectedToolInput,
    projectToolsForTarget,
    resolveEffectiveAllowedInstances,
    toBridgeToolName,
    type DevShellInstanceInfo,
    type DevShellTarget,
    type ProjectedToolDefinition,
    type ProjectedToolResult,
} from "./ToolProjection.js";
export {
    AgentTaskHandleRegistry,
    type TerminalAttachment,
    type TerminalOpenInput,
    type TerminalSessionDescriptor,
    type TerminalStreamMessage,
    type TerminalTransport,
} from "@portable-devshell/shared";
