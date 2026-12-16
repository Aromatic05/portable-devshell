import {
    createToolTransport, hasRemoteInstanceAccess, isControlInstanceAdminOperation,
    isInstanceControlPermissionsSubsetOf, isInstanceExtensionEnabled, isRemoteAclSubsetOf,
    isRemoteInstanceAllowed, parseDelegatedInstanceSecurity, resolveInstanceControlPermissions,
    statelessMcpContextId, type ControlInstanceAdminOperation, type ControlInstanceConfig,
    type Endpoint, type JsonValue,
} from "@portable-devshell/shared";
import type { Instance } from "@portable-devshell/core";
import type { CliCommandIo, CliModelCommandInvocationContext } from "@portable-devshell/extension/cli";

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
            if (!current.has(instance)) {
                release();
                this.#listeners.delete(instance);
            }
        }
        for (const instance of current) {
            if (this.#listeners.has(instance)) continue;
            const sessions = instance.commandSessions;
            const prefix = `${instance.config.name}\0`;
            const offOpen = sessions.onOpen((request) => {
                const key = `${prefix}${request.sessionId}`;
                if (this.#active.has(key)) return;
                const controller = new AbortController();
                this.#active.set(key, controller);
                void this.#handle(instance, request, controller.signal)
                    .catch(async (error: unknown) => {
                        const message = error instanceof Error ? error.message : String(error);
                        await sessions.output({ data: `${message}\n`, sessionId: request.sessionId, stream: "stderr" }).catch(() => undefined);
                        await sessions.complete({ error: message, exitCode: 1, sessionId: request.sessionId }).catch(() => undefined);
                    })
                    .finally(() => {
                        if (this.#active.get(key) === controller) this.#active.delete(key);
                    });
            });
            const offClose = sessions.onClose(({ sessionId }) => {
                const key = `${prefix}${sessionId}`;
                this.#active.get(key)?.abort();
                this.#active.delete(key);
            });
            this.#listeners.set(instance, () => {
                offOpen();
                offClose();
                for (const [key, controller] of this.#active) {
                    if (key.startsWith(prefix)) {
                        controller.abort();
                        this.#active.delete(key);
                    }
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
        const context = stateless ? undefined : await this.#contexts.registry.validateForInstance(request.ctxId, name);
        const calls = await createToolTransport(this.#endpoint, name).listCalls({
            callIds: [request.parentCallId],
            includeOutput: true,
        });
        const parent = calls.find((call) => call.callId === request.parentCallId);
        const parentWorkspaceMatches = stateless ? parent?.workspace === undefined : parent?.workspace === request.workspace;
        const parentStatusValid =
            parent?.toolName === "bash_run" &&
            (parent.status === "running" ||
                (request.taskId !== undefined && parent.status === "completed" && taskIdFromResult(parent.output) === request.taskId));
        if (parent?.source !== "mcp" || parent.ctxId !== request.ctxId || !parentWorkspaceMatches || !parentStatusValid) {
            throw new Error("Model command provenance does not match the owning ToolCall.");
        }
        if (
            context !== undefined &&
            !context.environments.some(
                (env) => env.instance === name && (env.workspace === request.workspace || parent.workspace === request.workspace),
            )
        ) {
            throw new Error("Model command Workspace does not match the active Context.");
        }

        signal.throwIfAborted();
        const [commandId, ...argv] = request.argv;
        const configuredTarget = this.#configuredInstances?.().find((item) => item.name === name);
        const isExtensionEnabled = (extensionId: string): boolean =>
            configuredTarget !== undefined
                ? isInstanceExtensionEnabled(configuredTarget.extensions, extensionId)
                : instance.config.disabledExtensions?.includes(extensionId) !== true;
        const allowed = this.#commands
            .list()
            .filter((cmd) => !(stateless && cmd.id === "memory") && isExtensionEnabled(cmd.extensionId));

        const sessions = instance.commandSessions;
        const output = async (stream: "stdout" | "stderr", data: string) => {
            for (const chunk of chunks(data)) {
                signal.throwIfAborted();
                await sessions.output({ data: chunk, sessionId: request.sessionId, stream });
            }
        };
        const fail = async (message: string, exitCode = 1) => {
            await output("stderr", `${message}\n`);
            await sessions.complete({ exitCode, sessionId: request.sessionId });
        };

        if (commandId === "--help" || commandId === "-h" || commandId === "help") {
            const listing = allowed.map((cmd) => `  ${cmd.id}${cmd.summary ? ` - ${cmd.summary}` : ""}`).join("\n");
            await output("stdout", `Model devshell commands:\n${listing}\n`);
            await sessions.complete({ exitCode: 0, sessionId: request.sessionId });
            return;
        }
        if (!allowed.some((cmd) => cmd.id === commandId)) return await fail(`CLI command ${commandId ?? ""} is unavailable.`, 127);

        const registryWithEntry = this.#contexts.registry as { getEntryInstance?(ctxId: string): string | undefined };
        const entryInstance = stateless
            ? name
            : typeof registryWithEntry.getEntryInstance === "function"
              ? registryWithEntry.getEntryInstance(request.ctxId)
              : (context?.environments[0]?.instance ?? name);
        if (entryInstance === undefined) return await fail("Active Context has no authoritative entry instance.");

        const isAutoRemoteContext = context?.autoRemote === true;
        const entryDescriptor = this.#instances.list().find((item) => item.config.name === entryInstance);
        // Fail closed if the authoritative entry instance is stopped/disabled/missing;
        // never fall back to the current remote hop target's ACL or control mounts.
        const entryRemoteAcl = entryDescriptor === undefined ? [] : entryDescriptor.config.remoteAcl;
        const entryControlInstances =
            entryDescriptor === undefined
                ? []
                : (entryDescriptor.config.controlInstances ?? resolveInstanceControlPermissions({ remote: entryRemoteAcl }));

        if (commandId === "instance" && isControlInstanceAdminOperation(argv[0])) {
            const adminError = await this.#checkDelegatedInstanceAdmin(argv[0], argv[1], {
                ctxId: request.ctxId,
                entryControlInstances,
                entryInstance,
                entryRemoteAcl,
                stateless,
            });
            if (adminError !== undefined) return await fail(adminError);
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
                    if (!isRemoteInstanceAllowed(entryInstance, target, entryRemoteAcl)) return undefined;
                    if (stateless) {
                        const known = target === name || this.#instances.list().some((i) => i.config.name === target);
                        return known ? { current: target === name } : undefined;
                    }
                    const ref = await this.#contexts.registry.referenceInstance(request.ctxId, target);
                    return ref === undefined ? undefined : isAutoRemoteContext ? { current: ref.current } : ref;
                },
                resolveInstanceTarget: async (target, resolveOptions) => {
                    if (target === "host") return undefined;
                    if (target === "current" || target === name) return { instance: name, workspace: request.workspace };
                    const matchesKnown = (candidate: string): boolean =>
                        this.#instances.list().some((i) => i.config.name === candidate) ||
                        (resolveOptions?.includeDisabled === true &&
                            (this.#configuredInstances?.().some((i) => i.name === candidate) ?? false));
                    let resolvedName: string | undefined;
                    if (matchesKnown(target)) {
                        resolvedName = target;
                    } else if (!stateless) {
                        try {
                            resolvedName = await this.#contexts.registry.resolveRemoteInstanceHandle(request.ctxId, target);
                        } catch {
                            return undefined;
                        }
                    } else {
                        return undefined;
                    }
                    if (resolvedName === "host" || !isRemoteInstanceAllowed(entryInstance, resolvedName, entryRemoteAcl)) {
                        return undefined;
                    }
                    if (stateless) return { instance: resolvedName };
                    try {
                        await this.#contexts.registry.assertInstanceAvailable(request.ctxId, resolvedName);
                    } catch {
                        return undefined;
                    }
                    const existing = await this.#contexts.registry.resolveEnvironment(request.ctxId, resolvedName);
                    if (existing?.workspace !== undefined) return { instance: resolvedName, workspace: existing.workspace };
                    if (resolveOptions?.autoAttach === true && resolvedName !== entryInstance) {
                        if (!isAutoRemoteContext || this.#contexts.environment.attachAutoRemote === undefined) return undefined;
                        const attached = await this.#contexts.environment.attachAutoRemote(
                            request.ctxId,
                            entryInstance,
                            resolvedName,
                            signal,
                        );
                        return attached.workspace === undefined
                            ? { instance: resolvedName }
                            : { instance: resolvedName, workspace: attached.workspace };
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
        const rendered =
            result.kind === "text" ? result.text : (result.text ?? JSON.stringify(result.value ?? null, null, 2));
        if (rendered) await output("stdout", rendered.endsWith("\n") ? rendered : `${rendered}\n`);
        await sessions.complete({ exitCode: 0, sessionId: request.sessionId });
    }

    async #checkDelegatedInstanceAdmin(
        adminOp: ControlInstanceAdminOperation,
        arg: string | undefined,
        scope: {
            ctxId: string;
            entryControlInstances: readonly ControlInstanceAdminOperation[];
            entryInstance: string;
            entryRemoteAcl: readonly string[] | undefined;
            stateless: boolean;
        },
    ): Promise<string | undefined> {
        const allowed =
            this.#isControlInstanceOpAllowedViaObjectCore(
                scope.entryInstance,
                scope.stateless ? undefined : scope.ctxId,
                adminOp,
            ) ?? scope.entryControlInstances.includes(adminOp);
        if (!allowed) {
            return `Instance administration (${adminOp}) is not mounted on ${scope.entryInstance}; configure [security.control].instances or use Owner authority.`;
        }
        if (adminOp === "create") {
            return validateDelegatedCreateDraftSecurity(arg, scope.entryInstance, scope.entryRemoteAcl, scope.entryControlInstances);
        }
        if (arg === undefined || arg.length === 0) return undefined;
        let targetName = arg === "current" ? scope.entryInstance : arg;
        if (!scope.stateless && arg.startsWith("ih-")) {
            try {
                targetName = await this.#contexts.registry.resolveRemoteInstanceHandle(scope.ctxId, arg);
            } catch {
                return `Target instance ${arg} is not accessible from ${scope.entryInstance}.`;
            }
        }
        if (!isRemoteInstanceAllowed(scope.entryInstance, targetName, scope.entryRemoteAcl)) {
            return `Target instance ${arg} is not accessible from ${scope.entryInstance}.`;
        }
        if (!scope.stateless) {
            try {
                await this.#contexts.registry.assertInstanceAvailable(scope.ctxId, targetName);
            } catch {
                return `Target instance ${arg} is masked or unavailable in this Context.`;
            }
        }
        return undefined;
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
        // Explicit stateful ctxId missing/discarded in ObjectCore must fail closed.
        const ctx = ctxId === undefined ? core.registry.ensureStatelessContext(entry.id) : core.registry.getContext(ctxId);
        if (ctx === undefined) return false;
        const objectPrincipal: Principal = {
            actor: { entryInstanceId: entry.id, entryInstanceName: entry.name, kind: "mcp-client", subjectId: `cli:${ctx.ctxId}` },
            audience: "model",
            effectiveSpace: {
                ctxId: ctx.ctxId,
                entryInstanceId: entry.id,
                entryInstanceName: entry.name,
                kind: "context",
                ...(ctx.stateless === true ? { stateless: true } : {}),
            },
        };
        return core.dispatcher.explain(objectPrincipal, "/control/instances", operation).allowed;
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
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    let parsedSecurity;
    try {
        parsedSecurity = parseDelegatedInstanceSecurity((parsed as Record<string, unknown>).security);
    } catch (error) {
        return error instanceof Error ? error.message : "Invalid delegated instance security configuration.";
    }
    const { controlInstances, remote } = parsedSecurity;
    if (!isRemoteAclSubsetOf(remote, entryRemoteAcl)) {
        return `Created instance security.remote cannot exceed ${entryInstance}'s remote ACL.`;
    }
    const childSec = {
        ...(controlInstances === undefined ? {} : { control: { instances: controlInstances } }),
        ...(remote === undefined ? {} : { remote }),
    };
    const parentSec = {
        control: { instances: entryControlInstances },
        ...(entryRemoteAcl === undefined ? {} : { remote: entryRemoteAcl }),
    };
    if (!isInstanceControlPermissionsSubsetOf(childSec, parentSec)) {
        return `Created instance security.control.instances cannot exceed ${entryInstance}'s mounted instance administration permissions.`;
    }
    return undefined;
}

function taskIdFromResult(value: JsonValue | undefined): string | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const task = value.task;
    return task && typeof task === "object" && !Array.isArray(task) && typeof task.id === "string" ? task.id : undefined;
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
