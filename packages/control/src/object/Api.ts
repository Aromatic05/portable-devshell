export type * from "./Types.js";
export type * from "./Registry.js";
export type * from "./Projection.js";
export type * from "./Dispatcher.js";
export type * from "./Sync.js";
export type * from "./Lease.js";
export type * from "./Route.js";
export type {
    StreamEvent,
    StreamNode,
    StreamReadOptions,
    StreamReadResult,
    StreamRetention,
} from "./Storage.js";

import type { ObjectDispatcher } from "./Dispatcher.js";
import type { RevocationLeaseManager } from "./Lease.js";
import type { SpaceProjection } from "./Projection.js";
import type { ObjectRegistry } from "./Registry.js";
import type { ObjectAuthAuditEvent } from "./Types.js";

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
