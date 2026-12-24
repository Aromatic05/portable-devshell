import {
    Input,
    deriveLegacyInstanceUuid,
    type ControlConfig,
    type ControlInstanceConfig,
    type Endpoint,
} from "@portable-devshell/shared";
import type { ContextApi } from "../context/Api.js";
import type { ExtensionControlPort } from "../extension/Api.js";
import type { InstanceCreatePort, InstanceEditorPort, InstanceRegistry } from "../instance/Api.js";
import type { ToolCallRegistry } from "../toolcall/Api.js";
import type {
    CodeObjectProvider,
    CodePort,
    ObjectCoreRuntime,
    QuickJsEngineLimits,
} from "./Api.js";
import { ObjectDispatcher } from "./core/Dispatcher.js";
import { RevocationLeaseManager } from "./core/Lease.js";
import { SpaceProjection } from "./core/Projection.js";
import { ObjectRegistry, type StateNode } from "./core/Registry.js";
import { ObjectStorage, StreamNode } from "./core/Storage.js";
import {
    createControlCodeObjectProvider,
    createObjectCoreCapabilityProvider,
} from "./route/Providers.js";
import { CodeService } from "./sandbox/Eval.js";
import { createCodeTargetRouting } from "./sandbox/TargetRouting.js";
import type { ObjectAuthAuditEvent, ObjectDefinition } from "./Types.js";

export {
    CONTROL_ROOT_UUID,
    ObjectError,
    buildInvocationPrincipal,
    downgradeOwnerPrincipal,
    hasOwnerRootAuthority,
    isOwnerPrincipal,
    ownerPrincipalFromControlSubject,
} from "./Types.js";
export { ObjectRegistry, statelessContextIdForInstance } from "./core/Registry.js";
export { SpaceProjection } from "./core/Projection.js";
export {
    ObjectDispatcher,
    evaluateCapabilityMethodAccess,
    parseObjectPath,
} from "./core/Dispatcher.js";
export { RevocationLeaseManager } from "./core/Lease.js";
export {
    attachObjectChangeStream,
    attachStreamNode,
    createObjectRouteModule,
    registerControlObjects,
    registerEventStreams,
} from "./route/ObjectRoute.js";
export { createCodeRouteModule } from "./route/CodeRoute.js";
export { installCodeTools } from "./sandbox/Tool.js";
export {
    buildCapabilityObjectDefinition,
    parseWorkerMethod,
    syncWorkerCapabilities,
} from "./route/Providers.js";

export function createMemoryStreamNode(path: string, maxEntries = 200): StreamNode {
    return new StreamNode(new ObjectStorage(":memory:"), path, `mem:${path}`, {
        maxAgeMs: 24 * 60 * 60 * 1000,
        maxBytes: 4 * 1024 * 1024,
        maxEntries,
    });
}

export const extensionCapabilityObjectPath = (extensionId: string, capabilityId: string): string =>
    capabilityId === extensionId
        ? `/extensions/${extensionId}`
        : `/extensions/${extensionId}/${capabilityId}`;

const m = (
    name: string,
    visibility: import("./Types.js").ObjectMethodDescriptor["visibility"],
    mutating?: boolean,
): import("./Types.js").ObjectMethodDescriptor =>
    Object.freeze(mutating ? { mutating, name, visibility } : { name, visibility });

export const BUILTIN_CONTEXT_DEFINITION: ObjectDefinition = Object.freeze({
    id: "context",
    kind: "context",
    methods: Object.freeze([
        m("get", "caller"),
        m("info", "caller"),
        m("attach", "context", true),
        m("mask", "context", true),
        m("disable", "owner", true),
        m("renew", "owner", true),
    ]),
    scope: "context",
});

export const resolveConfiguredInstanceObjectId = (
    instance: Pick<ControlInstanceConfig, "id" | "name">,
): string => instance.id ?? deriveLegacyInstanceUuid(instance.name);

export function openRegistryState<T>(
    registry: ObjectRegistry,
    path: string,
    definitionId: string,
    initial: T,
): StateNode<T> {
    return registry.ensureState<T>(path, definitionId, initial, "sqlite");
}

export function createObjectCore(
    options: {
        readonly database?: string;
        readonly historyLimit?: number;
        readonly onAuthAudit?: (event: ObjectAuthAuditEvent) => void;
    } = {},
): ObjectCoreRuntime {
    const registry = new ObjectRegistry(options.database, {
        ...(options.historyLimit === undefined ? {} : { historyLimit: options.historyLimit }),
    });
    registry.registerDefinition(BUILTIN_CONTEXT_DEFINITION);
    const projection = new SpaceProjection(registry);
    const leases = new RevocationLeaseManager(registry);
    const dispatcher = new ObjectDispatcher({
        ...(options.onAuthAudit === undefined ? {} : { onAuthAudit: options.onAuthAudit }),
        projection,
        registry,
    });
    return {
        dispatcher,
        dispose() {
            leases.dispose();
            projection.dispose();
            registry.dispose();
        },
        leases,
        projection,
        registry,
    };
}

export function createCodeRuntime(options: {
    readonly config?: () => ControlConfig;
    readonly contexts?: ContextApi;
    readonly endpoint: Endpoint;
    readonly extensionControl?: ExtensionControlPort;
    readonly instanceCreate?: InstanceCreatePort;
    readonly instanceEditor?: InstanceEditorPort;
    readonly instances: InstanceRegistry;
    readonly limits?: Partial<QuickJsEngineLimits>;
    readonly objectCore?: ObjectCoreRuntime;
    readonly providers?: readonly CodeObjectProvider[];
    readonly toolRegistry: ToolCallRegistry;
}): CodePort {
    const targets = createCodeTargetRouting(
        Input.compact({
            config: options.config,
            contexts: options.contexts,
            instances: options.instances,
            objectCore: options.objectCore,
        }),
    );
    const providers: CodeObjectProvider[] = [
        createControlCodeObjectProvider({
            config: options.config,
            contexts: options.contexts,
            endpoint: options.endpoint,
            extensionControl: options.extensionControl,
            instances: options.instances,
            ...(options.objectCore === undefined ? {} : { objectCore: options.objectCore }),
            targets,
        }),
        ...(options.objectCore === undefined
            ? []
            : [
                  createObjectCoreCapabilityProvider(options.objectCore, {
                      toolRegistry: options.toolRegistry,
                  }),
              ]),
        ...(options.providers ?? []),
    ];
    return new CodeService({
        ...(options.config === undefined ? {} : { config: options.config }),
        contexts: options.contexts,
        endpoint: options.endpoint,
        instances: options.instances,
        ...(options.limits === undefined ? {} : { limits: options.limits }),
        ...(options.objectCore === undefined ? {} : { objectCore: options.objectCore }),
        providers,
        targets,
    });
}
