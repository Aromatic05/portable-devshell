export {
    hasExplicitAgentTaskCursor,
    prepareAgentModelToolInput,
} from "./projection/InputPreparation.js";
export { projectAgentModelToolResult } from "./projection/ResultRenderers.js";
export { clipRawFileRead } from "./projection/RawFileRead.js";
export {
    modelToolsUseTaskHandles,
    projectAgentModelTools,
    readInputHints,
} from "./projection/SchemaProjection.js";
export {
    AGENT_TOOL_SPECS,
    isAgentCodeModeEnabled,
    isAgentRemoteEnabled,
    summarizeFileEditOperations,
    toolSupportsRemoteInstance,
    toolSupportsTaskHandles,
    type AgentModelToolDefinitionLike,
    type AgentModelToolProjectionOptions,
    type AgentModelToolResultProjectionOptions,
    type AgentToolDefinitionLike,
    type AgentToolSpec,
    type CompactToolDescriptionSpec,
    type FileEditOperationsSummary,
    type PrepareAgentModelToolInputOptions,
    type SummarizeFileEditOperationsOptions,
} from "./projection/ToolSpecs.js";
