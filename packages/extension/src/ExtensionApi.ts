import type {
    ExtensionJsonValue,
    ExtensionPoint,
    ExtensionPointDeclaration,
} from "./ExtensionCore.js";
import type { ExtensionArtifactCapability } from "./domain/artifact.js";
import type { ExtensionAssetCapability } from "./domain/asset.js";
import type { ExtensionDatabaseCapability } from "./domain/database.js";
import type {
    ExtensionConfigChange as ExtensionConfigChangeContract,
    ExtensionConfigStore,
    ExtensionCoreConfigCapability,
} from "./domain/config.js";
import type {
    ExtensionContextEnvironmentRetiredEvent,
    ExtensionContextObserveCapability,
} from "./domain/context.js";
import type {
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceGenerationRetiredEvent,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
} from "./domain/instance.js";
import type { ToolCallHistoryCapability } from "./domain/toolcall.js";
import type { ExtensionObjectCapability } from "./domain/object.js";
import type { ExtensionProcessCapability } from "./domain/process.js";
import type { ExtensionSecretCapability } from "./domain/secret.js";
import type {
    ExtensionWorkerDelegateCapability,
    ExtensionWorkerExecuteCapability,
    ExtensionWorkerProcessCapability,
} from "./domain/worker.js";

export interface ExtensionErrorOptions {
    readonly code: string;
    readonly details?: ExtensionJsonValue;
    readonly message: string;
    readonly retryable?: boolean;
}

/** Public structured error that preserves an Extension-owned protocol code across the sandbox boundary. */
export class ExtensionError extends Error {
    readonly code: string;
    readonly details?: ExtensionJsonValue;
    readonly retryable: boolean;

    constructor(options: ExtensionErrorOptions) {
        super(options.message);
        this.name = "ExtensionError";
        this.code = requireExtensionErrorCode(options.code);
        this.details = options.details;
        this.retryable = options.retryable ?? false;
    }
}

export type ExtensionConfigChange = ExtensionConfigChangeContract;

/** Persistent Config owned by this Extension identity. */
export interface ExtensionConfig extends ExtensionConfigStore {}

export interface ExtensionPaths {
    /** Immutable directory containing the selected Extension generation. */
    codeDirectory: string;
    /** Persistent Extension-owned data shared across generations. */
    dataDirectory: string;
    /** Ephemeral directory owned by one activation incarnation; changes across reloads. */
    runtimeDirectory: string;
    /** Mutable Extension state shared across generations. */
    stateDirectory: string;
}

export interface ExtensionLogger {
    debug(message: string, details?: ExtensionJsonValue): void;
    error(message: string, details?: ExtensionJsonValue): void;
    info(message: string, details?: ExtensionJsonValue): void;
    warn(message: string, details?: ExtensionJsonValue): void;
}

/** Capabilities supplied by Control to an activated Extension generation. */
export interface ExtensionCapabilities {
    readonly artifacts?: ExtensionArtifactCapability;
    readonly assets?: ExtensionAssetCapability;
    readonly database?: ExtensionDatabaseCapability;
    readonly configCore?: ExtensionCoreConfigCapability;
    readonly contextObserve?: ExtensionContextObserveCapability;
    readonly instanceEventPublish?: ExtensionInstanceEventPublishCapability;
    readonly instanceManage?: ExtensionInstanceManageCapability;
    readonly instanceObserve?: ExtensionInstanceObserveCapability;
    readonly objects?: ExtensionObjectCapability;
    readonly processes?: ExtensionProcessCapability;
    readonly secrets?: ExtensionSecretCapability;
    readonly toolCallHistory?: ToolCallHistoryCapability;
    /** Controlled Worker execution whose tool transcript is owned by the delegating Extension. */
    readonly workerDelegate?: ExtensionWorkerDelegateCapability;
    readonly workerExecute?: ExtensionWorkerExecuteCapability;
    readonly workerProcesses?: ExtensionWorkerProcessCapability;
}

export interface ExtensionContext {
    readonly capabilities: ExtensionCapabilities;
    readonly config?: ExtensionConfig;
    readonly generation: string;
    readonly id: string;
    readonly logger: ExtensionLogger;
    readonly paths: ExtensionPaths;
    readonly version: string;
    register<Declaration extends ExtensionPointDeclaration, Binding>(
        point: ExtensionPoint<Declaration, Binding>,
        id: string,
        binding: NoInfer<Binding>,
    ): void;
}

export interface ExtensionModule {
    activate(context: ExtensionContext): Promise<void> | void;
    /** Extension-owned graceful cleanup only; host-managed resources are reclaimed independently. */
    deactivate?(): Promise<void> | void;
    /** Observe terminal cleanup of one Context attachment; host resources are independently owned. */
    contextEnvironmentRetired?(
        event: ExtensionContextEnvironmentRetiredEvent,
    ): Promise<void> | void;
    /** Gracefully release Extension-owned state before one Instance runtime generation is reclaimed. */
    instanceGenerationRetired?(
        event: ExtensionInstanceGenerationRetiredEvent,
    ): Promise<void> | void;
}

function requireExtensionErrorCode(value: string): string {
    if (/^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)+$/u.test(value))
        return value;
    throw new TypeError(
        "Extension error code must be a namespaced identifier.",
    );
}
