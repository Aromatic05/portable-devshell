import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";

import type {
    ExtensionManagedProcess,
    ExtensionProcessCapability,
} from "@portable-devshell/extension/process";

import type {
    AgentProviderHandle,
    AgentProviderWebHandle,
} from "../../../builtin/provider/AgentProvider.js";
import type { AgentToolSession } from "../../../builtin/provider/AgentToolSession.js";
import type { AgentWorkerTarget } from "../../../builtin/worker/AgentWorkerTarget.js";
import {
    AgentManagedChildProcess,
    assertProviderToolTarget,
    resolveSiblingModulePath,
    startProviderChildProcess,
} from "../../shared/AgentChildProcessBase.js";
import type {
    PiChildAgentCommandMessage,
    PiChildMessage,
    PiParentMessage,
} from "../protocol/Process.js";
import { encodePiToolError } from "../protocol/Process.js";

export interface PiAgentProcessWebOptions {
    agentDirectory: string;
    entrypoint: string;
    managedInstallRoot: string;
    moduleRoot: string;
    processes: ExtensionProcessCapability;
    runtimeDirectory: string;
    webBasePath: string;
}

export interface PiAgentProcessStartOptions extends PiAgentProcessWebOptions {
    agentId: string;
    localCwd: string;
    target: AgentWorkerTarget;
    tools: AgentToolSession;
}

export interface PiAgentRuntimeFactory {
    start(options: PiAgentProcessStartOptions): Promise<AgentProviderHandle>;
    startWeb(options: PiAgentProcessWebOptions): Promise<AgentProviderWebHandle>;
}

export class PiAgentProcessFactory implements PiAgentRuntimeFactory {
    readonly #childModulePath: string;
    #runtime?: PiSharedProcess;
    #webHandle?: PiProviderWebHandle;
    #lifecycleTail: Promise<void> = Promise.resolve();

    constructor(options: { childModulePath?: string } = {}) {
        this.#childModulePath =
            options.childModulePath ??
            resolveSiblingModulePath(import.meta.url, "./AgentChild.ts", "./AgentChild.js");
    }

    async start(options: PiAgentProcessStartOptions): Promise<AgentProviderHandle> {
        return await this.#exclusive(async () => {
            const runtime = await this.#ensureRuntime(options);

            try {
                await runtime.startAgent(options);
            } catch (error) {
                if (
                    runtime.agentCount === 0 &&
                    this.#webHandle === undefined &&
                    this.#runtime === runtime
                ) {
                    this.#runtime = undefined;
                    await runtime.shutdown().catch(() => runtime.terminate());
                }
                throw error;
            }

            return new PiAgentSessionHandle(
                runtime,
                options.agentId,
                async () => await this.#stopAgent(runtime, options.agentId),
            );
        });
    }

    async startWeb(options: PiAgentProcessWebOptions): Promise<AgentProviderWebHandle> {
        return await this.#exclusive(async () => {
            const runtime = await this.#ensureRuntime(options);
            if (this.#webHandle !== undefined) return this.#webHandle;
            const handle = new PiProviderWebHandle(
                runtime,
                async (active) => await this.#stopWeb(runtime, active),
            );
            this.#webHandle = handle;
            return handle;
        });
    }

    async #stopAgent(runtime: PiSharedProcess, agentId: string): Promise<void> {
        await this.#exclusive(async () => {
            if (this.#runtime !== runtime) return;
            let failure: unknown;
            try {
                await runtime.stopAgent(agentId);
            } catch (error) {
                failure = error;
            }
            if (runtime.agentCount === 0 && this.#webHandle === undefined) {
                this.#runtime = undefined;
                await runtime.shutdown().catch((error) => {
                    runtime.terminate();
                    if (failure === undefined) failure = error;
                });
            }
            if (failure !== undefined) throw failure;
        });
    }

    async #stopWeb(runtime: PiSharedProcess, handle: PiProviderWebHandle): Promise<void> {
        await this.#exclusive(async () => {
            if (this.#webHandle !== handle) return;
            this.#webHandle = undefined;
            if (this.#runtime !== runtime || runtime.agentCount > 0) return;
            this.#runtime = undefined;
            try {
                await runtime.shutdown();
            } catch (error) {
                runtime.terminate();
                throw error;
            }
        });
    }

    async #ensureRuntime(options: PiAgentProcessWebOptions): Promise<PiSharedProcess> {
        let runtime = this.#runtime;
        if (runtime !== undefined) {
            runtime.assertCompatible(options);
            return runtime;
        }

        await mkdir(options.runtimeDirectory, { recursive: true });
        const managedProcess = await startProviderChildProcess({
            childModulePath: this.#childModulePath,
            cwd: options.runtimeDirectory,
            moduleRoot: options.moduleRoot,
            processes: options.processes,
        });
        runtime = new PiSharedProcess(managedProcess, options);
        try {
            await runtime.initialize();
        } catch (error) {
            runtime.terminate();
            throw error;
        }
        this.#runtime = runtime;
        void runtime.closed.then(() => {
            if (this.#runtime === runtime) this.#runtime = undefined;
            if (this.#webHandle?.owns(runtime)) this.#webHandle = undefined;
        });
        return runtime;
    }

    async #exclusive<T>(action: () => Promise<T>): Promise<T> {
        const previous = this.#lifecycleTail;
        let release!: () => void;
        this.#lifecycleTail = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await action();
        } finally {
            release();
        }
    }
}

