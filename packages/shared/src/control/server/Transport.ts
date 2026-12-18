import { CONTROL_HOST } from "../../client/Control.js";
import { createObjectTransport } from "../../client/Object.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import { createPortClient } from "../../transport/endpoint/PortClient.js";
import type { JsonValue } from "../../types/Json.js";
import {
    CONTROL_PROTOCOL_RANGE,
    type ControlClientKind,
    type ControlMobilePairResult,
    type ControlProtocolHelloResponse,
    type ControlServerStatus,
} from "./Model.js";

export interface ServerTransport {
    createMobilePair(): Promise<ControlMobilePairResult>;
    hello(): Promise<ControlProtocolHelloResponse>;
    ping(): Promise<{ pong: boolean }>;
    restart(signal?: AbortSignal): Promise<Record<string, JsonValue>>;
    shutdown(): Promise<Record<string, JsonValue>>;
    status(options?: { includeMemory?: boolean }): Promise<ControlServerStatus>;
}

export function createServerTransport(
    endpoint: Endpoint,
    options: { clientKind: ControlClientKind },
): ServerTransport {
    const port = createPortClient(endpoint, CONTROL_HOST, "server");
    return createObjectTransport<ServerTransport>(
        endpoint,
        "/control/server",
        { createMobilePair: "none", ping: "none", restart: "none", shutdown: "none" },
        (obj) => ({
            hello: () =>
                port.request("hello", {
                    clientKind: options.clientKind,
                    protocolRange: CONTROL_PROTOCOL_RANGE,
                }),
            status: (req) =>
                obj.invoke(
                    "status",
                    req?.includeMemory === true ? { includeMemory: true } : undefined,
                ),
        }),
    );
}
