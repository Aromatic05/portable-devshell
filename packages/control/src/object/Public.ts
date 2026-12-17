import type { CreateObjectCoreOptions, ObjectCoreRuntime } from "./Api.js";
import { ObjectDispatcher } from "./Dispatcher.js";
import { RevocationLeaseManager } from "./Lease.js";
import { SpaceProjection } from "./Projection.js";
import { ObjectRegistry } from "./Registry.js";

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
    BUILTIN_CONTEXT_DEFINITION,
    BUILTIN_CONTROL_INSTANCES_DEFINITION,
    CONTROL_INSTANCES_CALLER_METHODS,
    registerBuiltInObjectCoreDefinitions,
    resolveConfiguredInstanceObjectId,
    syncObjectCoreConfiguredInstances,
    syncObjectCoreContexts,
    syncObjectCoreControlCapabilities,
    syncObjectCoreInstanceCapabilities,
    syncObjectCoreInstances,
} from "./Sync.js";
export {
    attachObjectChangeStream,
    createObjectRouteModule,
    registerControlObjects,
    registerEventStreams,
} from "./Route.js";

export function createObjectCore(options: CreateObjectCoreOptions = {}): ObjectCoreRuntime {
    const registry = new ObjectRegistry(options.database, {
        ...(options.historyLimit === undefined ? {} : { historyLimit: options.historyLimit }),
    });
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
