import { bindObjectPath } from "../../client/Object.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { DebugPatchLoadRequest, DebugPatchSummary, DebugTargetSummary } from "./Model.js";

export interface DebugTransport {
    list(): Promise<DebugPatchSummary[]>;
    load(request: DebugPatchLoadRequest): Promise<DebugPatchSummary>;
    release(patchId: string): Promise<DebugPatchSummary>;
    targets(): Promise<DebugTargetSummary[]>;
    unload(patchId: string): Promise<DebugPatchSummary>;
}

export function createDebugTransport(endpoint: Endpoint): DebugTransport {
    const obj = bindObjectPath(endpoint, "/control/debug");
    return {
        list: () => obj.invoke("list"),
        load: (patch) => obj.invoke("load", patch),
        release: (patchId) => obj.invoke("release", { patchId }),
        targets: () => obj.invoke("targets"),
        unload: (patchId) => obj.invoke("unload", { patchId }),
    };
}
