import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    ExtensionManagedProcess,
    ExtensionProcessCapability,
    ExtensionProcessExit,
    ExtensionProcessStartInput,
} from "@portable-devshell/extension/process";

import type {
    SandboxCapabilityRequester,
    SandboxProcessSendInput,
    SandboxProcessStartInput,
    SandboxProcessTerminateInput,
} from "../bridge/Protocol.js";

interface SandboxProcessRuntime {
    closed: Promise<ExtensionProcessExit>;
    messageListeners: Set<(message: ExtensionJsonValue) => void>;
    pendingFlush?: PendingProcessEvents;
    resolveClosed(exit: ExtensionProcessExit): void;
    stderrListeners: Set<(chunk: string) => void>;
    stdoutListeners: Set<(chunk: string) => void>;
}

interface PendingProcessEvents {
    exit?: ExtensionProcessExit;
    messages: ExtensionJsonValue[];
    stderr: string[];
    stderrChars: number;
    stdout: string[];
    stdoutChars: number;
}

const MAX_PENDING_PROCESS_EVENTS = 64;
const MAX_PENDING_STREAM_CHARS = 256 * 1024;

export class SandboxProcessRuntimeManager {
    readonly #processes = new Map<string, SandboxProcessRuntime>();
    readonly #pendingProcessEvents = new Map<string, PendingProcessEvents>();
    #inFlightProcessStarts = 0;

    createCapability(requestCapability: SandboxCapabilityRequester): ExtensionProcessCapability {
        return Object.freeze({
            start: async (input: ExtensionProcessStartInput): Promise<ExtensionManagedProcess> => {
                const request: SandboxProcessStartInput = {
                    command: input.command,
                    ...(input.args === undefined ? {} : { args: [...input.args] }),
                    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
                    ...(input.environment === undefined
                        ? {}
                        : { environment: { ...input.environment } }),
                    ...(input.messages === undefined ? {} : { messages: input.messages }),
                };
                this.#inFlightProcessStarts += 1;
                try {
                    const opened = await requestCapability("processes.start", request);
                    let resolveClosed!: (exit: ExtensionProcessExit) => void;
                    const closed = new Promise<ExtensionProcessExit>((resolve) => {
                        resolveClosed = resolve;
                    });
                    const runtime: SandboxProcessRuntime = {
                        closed,
                        messageListeners: new Set(),
                        resolveClosed,
                        stderrListeners: new Set(),
                        stdoutListeners: new Set(),
                    };
                    this.#processes.set(opened.processId, runtime);
                    const pending = this.#pendingProcessEvents.get(opened.processId);
                    if (pending !== undefined) {
                        this.#pendingProcessEvents.delete(opened.processId);
                    }
                    const managed: ExtensionManagedProcess = {
                        closed,
                        onMessage: (listener) => {
                            runtime.messageListeners.add(listener);
                            return () => runtime.messageListeners.delete(listener);
                        },
                        onStderr: (listener) => {
                            runtime.stderrListeners.add(listener);
                            return () => runtime.stderrListeners.delete(listener);
                        },
                        onStdout: (listener) => {
                            runtime.stdoutListeners.add(listener);
                            return () => runtime.stdoutListeners.delete(listener);
                        },
                        send: async (message) => {
                            await requestCapability(
                                "processes.send",
                                {
                                    message,
                                    processId: opened.processId,
                                } satisfies SandboxProcessSendInput,
                                { unscoped: true },
                            );
                        },
                        terminate: async (signal) => {
                            if (
                                !this.#processes.has(opened.processId) ||
                                runtime.pendingFlush?.exit !== undefined
                            ) {
                                return;
                            }
                            await requestCapability(
                                "processes.terminate",
                                {
                                    processId: opened.processId,
                                    ...(signal === undefined ? {} : { signal }),
                                } satisfies SandboxProcessTerminateInput,
                                { unscoped: true },
                            );
                        },
                    };
                    if (pending !== undefined) {
                        this.#schedulePendingFlush(opened.processId, runtime, pending);
                    }
                    return Object.freeze(managed);
                } finally {
                    this.#inFlightProcessStarts -= 1;
                    if (this.#inFlightProcessStarts === 0) {
                        this.#pendingProcessEvents.clear();
                    }
                }
            },
        });
    }

    handleMessage(processId: string, message: ExtensionJsonValue): void {
        const runtime = this.#processes.get(processId);
        if (runtime === undefined) {
            this.#pendingProcessEvent(processId)?.messages.push(message);
            return;
        }
        if (runtime.pendingFlush !== undefined) {
            runtime.pendingFlush.messages.push(message);
            return;
        }
        for (const listener of runtime.messageListeners) listener(message);
    }

