import type {
    ExtensionManagedProcess,
    ExtensionProcessCapability,
} from "@portable-devshell/extension/process";

import { SandboxHandlePool } from "./HandlePool.js";
import type {
    ExtensionHostToSandboxMessage,
    ExtensionSandboxProcessDescriptor,
    SandboxProcessSendInput,
    SandboxProcessStartInput,
    SandboxProcessTerminateInput,
} from "./Protocol.js";

const MAX_STREAM_CHUNK_CHARS = 64 * 1024;
const MAX_STREAM_BACKLOG_CHARS = 1024 * 1024;
const STREAM_FLUSH_INTERVAL_MS = 20;

interface BoundedStreamForwarder {
    dispose(): void;
    flush(): void;
    push(chunk: string): void;
}

interface SandboxManagedProcess {
    disposeStreams(): void;
    process: ExtensionManagedProcess;
    unsubscribes: readonly (() => void)[];
}

export class ExtensionSandboxProcessBridge {
    readonly #capability: ExtensionProcessCapability;
    readonly #pool: SandboxHandlePool<SandboxManagedProcess>;
    readonly #send: (message: ExtensionHostToSandboxMessage) => void;

    constructor(options: {
        acceptanceError: () => Error | undefined;
        capability: ExtensionProcessCapability;
        send: (message: ExtensionHostToSandboxMessage) => void;
    }) {
        this.#capability = options.capability;
        this.#send = options.send;
        this.#pool = new SandboxHandlePool({
            acceptanceError: options.acceptanceError,
            closeErrorMessage: "Extension sandbox managed processes failed to close.",
            label: "Extension sandbox managed process",
            stoppedErrorMessage: "Extension sandbox stopped accepting managed processes.",
        });
    }

    async start(input: SandboxProcessStartInput): Promise<ExtensionSandboxProcessDescriptor> {
        const started = await this.#capability.start(input);
        const acceptanceError = this.#pool.checkAcceptance();
        if (acceptanceError !== undefined) {
            await started.terminate();
            throw acceptanceError;
        }
        const registration: SandboxManagedProcess = {
            disposeStreams: () => undefined,
            process: started,
            unsubscribes: [],
        };
        const processId = this.#pool.add(registration);
        const stderrStream = createBoundedStreamForwarder((chunk) =>
            this.#send({ chunk, processId, type: "processStderr" }),
        );
        const stdoutStream = createBoundedStreamForwarder((chunk) =>
            this.#send({ chunk, processId, type: "processStdout" }),
        );
        registration.disposeStreams = () => {
            stderrStream.dispose();
            stdoutStream.dispose();
        };
        registration.unsubscribes = [
            started.onMessage((message) =>
                this.#send({ message, processId, type: "processMessage" }),
            ),
            started.onStderr((chunk) => stderrStream.push(chunk)),
            started.onStdout((chunk) => stdoutStream.push(chunk)),
        ];
        void started.closed
            .then((exit) => {
                if (!this.#pool.deleteIfMatch(processId, registration)) return;
                for (const off of registration.unsubscribes) off();
                stderrStream.flush();
                stdoutStream.flush();
                registration.disposeStreams();
                this.#send({ exit, processId, type: "processClosed" });
            })
            .catch(() => undefined);
        return { processId };
    }

    async send(input: SandboxProcessSendInput): Promise<void> {
        await this.#pool.require(input.processId).process.send(input.message);
    }

    async terminate(input: SandboxProcessTerminateInput): Promise<void> {
        await this.#pool.require(input.processId).process.terminate(input.signal);
    }

    releaseSubscriptions(): void {
        this.#pool.clearWith((registration) => {
            for (const off of registration.unsubscribes) off();
            registration.disposeStreams();
        });
    }
}

function createBoundedStreamForwarder(emit: (chunk: string) => void): BoundedStreamForwarder {
    let backlog = "";
    let timer: NodeJS.Timeout | undefined;
    let disposed = false;
    const takeHeadChunk = (): string => {
        const chunk = sliceHeadSafe(backlog, MAX_STREAM_CHUNK_CHARS);
        backlog = backlog.slice(chunk.length);
        return chunk;
    };
    const armTimer = () => {
        timer = setTimeout(() => {
            timer = undefined;
            if (disposed || backlog.length === 0) return;
            emit(takeHeadChunk());
            armTimer();
        }, STREAM_FLUSH_INTERVAL_MS);
        timer.unref();
    };
    return {
        push(chunk: string) {
            if (disposed || chunk.length === 0) return;
            if (
                timer === undefined &&
                backlog.length === 0 &&
                chunk.length <= MAX_STREAM_CHUNK_CHARS
            ) {
                emit(chunk);
                armTimer();
                return;
            }
            backlog = sliceTailSafe(backlog + chunk, MAX_STREAM_BACKLOG_CHARS);
            if (timer === undefined && backlog.length > 0) {
                emit(takeHeadChunk());
                armTimer();
            }
        },
        flush() {
            if (disposed) return;
            while (backlog.length > 0) {
                emit(takeHeadChunk());
            }
        },
        dispose() {
            disposed = true;
            backlog = "";
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
        },
    };
}

function sliceHeadSafe(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    let end = maxChars;
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    return end > 0 ? text.slice(0, end) : text.slice(0, Math.min(text.length, maxChars + 1));
}

function sliceTailSafe(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    let start = text.length - maxChars;
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
    return text.slice(start);
}
