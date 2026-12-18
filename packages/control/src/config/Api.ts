// Types shared with Control domains that consume Config services.
import type { ConfigEditorCoordinator } from "./editor/index.js";

export type {
    ConfigDomainDefinition,
    ConfigPathPermission,
    ConfigRegistry,
} from "./domain/Registry.js";
export type { ConfigDomainStatePort } from "./domain/Controller.js";
export type { ConfigRuntimeChangeSet, ControlConfigMutationRunner } from "./engine/Api.js";
export type { ConfigChangeStream, ConfigDomainSchemaProvider, ConfigEditorPort } from "./Route.js";
export type { ConfigEditorCoordinator };
