import type {
    ControlPortContext,
    ControlPortDefinition,
    InstanceListEntry,
    JsonValue,
    WorkspaceEnvLookupInput,
    WorkspaceEnvSetInput,
    WorkspaceEnvTarget,
    WorkspaceEnvUnsetInput,
} from "@portable-devshell/shared";
import {
    asInstanceName,
    controlErrorCodes,
    createRemoteError,
    requireOwnerControlSubject,
    requirePort,
    resolveEffectiveInstanceId,
    routeModule,
} from "@portable-devshell/shared";

import type { InstanceChange } from "./Change.js";
import type { InstanceConfigRouteModuleOptions } from "./Api.js";
import { isRecord } from "../util/Input.js";
import { readRevisionFromPayload } from "../util/RevisionStream.js";

export function createInstanceConfigRouteModule(
    options: InstanceConfigRouteModuleOptions,
): ControlPortDefinition {
    const create = () => requirePort(options.create, "Instance creation is not available.");
    const editor = () => requirePort(options.editor, "Config editing is not available.");
    const envStore = () => requirePort(options.envStore, "Workspace environment store is not available.");
    const owner = <T>(message: string, fn: (request: { payload?: JsonValue }, context: ControlPortContext) => T) =>
        (request: { payload?: JsonValue }, context: ControlPortContext): T => {
            requireOwnerControlSubject(context, message);
            return fn(request, context);
        };
    const knownInstanceNames = (): Set<string> => {
        const names = new Set<string>((options.configuredInstances?.() ?? []).map((item) => item.name));
        for (const item of options.registry.list()) names.add(item.config.name);
        return names;
    };
    const CREATE_OWNER_MSG = "Instance creation requires Owner authority under /control.";
    const ENV_OWNER_MSG = "Updating workspace environments requires Owner authority under /control.";

    return routeModule(
        "instance",
        {
            listInstances: () => readInstances(options) as never,
            listWorkspaceEnvs: async () => (await envStore().list()) as never,
            getWorkspaceEnv: async (request) => {
                const payload = readWorkspaceEnvLookupPayload(request.payload);
                return ((await envStore().resolve(payload.instance, payload.workspace)) ?? null) as never;
            },
            setWorkspaceEnv: owner(ENV_OWNER_MSG, async (request) =>
                (await envStore().set(readWorkspaceEnvSetPayload(request.payload))) as never),
            unsetWorkspaceEnv: owner(ENV_OWNER_MSG, async (request) =>
                (await envStore().unset(readWorkspaceEnvUnsetPayload(request.payload))) as never),
            deleteWorkspaceEnv: owner("Deleting workspace environments requires Owner authority under /control.", async (request) =>
                (await envStore().delete(readWorkspaceEnvLookupPayload(request.payload))) as never),
            validateWorkspaceEnv: async (request) =>
                (await envStore().validate(readWorkspaceEnvLookupPayload(request.payload), knownInstanceNames())) as never,
            listCleanupDebts: async () => await editor().listCleanupDebts() as never,
            retryCleanupDebt: owner("Retrying instance cleanup requires Owner authority under /control.", async (request) => {
                const payload = request.payload as { instanceName?: string } | undefined;
                if (typeof payload?.instanceName !== "string" || payload.instanceName.length === 0)
                    throw new Error("An instance name is required to retry cleanup.");
                const name = asInstanceName(payload.instanceName);
                const record = (await editor().listCleanupDebts()).find((entry) => entry.instance === name);
                if (record?.state === "orphaned")
                    throw createRemoteError({
                        code: "instance.cleanupManualRequired",
                        details: { instance: name, provider: record.provider, target: record.target },
                        message: "Old remote resources need manual inspection; retry cannot safely retire an orphaned generation by instance name.",
                        retryable: false,
                    });
                await editor().reconcileCleanupDebt(name);
                return await editor().listCleanupDebts() as never;
            }),
            snapshotInstances: () => {
                for (;;) {
                    const revision = options.changes.revision;
                    const instances = readInstances(options);
                    if (options.changes.revision === revision) return { instances, revision } as never;
                }
            },
            createInstanceSchema: owner(CREATE_OWNER_MSG, () => create().getSchema() as never),
            validateInstanceCreate: owner(CREATE_OWNER_MSG, (request) => create().validateDraft(request.payload) as never),
            createInstance: owner(CREATE_OWNER_MSG, async (request) => (await create().createInstance(request.payload)) as never),
            enableInstance: owner("Enabling instances requires Owner authority under /control.", async (request) =>
                await editor().enableInstance(request.payload)),
            disableInstance: owner("Disabling instances requires Owner authority under /control.", async (request) =>
                await editor().disableInstance(request.payload)),
            deleteInstance: owner("Deleting instances requires Owner authority under /control.", async (request) =>
                await editor().deleteInstance(request.payload)),
            updateInstance: owner("Updating instance configuration requires Owner authority under /control.", async (request) =>
                await editor().updateInstanceConfig(request.payload)),
        },
        {
            subscribeInstances: async (stream, request) => {
                const fromRevision = readRevisionFromPayload(request.payload, "instance.subscribeInstances");
                const replay = options.changes.replay(fromRevision);
                if (replay.kind === "gap") {
                    await stream.send({
                        name: "gap",
                        payload: {
                            latestSeq: replay.gap.lastRevision,
                            oldestAvailableSeq: replay.gap.oldestAvailableRevision,
                            requestedFromSeq: replay.gap.requestedFromRevision,
                        } as never,
                        seq: replay.gap.lastRevision,
                    });
                    return;
                }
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
                            await stream.send({ name: "event", payload: toChangePayload(change) as never, seq: change.revision });
                        }
                    } catch {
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
                    payload: { events: replay.changes.map(toChangePayload), lastRevision: replay.lastRevision } as never,
                });
                seeded = true;
                await flush();
            },
        },
    );
}