class PiAgentSessionHandle implements AgentProviderHandle {
    readonly #agentId: string;
    readonly #close: () => void;
    readonly #runtime: PiSharedProcess;
    readonly #stopAgent: () => Promise<void>;
    readonly closed: Promise<void>;
    #stopped = false;

    constructor(runtime: PiSharedProcess, agentId: string, stopAgent: () => Promise<void>) {
        this.#runtime = runtime;
        this.#agentId = agentId;
        this.#stopAgent = stopAgent;
        let close!: () => void;
        const localClosed = new Promise<void>((resolve) => {
            close = resolve;
        });
        this.#close = close;
        this.closed = Promise.race([localClosed, runtime.closed]);
    }

    get web(): { upstream: URL } {
        return { upstream: new URL(this.#runtime.web.upstream) };
    }

    async prompt(message: string): Promise<void> {
        await this.#command("prompt", message);
    }

    async steer(message: string): Promise<void> {
        await this.#command("steer", message);
    }

    async followUp(message: string): Promise<void> {
        await this.#command("followUp", message);
    }

    async abort(): Promise<void> {
        await this.#command("abort");
    }

    async reload(): Promise<void> {
        await this.#command("reload");
    }

    async waitForIdle(): Promise<void> {
        await this.#command("wait");
    }

    async stop(): Promise<void> {
        if (this.#stopped) return;
        this.#stopped = true;
        try {
            await this.#stopAgent();
        } finally {
            this.#close();
        }
    }

    async #command(
        command: PiChildAgentCommandMessage["command"],
        message?: string,
    ): Promise<void> {
        if (this.#stopped) throw new Error(`Pi Agent ${this.#agentId} is already stopped.`);
        await this.#runtime.command(this.#agentId, command, message);
    }
}

class PiProviderWebHandle implements AgentProviderWebHandle {
    readonly #close: () => void;
    readonly #runtime: PiSharedProcess;
    readonly #stopWeb: (handle: PiProviderWebHandle) => Promise<void>;
    readonly closed: Promise<void>;
    #stopped = false;

    constructor(runtime: PiSharedProcess, stopWeb: (handle: PiProviderWebHandle) => Promise<void>) {
        this.#runtime = runtime;
        this.#stopWeb = stopWeb;
        let close!: () => void;
        const localClosed = new Promise<void>((resolve) => {
            close = resolve;
        });
        this.#close = close;
        this.closed = Promise.race([localClosed, runtime.closed]);
    }

    get upstream(): URL {
        return new URL(this.#runtime.web.upstream);
    }

    owns(runtime: PiSharedProcess): boolean {
        return this.#runtime === runtime;
    }

    async stop(): Promise<void> {
        if (this.#stopped) return;
        await this.#stopWeb(this);
        this.#stopped = true;
        this.#close();
    }
}

class PiSharedProcess {
    readonly #base: AgentManagedChildProcess<PiParentMessage>;
    readonly #identity: Pick<
        PiAgentProcessWebOptions,
        "agentDirectory" | "entrypoint" | "managedInstallRoot" | "runtimeDirectory" | "webBasePath"
    >;
    readonly #agents = new Set<string>();
    readonly #toolCalls = new Map<string, AbortController>();
    readonly #toolSessions = new Map<string, AgentToolSession>();
    #web?: { upstream: URL };
    readonly closed: Promise<void>;

    constructor(child: ExtensionManagedProcess, options: PiAgentProcessWebOptions) {
        this.#identity = {
            agentDirectory: options.agentDirectory,
            entrypoint: options.entrypoint,
            managedInstallRoot: options.managedInstallRoot,
            runtimeDirectory: options.runtimeDirectory,
            webBasePath: options.webBasePath,
        };
        this.#base = new AgentManagedChildProcess<PiParentMessage>({
            child,
            closeOnTerminate: "after-signal",
            onCleanup: (error) => {
                for (const controller of this.#toolCalls.values()) controller.abort(error);
                this.#toolCalls.clear();
                this.#agents.clear();
                this.#toolSessions.clear();
            },
            onMessage: (message) => this.#onMessage(message),
            providerLabel: "Pi",
        });
        this.closed = this.#base.closed;
    }

    get agentCount(): number {
        return this.#agents.size;
    }

    get web(): { upstream: URL } {
        if (this.#web === undefined) throw new Error("Pi provider WebUI is not initialized.");
        return this.#web;
    }

    assertCompatible(options: PiAgentProcessWebOptions): void {
        for (const field of [
            "runtimeDirectory",
            "agentDirectory",
            "entrypoint",
            "managedInstallRoot",
            "webBasePath",
        ] as const) {
            if (options[field] !== this.#identity[field]) {
                throw new Error(
                    `Pi provider shared process cannot change ${field} while Agents are running.`,
                );
            }
        }
    }

    async initialize(): Promise<void> {
        await this.#base.initialize({
            agentDirectory: this.#identity.agentDirectory,
            entrypoint: this.#identity.entrypoint,
            managedInstallRoot: this.#identity.managedInstallRoot,
            type: "init",
            webBasePath: this.#identity.webBasePath,
        });
    }

    async startAgent(options: PiAgentProcessStartOptions): Promise<void> {
        if (this.#agents.has(options.agentId))
            throw new Error(`Pi Agent already exists: ${options.agentId}`);
        this.assertCompatible(options);
        assertProviderToolTarget("Pi", options.target, options.tools);
        this.#toolSessions.set(options.agentId, options.tools);
        try {
            await this.#base.request({
                agentId: options.agentId,
                ...(options.tools.capabilities === undefined
                    ? {}
                    : { capabilities: { ...options.tools.capabilities } }),
                id: randomUUID(),
                localCwd: options.localCwd,
                modelTools: options.tools.modelTools.map((tool) => ({ ...tool })),
                ...(options.tools.skillPolicy === undefined
                    ? {}
                    : {
                          skillPolicy: {
                              ...(options.tools.skillPolicy.allowedExtensions === undefined
                                  ? {}
                                  : {
                                        allowedExtensions: [
                                            ...options.tools.skillPolicy.allowedExtensions,
                                        ],
                                    }),
                              ...(options.tools.skillPolicy.remoteAccess === undefined
                                  ? {}
                                  : {
                                        remoteAccess: options.tools.skillPolicy.remoteAccess,
                                    }),
                          },
                      }),
                target: options.target,
                tools: options.tools.tools.map((tool) => ({ ...tool })),
                type: "agent.start",
            });
        } catch (error) {
            this.#toolSessions.delete(options.agentId);
            throw error;
        }
        this.#agents.add(options.agentId);
    }

    async command(
        agentId: string,
        command: PiChildAgentCommandMessage["command"],
        message?: string,
    ): Promise<void> {
        if (!this.#agents.has(agentId)) throw new Error(`Unknown Pi Agent: ${agentId}`);
        await this.#base.request({
            agentId,
            command,
            id: randomUUID(),
            ...(message === undefined ? {} : { message }),
            type: "agent.command",
        });
    }

