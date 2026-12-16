import type {
    InstanceListEntry,
    JsonValue,
    ControlPortDefinition,
    WorkspaceEnvLookupInput,
    WorkspaceEnvSetInput,
    WorkspaceEnvTarget,
    WorkspaceEnvUnsetInput,
} from "@portable-devshell/shared";
import {
    requireOwnerControlSubject,
    requirePort,
    resolveEffectiveInstanceId,
    routeModule,
    asInstanceName,
    createRemoteError,
    controlErrorCodes,
} from "@portable-devshell/shared";

import type { InstanceChange } from "./Change.js";
import type { InstanceConfigRouteModuleOptions } from "./Api.js";

export function createInstanceConfigRouteModule(
    options: InstanceConfigRouteModuleOptions,
): ControlPortDefinition {
    const create = () =>
        requirePort(options.create, "Instance creation is not available.");
    const editor = () =>
        requirePort(options.editor, "Config editing is not available.");
    const envStore = () =>
        requirePort(options.envStore, "Workspace environment store is not available.");
    const knownInstanceNames = (): Set<string> => {
        const configured = options.configuredInstances?.() ?? [];
        const names = new Set<string>(configured.map((item) => item.name));
        for (const item of options.registry.list()) {
            names.add(item.config.name);
        }
        return names;
    };
    return routeModule(
        "instance",
        {
            listInstances: () => readInstances(options) as never,
            listWorkspaceEnvs: async () => (await envStore().list()) as never,
            getWorkspaceEnv: async (request) => {
                const payload = readWorkspaceEnvLookupPayload(request.payload);
                return ((await envStore().resolve(payload.instance, payload.workspace)) ?? null) as never;
            },
            setWorkspaceEnv: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Updating workspace environments requires Owner authority under /control.",
                );
                const payload = readWorkspaceEnvSetPayload(request.payload);
                return (await envStore().set(payload)) as never;
            },
            unsetWorkspaceEnv: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Updating workspace environments requires Owner authority under /control.",
                );
                const payload = readWorkspaceEnvUnsetPayload(request.payload);
                return (await envStore().unset(payload)) as never;
            },
            deleteWorkspaceEnv: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Deleting workspace environments requires Owner authority under /control.",
                );
                const payload = readWorkspaceEnvLookupPayload(request.payload);
                return (await envStore().delete(payload)) as never;
            },
            validateWorkspaceEnv: async (request) => {
                const payload = readWorkspaceEnvLookupPayload(request.payload);
                return (await envStore().validate(payload, knownInstanceNames())) as never;
            },
            listCleanupDebts: async () => await editor().listCleanupDebts() as never,
            retryCleanupDebt: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Retrying instance cleanup requires Owner authority under /control.",
                );
                const payload = request.payload as { instanceName?: string } | undefined;
                if (typeof payload?.instanceName !== "string" || payload.instanceName.length === 0)
                    throw new Error("An instance name is required to retry cleanup.");
                const name = asInstanceName(payload.instanceName);
                const record = (await editor().listCleanupDebts())
                    .find((entry) => entry.instance === name);
                if (record?.state === "orphaned")
                    throw createRemoteError({
                        code: "instance.cleanupManualRequired",
                        details: {
                            instance: name,
                            provider: record.provider,
                            target: record.target,
                        },
                        message: "Old remote resources need manual inspection; retry cannot safely retire an orphaned generation by instance name.",
                        retryable: false,
                    });
                await editor().reconcileCleanupDebt(name);
                return await editor().listCleanupDebts() as never;
            },
            snapshotInstances: () => {
                // Stable read: the envelope's revision must label exactly the
                // list we returned, so retry if the feed advanced mid-read.
                for (;;) {
                    const revision = options.changes.revision;
                    const instances = readInstances(options);
                    if (options.changes.revision === revision) {
                        return { instances, revision } as never;
                    }
                }
            },
            createInstanceSchema: (_request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Instance creation requires Owner authority under /control.",
                );
                return create().getSchema() as never;
            },
            validateInstanceCreate: (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Instance creation requires Owner authority under /control.",
                );
                return create().validateDraft(request.payload) as never;
            },
            createInstance: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Instance creation requires Owner authority under /control.",
                );
                return (await create().createInstance(request.payload)) as never;
            },
            enableInstance: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Enabling instances requires Owner authority under /control.",
                );
                return await editor().enableInstance(request.payload);
            },
            disableInstance: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Disabling instances requires Owner authority under /control.",
                );
                return await editor().disableInstance(request.payload);
            },
            deleteInstance: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Deleting instances requires Owner authority under /control.",
                );
                return await editor().deleteInstance(request.payload);
            },
            updateInstance: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Updating instance configuration requires Owner authority under /control.",
                );
                return await editor().updateInstanceConfig(request.payload);
            },
        },
        {
            subscribeInstances: async (stream, request) => {
                const fromRevision = readSubscribeFromRevision(request.payload);
                const replay = options.changes.replay(fromRevision);
                if (replay.kind === "gap") {
                    await stream.send({
                        name: "gap",
                        payload: {
                            latestSeq: replay.gap.lastRevision,
                            oldestAvailableSeq:
                                replay.gap.oldestAvailableRevision,
                            requestedFromSeq: replay.gap.requestedFromRevision,
                        } as never,
                        seq: replay.gap.lastRevision,
                    });
                    return;
                }

                // Register the live listener synchronously with the replay so
                // a change cannot slip between the two. Live events are queued
                // until the seed replay has been written, preserving order.
                const pending: InstanceChange[] = [];
                let seeded = false;
                let flushing = false;
                let unsubscribe: () => void = () => undefined;
                const flush = async (): Promise<void> => {
                    if (!seeded || flushing) return;
                    flushing = true;
                    try {
                        while (pending.length > 0) {
                            const change = pending.shift()!;
                            await stream.send({
                                name: "event",
                                payload: toChangePayload(change) as never,
                                seq: change.revision,
                            });
                        }
                    } catch {
                        // A failed write cannot be replayed on this stream;
                        // detach so the client reconnects and gap-recovers.
                        pending.length = 0;
                        unsubscribe();
                        void stream.close().catch((error: unknown) => console.warn(error));
                    } finally {
                        flushing = false;
                    }
                };
                unsubscribe = options.changes.onChange((change) => {
                    if (change.revision <= replay.lastRevision) return;
                    pending.push(change);
                    void flush();
                });
                stream.onClose(unsubscribe);
                stream.onCancel(unsubscribe);
                await stream.send({
                    name: "seed",
                    payload: {
                        events: replay.changes.map(toChangePayload),
                        lastRevision: replay.lastRevision,
                    } as never,
                });
                seeded = true;
                await flush();
            },
        },
    );
}

