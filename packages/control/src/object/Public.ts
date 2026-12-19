import { deriveLegacyInstanceUuid, type ControlInstanceConfig } from "@portable-devshell/shared";
import type {
    CodeObjectProvider,
    CodeRuntime,
    CreateCodeRuntimeOptions,
    CreateObjectCoreOptions,
    ObjectCoreRuntime,
} from "./Api.js";
import { ObjectDispatcher } from "./core/Dispatcher.js";
import { RevocationLeaseManager } from "./core/Lease.js";
import { SpaceProjection } from "./core/Projection.js";
import { ObjectRegistry, type StateNode } from "./core/Registry.js";
import {
    createControlCodeObjectProvider,
    createObjectCoreCapabilityProvider,
    ToolCallCodeObjectProvider,
} from "./route/Providers.js";
import { CodeService } from "./sandbox/Eval.js";
import type { ObjectDefinition, ObjectMethodDescriptor } from "./Types.js";

export {
    CONTROL_ROOT_UUID,
    DEVSHELL_CONTEXT_NAMESPACE,
    ObjectError,
    containsExtensionActor,
    downgradeOwnerPrincipal,
    intersectBundlePermissions,
    intersectCapabilityPermissions,
    intersectDelegationCeilings,
    isOwnerActor,
    isOwnerPrincipal,
    ownerPrincipalFromControlSubject,
    spaceKeyOf,
} from "./Types.js";
export { ObjectRegistry, statelessContextIdForInstance } from "./core/Registry.js";
export { SpaceProjection, validateMethodInput } from "./core/Projection.js";
export { ObjectDispatcher, evaluateCapabilityMethodAccess } from "./core/Dispatcher.js";
export { RevocationLeaseManager } from "./core/Lease.js";
export {
    attachObjectChangeStream,
    attachStreamNode,
    createObjectRouteModule,
    registerControlObjects,
    registerEventStreams,
} from "./route/ObjectRoute.js";
export { createCodeRouteModule } from "./route/CodeRoute.js";
export { CodeService } from "./sandbox/Eval.js";
export { createCodeTargetRouting } from "./sandbox/TargetRouting.js";
export { codeEvalDefinition, codeEvalToolName, installCodeTools } from "./sandbox/Tool.js";
export {
    buildCapabilityObjectDefinition,
    createControlCodeObjectProvider,
    createObjectCoreCapabilityProvider,
    ToolCallCodeObjectProvider,
} from "./route/Providers.js";
export {
    emitCodeModeLarkGrammar,
    emitObjectDts,
    emitOverviewDts,
    formatMethodSignature,
    schemaToTsType,
} from "./schema/Emit.js";
export { DEFAULT_QUICKJS_LIMITS, QuickJsEngine } from "./sandbox/Engine.js";
export { QuickJsModuleCache } from "./sandbox/ModuleCache.js";

const m = (
    name: string,
    visibility: ObjectMethodDescriptor["visibility"],
    mutating?: boolean,
): ObjectMethodDescriptor =>
    Object.freeze(mutating ? { mutating, name, visibility } : { name, visibility });

export const CONTROL_INSTANCES_CALLER_METHODS: readonly ObjectMethodDescriptor[] = Object.freeze(
    (
        [
            ["create", true],
            ["delete", true],
            ["disable", true],
            ["enable", true],
            ["list", false],
            ["logs", false],
            ["rename", true],
            ["status", false],
            ["update", true],
        ] as const
    ).map(([name, mut]) => m(name, "caller", mut)),
);

export const BUILTIN_CONTEXT_DEFINITION: ObjectDefinition = Object.freeze({
    id: "context",
    kind: "context",
    methods: Object.freeze([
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

export function createObjectCore(options: CreateObjectCoreOptions = {}): ObjectCoreRuntime {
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

export function createCodeRuntime(options: CreateCodeRuntimeOptions): CodeRuntime {
    const providers: CodeObjectProvider[] = [
        new ToolCallCodeObjectProvider({
            endpoint: options.endpoint,
            toolRegistry: options.toolRegistry,
        }),
        createControlCodeObjectProvider({
            config: options.config,
            contexts: options.contexts,
            endpoint: options.endpoint,
            extensionControl: options.extensionControl,
            instanceCreate: options.instanceCreate,
            instanceEditor: options.instanceEditor,
            instances: options.instances,
            ...(options.objectCore === undefined ? {} : { objectCore: options.objectCore }),
        }),
        ...(options.objectCore === undefined
            ? []
            : [createObjectCoreCapabilityProvider(options.objectCore)]),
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
    });
}
