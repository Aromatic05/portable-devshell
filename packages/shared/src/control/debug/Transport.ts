import { createObjectTransport } from "../../client/Object.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { DebugPatchLoadRequest, DebugPatchSummary, DebugTargetSummary } from "./Model.js";

export interface DebugTransport {
    list(): Promise<DebugPatchSummary[]>;
    load(request: DebugPatchLoadRequest): Promise<DebugPatchSummary>;
    release(patchId: string): Promise<DebugPatchSummary>;
    targets(): Promise<DebugTargetSummary[]>;
    unload(patchId: string): Promise<DebugPatchSummary>;
}

export const createDebugTransport = (endpoint: Endpoint): DebugTransport =>
    createObjectTransport(endpoint, "/debug/patches", {
        list: "none",
        load: "passthrough",
        release: "patchId",
        targets: "none",
        unload: "patchId",
    });
