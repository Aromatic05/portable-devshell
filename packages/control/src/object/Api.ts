export type {
    Actor,
    AuthDecision,
    AuthDecisionLayer,
    BundlePermission,
    CapabilityPermission,
    ContextObjectRecord,
    DelegationCeiling,
    DevObject,
    DevObjectKind,
    DevObjectStatus,
    EffectiveSpace,
    InstanceObjectRecord,
    ObjectAudience,
    ObjectAuthAuditEvent,
    ObjectDefinition,
    ObjectErrorCode,
    ObjectHandle,
    ObjectInvocationContext,
    ObjectMethodDescriptor,
    ObjectMethodHandler,
    ObjectRef,
    ObjectVisibility,
    OwnerChannel,
    Principal,
    VisibleMethodEntry,
    VisibleObjectEntry,
} from "./Types.js";
export type {
    ObjectRegistry,
    ObjectRegistryChangeEvent,
    ObjectRegistryChangeKind,
    UpsertCapabilityObjectInput,
    UpsertContextObjectInput,
    UpsertInstanceObjectInput,
} from "./Registry.js";
export type {
    ProjectedCapabilityMount,
    ProjectedContextMount,
    ProjectedControlMount,
    ProjectedInstanceMount,
    ProjectedSpaceView,
    SpaceProjection,
} from "./Projection.js";
export type {
    ObjectDispatcher,
    ObjectDispatcherOptions,
    ObjectInvokeOptions,
} from "./Dispatcher.js";
export type { CreateObjectCoreOptions } from "./Runtime.js";
export type {
    SyncObjectCoreCapabilityInput,
    SyncObjectCoreContextInput,
    SyncObjectCoreInstanceInput,
} from "./Sync.js";

export type {
    RevocationLease,
    RevocationLeaseDependency,
    RevocationLeaseManager,
    RevocationLeaseManagerOptions,
    RevocationLeaseOptions,
    RevocationLeaseRenewal,
    RevocationLeaseState,
} from "./Lease.js";

import type { ObjectDispatcher } from "./Dispatcher.js";
import type { RevocationLeaseManager } from "./Lease.js";
import type { SpaceProjection } from "./Projection.js";
import type { ObjectRegistry } from "./Registry.js";

export interface ObjectCoreRuntime {
    readonly dispatcher: ObjectDispatcher;
    readonly leases: RevocationLeaseManager;
    readonly projection: SpaceProjection;
    readonly registry: ObjectRegistry;
    dispose(): void;
}
