import type {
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
    requirePort,
    resolveEffectiveInstanceId,
} from "@portable-devshell/shared";
import { attachObjectChangeStream, CONTROL_INSTANCES_CALLER_METHODS } from "../object/Public.js";
import { defineControlObject, ownerRead, ownerWrite, type ControlObjectSpec } from "../util/ControlObject.js";

import type { InstanceConfigControlObjectOptions } from "./Api.js";
import { isRecord, readRevisionFromPayload } from "../util/Input.js";

export function createInstanceConfigControlObject(
    options: InstanceConfigControlObjectOptions,
): ControlObjectSpec {
    const create = () => requirePort(options.create, "Instance creation is not available.");
    const editor = () => requirePort(options.editor, "Config editing is not available.");
    const envStore = () => requirePort(options.envStore, "Workspace environment store is not available.");
    const knownInstanceNames = (): Set<string> => {
        const names = new Set<string>((options.configuredInstances?.() ?? []).map((item) => item.name));
        for (const item of options.registry.list()) names.add(item.config.name);
        return names;
    };

    return defineControlObject({
        objectId: "/instances",
        subscribePath: "/instances",
        extraMethods: CONTROL_INSTANCES_CALLER_METHODS,
        methods: {
            createInstance: ownerWrite(async (input) => (await create().createInstance(input)) as never),
            createInstanceSchema: ownerRead(() => create().getSchema() as never),
            deleteInstance: ownerWrite(async (input) => await editor().deleteInstance(input)),
            deleteWorkspaceEnv: ownerWrite(async (input) =>
                (await envStore().delete(readWorkspaceEnvLookupPayload(input))) as never),
            disableInstance: ownerWrite(async (input) => await editor().disableInstance(input)),
            enableInstance: ownerWrite(async (input) => await editor().enableInstance(input)),
            getWorkspaceEnv: ownerRead(async (input) => {
                const payload = readWorkspaceEnvLookupPayload(input);
                return ((await envStore().resolve(payload.instance, payload.workspace)) ?? null) as never;
            }),
            listCleanupDebts: ownerRead(async () => await editor().listCleanupDebts() as never),
            listInstances: ownerRead(() => readInstances(options) as never),
            listWorkspaceEnvs: ownerRead(async () => (await envStore().list()) as never),
            retryCleanupDebt: ownerWrite(async (input) => {
                const payload = input as { instanceName?: string } | undefined;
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
            setWorkspaceEnv: ownerWrite(async (input) =>
                (await envStore().set(readWorkspaceEnvSetPayload(input))) as never),
            snapshotInstances: ownerRead(() => ({
                instances: readInstances(options),
                revision: options.objectRegistry.revision,
            }) as never),
            unsetWorkspaceEnv: ownerWrite(async (input) =>
                (await envStore().unset(readWorkspaceEnvUnsetPayload(input))) as never),
            updateInstance: ownerWrite(async (input) => await editor().updateInstanceConfig(input)),
            validateInstanceCreate: ownerRead((input) => create().validateDraft(input) as never),
            validateWorkspaceEnv: ownerRead(async (input) =>
                (await envStore().validate(readWorkspaceEnvLookupPayload(input), knownInstanceNames())) as never),
        },
        subscribe: (stream, request) => {
            const fromRevision = readRevisionFromPayload(request.payload, "instance.subscribeInstances");
            attachObjectChangeStream(
                stream,
                options.objectRegistry,
                fromRevision,
                (change) => change.kind === "instance",
                (change) => ({
                    kind: change.detail === "config" ? "config" : "registry",
                    revision: change.revision,
                }),
            );
        },
    });
}

function readInstances(options: InstanceConfigControlObjectOptions): InstanceListEntry[] {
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
