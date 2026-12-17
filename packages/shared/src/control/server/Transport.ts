import { CONTROL_HOST } from "../../client/Control.js";
import { bindObjectPath } from "../../client/Object.js";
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

export function createServerTransport(endpoint: Endpoint, options: { clientKind: ControlClientKind }): ServerTransport {
    const port = createPortClient(endpoint, CONTROL_HOST, "server");
    const obj = bindObjectPath(endpoint, "/control/server");
    return {
        createMobilePair: () => obj.invoke("createMobilePair"),
        hello: () => port.request("hello", { clientKind: options.clientKind, protocolRange: CONTROL_PROTOCOL_RANGE }),
        ping: () => obj.invoke("ping"),
        restart: (signal) => obj.invoke("restart", undefined, { signal }),
        shutdown: () => obj.invoke("shutdown"),
        status: (req) => obj.invoke("status", req?.includeMemory === true ? { includeMemory: true } : undefined),
    };
}