    async stopAgent(agentId: string): Promise<void> {
        if (!this.#agents.has(agentId)) return;
        try {
            await this.command(agentId, "stop");
        } finally {
            this.#agents.delete(agentId);
            this.#toolSessions.delete(agentId);
        }
    }

    async shutdown(): Promise<void> {
        if (!this.#base.beginShutdown()) return;
        try {
            await this.#base.request({ id: randomUUID(), type: "shutdown" }, true);
        } finally {
            this.terminate();
            await this.closed;
        }
    }

    terminate(): void {
        this.#base.terminate();
    }

    async #onMessage(value: unknown): Promise<void> {
        const message = value as PiChildMessage;
        if (message?.type === "ready") {
            if (!message.ok) {
                this.#base.rejectReady(
                    new Error(message.error ?? "Pi provider child initialization failed."),
                );
            } else if (message.webUpstream === undefined) {
                this.#base.rejectReady(new Error("Pi provider child did not expose its WebUI."));
            } else {
                this.#web = { upstream: new URL(message.webUpstream) };
                this.#base.resolveReady();
            }
            return;
        }
        if (message?.type === "result") {
            this.#base.settleResult(message);
            return;
        }
        if (message?.type === "tool.cancel") {
            this.#toolCalls
                .get(message.callId)
                ?.abort(new Error(`Pi tool call ${message.callId} was cancelled.`));
            return;
        }
        if (message?.type === "tool.close") {
            await this.#handleToolClose(message.agentId, message.callId);
            return;
        }
        if (message?.type === "tool.call") {
            await this.#handleToolCall(message);
        }
    }

