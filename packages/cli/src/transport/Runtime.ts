import {
    PROCESS_PORT,
    Stream,
    readInstanceSnapshot,
    type ControlStreamMessage,
    type Endpoint,
    type InstanceSnapshot,
    type MessageStream,
    type ProcessTransport,
} from "@portable-devshell/shared";

import { CliClientEventStream } from "./Stream.js";

export interface CliClientRuntimeTerminalRelay {
    input: NodeJS.ReadableStream;
    output: { write(chunk: string): void };
}

export interface CliClientRuntimeStartOptions {
    signal?: AbortSignal;
}

export type CliClientRuntime = Omit<
    ProcessTransport,
    "start" | "subscribe"
> & {
    start(
        relay?: CliClientRuntimeTerminalRelay,
        options?: CliClientRuntimeStartOptions,
    ): Promise<InstanceSnapshot>;
    subscribe(fromSeq: number): Promise<CliClientEventStream>;
};

export function createCliRuntimeAdapter(
    endpoint: Endpoint,
    instance: string,
    runtime: ProcessTransport,
): CliClientRuntime {
    return {
        ...runtime,
        start: async (relay, options) =>
            await startInteractive(endpoint, instance, relay, options?.signal),
        subscribe: async (fromSeq) =>
            new CliClientEventStream(await runtime.subscribe(fromSeq)),
    };
}

async function startInteractive(
    endpoint: Endpoint,
    instance: string,
    relay?: CliClientRuntimeTerminalRelay,
    signal?: AbortSignal,
): Promise<InstanceSnapshot> {
    if (signal?.aborted) {
        throw toAbortedStartError(signal.reason);
    }
    let protocol: Stream;
    try {
        protocol = new Stream(
            await endpoint.connect(instance, PROCESS_PORT, signal),
        );
    } catch (error) {
        if (signal?.aborted) {
            throw toAbortedStartError(signal.reason);
        }
        throw error;
    }
    let restoreTerminal: (() => void) | undefined;
    let input: ReturnType<typeof attachRelayInput> | undefined;
    let offData: (() => void) | undefined;
    try {
        let stream: MessageStream;
        try {
            stream = await protocol.open("start", undefined, signal);
        } catch (error) {
            if (signal?.aborted) {
                throw toAbortedStartError(signal.reason);
            }
            throw error;
        }
        if (relay !== undefined) {
            restoreTerminal = enableRawRelayMode(relay.input);
            input = attachRelayInput(relay.input, stream);
        }
        offData = stream.onData((message) => {
            const event = message as ControlStreamMessage;
            if (event.name !== "output" || relay === undefined) return;
            const payload = event.payload;
            if (
                typeof payload === "object" &&
                payload !== null &&
                !Array.isArray(payload) &&
                typeof payload.chunk === "string"
            )
                relay.output.write(payload.chunk);
        });
        const completed = terminal(stream);
        return readInstanceSnapshot(
            (input === undefined
                ? await completed
                : await Promise.race([completed, input.failure])) as never,
        );
    } finally {
        try {
            try {
                offData?.();
            } finally {
                input?.cleanup();
            }
        } finally {
            try {
                restoreTerminal?.();
            } finally {
                protocol.close();
            }
        }
    }
}

function attachRelayInput(
    input: NodeJS.ReadableStream,
    stream: MessageStream,
): { cleanup(): void; failure: Promise<never> } {
    let rejectFailure: (error: unknown) => void = () => undefined;
    const failure = new Promise<never>((_resolve, reject) => {
        rejectFailure = reject;
    });
    const send = (name: "input" | "eof", payload?: { data: string }) =>
        void stream.send({ name, ...(payload === undefined ? {} : { payload }) }).catch(rejectFailure);
    const onData = (chunk: string | Buffer) => {
        const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        send("input", { data: value.toString("base64") });
    };
    const onEnd = () => send("eof");
    const cleanup = () => {
        input.off("data", onData);
        input.off("end", onEnd);
    };
    try {
        input.on("data", onData);
        input.once("end", onEnd);
    } catch (error) {
        cleanup();
        throw error;
    }
    return { cleanup, failure };
}

function toAbortedStartError(
    reason: unknown,
): Error & { code: "transport.aborted" } {
    const message =
        reason instanceof Error
            ? reason.message
            : typeof reason === "string" && reason.length > 0
              ? reason
              : "Instance start aborted.";
    return Object.assign(new Error(message), {
        code: "transport.aborted" as const,
    });
}

function terminal(stream: MessageStream): Promise<unknown> {
    return new Promise((resolve, reject) => {
        stream.onClose((value) => {
            resolve(value);
        });
        stream.onCancel((error) => {
            reject(
                Object.assign(
                    new Error(error?.message ?? "Stream cancelled."),
                    error?.code === undefined ? {} : { code: error.code },
                ),
            );
        });
    });
}

export function enableRawRelayMode(input: NodeJS.ReadableStream): () => void {
    if (!isRawModeCapable(input) || input.isTTY !== true) {
        return () => undefined;
    }
    const previous = input.isRaw;
    input.setRawMode(true);
    return () => input.setRawMode(previous === true);
}

function isRawModeCapable(
    input: NodeJS.ReadableStream,
): input is NodeJS.ReadableStream & {
    isRaw?: boolean;
    isTTY?: boolean;
    setRawMode(mode: boolean): void;
} {
    return (
        typeof input === "object" &&
        input !== null &&
        "setRawMode" in input &&
        typeof input.setRawMode === "function"
    );
}
