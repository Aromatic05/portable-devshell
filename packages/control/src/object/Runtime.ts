import type { ObjectCoreRuntime } from "./Api.js";
import { ObjectDispatcher } from "./Dispatcher.js";
import { RevocationLeaseManager } from "./Lease.js";
import { SpaceProjection } from "./Projection.js";
import { ObjectRegistry } from "./Registry.js";
import type { ObjectAuthAuditEvent } from "./Types.js";

export interface CreateObjectCoreOptions {
    readonly onAuthAudit?: (event: ObjectAuthAuditEvent) => void;
}

export function createObjectCore(options: CreateObjectCoreOptions = {}): ObjectCoreRuntime {
    const registry = new ObjectRegistry();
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
        },
        leases,
        projection,
        registry,
    };
}
