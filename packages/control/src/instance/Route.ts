import type {
    InstanceListEntry,
    JsonValue,
    ProcessTransport,
    WorkspaceEnvLookupInput,
    WorkspaceEnvSetInput,
    WorkspaceEnvTarget,
} from "@portable-devshell/shared";
import {
    asInstanceName,
    createRemoteError,
    requirePort,
    resolveEffectiveInstanceId,
    ControlObject,
    Errors,
    Input,
    type ControlObjectSpec,
} from "@portable-devshell/shared";
import { attachObjectChangeStream, CONTROL_INSTANCES_CALLER_METHODS } from "../object/Public.js";

import type { InstanceConfigControlObjectOptions } from "./Api.js";

export function createInstanceConfigControlObject(
    options: InstanceConfigControlObjectOptions & { process?: (name: string) => ProcessTransport },
): ControlObjectSpec {
    const processFor = (name: string) =>
        requirePort(options.process, "Instance process is not available.")(name);
    const create = () => requirePort(options.create, "Instance creation is not available.");
    const editor = () => requirePort(options.editor, "Config editing is not available.");
    const envStore = () =>
        requirePort(options.envStore, "Workspace environment store is not available.");
    const knownInstanceNames = (): Set<string> => {
        const names = new Set<string>(
            (options.configuredInstances?.() ?? []).map((item) => item.name),
        );
        for (const item of options.registry.list()) names.add(item.config.name);
        return names;
    };

    return ControlObject.define({
        objectId: "/instances",
        subscribePath: "/instances",
        extraMethods: CONTROL_INSTANCES_CALLER_METHODS,
        extraDefinitions: [
            {
                definition: {
                    id: "instance-bundle",
                    kind: "instance-bundle",
                    methods: [
                        { maintenanceWhenDisabled: true, name: "get", visibility: "owner" },
                        { mutating: true, name: "start", visibility: "owner" },
                        { mutating: true, name: "stop", visibility: "owner" },
                        { mutating: true, name: "refresh", visibility: "owner" },
                    ],
                    scope: "instance",
                },
                handler: async (handle, method, _input, { signal }) => {
                    const instanceName = handle.objectId;
                    if (method === "get") {
                        const found = readInstances(options).find(
                            (item) => item.name === instanceName,
                        );
                        if (!found)
                            throw Errors.invalidTarget(`Instance not found: ${instanceName}`);
                        return found as unknown as JsonValue;
                    }
                    const process = processFor(instanceName);
                    if (method === "start") {
                        const start = await process.start({ signal });
                        return (await start.snapshot) as unknown as JsonValue;
                    }
                    if (method === "stop") return (await process.stop(signal)) as unknown as JsonValue;
                    if (method === "refresh")
                        return (await process.refresh(signal)).snapshot as unknown as JsonValue;
                    throw Errors.invalidTarget(`Unknown instance method: ${method}`);
                },
            },
            {
                definition: {
                    id: "instance.logs",
                    kind: "control",
                    methods: [{ name: "read", visibility: "owner" }],
                    scope: "instance",
                },
                handler: async (handle, method, input, { signal }) => {
                    if (method !== "read")
                        throw Errors.invalidTarget(`Unknown instance logs method: ${method}`);
                    const match = /^\/instances\/([^/]+)\/logs$/u.exec(handle.path);
                    if (!match) throw Errors.invalidTarget(`Invalid instance logs path: ${handle.path}`);
                    const query = Input.isRecord(input)
                        ? (input as Parameters<ProcessTransport["readLogs"]>[0])
                        : undefined;
                    return (await processFor(match[1]!).readLogs(query, signal)) as never;
                },
            },
        ],
        methods: {
            createInstance: ControlObject.ownerWrite(
                async (input) => (await create().createInstance(input)) as never,
            ),
            createInstanceSchema: ControlObject.ownerRead(() => create().getSchema() as never),
            deleteInstance: ControlObject.ownerWrite(
                async (input) => await editor().deleteInstance(input),
            ),
            deleteWorkspaceEnv: ControlObject.ownerWrite(
                async (input) =>
                    (await envStore().delete(readWorkspaceEnvLookupPayload(input))) as never,
            ),
            disableInstance: ControlObject.ownerWrite(
                async (input) => await editor().disableInstance(input),
            ),
            enableInstance: ControlObject.ownerWrite(
                async (input) => await editor().enableInstance(input),
            ),
            getWorkspaceEnv: ControlObject.ownerRead(async (input) => {
                const payload = readWorkspaceEnvLookupPayload(input);
                return ((await envStore().resolve(payload.instance, payload.workspace)) ??
                    null) as never;
            }),
            listCleanupDebts: ControlObject.ownerRead(
                async () => (await editor().listCleanupDebts()) as never,
            ),
            listInstances: ControlObject.ownerRead(() => readInstances(options) as never),
            listWorkspaceEnvs: ControlObject.ownerRead(
                async () => (await envStore().list()) as never,
            ),
            retryCleanupDebt: ControlObject.ownerWrite(async (input) => {
                const payload = input as { instanceName?: string } | undefined;
                if (typeof payload?.instanceName !== "string" || payload.instanceName.length === 0)
                    throw new Error("An instance name is required to retry cleanup.");
                const name = asInstanceName(payload.instanceName);
                const record = (await editor().listCleanupDebts()).find(
                    (entry) => entry.instance === name,
                );
                if (record?.state === "orphaned")
                    throw createRemoteError({
                        code: "instance.cleanupManualRequired",
                        details: {
                            instance: name,
                            provider: record.provider,
                            target: record.target,
                        },
                        message:
                            "Old remote resources need manual inspection; retry cannot safely retire an orphaned generation by instance name.",
                        retryable: false,
                    });
                await editor().reconcileCleanupDebt(name);
                return (await editor().listCleanupDebts()) as never;
            }),
            setWorkspaceEnv: ControlObject.ownerWrite(
                async (input) => (await envStore().set(readWorkspaceEnvSetPayload(input))) as never,
            ),
            snapshotInstances: ControlObject.ownerRead(
                () =>
                    ({
                        instances: readInstances(options),
                        revision: options.objectRegistry.revision,
                    }) as never,
            ),
            unsetWorkspaceEnv: ControlObject.ownerWrite(async (input) => {
                const base = readWorkspaceEnvLookupPayload(input);
                const record = input as Record<string, JsonValue>;
                return (await envStore().unset({
                    ...base,
                    targetInstance: Input.string(
                        record.targetInstance,
                        "targetInstance",
                        { trim: true },
                        () => Errors.invalidTarget("unsetWorkspaceEnv requires targetInstance."),
                    ),
                })) as never;
            }),
            updateInstance: ControlObject.ownerWrite(
                async (input) => await editor().updateInstanceConfig(input),
            ),
            validateInstanceCreate: ControlObject.ownerRead(
                (input) => create().validateDraft(input) as never,
            ),
            validateWorkspaceEnv: ControlObject.ownerRead(
                async (input) =>
                    (await envStore().validate(
                        readWorkspaceEnvLookupPayload(input),
                        knownInstanceNames(),
                    )) as never,
            ),
        },
        subscribe: (stream, request) => {
            const fromRevision = Input.revision(request.payload, "instance.subscribeInstances");
            attachObjectChangeStream(
                stream,
                options.objectRegistry,
                fromRevision,
                (change) =>
                    change.kind === "instance" &&
                    (change.detail === "registry" || change.detail === "config"),
                (change) => ({
                    kind: change.detail === "config" ? "config" : "registry",
                    revision: change.revision,
                }),
            );
        },
    });
}

