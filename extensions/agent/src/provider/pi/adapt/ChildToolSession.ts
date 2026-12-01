import { randomUUID } from "node:crypto";

import type { DevshellPiToolSession } from "./index.js";
import type { JsonValue } from "@portable-devshell/shared";
import type {
    AgentModelToolDefinition,
    AgentToolCapabilities,
    AgentToolDefinition,
    AgentToolSkillPolicy,
} from "../../../builtin/provider/AgentToolSession.js";
import type { AgentWorkerTarget } from "../../../builtin/worker/AgentWorkerTarget.js";
import type {
    PiChildMessage,
    PiParentMessage,
    PiParentToolProgressMessage,
    PiParentToolResultMessage,
} from "../protocol/Process.js";
import { decodePiToolError } from "../protocol/Process.js";

interface PendingToolRequest {
    onProgress?: (progress: JsonValue) => void;
    reject(error: Error): void;
    resolve(value: JsonValue): void;
}

export class PiChildToolSession implements DevshellPiToolSession {
    readonly capabilities?: AgentToolCapabilities;
    readonly skillPolicy?: AgentToolSkillPolicy;
    readonly target: AgentWorkerTarget;
    readonly modelTools: readonly AgentModelToolDefinition[];
    readonly tools: readonly AgentToolDefinition[];
    readonly #agentId: string;
    readonly #pending = new Map<string, PendingToolRequest>();
    readonly #send: (message: PiChildMessage) => Promise<void> | void;
    #closed = false;

    constructor(options: {
        agentId: string;
        capabilities?: AgentToolCapabilities;
        modelTools: readonly AgentModelToolDefinition[];
        send(message: PiChildMessage): Promise<void> | void;
        skillPolicy?: AgentToolSkillPolicy;
        target: AgentWorkerTarget;
        tools: readonly AgentToolDefinition[];
    }) {
        this.#agentId = options.agentId;
        this.#send = options.send;
        if (options.capabilities !== undefined) {
            this.capabilities = { ...options.capabilities };
        }
        if (options.skillPolicy !== undefined) {
            this.skillPolicy = {
                ...(options.skillPolicy.allowedExtensions === undefined
                    ? {}
                    : {
                          allowedExtensions: [
                              ...options.skillPolicy.allowedExtensions,
                          ],
                      }),
                ...(options.skillPolicy.remoteAccess === undefined
                    ? {}
                    : { remoteAccess: options.skillPolicy.remoteAccess }),
            };
        }
        this.target = { ...options.target };
        this.modelTools = options.modelTools.map((tool) => ({ ...tool }));
        this.tools = options.tools.map((tool) => ({ ...tool }));
    }

    async callTool(
        toolName: string,
        input: JsonValue,
        operationId: string,
        signal?: AbortSignal,
        onProgress?: (progress: JsonValue) => void,
    ): Promise<JsonValue> {
        if (this.#closed)
            throw new Error(
                `Pi Agent ${this.#agentId} tool session is closed.`,
            );
        signal?.throwIfAborted();
        const callId = randomUUID();
        const response = new Promise<JsonValue>((resolve, reject) => {
            this.#pending.set(callId, { onProgress, resolve, reject });
        });
        const abort = () => {
            const pending = this.#pending.get(callId);
            if (pending === undefined) return;
            this.#pending.delete(callId);
            void Promise.resolve(
                this.#send({
                    agentId: this.#agentId,
                    callId,
                    type: "tool.cancel",
                }),
            ).catch(() => undefined);
            pending.reject(abortError(signal));
        };
        signal?.addEventListener("abort", abort, { once: true });
        try {
            await this.#send({
                agentId: this.#agentId,
                callId,
                input,
                operationId,
                toolName,
                type: "tool.call",
            });
            return await response;
        } catch (error) {
            this.#pending.delete(callId);
            throw error;
        } finally {
            signal?.removeEventListener("abort", abort);
        }
    }

    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        const active = [...this.#pending.entries()];
        this.#pending.clear();
        for (const [callId, pending] of active) {
            void Promise.resolve(
                this.#send({
                    agentId: this.#agentId,
                    callId,
                    type: "tool.cancel",
                }),
            ).catch(() => undefined);
            pending.reject(
                new Error(`Pi Agent ${this.#agentId} tool session closed.`),
            );
        }
        const callId = randomUUID();
        const response = new Promise<JsonValue>((resolve, reject) => {
            this.#pending.set(callId, { resolve, reject });
        });
        try {
            await this.#send({
                agentId: this.#agentId,
                callId,
                type: "tool.close",
            });
            await response;
        } finally {
            this.#pending.delete(callId);
        }
    }

    accept(message: PiParentMessage): boolean {
        if (!("agentId" in message) || message.agentId !== this.#agentId)
            return false;
        if (message.type === "tool.progress") {
            this.#acceptProgress(message);
            return true;
        }
        if (message.type === "tool.result") {
            this.#acceptResult(message);
            return true;
        }
        return false;
    }

    disconnect(error: Error): void {
        this.#closed = true;
        for (const pending of this.#pending.values()) pending.reject(error);
        this.#pending.clear();
    }

    #acceptResult(message: PiParentToolResultMessage): void {
        const pending = this.#pending.get(message.callId);
        if (pending === undefined) return;
        this.#pending.delete(message.callId);
        if (!message.ok) {
            pending.reject(
                decodePiToolError(message.error, "Pi tool request failed."),
            );
            return;
        }
        pending.resolve(message.result ?? null);
    }

    #acceptProgress(message: PiParentToolProgressMessage): void {
        const pending = this.#pending.get(message.callId);
        if (pending?.onProgress === undefined) return;
        try {
            pending.onProgress(message.progress);
        } catch (error) {
            console.warn(
                error instanceof Error ? error : new Error(String(error)),
            );
        }
    }
}

function abortError(signal: AbortSignal | undefined): Error {
    return signal?.reason instanceof Error
        ? signal.reason
        : new Error("Pi tool call was aborted.");
}
