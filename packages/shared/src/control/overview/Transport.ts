import { createObjectTransport } from "../../client/Object.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { OperationalOverview } from "./Model.js";

export interface OverviewTransport {
    get(signal?: AbortSignal): Promise<OperationalOverview>;
}

export const createOverviewTransport = (endpoint: Endpoint): OverviewTransport =>
    createObjectTransport(endpoint, "/control/overview", { get: "none" });
