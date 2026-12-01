import {
    canCreateRemoteInstance,
    createToolTransport,
    hasRemoteInstanceAccess,
    isRemoteInstanceAllowed,
    statelessMcpContextId,
    type Endpoint,
    type JsonValue,
} from "@portable-devshell/shared";
import type { Instance } from "@portable-devshell/core";
import type {
    CliCommandIo,
    CliModelCommandInvocationContext,
} from "@portable-devshell/extension/cli";

import type { ContextApi } from "../../../../../context/Api.js";
import type { CliExtensionCommandService } from "./index.js";

// Match only historical generated defaults. Never broaden custom allowlists.
const PRE_MEMORY_MODEL_DEFAULT = ["artifact", "instance", "mcp", "secret", "skill"];
const PRE_RECALL_MODEL_DEFAULT = ["artifact", "comment", "instance", "mcp", "secret", "skill"];

function matchesModelDefault(allowed: readonly string[], defaults: readonly string[]): boolean {
    return allowed.length === defaults.length &&
        defaults.every((id, index) => allowed[index] === id);
}

export function modelCommandAuthorized(
    allowed: readonly string[],
    command: { id: string; extensionId: string },
): boolean {
    if (allowed.includes(command.extensionId)) return true;
    if (command.extensionId === "comment" && command.id === "memory")
        return matchesModelDefault(allowed, PRE_MEMORY_MODEL_DEFAULT);
    return command.extensionId === "recall" && command.id === "recall" &&
        (matchesModelDefault(allowed, PRE_MEMORY_MODEL_DEFAULT) ||
            matchesModelDefault(allowed, PRE_RECALL_MODEL_DEFAULT));
}

/** Connect Worker-owned command sessions to authorized model CLI extensions. */
export class ModelCommandBroker {
    readonly #active = new Map<string, AbortController>();
    readonly #instances: { list(): readonly Instance[] };
    readonly #contexts: ContextApi;
    readonly #commands: CliExtensionCommandService;
    readonly #endpoint: Endpoint;
    readonly #listeners = new Map<Instance, () => void>();
    readonly #unsubscribe: () => void;

    constructor(options: {
        changes: { onChange(listener: () => void): () => void };
        commands: CliExtensionCommandService;
        contexts: ContextApi;
        endpoint: Endpoint;
        instances: { list(): readonly Instance[] };
    }) {
        this.#instances = options.instances;
        this.#contexts = options.contexts;
        this.#commands = options.commands;
        this.#endpoint = options.endpoint;
        this.#sync();
        this.#unsubscribe = options.changes.onChange(() => this.#sync());
    }

