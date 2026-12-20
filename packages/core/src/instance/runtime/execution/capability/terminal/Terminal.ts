import type {
    WorkerTerminalAttachResult,
    WorkerTerminalDescriptor,
    WorkerTerminalIdentity,
    WorkerTerminalInspectResult,
    WorkerTerminalNotification,
    WorkerTerminalOpenInput,
    WorkerTerminalPort,
} from "../../../../../terminal/Api.js";
import {
    Endpoint,
    Event,
    createPortClient,
    type PortClient,
    type JsonValue,
} from "@portable-devshell/shared";

export class WorkerTerminal implements WorkerTerminalPort {
    readonly #endpoint: Endpoint;
    readonly #port: PortClient;
    readonly #events: Event;
    readonly #supportsOperationLease: () => boolean;
    readonly #workerHost: string;

    constructor(
        endpoint: Endpoint,
        workerHost: string,
        supportsOperationLease: () => boolean = () => true,
    ) {
        this.#endpoint = endpoint;
        this.#workerHost = workerHost;
        this.#supportsOperationLease = supportsOperationLease;
        this.#port = createPortClient(endpoint, workerHost, "terminal");
        this.#events = new Event(endpoint.bind("terminal"));
    }

    async open(
        input: WorkerTerminalOpenInput & {
            leaseTtlMs?: number;
            operationLeaseId?: string;
        },
    ): Promise<WorkerTerminalDescriptor> {
        if (this.#supportsOperationLease()) {
            return await this.#request("terminal.open", input);
        }
        const payload = { ...input };
        delete payload.leaseTtlMs;
        delete payload.operationLeaseId;
        return await this.#request("terminal.open", payload);
    }

    async attach(input: {
        fromSeq: number;
        generation: number;
        terminalId: string;
        restore?: boolean;
    }): Promise<WorkerTerminalAttachResult> {
        return await this.#request("terminal.attach", input);
    }

    async directOffer(input: {
        fromSeq: number;
        generation: number;
        instance?: string;
        sdp: string;
        seqOffset?: number;
        stunServers?: readonly string[];
        takeover?: boolean;
        terminalId: string;
    }): Promise<{ sdp: string }> {
        return await this.#request("terminal.directOffer", input);
    }

    async directInvalidate(input: { terminalId: string }): Promise<{ closed: number }> {
        return await this.#request("terminal.directInvalidate", input);
    }

    async control(input: {
        terminalId: string;
        generation: number;
        controller?: string;
        renew?: boolean;
    }): Promise<Awaited<ReturnType<NonNullable<WorkerTerminalPort["control"]>>>> {
        return await this.#request("terminal.control", input);
    }

    async inspect(input: {
        generation: number;
        terminalId: string;
    }): Promise<WorkerTerminalInspectResult> {
        return await this.#request("terminal.inspect", input);
    }

    async write(
        input: WorkerTerminalIdentity & { data: string },
    ): Promise<WorkerTerminalIdentity & { accepted: boolean }> {
        return await this.#request("terminal.write", input);
    }

    async resize(
        input: WorkerTerminalIdentity & { cols: number; rows: number },
    ): Promise<WorkerTerminalIdentity & { accepted: boolean }> {
        return await this.#request("terminal.resize", input);
    }

    async kill(input: WorkerTerminalIdentity): Promise<WorkerTerminalDescriptor> {
        return await this.#request("terminal.kill", input);
    }

    async list(): Promise<WorkerTerminalDescriptor[]> {
        return await this.#request("terminal.list", {});
    }

    onNotification(listener: (notification: WorkerTerminalNotification) => void): () => void {
        return this.#events.onEvent((name, message, peer) => {
            if (peer.host !== this.#workerHost) return;
            const notification = parseNotification(
                `terminal.${name}`,
                (message ?? null) as JsonValue,
            );
            if (notification !== undefined) listener(notification);
        });
    }

    onConnected(listener: () => void): () => void {
        return this.#endpoint.onTransportOpen(listener);
    }

    onDisconnected(listener: (error: Error) => void): () => void {
        return this.#endpoint.onTransportClose((error) =>
            listener(error ?? new Error("Worker transport closed.")),
        );
    }

    async #request<T>(method: string, message: unknown): Promise<T> {
        return await this.#port.request<T>(method, message);
    }
}

function parseNotification(
    method: string,
    params: JsonValue,
): WorkerTerminalNotification | undefined {
    if (
        method !== "terminal.output" &&
        method !== "terminal.exit" &&
        method !== "terminal.error" &&
        method !== "terminal.control"
    )
        return undefined;
    if (typeof params !== "object" || params === null || Array.isArray(params)) return undefined;
    const value = params as Record<string, JsonValue>;
    const terminalId = readString(value.terminalId);
    const generation = readInteger(value.generation);
    if (terminalId === undefined || generation === undefined) return undefined;
    if (method === "terminal.error") {
        const message = readString(value.message);
        return message === undefined
            ? undefined
            : { method, params: { terminalId, generation, message } };
    }
    if (method === "terminal.control") {
        if (typeof value.humanControl !== "boolean") return undefined;
        const cols = readInteger(value.cols);
        const rows = readInteger(value.rows);
        const version = readInteger(value.version);
        const name = readString(value.name);
        const cwd = readString(value.cwd);
        const workspace = readString(value.workspace);
        return {
            method,
            params: {
                ...(cols === undefined ? {} : { cols }),
                ...(cwd === undefined ? {} : { cwd }),
                generation,
                humanControl: value.humanControl,
                ...(name === undefined ? {} : { name }),
                ...(rows === undefined ? {} : { rows }),
                terminalId,
                ...(version === undefined ? {} : { version }),
                ...(workspace === undefined ? {} : { workspace }),
            },
        };
    }
    if (method === "terminal.output") {
        const seq = readInteger(value.seq);
        const dataBase64 = readString(value.dataBase64);
        return seq === undefined || dataBase64 === undefined
            ? undefined
            : {
                  method,
                  params: { dataBase64, generation, seq, terminalId },
              };
    }
    const version = readInteger(value.version);
    const exitCode = readInteger(value.exitCode);
    const latestSeq = readInteger(value.latestSeq);
    const signal = readInteger(value.signal);
    return version === undefined ||
        latestSeq === undefined ||
        latestSeq < 0 ||
        exitCode === undefined ||
        signal === undefined
        ? undefined
        : {
              method,
              params: { exitCode, generation, latestSeq, signal, terminalId, version },
          };
}

function readInteger(value: JsonValue | undefined): number | undefined {
    return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function readString(value: JsonValue | undefined): string | undefined {
    return typeof value === "string" ? value : undefined;
}