    handleStderr(processId: string, chunk: string): void {
        const runtime = this.#processes.get(processId);
        if (runtime === undefined) {
            const pending = this.#pendingProcessEvent(processId);
            if (pending !== undefined) appendPendingChunk(pending, "stderr", chunk);
            return;
        }
        if (runtime.pendingFlush !== undefined) {
            appendPendingChunk(runtime.pendingFlush, "stderr", chunk);
            return;
        }
        for (const listener of runtime.stderrListeners) listener(chunk);
    }

    handleStdout(processId: string, chunk: string): void {
        const runtime = this.#processes.get(processId);
        if (runtime === undefined) {
            const pending = this.#pendingProcessEvent(processId);
            if (pending !== undefined) appendPendingChunk(pending, "stdout", chunk);
            return;
        }
        if (runtime.pendingFlush !== undefined) {
            appendPendingChunk(runtime.pendingFlush, "stdout", chunk);
            return;
        }
        for (const listener of runtime.stdoutListeners) listener(chunk);
    }

    handleClosed(processId: string, exit: ExtensionProcessExit): void {
        const runtime = this.#processes.get(processId);
        if (runtime === undefined) {
            const pending = this.#pendingProcessEvent(processId);
            if (pending !== undefined) pending.exit = exit;
            return;
        }
        if (runtime.pendingFlush !== undefined) {
            runtime.pendingFlush.exit = exit;
            return;
        }
        this.#closeProcessRuntime(processId, runtime, exit);
    }

    #schedulePendingFlush(
        processId: string,
        runtime: SandboxProcessRuntime,
        pending: PendingProcessEvents,
    ): void {
        const hasBufferedOutput =
            pending.messages.length > 0 || pending.stderr.length > 0 || pending.stdout.length > 0;
        if (hasBufferedOutput) {
            runtime.pendingFlush = pending;
            setImmediate(() => {
                const buffered = runtime.pendingFlush;
                runtime.pendingFlush = undefined;
                if (buffered === undefined || this.#processes.get(processId) !== runtime) {
                    return;
                }
                for (const message of buffered.messages) {
                    for (const listener of runtime.messageListeners) {
                        listener(message);
                    }
                }
                for (const chunk of buffered.stderr) {
                    for (const listener of runtime.stderrListeners) {
                        listener(chunk);
                    }
                }
                for (const chunk of buffered.stdout) {
                    for (const listener of runtime.stdoutListeners) {
                        listener(chunk);
                    }
                }
                if (buffered.exit !== undefined) {
                    this.#closeProcessRuntime(processId, runtime, buffered.exit);
                }
            });
            return;
        }
        if (pending.exit !== undefined) {
            this.#closeProcessRuntime(processId, runtime, pending.exit);
        }
    }

    #pendingProcessEvent(processId: string): PendingProcessEvents | undefined {
        if (this.#inFlightProcessStarts === 0) return undefined;
        let pending = this.#pendingProcessEvents.get(processId);
        if (pending === undefined) {
            while (this.#pendingProcessEvents.size >= MAX_PENDING_PROCESS_EVENTS) {
                const oldest = this.#pendingProcessEvents.keys().next().value;
                if (oldest === undefined) break;
                this.#pendingProcessEvents.delete(oldest);
            }
            pending = { messages: [], stderr: [], stderrChars: 0, stdout: [], stdoutChars: 0 };
            this.#pendingProcessEvents.set(processId, pending);
        }
        return pending;
    }

    #closeProcessRuntime(
        processId: string,
        runtime: SandboxProcessRuntime,
        exit: ExtensionProcessExit,
    ): void {
        if (this.#processes.get(processId) !== runtime) return;
        this.#processes.delete(processId);
        runtime.messageListeners.clear();
        runtime.stderrListeners.clear();
        runtime.stdoutListeners.clear();
        runtime.resolveClosed(Object.freeze({ ...exit }));
    }
}

function appendPendingChunk(
    pending: PendingProcessEvents,
    stream: "stderr" | "stdout",
    chunk: string,
): void {
    const list = stream === "stderr" ? pending.stderr : pending.stdout;
    const countKey = stream === "stderr" ? "stderrChars" : "stdoutChars";
    const bounded = sliceTailSafe(chunk, MAX_PENDING_STREAM_CHARS);
    list.push(bounded);
    pending[countKey] += bounded.length;
    while (pending[countKey] > MAX_PENDING_STREAM_CHARS && list.length > 1) {
        const dropped = list.shift()!;
        pending[countKey] -= dropped.length;
    }
}

function sliceTailSafe(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    let start = text.length - maxChars;
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
    return text.slice(start);
}
