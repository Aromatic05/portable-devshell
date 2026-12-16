import type {
    ToolCallHooks,
    ToolCallRegistration,
    ToolDefinition,
} from "@portable-devshell/shared";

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
    register(
        scope: string,
        definitions: readonly ToolDefinition[],
    ): ToolCallDefinitionRegistration;
    registerAll(
        definitions: readonly ToolDefinition[],
    ): ToolCallDefinitionRegistration;
    list(
        instance: string,
        options?: { readonly includeDisabledMcp?: boolean },
    ): readonly ToolCallDefinitionEntry[];
    listAll(): readonly ToolCallDefinitionEntry[];
    get(
        instance: string,
        toolName: string,
    ): ToolCallDefinitionEntry | undefined;
    onCatalogChange(listener: () => void): () => void;
    revision(instance: string): string;
    refreshCatalog?(): void;
}