function readInstances(options: InstanceConfigRouteModuleOptions): InstanceListEntry[] {
    const configured = options.configuredInstances?.() ?? options.registry.list().map((d) => ({
        enabled: true,
        ...(d.config.id === undefined ? {} : { id: d.config.id }),
        mcp: { enabled: d.config.mcpEnabled },
        name: d.config.name,
        provider: d.config.provider,
    }));
    return configured.map((instance): InstanceListEntry => {
        const runtime = options.registry.get(instance.name);
        const homeDirectory = runtime?.supervision.handshake?.homeDirectory;
        return {
            enabled: instance.enabled,
            id: resolveEffectiveInstanceId({ id: instance.id ?? runtime?.config.id, name: instance.name }),
            incarnation: runtime?.incarnation,
            ...(homeDirectory === undefined ? {} : { homeDirectory }),
            mcpEnabled: instance.mcp.enabled,
            name: instance.name,
            provider: instance.provider,
            snapshot: runtime?.supervision.snapshot() ?? {
                connectionState: "disconnected",
                daemonState: "stopped",
                lastSeq: 0,
                name: asInstanceName(instance.name),
                ready: false,
                status: "stopped",
            },
        };
    });
}

function toChangePayload(change: InstanceChange): JsonValue {
    return { kind: change.kind, revision: change.revision };
}

function invalidTarget(message: string): never {
    throw createRemoteError({ code: controlErrorCodes.invalidTarget, message, retryable: false });
}

function readWorkspaceEnvLookupPayload(payload?: JsonValue): WorkspaceEnvLookupInput {
    if (!isRecord(payload) || typeof payload.instance !== "string" || payload.instance.trim().length === 0
        || typeof payload.workspace !== "string" || payload.workspace.trim().length === 0) {
        invalidTarget("Workspace env operation requires instance and workspace.");
    }
    return { instance: payload.instance.trim(), workspace: payload.workspace.trim() };
}

function readWorkspaceEnvSetPayload(payload?: JsonValue): WorkspaceEnvSetInput {
    const base = readWorkspaceEnvLookupPayload(payload);
    const record = payload as Record<string, JsonValue>;
    if (!Array.isArray(record.environments)) invalidTarget("setWorkspaceEnv requires an environments array.");
    const environments: WorkspaceEnvTarget[] = record.environments.map((item, index) => {
        if (!isRecord(item) || typeof item.instance !== "string" || typeof item.workspace !== "string") {
            invalidTarget(`environments[${index}] requires instance and workspace.`);
        }
        if (item.description !== undefined && typeof item.description !== "string") {
            invalidTarget(`environments[${index}].description must be a string.`);
        }
        return { ...(item.description === undefined ? {} : { description: item.description }), instance: item.instance, workspace: item.workspace };
    });
    if (record.description !== undefined && record.description !== null && typeof record.description !== "string") {
        invalidTarget("description must be a string or null.");
    }
    return { ...base, ...(record.description === undefined ? {} : { description: record.description }), environments };
}

function readWorkspaceEnvUnsetPayload(payload?: JsonValue): WorkspaceEnvUnsetInput {
    const base = readWorkspaceEnvLookupPayload(payload);
    const record = payload as Record<string, JsonValue>;
    if (typeof record.targetInstance !== "string" || record.targetInstance.trim().length === 0) {
        invalidTarget("unsetWorkspaceEnv requires targetInstance.");
    }
    return { ...base, targetInstance: record.targetInstance.trim() };
}
