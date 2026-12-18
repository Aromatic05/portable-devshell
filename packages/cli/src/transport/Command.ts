import {
    Stream,
    type CliCommandTransport,
    type CliCommandWireResult,
    type ControlStreamMessage,
    type Endpoint,
    type JsonValue,
    type MessageStream,
    Input,
    Errors,
} from "@portable-devshell/shared";
import { enableRawRelayMode } from "./Runtime.js";

export interface CliCommandTerminalRelay {
    input: NodeJS.ReadableStream;
    stderr: { write(chunk: string): void };
    stdout: { write(chunk: string): void };
}

export interface CliClientCommandOptions {
    asSpace?: string;
    defaultInstance?: string;
    relay?: CliCommandTerminalRelay;
    signal?: AbortSignal;
    workingDirectory?: string;
}

export type CliClientCommand = Omit<CliCommandTransport, "command"> & {
    command(
        commandId: string,
        argv: readonly string[],
        options?: CliClientCommandOptions,
    ): Promise<CliCommandWireResult>;
};

export function createCliCommandAdapter(
    endpoint: Endpoint,
    cli: CliCommandTransport,
): CliClientCommand {
    return {
        command: (commandId, argv, options = {}) =>
            runCommandStream(endpoint, commandId, argv, options),
        commands: cli.commands,
    };
}

async function runCommandStream(
    endpoint: Endpoint,
    commandId: string,
    argv: readonly string[],
    options: CliClientCommandOptions,
): Promise<CliCommandWireResult> {
    const protocol = new Stream(await endpoint.connect("@control", "extension"));
    const stream = await protocol.open("cliCommandStream", {
        argv: [...argv],
        ...(options.asSpace === undefined
            ? {}
            : { asSpace: options.asSpace }),
        commandId,
        ...(options.defaultInstance === undefined
            ? {}
            : { defaultInstance: options.defaultInstance }),
        ...(options.workingDirectory === undefined
            ? {}
            : { workingDirectory: options.workingDirectory }),
    });
    let relay: InputRelay | undefined;
    const aborted = () =>
        void stream.cancel({ message: Errors.abort(options.signal!, "CLI command was aborted.").message });
    options.signal?.addEventListener("abort", aborted, { once: true });
    try {
        while (true) {
            const next =
                relay === undefined
                    ? await stream.readMessage()
                    : await Promise.race([stream.readMessage(), relay.failure]);
            if (next.type === "close")
                return readCommandResult(next.message as JsonValue | undefined);
            if (next.type === "fin") continue;
            const event = next.message as ControlStreamMessage;
            if (event.name === "stdout" || event.name === "stderr") {
                const payload = Input.asRecord(event.payload);
                if (typeof payload?.chunk !== "string")
                    throw new Error(`Invalid ${event.name} payload.`);
                (event.name === "stdout"
                    ? options.relay?.stdout
                    : options.relay?.stderr
                )?.write(payload.chunk);
                continue;
            }
            if (event.name === "terminal") {
                const payload = Input.asRecord(event.payload);
                if (typeof payload?.raw !== "boolean")
                    throw new Error("Invalid terminal payload.");
                if (relay === undefined && options.relay !== undefined)
                    relay = attachInput(options.relay.input, stream, payload.raw);
            }
        }
    } finally {
        options.signal?.removeEventListener("abort", aborted);
        relay?.cleanup();
        protocol.close();
    }
}

interface InputRelay {
    cleanup(): void;
    failure: Promise<never>;
}

function attachInput(
    input: NodeJS.ReadableStream,
    stream: MessageStream,
    raw: boolean,
): InputRelay {
    const restoreTerminal = raw ? enableRawRelayMode(input) : () => undefined;
    let rejectFailure: (error: unknown) => void = () => undefined;
    const failure = new Promise<never>((_resolve, reject) => {
        rejectFailure = reject;
    });
    const send = (name: "input" | "eof", payload?: { data: string }) =>
        void stream
            .send({ name, ...(payload === undefined ? {} : { payload }) })
            .catch(rejectFailure);
    const onData = (chunk: string | Buffer) => {
        const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        send("input", { data: value.toString("base64") });
    };
    const onEnd = () => send("eof");
    input.on("data", onData);
    if ("readableEnded" in input && input.readableEnded === true) onEnd();
    else input.once("end", onEnd);
    input.resume();
    return {
        cleanup() {
            input.off("data", onData);
            input.off("end", onEnd);
            input.pause();
            restoreTerminal();
        },
        failure,
    };
}

function readCommandResult(value: JsonValue | undefined): CliCommandWireResult {
    const result = Input.asRecord(value);
    if (result?.kind === "text" && typeof result.text === "string")
        return { kind: "text", text: result.text };
    if (result?.kind === "json" && result.value !== undefined)
        return {
            kind: "json",
            ...(typeof result.text === "string" ? { text: result.text } : {}),
            value: result.value,
        };
    throw new Error("Invalid CLI command stream result.");
}

