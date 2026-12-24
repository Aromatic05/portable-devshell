import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";

import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type { JsonValue } from "@portable-devshell/shared";
import type {
    ExtensionManagedProcess,
    ExtensionProcessCapability,
} from "@portable-devshell/extension/process";

import type { AgentProviderHandle } from "../../builtin/provider/AgentProvider.js";
import {
    AgentTaskHandleRegistry,
    extractToolResultPresentation,
    hasExplicitAgentTaskCursor,
    modelToolsUseTaskHandles,
    prepareAgentModelToolInput,
    projectAgentModelToolResult,
} from "../../builtin/provider/AgentToolProjection.js";
import type { AgentToolSession } from "../../builtin/provider/AgentToolSession.js";
import type { AgentWorkerTarget } from "../../builtin/worker/AgentWorkerTarget.js";
import {
    AgentManagedChildProcess,
    assertProviderToolTarget,
    resolveSiblingModulePath,
    startProviderChildProcess,
} from "../shared/AgentChildProcessBase.js";
import { formatAgentToolError } from "../shared/AgentToolError.js";
import type { OpenCodeChildMessage, OpenCodeParentMessage } from "./OpenCodeProcessProtocol.js";

export interface OpenCodeAgentProcessStartOptions {
    agentId: string;
    command: string;
    localCwd: string;
    moduleRoot: string;
    processes: ExtensionProcessCapability;
    stateDirectory: string;
    target: AgentWorkerTarget;
    tools: AgentToolSession;
}

export interface OpenCodeAgentRuntimeFactory {
    start(options: OpenCodeAgentProcessStartOptions): Promise<AgentProviderHandle>;
}

export class OpenCodeAgentProcessFactory implements OpenCodeAgentRuntimeFactory {
    readonly #childModulePath: string;

    constructor(options: { childModulePath?: string } = {}) {
        this.#childModulePath =
            options.childModulePath ??
            resolveSiblingModulePath(
                import.meta.url,
                "./OpenCodeAgentChild.ts",
                "./OpenCodeAgentChild.js",
            );
    }

    async start(options: OpenCodeAgentProcessStartOptions): Promise<AgentProviderHandle> {
        assertProviderToolTarget("OpenCode", options.target, options.tools);
        await Promise.all([
            mkdir(options.localCwd, { recursive: true }),
            mkdir(options.stateDirectory, { recursive: true }),
        ]);
        const child = await startProviderChildProcess({
            childModulePath: this.#childModulePath,
            cwd: options.stateDirectory,
            moduleRoot: options.moduleRoot,
            processes: options.processes,
        });
        const runtime = new OpenCodeManagedProcess(child, options);
        try {
            await runtime.initialize();
            return new OpenCodeAgentHandle(runtime);
        } catch (error) {
            runtime.terminate();
            throw error;
        }
    }
}

class OpenCodeAgentHandle implements AgentProviderHandle {
    readonly #runtime: OpenCodeManagedProcess;
    readonly closed: Promise<void>;
    #stopped = false;

    constructor(runtime: OpenCodeManagedProcess) {
        this.#runtime = runtime;
        this.closed = runtime.closed;
    }

