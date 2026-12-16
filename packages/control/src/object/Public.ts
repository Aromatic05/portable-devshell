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
export { ObjectDispatcher } from "./Dispatcher.js";
export { RevocationLeaseManager } from "./Lease.js";
export { createObjectCore } from "./Runtime.js";
export {
    BUILTIN_CONTEXT_DEFINITION,
    BUILTIN_CONTROL_INSTANCES_DEFINITION,
    registerBuiltInObjectCoreDefinitions,
    resolveConfiguredInstanceObjectId,
    syncObjectCoreConfiguredInstances,
    syncObjectCoreContexts,
    syncObjectCoreInstanceCapabilities,
    syncObjectCoreInstances,
} from "./Sync.js";
