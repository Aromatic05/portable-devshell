import { CONTROL_HOST } from "../../client/Control.js";
import { createObjectClient } from "../../client/Object.js";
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
    const objects = createObjectClient(endpoint);
    return {
        createMobilePair: () =>
            objects.invoke<ControlMobilePairResult>(
                "/control/server",
                "createMobilePair",
            ),
        hello: () =>
            port.request<ControlProtocolHelloResponse>("hello", {
                clientKind: options.clientKind,
                protocolRange: CONTROL_PROTOCOL_RANGE,
            }),
        ping: () => objects.invoke<{ pong: boolean }>("/control/server", "ping"),
        restart: (signal) =>
            objects.invoke<Record<string, JsonValue>>(
                "/control/server",
                "restart",
                undefined,
                { signal },
            ),
        shutdown: () =>
            objects.invoke<Record<string, JsonValue>>(
                "/control/server",
                "shutdown",
            ),
        status: (requestOptions) =>
            objects.invoke<ControlServerStatus>(
                "/control/server",
                "status",
                requestOptions?.includeMemory === true
                    ? { includeMemory: true }
                    : undefined,
            ),
    };
}
