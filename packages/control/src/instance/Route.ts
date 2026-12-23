import type {
    ControlInstanceAdminOperation,
    InstanceListEntry,
    JsonValue,
    ProcessTransport,
    WorkspaceEnvLookupInput,
    WorkspaceEnvSetInput,
    WorkspaceEnvTarget,
} from "@portable-devshell/shared";
import {
    listDisabledInstanceExtensions,
    asInstanceName,
    controlErrorCodes,
    createRemoteError,
    isRemoteInstanceAllowed,
    requirePort,
    resolveEffectiveInstanceId,
    ControlObject,
    Errors,
    Input,
    type ControlObjectInvocationContext,
    type ControlObjectSpec,
} from "@portable-devshell/shared";
import { attachObjectChangeStream, isOwnerPrincipal } from "../object/Public.js";
import type { Principal } from "../object/Api.js";
import { validateDelegatedInstanceSecurity, validateDelegatedInstanceUpdate } from "./Access.js";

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

    const assertDelegatedAdmin = (
        op: "create" | "delete" | "disable" | "enable" | "update",
        input: JsonValue | undefined,
        context: ControlObjectInvocationContext,
    ): void => {
        const principal = (context as { readonly principal?: Principal }).principal;
        if (!principal || isOwnerPrincipal(principal)) return;
        const space = principal.effectiveSpace;
        if (space.kind !== "context") {
            throw createRemoteError({
                code: controlErrorCodes.ownerAccessDenied,
                message: `/instances.${op} requires Owner or mounted Context authority.`,
                retryable: false,
            });
        }
        const entry = options.objectRegistry.getInstanceById(space.entryInstanceId);
        if (!entry || !entry.enabled || entry.status !== "active") {
            throw createRemoteError({
                code: controlErrorCodes.ownerAccessDenied,
                message: `Entry instance for /instances.${op} is inactive or unavailable.`,
                retryable: false,
            });
        }
        const policy = {
            controlInstances: (entry.controlMounts?.instances ??
                []) as readonly ControlInstanceAdminOperation[],
            ...(entry.remoteAcl === undefined ? {} : { remoteAcl: entry.remoteAcl }),
        };
        const checkSecurity = (security: unknown): void => {
            const violation = validateDelegatedInstanceSecurity(security, entry.name, policy);
            if (!violation) return;
            throw createRemoteError({
                code:
                    violation.code === "invalidTarget"
                        ? controlErrorCodes.invalidTarget
                        : controlErrorCodes.ownerAccessDenied,
                details: { field: violation.field, operation: `instances.${op}` },
                message: violation.message,
                retryable: false,
            });
        };
        if (op === "create") {
            checkSecurity(Input.isRecord(input) ? input.security : undefined);
            return;
        }
        const targetName =
            Input.isRecord(input) && typeof input.instanceName === "string"
                ? input.instanceName.trim()
                : "";
        if (!targetName) {
            throw Errors.invalidTarget(`/instances.${op} requires a non-empty instanceName.`);
        }
        if (!isRemoteInstanceAllowed(entry.name, targetName, entry.remoteAcl)) {
            throw createRemoteError({
                code: controlErrorCodes.ownerAccessDenied,
                details: { instance: targetName, operation: `instances.${op}` },
                message: `Instance "${targetName}" is not permitted by ${entry.name}'s remote ACL.`,
                retryable: false,
            });
        }
        const ctx = options.objectRegistry.getContext(space.ctxId);
        const target = options.objectRegistry.getInstanceByName(targetName);
        if (target && ctx?.maskedInstanceIds?.includes(target.id)) {
            throw createRemoteError({
                code: controlErrorCodes.ownerAccessDenied,
                details: { instance: targetName, operation: `instances.${op}` },
                message: `Instance "${targetName}" is masked in context "${space.ctxId}".`,
                retryable: false,
            });
        }
        if (op === "update" && Input.isRecord(input) && "patch" in input) {
            const configured = options.configuredInstances?.() ?? [];
            const entryConfig = configured.find((item) => item.name === entry.name);
            const targetConfig = configured.find((item) => item.name === targetName);
            const entryDisabledExtensions = [
                ...listDisabledInstanceExtensions(entryConfig?.extensions),
                ...(options.registry.get(entry.name)?.config.disabledExtensions ?? []),
            ];
            const targetDisabledExtensions = [
                ...listDisabledInstanceExtensions(targetConfig?.extensions),
                ...(options.registry.get(targetName)?.config.disabledExtensions ?? []),
            ];
            const violation = validateDelegatedInstanceUpdate(input.patch, {
                entryDisabledExtensions,
                entryInstance: entry.name,
                policy,
                ...(targetConfig === undefined ? {} : { targetConfig }),
                targetDisabledExtensions,
            });
            if (violation) {
                throw createRemoteError({
                    code:
                        violation.code === "invalidTarget"
                            ? controlErrorCodes.invalidTarget
                            : controlErrorCodes.ownerAccessDenied,
                    details: { field: violation.field, operation: `instances.${op}` },
                    message: violation.message,
                    retryable: false,
                });
            }
        }
    };

    const callerWrite = (
        op: "create" | "delete" | "disable" | "enable" | "update",
        handle: Parameters<typeof ControlObject.ownerWrite>[0],
    ) => ({
        handle: (
            input: JsonValue | undefined,
            context: ControlObjectInvocationContext,
            targetHandle: Parameters<Parameters<typeof ControlObject.ownerWrite>[0]>[2],
        ) => {
            assertDelegatedAdmin(op, input, context);
            return handle(input, context, targetHandle);
        },
        mutating: true,
        visibility: "caller" as const,
    });

    return ControlObject.define({
        objectId: "/instances",
        subscribePath: "/instances",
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
                    if (method === "stop")
                        return (await process.stop(signal)) as unknown as JsonValue;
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
                    if (!match)
                        throw Errors.invalidTarget(`Invalid instance logs path: ${handle.path}`);
                    const query = Input.isRecord(input)
                        ? (input as Parameters<ProcessTransport["readLogs"]>[0])
                        : undefined;
                    return (await processFor(match[1]!).readLogs(query, signal)) as never;
                },
            },
        ],
        methods: {
            create: callerWrite(
                "create",
                async (input) => (await create().createInstance(input)) as never,
            ),
            createSchema: ControlObject.ownerRead(() => create().getSchema() as never),
            delete: callerWrite("delete", async (input) => await editor().deleteInstance(input)),
            deleteWorkspaceEnv: ControlObject.ownerWrite(
                async (input) =>
                    (await envStore().delete(readWorkspaceEnvLookupPayload(input))) as never,
            ),
            disable: callerWrite("disable", async (input) => await editor().disableInstance(input)),
            enable: callerWrite("enable", async (input) => await editor().enableInstance(input)),
            getWorkspaceEnv: ControlObject.ownerRead(async (input) => {
                const payload = readWorkspaceEnvLookupPayload(input);
                return ((await envStore().resolve(payload.instance, payload.workspace)) ??
                    null) as never;
            }),
            listCleanupDebts: ControlObject.ownerRead(
                async () => (await editor().listCleanupDebts()) as never,
            ),
            list: ControlObject.ownerRead(() => readInstances(options) as never),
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
            snapshot: ControlObject.ownerRead(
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
            update: callerWrite(
                "update",
                async (input) => await editor().updateInstanceConfig(input),
            ),
            validateCreate: ControlObject.ownerRead(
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
        subscribe: (stream, request, context) => {
            const fromRevision = Input.revision(request.payload, "instance.subscribe");
            return attachObjectChangeStream(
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
                context.signal,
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
