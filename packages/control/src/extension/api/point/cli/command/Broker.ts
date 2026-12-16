import {
    createToolTransport,
    hasRemoteInstanceAccess,
    isControlInstanceAdminOperation,
    isInstanceControlPermissionsSubsetOf,
    isRemoteAclSubsetOf,
    isRemoteInstanceAllowed,
    parseDelegatedInstanceSecurity,
    resolveInstanceControlPermissions,
    statelessMcpContextId,
    type ControlInstanceAdminOperation,
    type ControlInstanceConfig,
    type Endpoint,
    type JsonValue,
} from "@portable-devshell/shared";
import type { Instance } from "@portable-devshell/core";
import type {
    CliCommandIo,
    CliModelCommandInvocationContext,
} from "@portable-devshell/extension/cli";

import type { ContextApi } from "../../../../../context/Api.js";
import type { ObjectCoreRuntime, Principal } from "../../../../../object/Api.js";
import type { CliExtensionCommandService } from "./index.js";

export function modelCommandAuthorized(
    _allowed: readonly string[] | undefined,
    _command: { id: string; extensionId: string },
): boolean {
    // Installed and enabled extensions are trusted for model surfaces.
    return true;
}

/** Connect Worker-owned command sessions to authorized model CLI extensions. */
export class ModelCommandBroker {
    readonly #active = new Map<string, AbortController>();
    readonly #configuredInstances?: () => readonly ControlInstanceConfig[];
    readonly #instances: { list(): readonly Instance[] };
    readonly #contexts: ContextApi;
    readonly #commands: CliExtensionCommandService;
    readonly #endpoint: Endpoint;
    readonly #listeners = new Map<Instance, () => void>();
    readonly #objectCore?: ObjectCoreRuntime;
    readonly #unsubscribe: () => void;

    constructor(options: {
        changes: { onChange(listener: () => void): () => void };
        commands: CliExtensionCommandService;
        configuredInstances?: () => readonly ControlInstanceConfig[];
        contexts: ContextApi;
        endpoint: Endpoint;
        instances: { list(): readonly Instance[] };
        objectCore?: ObjectCoreRuntime;
    }) {
        this.#configuredInstances = options.configuredInstances;
        this.#instances = options.instances;
        this.#contexts = options.contexts;
        this.#commands = options.commands;
        this.#endpoint = options.endpoint;
        this.#objectCore = options.objectCore;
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
            .filter((command) => !(stateless && command.id === "memory"));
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
        const contextRegistry = this.#contexts.registry as {
            getEntryInstance?(ctxId: string): string | undefined;
        };
        let entryInstance: string;
        if (stateless) {
            entryInstance = name;
        } else if (typeof contextRegistry.getEntryInstance === "function") {
            const authoritativeEntry = contextRegistry.getEntryInstance(
                request.ctxId,
            );
            if (authoritativeEntry === undefined) {
                await output(
                    "stderr",
                    "Active Context has no authoritative entry instance.\n",
                );
                await sessions.complete({
                    exitCode: 1,
                    sessionId: request.sessionId,
                });
                return;
            }
            entryInstance = authoritativeEntry;
        } else {
            entryInstance = context?.environments[0]?.instance ?? name;
        }
        const isAutoRemoteContext = context?.autoRemote === true;
        const entryDescriptor = this.#instances
            .list()
            .find((item) => item.config.name === entryInstance);
        // Fail closed if the authoritative entry instance is stopped/disabled/missing;
        // never fall back to the current remote hop target's ACL or control mounts.
        const entryRemoteAcl =
            entryDescriptor === undefined ? [] : entryDescriptor.config.remoteAcl;
        const entryControlInstances =
            entryDescriptor === undefined
                ? []
                : (entryDescriptor.config.controlInstances ??
                  resolveInstanceControlPermissions({ remote: entryRemoteAcl }));
        if (
            commandId === "instance" &&
            isControlInstanceAdminOperation(argv[0])
        ) {
            const adminOp: ControlInstanceAdminOperation = argv[0];
            const allowedViaCore = this.#isControlInstanceOpAllowedViaObjectCore(
                entryInstance,
                stateless ? undefined : request.ctxId,
                adminOp,
            );
            const allowed =
                allowedViaCore !== undefined
                    ? allowedViaCore
                    : entryControlInstances.includes(adminOp);
            if (!allowed) {
                await output(
                    "stderr",
                    `Instance administration (${adminOp}) is not mounted on ${entryInstance}; configure [security.control].instances or use Owner authority.\n`,
                );
                await sessions.complete({ exitCode: 1, sessionId: request.sessionId });
                return;
            }
            if (adminOp === "create") {
                const draftSecurityError = validateDelegatedCreateDraftSecurity(
                    argv[1],
                    entryInstance,
                    entryRemoteAcl,
                    entryControlInstances,
                );
                if (draftSecurityError !== undefined) {
                    await output("stderr", `${draftSecurityError}\n`);
                    await sessions.complete({ exitCode: 1, sessionId: request.sessionId });
                    return;
                }
            } else {
                const targetArg = argv[1];
                if (targetArg !== undefined && targetArg.length > 0) {
                    const targetCheckError = await validateDelegatedInstanceTarget(
                        targetArg,
                        {
                            ctxId: request.ctxId,
                            entryInstance,
                            entryRemoteAcl,
                            stateless,
                            contexts: this.#contexts,
                        },
                    );
                    if (targetCheckError !== undefined) {
                        await output("stderr", `${targetCheckError}\n`);
                        await sessions.complete({ exitCode: 1, sessionId: request.sessionId });
                        return;
                    }
                }
            }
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
                    const includeDisabled =
                        resolveOptions?.includeDisabled === true;
                    const matchesKnownInstance = (candidate: string): boolean =>
                        this.#instances
                            .list()
                            .some((item) => item.config.name === candidate) ||
                        (includeDisabled &&
                            (this.#configuredInstances?.().some(
                                (item) => item.name === candidate,
                            ) ??
                                false));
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
                        if (!matchesKnownInstance(target)) {
                            return undefined;
                        }
                        return { instance: target };
                    }
                    let resolvedName: string | undefined;
                    if (matchesKnownInstance(target)) {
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
            entryInstance,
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

    #isControlInstanceOpAllowedViaObjectCore(
        entryInstance: string,
        ctxId: string | undefined,
        operation: ControlInstanceAdminOperation,
    ): boolean | undefined {
        const core = this.#objectCore;
        if (core === undefined) return undefined;
        const entry = core.registry.getInstanceByName(entryInstance);
        if (entry === undefined) return false;
        let effectiveCtxId: string;
        let isStateless: boolean;
        if (ctxId === undefined) {
            const statelessCtx = core.registry.ensureStatelessContext(entry.id);
            effectiveCtxId = statelessCtx.ctxId;
            isStateless = true;
        } else {
            const ctxRecord = core.registry.getContext(ctxId);
            if (ctxRecord === undefined) {
                // Explicit stateful ctxId missing/discarded in ObjectCore must fail closed.
                return false;
            }
            effectiveCtxId = ctxId;
            isStateless = ctxRecord.stateless === true;
        }
        const objectPrincipal: Principal = {
            actor: {
                entryInstanceId: entry.id,
                entryInstanceName: entry.name,
                kind: "mcp-client",
                subjectId: `cli:${effectiveCtxId}`,
            },
            audience: "model",
            effectiveSpace: {
                ctxId: effectiveCtxId,
                entryInstanceId: entry.id,
                entryInstanceName: entry.name,
                kind: "context",
                ...(isStateless ? { stateless: true } : {}),
            },
        };
        return core.dispatcher.explain(
            objectPrincipal,
            "/control/instances",
            operation,
        ).allowed;
    }
}