function readInstances(
    options: InstanceConfigRouteModuleOptions,
): InstanceListEntry[] {
    const configured =
        options.configuredInstances?.() ??
        options.registry.list().map((descriptor) => ({
            enabled: true,
            ...(descriptor.config.id === undefined
                ? {}
                : { id: descriptor.config.id }),
            mcp: { enabled: descriptor.config.mcpEnabled },
            name: descriptor.config.name,
            provider: descriptor.config.provider,
        }));
    return configured.map((instance): InstanceListEntry => {
        const runtime = options.registry.get(instance.name);
        const homeDirectory = runtime?.supervision.handshake?.homeDirectory;
        return {
            enabled: instance.enabled,
            id: resolveEffectiveInstanceId({
                id: instance.id ?? runtime?.config.id,
                name: instance.name,
            }),
            incarnation: runtime?.incarnation,
            ...(homeDirectory === undefined ? {} : { homeDirectory }),
            mcpEnabled: instance.mcp.enabled,
            name: instance.name,
            provider: instance.provider,
            snapshot: runtime?.supervision.snapshot() ?? inactiveSnapshot(instance.name),
        };
    });
}

function toChangePayload(change: InstanceChange): JsonValue {
    return { kind: change.kind, revision: change.revision };
}

function readSubscribeFromRevision(payload?: JsonValue): number {
    if (
        !isRecord(payload) ||
        typeof payload.fromRevision !== "number" ||
        !Number.isSafeInteger(payload.fromRevision) ||
        payload.fromRevision < 0
    ) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message:
                "instance.subscribeInstances requires a non-negative integer fromRevision.",
            retryable: false,
        });
    }
    return payload.fromRevision;
}

function isRecord(
    value: JsonValue | undefined,
): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inactiveSnapshot(name: string): InstanceListEntry["snapshot"] {
    return {
        connectionState: "disconnected",
        daemonState: "stopped",
        lastSeq: 0,
        name: asInstanceName(name),
        ready: false,
        status: "stopped",
    };
}

function readWorkspaceEnvLookupPayload(
    payload?: JsonValue,
): WorkspaceEnvLookupInput {
    if (
        !isRecord(payload) ||
        typeof payload.instance !== "string" ||
        payload.instance.trim().length === 0 ||
        typeof payload.workspace !== "string" ||
        payload.workspace.trim().length === 0
    ) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: "Workspace env operation requires instance and workspace.",
            retryable: false,
        });
    }
    return {
        instance: payload.instance.trim(),
        workspace: payload.workspace.trim(),
    };
}

function readWorkspaceEnvSetPayload(payload?: JsonValue): WorkspaceEnvSetInput {
    const base = readWorkspaceEnvLookupPayload(payload);
    const record = payload as Record<string, JsonValue>;
    if (!Array.isArray(record.environments)) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: "setWorkspaceEnv requires an environments array.",
            retryable: false,
        });
    }
    const environments: WorkspaceEnvTarget[] = record.environments.map((item, index) => {
        if (
            !isRecord(item) ||
            typeof item.instance !== "string" ||
            typeof item.workspace !== "string"
        ) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: `environments[${index}] requires instance and workspace.`,
                retryable: false,
            });
        }
        if (item.description !== undefined && typeof item.description !== "string") {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: `environments[${index}].description must be a string.`,
                retryable: false,
            });
        }
        return {
            ...(item.description === undefined ? {} : { description: item.description }),
            instance: item.instance,
            workspace: item.workspace,
        };
    });
    if (
        record.description !== undefined &&
        record.description !== null &&
        typeof record.description !== "string"
    ) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: "description must be a string or null.",
            retryable: false,
        });
    }
    return {
        ...base,
        ...(record.description === undefined
            ? {}
            : { description: record.description }),
        environments,
    };
}

function readWorkspaceEnvUnsetPayload(
    payload?: JsonValue,
): WorkspaceEnvUnsetInput {
    const base = readWorkspaceEnvLookupPayload(payload);
    const record = payload as Record<string, JsonValue>;
    if (
        typeof record.targetInstance !== "string" ||
        record.targetInstance.trim().length === 0
    ) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: "unsetWorkspaceEnv requires targetInstance.",
            retryable: false,
        });
    }
    return {
        ...base,
        targetInstance: record.targetInstance.trim(),
    };
}