    async abort(): Promise<void> {
        if (this.#stopped) return;
        await this.#runtime.command("abort");
    }

    async prompt(message: string): Promise<void> {
        if (this.#stopped) throw new Error("OpenCode Agent is already stopped.");
        await this.#runtime.command("prompt", message);
    }

    async waitForIdle(): Promise<void> {
        if (this.#stopped) return;
        await this.#runtime.command("wait");
    }

    async stop(): Promise<void> {
        if (this.#stopped) return;
        this.#stopped = true;
        try {
            await this.#runtime.command("stop");
        } finally {
            this.#runtime.terminate();
        }
    }
}

class OpenCodeManagedProcess {
    readonly #base: AgentManagedChildProcess<OpenCodeParentMessage>;
    readonly #controller = new AbortController();
    readonly #options: OpenCodeAgentProcessStartOptions;
    readonly #taskHandles?: AgentTaskHandleRegistry;
    readonly closed: Promise<void>;

    constructor(child: ExtensionManagedProcess, options: OpenCodeAgentProcessStartOptions) {
        this.#options = options;
        if (modelToolsUseTaskHandles(options.tools.modelTools)) {
            this.#taskHandles = new AgentTaskHandleRegistry();
        }
        this.#base = new AgentManagedChildProcess<OpenCodeParentMessage>({
            child,
            closeOnExit: true,
            closeOnTerminate: "immediate",
            onCleanup: (error) => this.#controller.abort(error),
            onMessage: (message) => this.#onMessage(message),
            providerLabel: "OpenCode",
        });
        this.closed = this.#base.closed;
    }

    async initialize(): Promise<void> {
        await this.#base.initialize({
            command: this.#options.command,
            id: randomUUID(),
            localCwd: this.#options.localCwd,
            modelTools: this.#options.tools.modelTools.map((tool) => ({ ...tool })),
            stateDirectory: this.#options.stateDirectory,
            type: "init",
        });
    }

    async command(command: "abort" | "prompt" | "stop" | "wait", message?: string): Promise<void> {
        await this.#base.request(
            {
                command,
                id: randomUUID(),
                ...(message === undefined ? {} : { message }),
                type: "command",
            },
            command === "stop",
        );
    }

    terminate(): void {
        this.#base.terminate();
    }

    async #onMessage(value: unknown): Promise<void> {
        const message = value as OpenCodeChildMessage;
        if (message?.type === "ready") {
            if (message.ok) this.#base.resolveReady();
            else {
                this.#base.rejectReady(
                    new Error(message.error ?? "OpenCode provider child initialization failed."),
                );
            }
            return;
        }
        if (message?.type === "result") {
            this.#base.settleResult(message);
            return;
        }
        if (message?.type === "tool.call") {
            await this.#handleToolCall(message);
        }
    }

    async #handleToolCall(
        message: Extract<OpenCodeChildMessage, { type: "tool.call" }>,
    ): Promise<void> {
        try {
            const taskHandles = this.#taskHandles;
            const updateCursor = !hasExplicitAgentTaskCursor(message.toolName, message.input);
            const input = prepareAgentModelToolInput(
                message.toolName,
                message.input,
                taskHandles === undefined
                    ? undefined
                    : {
                          defaultInstance: this.#options.tools.target.instance,
                          taskHandles,
                      },
            );
            const callInstance =
                typeof input === "object" &&
                input !== null &&
                !Array.isArray(input) &&
                typeof input.instance === "string" &&
                input.instance.trim().length > 0
                    ? input.instance.trim()
                    : undefined;
            const rawResult = await this.#options.tools.callTool(
                message.toolName,
                input,
                message.operationId,
                this.#controller.signal,
            );
            const extracted = extractToolResultPresentation(rawResult as JsonValue);
            const projected = projectAgentModelToolResult(
                message.toolName,
                extracted.structured as ExtensionJsonValue,
                taskHandles === undefined
                    ? undefined
                    : {
                          defaultInstance: this.#options.tools.target.instance,
                          ...(callInstance === undefined ? {} : { instance: callInstance }),
                          taskHandles,
                          updateCursor,
                      },
            );
            const structuredJson =
                extracted.texts.length === 0 ? undefined : JSON.stringify(extracted.structured);
            const extraTexts = extracted.texts.filter(
                (entry) => entry.length > 0 && entry !== projected && entry !== structuredJson,
            );
            const text = [projected, ...extraTexts].filter(Boolean).join("\n");
            await this.#base.send({
                callId: message.callId,
                ...(extracted.images.length === 0
                    ? {}
                    : {
                          images: extracted.images.map((image) => ({
                              data: image.data,
                              mimeType: image.mimeType,
                          })),
                      }),
                ok: true,
                result: text,
                type: "tool.result",
            });
        } catch (error) {
            await this.#base.send({
                callId: message.callId,
                error: formatAgentToolError(error),
                ok: false,
                type: "tool.result",
            });
        }
    }
}
