import type {
    ToolCallHooks,
    ToolCallPipelineDescription,
    ToolCallQuery,
    ToolCallRecord,
    ToolCallRegistration,
    ToolCallTraceObserver,
    ToolDefinition,
} from "@portable-devshell/shared";
import type { ToolCallTraceHub } from "./Trace.js";

export interface ToolCallControlObjectsOptions {
    readonly describePipeline: (instance?: string) => ToolCallPipelineDescription;
    readonly hub: ToolCallTraceHub;
    readonly readToolCalls?: (
        instance: string,
        query?: ToolCallQuery,
        signal?: AbortSignal,
    ) => Promise<readonly ToolCallRecord[]>;
}

export interface ToolCallDefinitionEntry {
    definition: ToolDefinition;
    scope: string;
}

export interface ToolCallDefinitionRegistration {
    replace(definitions: readonly ToolDefinition[]): void;
    dispose(): void;
}

export interface InstanceToolCatalogSource {
    readonly config: {
        readonly disabledExtensions?: readonly string[];
        readonly mcpEnabled: boolean;
        readonly name: string;
    };
    readonly toolCallHooks: ToolCallHooks;
    readonly toolDefinitions: {
        register(definitions: readonly ToolDefinition[]): ToolCallDefinitionRegistration;
        list(): readonly ToolDefinition[];
        get?(toolName: string): ToolDefinition | undefined;
        onChange?(listener: () => void): () => void;
    };
}

export interface ToolCallRegistry extends ToolCallRegistration {
    bind(options: {
        changes: { onChange(listener: () => void): () => void };
        instances: {
            list(): readonly InstanceToolCatalogSource[];
            onAdding(install: (instance: InstanceToolCatalogSource) => () => void): () => void;
        };
    }): () => void;
    register(scope: string, definitions: readonly ToolDefinition[]): ToolCallDefinitionRegistration;
    registerAll(definitions: readonly ToolDefinition[]): ToolCallDefinitionRegistration;
    list(
        instance: string,
        options?: { readonly includeDisabledMcp?: boolean },
    ): readonly ToolCallDefinitionEntry[];
    listAll(): readonly ToolCallDefinitionEntry[];
    describePipeline?(instance?: string): ToolCallPipelineDescription;
    get(instance: string, toolName: string): ToolCallDefinitionEntry | undefined;
    onCatalogChange(listener: () => void): () => void;
    registerTraceObserver?(observer: ToolCallTraceObserver): () => void;
    revision(instance: string): string;
    refreshCatalog?(): void;
}
