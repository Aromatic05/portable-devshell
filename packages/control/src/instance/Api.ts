import type { InstanceRegistry } from "./Registry.js";
export type { InstanceRegistry } from "./Registry.js";
import type {
    ControlConfig,
    ControlMcpAuthConfig,
    InstanceCreateResult,
    InstanceCreateSchema,
    InstanceCreateSummary,
    JsonValue,
} from "@portable-devshell/shared";

import type { ObjectRegistry } from "../object/Api.js";
export type { ReverseCredentials } from "./reverse/Credentials.js";
export type {
    DelegatedInstancePolicy,
    InstanceManageOperation,
    InstanceManageScope,
} from "./Access.js";

export interface InstanceMcpRuntimePort {
    registerInstance(instance: string, auth: ControlMcpAuthConfig): void;
    unregisterInstance(instance: string): void;
    retireMcpApp(instance: string): Promise<void>;
}
import type { InstanceCreateCoordinator } from "./editor/create/index.js";
import type { InstanceEditorCoordinator } from "./editor/index.js";
import type { WorkspaceEnvStore } from "./env/Store.js";
export type { InstanceCreateCoordinator, InstanceEditorCoordinator };
export type { WorkspaceEnvStore };

export interface InstanceCreatePort {
    createInstance(params?: JsonValue): Promise<InstanceCreateResult>;
    getSchema(): InstanceCreateSchema;
    validateDraft(params?: JsonValue): InstanceCreateSummary;
}

export interface InstanceEditorPort {
    listCleanupDebts(): Promise<Array<Record<string, string>>>;
    reconcileCleanupDebt(instance?: string): Promise<void>;
    deleteInstance(params?: JsonValue): Promise<JsonValue>;
    disableInstance(params?: JsonValue): Promise<JsonValue>;
    enableInstance(params?: JsonValue): Promise<JsonValue>;
    updateInstanceConfig(params?: JsonValue): Promise<JsonValue>;
}

export interface InstanceConfigControlObjectOptions {
    configuredInstances?: () => readonly ControlConfig["instances"][number][];
    create?: InstanceCreatePort;
    editor?: InstanceEditorPort;
    envStore?: WorkspaceEnvStore;
    objectRegistry: ObjectRegistry;
    registry: InstanceRegistry;
}
