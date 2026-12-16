import type { ToolCallRegistry } from "./Api.js";
import {
    ToolCallRegistryState,
    type ToolCallRegistryOptions,
} from "./Registry.js";

export { installInstanceToolDefinitions } from "./Registry.js";
export type {
    InstallInstanceToolDefinitionsOptions,
    ToolCallRegistryOptions,
} from "./Registry.js";
export type { InstanceToolCatalogSource } from "./Api.js";

export function createToolCallRegistry(
    options?: ToolCallRegistryOptions,
): ToolCallRegistry {
    return new ToolCallRegistryState(options);
}
