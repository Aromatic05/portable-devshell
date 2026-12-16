import { createObjectClient } from "../../client/Object.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { OperationalOverview } from "./Model.js";

export interface OverviewTransport {
    get(signal?: AbortSignal): Promise<OperationalOverview>;
}

export function createOverviewTransport(endpoint: Endpoint): OverviewTransport {
    const objects = createObjectClient(endpoint);
    return {
        get: (signal) =>
            objects.invoke<OperationalOverview>("/control/overview", "get", undefined, {
                signal,
            }),
    };
}