    async #handleToolCall(message: Extract<PiChildMessage, { type: "tool.call" }>): Promise<void> {
        const session = this.#toolSessions.get(message.agentId);
        if (session === undefined) {
            await this.#base.send({
                agentId: message.agentId,
                callId: message.callId,
                error: encodePiToolError(
                    new Error(`Unknown Pi Agent tool session: ${message.agentId}`),
                ),
                ok: false,
                type: "tool.result",
            });
            return;
        }
        const controller = new AbortController();
        this.#toolCalls.set(message.callId, controller);
        try {
            const result = await session.callTool(
                message.toolName,
                message.input,
                message.operationId,
                controller.signal,
                (progress) => {
                    void this.#base
                        .send({
                            agentId: message.agentId,
                            callId: message.callId,
                            progress,
                            type: "tool.progress",
                        })
                        .catch(() => undefined);
                },
            );
            await this.#base.send({
                agentId: message.agentId,
                callId: message.callId,
                ok: true,
                result,
                type: "tool.result",
            });
        } catch (error) {
            await this.#base.send({
                agentId: message.agentId,
                callId: message.callId,
                error: encodePiToolError(error),
                ok: false,
                type: "tool.result",
            });
        } finally {
            this.#toolCalls.delete(message.callId);
        }
    }

    async #handleToolClose(agentId: string, callId: string): Promise<void> {
        const session = this.#toolSessions.get(agentId);
        try {
            await session?.close();
            await this.#base.send({
                agentId,
                callId,
                ok: true,
                result: null,
                type: "tool.result",
            });
        } catch (error) {
            await this.#base.send({
                agentId,
                callId,
                error: encodePiToolError(error),
                ok: false,
                type: "tool.result",
            });
        }
    }
}