function validateDelegatedCreateDraftSecurity(
    rawDraft: string | undefined,
    entryInstance: string,
    entryRemoteAcl: readonly string[] | undefined,
    entryControlInstances: readonly ControlInstanceAdminOperation[],
): string | undefined {
    if (rawDraft === undefined) return undefined;
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawDraft);
    } catch {
        return undefined;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return undefined;
    }
    const security = (parsed as Record<string, unknown>).security;
    let parsedSecurity;
    try {
        parsedSecurity = parseDelegatedInstanceSecurity(security);
    } catch (error) {
        return error instanceof Error
            ? error.message
            : "Invalid delegated instance security configuration.";
    }
    const childRemote = parsedSecurity.remote;
    if (!isRemoteAclSubsetOf(childRemote, entryRemoteAcl)) {
        return `Created instance security.remote cannot exceed ${entryInstance}'s remote ACL.`;
    }
    const childControlInstances = parsedSecurity.controlInstances;
    if (
        !isInstanceControlPermissionsSubsetOf(
            {
                ...(childControlInstances === undefined
                    ? {}
                    : { control: { instances: childControlInstances } }),
                ...(childRemote === undefined ? {} : { remote: childRemote }),
            },
            {
                control: { instances: entryControlInstances },
                ...(entryRemoteAcl === undefined ? {} : { remote: entryRemoteAcl }),
            },
        )
    ) {
        return `Created instance security.control.instances cannot exceed ${entryInstance}'s mounted instance administration permissions.`;
    }
    return undefined;
}

async function validateDelegatedInstanceTarget(
    rawTarget: string,
    options: {
        contexts: ContextApi;
        ctxId: string;
        entryInstance: string;
        entryRemoteAcl: readonly string[] | undefined;
        stateless: boolean;
    },
): Promise<string | undefined> {
    let targetName = rawTarget === "current" ? options.entryInstance : rawTarget;
    if (!options.stateless && rawTarget.startsWith("ih-")) {
        try {
            targetName = await options.contexts.registry.resolveRemoteInstanceHandle(
                options.ctxId,
                rawTarget,
            );
        } catch {
            return `Target instance ${rawTarget} is not accessible from ${options.entryInstance}.`;
        }
    }
    if (!isRemoteInstanceAllowed(options.entryInstance, targetName, options.entryRemoteAcl)) {
        return `Target instance ${rawTarget} is not accessible from ${options.entryInstance}.`;
    }
    if (!options.stateless) {
        try {
            await options.contexts.registry.assertInstanceAvailable(
                options.ctxId,
                targetName,
            );
        } catch {
            return `Target instance ${rawTarget} is masked or unavailable in this Context.`;
        }
    }
    return undefined;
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
