// One Control session per Endpoint. Every physical link must negotiate before
// the Endpoint releases any waiting RPC or stream, including implicit reconnects.
import { Endpoint, type EndpointOptions, type Connection } from "../transport/endpoint/Endpoint.js";
import { Rpc } from "../transport/packet/Rpc.js";
import { CONTROL_HOST } from "./Control.js";
import type { JsonValue } from "../types/Json.js";
import {
    CONTROL_PROTOCOL_RANGE,
    type ControlClientKind,
    type ControlProtocolCapability,
    type ControlProtocolHelloResponse,
    type ControlServerStatus,
} from "../control/server/Model.js";
import { createServerTransport, type ServerTransport } from "../control/server/Transport.js";

const protocolVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export type ServerSessionStatus = "connecting" | "online" | "offline";

export interface ServerSessionSnapshot {
    readonly capabilities: readonly ControlProtocolCapability[];
    readonly failure?: Error;
    readonly protocolVersion?: string;
    readonly server?: ControlServerStatus;
    readonly status: ServerSessionStatus;
}

interface ParsedProtocolVersion {
    readonly major: number;
    readonly minor: number;
    readonly patch: number;
}

export class ServerSession {
    readonly endpoint: Endpoint;
    readonly transport: ServerTransport;
    readonly #listeners = new Set<() => void>();
    #closed = false;
    #state: ServerSessionSnapshot = emptySnapshot();

    constructor(options: {
        clientKind: ControlClientKind;
        connectChannel: NonNullable<EndpointOptions["connectChannel"]>;
    }) {
        this.endpoint = new Endpoint({
            connectChannel: options.connectChannel,
            initializeConnection: (connect) =>
                this.#initialize(connect, options.clientKind),
        });
        this.transport = createServerTransport(this.endpoint, options);
        this.endpoint.onTransportClose((error) => this.#offline(error));
    }

    get state(): Readonly<ServerSessionSnapshot> {
        return this.#state;
    }

    getSnapshot(): Readonly<ServerSessionSnapshot> {
        return this.#state;
    }

    subscribe(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    async connect(): Promise<void> {
        if (this.#closed) throw closedError();
        if (this.#state.status === "offline") this.#connecting();
        try {
            await this.endpoint.connect(CONTROL_HOST, "server");
        } catch (error) {
            this.#offline(toError(error));
            throw error;
        }
    }

    reconnect(): Promise<void> {
        if (this.#state.status === "online") {
            this.endpoint.disconnect();
            this.#connecting();
        }
        return this.connect();
    }

    async restart(signal?: AbortSignal): Promise<Record<string, JsonValue>> {
        if (this.#closed) throw closedError();
        return await this.transport.restart(signal);
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#listeners.clear();
        this.endpoint.close();
        this.#state = emptySnapshot();
    }

    async #initialize(
        connect: (host: string, port: string) => Connection,
        clientKind: ControlClientKind,
    ): Promise<void> {
        this.#connecting();
        // Going through the regular port client here would wait on this very initializer.
        const serverConnection = connect(CONTROL_HOST, "server");
        const objectConnection = connect(CONTROL_HOST, "object");
        const rpc = new Rpc(serverConnection);
        const objectRpc = new Rpc(objectConnection);
        try {
            const hello = await rpc.request<ControlProtocolHelloResponse>("hello", {
                clientKind, protocolRange: CONTROL_PROTOCOL_RANGE,
            });
            if (!isProtocolVersionSupported(hello.protocolVersion)) {
                throw protocolVersionError(hello.protocolVersion);
            }
            const server = await objectRpc.request<ControlServerStatus>("invoke", {
                method: "status",
                path: "/control/server",
            });
            if (this.#closed || !serverConnection.connected) throw closedError();
            this.#publish({
                capabilities: [...hello.capabilities],
                protocolVersion: hello.protocolVersion,
                server,
                status: "online",
            });
        } catch (error) {
            this.#offline(toError(error));
            throw error;
        } finally {
            rpc.close();
            objectRpc.close();
        }
    }

    #connecting(): void {
        if (this.#state.status !== "connecting")
            this.#publish({ capabilities: [], status: "connecting" });
    }

    #offline(error?: Error): void {
        if (this.#closed || this.#state.status === "offline") return;
        this.#publish({
            capabilities: [],
            ...(error === undefined ? {} : { failure: error }),
            status: "offline",
        });
    }

    #publish(state: ServerSessionSnapshot): void {
        this.#state = state;
        for (const listener of this.#listeners) listener();
    }
}

function emptySnapshot(): ServerSessionSnapshot {
    return { capabilities: [], status: "offline" };
}

function closedError(): Error {
    return new Error("Server session is closed.");
}

function protocolVersionError(version: string): Error {
    return Object.assign(
        new Error(`Incompatible control protocol version: ${version}.`),
        { code: "control.protocolVersionMismatch", retryable: false },
    );
}

function isProtocolVersionSupported(version: string): boolean {
    const parsed = parseProtocolVersion(version);
    const min = parseProtocolVersion(CONTROL_PROTOCOL_RANGE.min);
    const max = parseProtocolVersion(CONTROL_PROTOCOL_RANGE.max);
    if (parsed === undefined || min === undefined || max === undefined)
        return false;
    return (
        compareProtocolVersion(parsed, min) >= 0 &&
        compareProtocolVersion(parsed, max) <= 0
    );
}

function parseProtocolVersion(
    value: string,
): ParsedProtocolVersion | undefined {
    const match = protocolVersionPattern.exec(value);
    if (match === null) return undefined;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    if (![major, minor, patch].every(Number.isSafeInteger)) return undefined;
    return { major, minor, patch };
}

function compareProtocolVersion(
    left: ParsedProtocolVersion,
    right: ParsedProtocolVersion,
): number {
    if (left.major !== right.major) return left.major - right.major;
    if (left.minor !== right.minor) return left.minor - right.minor;
    return left.patch - right.patch;
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}