function readInstances(options: InstanceConfigControlObjectOptions): InstanceListEntry[] {
    const configured =
        options.configuredInstances?.() ??
        options.registry.list().map((d) => ({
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
            id: resolveEffectiveInstanceId({
                id: instance.id ?? runtime?.config.id,
                name: instance.name,
            }),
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

function readWorkspaceEnvLookupPayload(payload?: JsonValue): WorkspaceEnvLookupInput {
    if (!Input.isRecord(payload))
        throw Errors.invalidTarget("Workspace env operation requires instance and workspace.");
    const fail = () =>
        Errors.invalidTarget("Workspace env operation requires instance and workspace.");
    return {
        instance: Input.string(payload.instance, "instance", { trim: true }, fail),
        workspace: Input.string(payload.workspace, "workspace", { trim: true }, fail),
    };
}

function readWorkspaceEnvSetPayload(payload?: JsonValue): WorkspaceEnvSetInput {
    const base = readWorkspaceEnvLookupPayload(payload);
    const record = payload as Record<string, JsonValue>;
    if (!Array.isArray(record.environments))
        throw Errors.invalidTarget("setWorkspaceEnv requires an environments array.");
    const environments: WorkspaceEnvTarget[] = record.environments.map((item, index) => {
        if (
            !Input.isRecord(item) ||
            typeof item.instance !== "string" ||
            typeof item.workspace !== "string"
        ) {
            throw Errors.invalidTarget(`environments[${index}] requires instance and workspace.`);
        }
        if (item.description !== undefined && typeof item.description !== "string") {
            throw Errors.invalidTarget(`environments[${index}].description must be a string.`);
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
        throw Errors.invalidTarget("description must be a string or null.");
    }
    return {
        ...base,
        ...(record.description === undefined ? {} : { description: record.description }),
        environments,
    };
}
