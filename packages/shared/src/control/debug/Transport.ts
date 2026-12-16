import { createObjectClient } from "../../client/Object.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type {
    DebugPatchLoadRequest,
    DebugPatchSummary,
    DebugTargetSummary,
} from "./Model.js";

export interface DebugTransport {
    list(): Promise<DebugPatchSummary[]>;
    load(request: DebugPatchLoadRequest): Promise<DebugPatchSummary>;
    release(patchId: string): Promise<DebugPatchSummary>;
    targets(): Promise<DebugTargetSummary[]>;
    unload(patchId: string): Promise<DebugPatchSummary>;
}

export function createDebugTransport(endpoint: Endpoint): DebugTransport {
    const objects = createObjectClient(endpoint);
    return {
        list: () => objects.invoke<DebugPatchSummary[]>("/control/debug", "list"),
        load: (patch) =>
            objects.invoke<DebugPatchSummary>("/control/debug", "load", patch),
        release: (patchId) =>
            objects.invoke<DebugPatchSummary>("/control/debug", "release", {
                patchId,
            }),
        targets: () =>
            objects.invoke<DebugTargetSummary[]>("/control/debug", "targets"),
        unload: (patchId) =>
            objects.invoke<DebugPatchSummary>("/control/debug", "unload", {
                patchId,
            }),
    };
}
