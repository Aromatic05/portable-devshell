import type { CreateObjectCoreOptions, ObjectCoreRuntime } from "./Api.js";
import { ObjectDispatcher } from "./Dispatcher.js";
import { RevocationLeaseManager } from "./Lease.js";
import { SpaceProjection } from "./Projection.js";
import { ObjectRegistry } from "./Registry.js";

export {
    CONTROL_ROOT_UUID, DEVSHELL_CONTEXT_NAMESPACE, ObjectError, containsExtensionActor, downgradeOwnerPrincipal,
    intersectBundlePermissions, intersectCapabilityPermissions, intersectDelegationCeilings, isOwnerActor,
    isOwnerPrincipal, ownerPrincipalFromControlSubject, spaceKeyOf,
} from "./Types.js";
export { ObjectRegistry, statelessContextIdForInstance } from "./Registry.js";
export { SpaceProjection } from "./Projection.js";
export { ObjectDispatcher, evaluateCapabilityMethodAccess } from "./Dispatcher.js";
export { RevocationLeaseManager } from "./Lease.js";
export {
    BUILTIN_CONTEXTS_DEFINITION, BUILTIN_CONTEXT_DEFINITION, BUILTIN_CONTROL_AUTH_DEFINITION,
    BUILTIN_CONTROL_CONFIG_DEFINITION, BUILTIN_CONTROL_DEBUG_DEFINITION, BUILTIN_CONTROL_EXTENSIONS_DEFINITION,
    BUILTIN_CONTROL_INSTANCES_DEFINITION, BUILTIN_CONTROL_OVERVIEW_DEFINITION, BUILTIN_CONTROL_SECRET_DEFINITION,
    BUILTIN_CONTROL_SERVER_DEFINITION, registerBuiltInObjectCoreDefinitions,
    resolveConfiguredInstanceObjectId, syncObjectCoreConfiguredInstances, syncObjectCoreContexts,
    syncObjectCoreInstanceCapabilities, syncObjectCoreInstances,
} from "./Sync.js";
export {
    bindControlPortHandlersToObjectCore,
    createObjectRouteModule,
    resolveControlConfigSchema,
} from "./Route.js";

export function createObjectCore(options: CreateObjectCoreOptions = {}): ObjectCoreRuntime {
    const registry = new ObjectRegistry();
    const projection = new SpaceProjection(registry);
    const leases = new RevocationLeaseManager(registry);
    const dispatcher = new ObjectDispatcher({ ...(options.onAuthAudit === undefined ? {} : { onAuthAudit: options.onAuthAudit }), projection, registry });
    return { dispatcher, dispose() { leases.dispose(); projection.dispose(); }, leases, projection, registry };
}