    close(): void {
        this.#unsubscribe();
        for (const release of this.#listeners.values()) release();
        this.#listeners.clear();
        for (const controller of this.#active.values()) controller.abort();
        this.#active.clear();
    }

    #sync(): void {
        const current = new Set(this.#instances.list());
        for (const [instance, release] of this.#listeners) {
            if (current.has(instance)) continue;
            release();
            this.#listeners.delete(instance);
        }
        for (const instance of current) {
            if (this.#listeners.has(instance)) continue;
            const sessions = instance.commandSessions;
            const offOpen = sessions.onOpen((request) => {
                const key = `${instance.config.name}\0${request.sessionId}`;
                if (this.#active.has(key)) return;
                const controller = new AbortController();
                this.#active.set(key, controller);
                void this.#handle(instance, request, controller.signal)
                    .catch(async (error: unknown) => {
                        const message = error instanceof Error ? error.message : String(error);
                        await sessions.output({
                            data: `${message}\n`, sessionId: request.sessionId, stream: "stderr",
                        }).catch(() => undefined);
                        await sessions.complete({
                            error: message, exitCode: 1, sessionId: request.sessionId,
                        }).catch(() => undefined);
                    })
                    .finally(() => {
                        if (this.#active.get(key) === controller) this.#active.delete(key);
                    });
            });
            const offClose = sessions.onClose(({ sessionId }) => {
                const key = `${instance.config.name}\0${sessionId}`;
                this.#active.get(key)?.abort();
                this.#active.delete(key);
            });
            this.#listeners.set(instance, () => {
                offOpen();
                offClose();
                const prefix = `${instance.config.name}\0`;
                for (const [key, controller] of this.#active) {
                    if (!key.startsWith(prefix)) continue;
                    controller.abort();
                    this.#active.delete(key);
                }
            });
        }
    }

    async #handle(
        instance: Instance,
        request: {
            argv: readonly string[];
            ctxId: string;
            parentCallId: string;
            sessionId: string;
            taskId?: string;
            workspace: string;
        },
        signal: AbortSignal,
    ): Promise<void> {
        const name = instance.config.name;
        const stateless = request.ctxId === statelessMcpContextId;
        const context = stateless
            ? undefined
            : await this.#contexts.registry.validateForInstance(
                  request.ctxId,
                  name,
              );
        const calls = await createToolTransport(this.#endpoint, name).listCalls({
            callIds: [request.parentCallId], includeOutput: true,
        });
        const parent = calls.find((call) => call.callId === request.parentCallId);
        const parentAllowedSource = parent?.source === "mcp";
        const parentWorkspaceMatches = stateless
            ? parent?.workspace === undefined
            : parent?.workspace === request.workspace;
        if (
            !parentAllowedSource ||
            parent?.ctxId !== request.ctxId ||
            !parentWorkspaceMatches ||
            (request.taskId === undefined
                ? parent.toolName !== "bash_run" || parent.status !== "running"
                : parent.toolName !== "bash_run" ||
                    (parent.status !== "running" &&
                        (parent.status !== "completed" ||
                            taskIdFromResult(parent.output) !== request.taskId)))
        ) {
            throw new Error(
                "Model command provenance does not match the owning ToolCall.",
            );
        }
        if (
            context !== undefined &&
            !context.environments.some(
                (environment) =>
                    environment.instance === name &&
                    (environment.workspace === request.workspace ||
                        parent.workspace === request.workspace),
            )
        ) {
            throw new Error(
                "Model command Workspace does not match the active Context.",
            );
        }

        signal.throwIfAborted();
        const [commandId, ...argv] = request.argv;
        const allowed = this.#commands
            .list()
            .filter(
                (command) =>
                    modelCommandAuthorized(
                        instance.config.modelExtensions,
                        command,
                    ) && !(stateless && command.id === "memory"),
            );
        const sessions = instance.commandSessions;
        const output = async (stream: "stdout" | "stderr", data: string) => {
            for (const chunk of chunks(data)) {
                signal.throwIfAborted();
                await sessions.output({ data: chunk, sessionId: request.sessionId, stream });
            }
        };
        if (commandId === "--help" || commandId === "-h" || commandId === "help") {
            await output("stdout", `Model devshell commands:\n${allowed.map((command) =>
                `  ${command.id}${command.summary ? ` - ${command.summary}` : ""}`).join("\n")}\n`);
            await sessions.complete({ exitCode: 0, sessionId: request.sessionId });
            return;
        }
        if (!allowed.some((command) => command.id === commandId)) {
            await output("stderr", `CLI command ${commandId ?? ""} is unavailable.\n`);
            await sessions.complete({ exitCode: 127, sessionId: request.sessionId });
            return;
        }
        const entryInstance = context?.environments[0]?.instance ?? name;
        const isAutoRemoteContext = context?.autoRemote === true;
        const entryDescriptor =
            this.#instances.list().find((item) => item.config.name === entryInstance) ??
            instance;
        const entryRemoteAcl = entryDescriptor.config.remoteAcl;
        if (
            commandId === "instance" &&
            argv[0] === "create" &&
            !canCreateRemoteInstance(entryRemoteAcl)
        ) {
            await output(
                "stderr",
                `Creating instances requires security.remote = ["*"] on ${entryInstance}.\n`,
            );
            await sessions.complete({ exitCode: 1, sessionId: request.sessionId });
            return;
        }
        const io: CliCommandIo = {
            readInput: async () => undefined,
            requestInput: async () => {
                throw new Error("Model commands cannot request interactive input.");
            },
            writeStderr: async (text) => await output("stderr", text),
            writeStdout: async (text) => await output("stdout", text),
        };
        const invocation: CliModelCommandInvocationContext = {
            allowedExtensions: [...instance.config.modelExtensions],
            ...(stateless ? {} : { ctxId: request.ctxId }),
            context: {
                instanceReference: async (target) => {
                    if (!isRemoteInstanceAllowed(entryInstance, target, entryRemoteAcl)) {
                        return undefined;
                    }
                    if (stateless) {
                        if (
                            target !== name &&
                            !this.#instances
                                .list()
                                .some((item) => item.config.name === target)
                        ) {
                            return undefined;
                        }
                        return { current: target === name };
                    }
                    const reference =
                        await this.#contexts.registry.referenceInstance(
                            request.ctxId,
                            target,
                        );
                    if (reference === undefined) return undefined;
                    return isAutoRemoteContext
                        ? { current: reference.current }
                        : reference;
                },
                resolveInstanceTarget: async (target, resolveOptions) => {
                    if (target === "host") return undefined;
                    if (target === "current" || target === name) {
                        return { instance: name, workspace: request.workspace };
                    }
                    const autoAttach = resolveOptions?.autoAttach === true;
                    if (stateless) {
                        if (
                            !isRemoteInstanceAllowed(
                                entryInstance,
                                target,
                                entryRemoteAcl,
                            )
                        ) {
                            return undefined;
                        }
                        if (
                            !this.#instances
                                .list()
                                .some((item) => item.config.name === target)
                        ) {
                            return undefined;
                        }
                        return { instance: target };
                    }
                    let resolvedName: string | undefined;
                    if (
                        this.#instances
                            .list()
                            .some((item) => item.config.name === target)
                    ) {
                        resolvedName = target;
                    } else {
                        try {
                            resolvedName =
                                await this.#contexts.registry.resolveRemoteInstanceHandle(
                                    request.ctxId,
                                    target,
                                );
                        } catch {
                            return undefined;
                        }
                    }
                    if (resolvedName === "host") return undefined;
                    if (
                        !isRemoteInstanceAllowed(
                            entryInstance,
                            resolvedName,
                            entryRemoteAcl,
                        )
                    ) {
                        return undefined;
                    }
                    try {
                        await this.#contexts.registry.assertInstanceAvailable(
                            request.ctxId,
                            resolvedName,
                        );
                    } catch {
                        return undefined;
                    }
                    const existing =
                        await this.#contexts.registry.resolveEnvironment(
                            request.ctxId,
                            resolvedName,
                        );
                    if (existing?.workspace !== undefined) {
                        return {
                            instance: resolvedName,
                            workspace: existing.workspace,
                        };
                    }
                    if (autoAttach && resolvedName !== entryInstance) {
                        if (
                            isAutoRemoteContext &&
                            this.#contexts.environment.attachAutoRemote !== undefined
                        ) {
                            const attached =
                                await this.#contexts.environment.attachAutoRemote(
                                    request.ctxId,
                                    entryInstance,
                                    resolvedName,
                                    signal,
                                );
                            return {
                                instance: resolvedName,
                                ...(attached.workspace === undefined
                                    ? {}
                                    : { workspace: attached.workspace }),
                            };
                        }
                        return undefined;
                    }
                    return { instance: resolvedName };
                },
            },
            instance: name,
            io,
            remoteAccess: hasRemoteInstanceAccess(entryRemoteAcl),
            requestId: request.sessionId,
            signal,
            workspace: request.workspace,
        };
        const result = await this.#commands.command(commandId!, argv, invocation, io);
        const rendered = result.kind === "text"
            ? result.text
            : result.text ?? JSON.stringify(result.value ?? null, null, 2);
        if (rendered) await output("stdout", rendered.endsWith("\n") ? rendered : `${rendered}\n`);
        await sessions.complete({ exitCode: 0, sessionId: request.sessionId });
    }
}

function taskIdFromResult(value: JsonValue | undefined): string | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const task = value.task;
    return task && typeof task === "object" && !Array.isArray(task) &&
        typeof task.id === "string" ? task.id : undefined;
}

function* chunks(value: string): Generator<string> {
    let current = "";
    let bytes = 0;
    for (const character of value) {
        const size = Buffer.byteLength(character, "utf8");
        if (bytes + size > 128 * 1024 && current) {
            yield current;
            current = "";
            bytes = 0;
        }
        current += character;
        bytes += size;
    }
    if (current) yield current;
}
