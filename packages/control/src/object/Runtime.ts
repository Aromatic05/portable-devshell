import type { ObjectCoreRuntime } from "./Api.js";
import { ObjectDispatcher } from "./Dispatcher.js";
import { SpaceProjection } from "./Projection.js";
import { ObjectRegistry } from "./Registry.js";

export function createObjectCore(): ObjectCoreRuntime {
    const registry = new ObjectRegistry();
    const projection = new SpaceProjection(registry);
    const dispatcher = new ObjectDispatcher({ projection, registry });
    return {
        dispatcher,
        dispose() {
            projection.dispose();
        },
        projection,
        registry,
    };
}
