import { deriveLegacyInstanceUuid, type ControlInstanceConfig } from "@portable-devshell/shared";
import type { CreateObjectCoreOptions, ObjectCoreRuntime } from "./Api.js";
import { ObjectDispatcher } from "./Dispatcher.js";
import { RevocationLeaseManager } from "./Lease.js";
import { SpaceProjection } from "./Projection.js";
import { ObjectRegistry, type StateNode } from "./Registry.js";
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
export { ObjectRegistry, statelessContextIdForInstance } from "./Registry.js";
export { SpaceProjection } from "./Projection.js";
export { ObjectDispatcher, evaluateCapabilityMethodAccess } from "./Dispatcher.js";
export { RevocationLeaseManager } from "./Lease.js";
export {
    attachObjectChangeStream,
    attachStreamNode,
    createObjectRouteModule,
    registerControlObjects,
    registerEventStreams,
} from "./Route.js";

const m = (name: string, visibility: ObjectMethodDescriptor["visibility"], mutating?: boolean): ObjectMethodDescriptor =>
    Object.freeze(mutating ? { mutating, name, visibility } : { name, visibility });

export const CONTROL_INSTANCES_CALLER_METHODS: readonly ObjectMethodDescriptor[] = Object.freeze(
    ([["create", true], ["delete", true], ["disable", true], ["enable", true], ["list", false], ["logs", false], ["rename", true], ["status", false], ["update", true]] as const)
        .map(([name, mut]) => m(name, "caller", mut)),
);

export const BUILTIN_CONTEXT_DEFINITION: ObjectDefinition = Object.freeze({
    id: "context",
    kind: "context",
    methods: Object.freeze([m("info", "caller"), m("attach", "context", true), m("mask", "context", true), m("disable", "owner", true), m("renew", "owner", true)]),
    scope: "context",
});

export const resolveConfiguredInstanceObjectId = (instance: Pick<ControlInstanceConfig, "id" | "name">): string =>
    instance.id ?? deriveLegacyInstanceUuid(instance.name);

export function openRegistryState<T>(
    databasePath: string,
    objectRegistry: ObjectRegistry | undefined,
    path: string,
    definitionId: string,
    initial: T,
): { readonly dispose: () => void; readonly registry: ObjectRegistry; readonly state: StateNode<T> } {
    const owned = objectRegistry === undefined ? new ObjectRegistry(databasePath) : undefined;
    const registry = objectRegistry ?? owned!;
    return {
        dispose: () => owned?.dispose(),
        registry,
        state: registry.ensureState<T>(path, definitionId, initial, "sqlite"),
    };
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
