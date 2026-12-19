import type {
    CodeDescribeRequest,
    CodeDescribeResult,
    CodeEvalRequest,
    CodeEvalResult,
    CodeLogEntry,
    ControlConfig,
    Endpoint,
    JsonValue,
} from "@portable-devshell/shared";

import type { ContextApi } from "../context/Api.js";
import type { ExtensionControlPort } from "../extension/Api.js";
import type { InstanceCreatePort, InstanceEditorPort, InstanceRegistry } from "../instance/Api.js";
import type { ToolCallRegistry } from "../toolcall/Api.js";
import type { ObjectDispatcher } from "./core/Dispatcher.js";
import type { RevocationLeaseManager } from "./core/Lease.js";
import type { SpaceProjection } from "./core/Projection.js";
import type { ObjectRegistry } from "./core/Registry.js";
import type { ObjectAuthAuditEvent } from "./Types.js";

export type * from "./Types.js";
export type * from "./core/Registry.js";
export type * from "./core/Projection.js";
export type * from "./core/Dispatcher.js";
export type * from "./core/Lease.js";
export type * from "./route/ObjectRoute.js";
export type * from "./route/CodeRoute.js";
export type * from "./sandbox/TargetRouting.js";
export type {
    StreamEvent,
    StreamNode,
    StreamReadOptions,
    StreamReadResult,
    StreamRetention,
} from "./core/Storage.js";

export interface CreateObjectCoreOptions {
    readonly database?: string;
    readonly historyLimit?: number;
    readonly onAuthAudit?: (event: ObjectAuthAuditEvent) => void;
}

export interface ObjectCoreRuntime {
    readonly dispatcher: ObjectDispatcher;
    readonly leases: RevocationLeaseManager;
    readonly projection: SpaceProjection;
    readonly registry: ObjectRegistry;
    dispose(): void;
}

export type CodeAudience = "model" | "native";
export type CodeObjectScopeLevel = "control" | "instance";

export interface CodeExecutionPrincipal {
    readonly allowedExtensions?: readonly string[];
    readonly audience: CodeAudience;
    readonly autoRemote?: boolean;
    readonly ctxId?: string;
    readonly instance?: string;
    readonly localOwner: boolean;
    readonly requestId: string;
    /** Caller ToolCall context id forwarded to Worker tool calls (may differ from Control Context Registry `ctxId`, e.g. standalone `cli` peer host). */
    readonly toolCtxId?: string;
    readonly workingDirectory?: string;
    readonly workspace?: string;
}

export interface CodeMethodDescriptor {
    readonly audiences: readonly CodeAudience[];
    readonly description?: string;
    readonly example?: string;
    readonly inputSchema: JsonValue;
    readonly name: string;
    readonly outputSchema?: JsonValue;
    readonly requiresWorkspace?: boolean;
    readonly summary: string;
}

export interface CodeObjectDescriptor {
    readonly callable?: boolean;
    readonly callableExample?: string;
    readonly callableInterface?: string;
    readonly callableSignature?: string;
    readonly extensionId?: string;
    readonly handleMethods?: readonly CodeMethodDescriptor[];
    readonly id: string;
    readonly methods: readonly CodeMethodDescriptor[];
    readonly requiresWorkspace?: boolean;
    readonly scopeLevel: CodeObjectScopeLevel;
    readonly summary: string;
}

export interface CodeInstanceTargetResolution {
    readonly instance: string;
    readonly workspace?: string;
}

export interface CodeMethodInvocationContext extends CodeExecutionPrincipal {
    readonly deadlineMs?: number;
    /** Immutable entry instance of the originating Context (never overwritten by remote handle targets). */
    readonly entryInstance?: string;
    /** Authoritative stable UUID of the target instance (when resolved by Control). */
    readonly instanceId?: string;
    readonly parentCallId: string;
    readonly remoteAccess?: boolean;
    readonly resolveInstanceTarget?: (
        target: string,
        options?: { autoAttach?: boolean },
    ) => Promise<CodeInstanceTargetResolution | undefined>;
    readonly signal: AbortSignal;
}

export interface CodeObjectProvider {
    describe(principal: CodeExecutionPrincipal, instance?: string): readonly CodeObjectDescriptor[];
    describeGlobal(): readonly CodeObjectDescriptor[];
    invoke(
        objectId: string,
        method: string,
        input: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue | undefined>;
    openHandle?(
        objectId: string,
        target: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<string>;
    invokeHandle?(
        objectId: string,
        handleId: string,
        method: string,
        input: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue | undefined>;
    closeHandle?(objectId: string, handleId: string): Promise<void>;
    owns(objectId: string, principal: CodeExecutionPrincipal, instance?: string): boolean;
}

export interface CodeEvalOptions {
    readonly onLog?: (entry: CodeLogEntry) => void;
    readonly principal: CodeExecutionPrincipal;
    readonly signal?: AbortSignal;
}

export interface CodePort {
    describe(request: CodeDescribeRequest, principal: CodeExecutionPrincipal): CodeDescribeResult;
    eval(request: CodeEvalRequest, options: CodeEvalOptions): Promise<CodeEvalResult>;
    larkGrammar?(): string;
}

export interface CodeRuntime extends CodePort {
    registerProvider(provider: CodeObjectProvider): () => void;
}

export interface CodeServiceOptions {
    readonly config?: () => ControlConfig;
    readonly contexts?: ContextApi;
    readonly endpoint?: Endpoint;
    readonly instances?: InstanceRegistry;
    readonly limits?: Partial<QuickJsEngineLimits>;
    readonly objectCore?: ObjectCoreRuntime;
    readonly providers?: readonly CodeObjectProvider[];
}

export interface ControlCodeObjectProviderOptions {
    readonly config?: () => ControlConfig;
    readonly contexts?: ContextApi;
    readonly endpoint: Endpoint;
    readonly extensionControl?: ExtensionControlPort;
    readonly instanceCreate?: InstanceCreatePort;
    readonly instanceEditor?: InstanceEditorPort;
    readonly instances: InstanceRegistry;
    readonly objectCore?: ObjectCoreRuntime;
}

export interface ToolCallCodeObjectProviderOptions {
    readonly endpoint: Endpoint;
    readonly toolRegistry: ToolCallRegistry;
}

export interface QuickJsEngineLimits {
    readonly maxConcurrentCalls: number;
    readonly maxLogBytes: number;
    readonly maxMemoryBytes: number;
    readonly maxQueuedCalls: number;
    readonly maxStackBytes: number;
    readonly maxSyncCpuMs?: number;
    readonly maxTimeoutMs: number;
    readonly maxValueBytes: number;
    readonly defaultTimeoutMs: number;
}

export interface CreateCodeRuntimeOptions extends ControlCodeObjectProviderOptions {
    readonly limits?: Partial<QuickJsEngineLimits>;
    readonly providers?: readonly CodeObjectProvider[];
    readonly toolRegistry: ToolCallRegistry;
}
