import { randomUUID } from "node:crypto";
import type {
    ControlHostDefinition,
    ControlInstanceAdminOperation,
    ControlPortContext,
    ControlStreamMessage,
    Endpoint,
    InstanceListEntry,
    JsonValue,
    MessageStream,
    ProcessTransport,
    WorkspaceEnvLookupInput,
    WorkspaceEnvSetInput,
    WorkspaceEnvTarget,
} from "@portable-devshell/shared";
import {
    createPortClient,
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
import {
    applyDelegatedCreateDefaults,
    validateDelegatedInstanceCreate,
    validateDelegatedInstanceUpdate,
} from "./Access.js";
import type { DelegatedInstancePolicy } from "./Api.js";

import type { InstanceConfigControlObjectOptions } from "./Api.js";

export function createInstanceConfigControlObject(
    options: InstanceConfigControlObjectOptions & {
        endpoint?: Endpoint;
        process?: (name: string) => ProcessTransport;
        resolveHost?: (name: string) => ControlHostDefinition | undefined;
    },
): ControlObjectSpec {
    const endpoint = () =>
        requirePort(options.endpoint, "Instance transport endpoint is not available.");
    const processFor = (name: string) =>
        requirePort(options.process, "Instance process is not available.")(name);
    const create = () => requirePort(options.create, "Instance creation is not available.");
    const editor = () => requirePort(options.editor, "Config editing is not available.");
    const envStore = () =>
        requirePort(options.envStore, "Workspace environment store is not available.");
    const toPortContext = (
        inst: string,
        context: ControlObjectInvocationContext,
    ): ControlPortContext => {
        const base = context.portContext;
        if (base !== undefined) return { ...base, host: inst };
        return {
            afterReply: () => undefined,
            connectionId: "control-internal",
            host: inst,
            peer: "web",
            requestId: randomUUID(),
            signal: context.signal ?? new AbortController().signal,
            sourceHost: "@control",
        };
    };
    const callInstancePort = async (
        inst: string,
        portName: string,
        opName: string,
        payload: JsonValue | undefined,
        context: ControlObjectInvocationContext,
    ): Promise<JsonValue> => {
        const host = options.resolveHost?.(inst);
        const op = host?.ports
            .find((p) => p.name === portName)
            ?.operations.find((o) => o.name === opName);
        if (op !== undefined) {
            const portCtx = toPortContext(inst, context);
            const result = await op.handle(
                {
                    id: portCtx.requestId,
                    name: opName,
                    ...(payload === undefined ? {} : { payload }),
                },
                portCtx,
            );
            return (result ?? null) as JsonValue;
        }
        return await createPortClient(
            endpoint(),
            asInstanceName(inst),
            portName,
        ).request<JsonValue>(opName, payload, context.signal);
    };
    const forwardEnvelope = async (
        stream: MessageStream,
        env: ControlStreamMessage,
    ): Promise<void> => {
        if (env.name === "seed") {
            const events =
                Input.isRecord(env.payload) && Array.isArray(env.payload.events)
                    ? env.payload.events
                    : [];
            for (const event of events) {
                await stream.send({
                    kind: "event",
                    name: "event",
                    payload: { event, kind: "event" },
                });
            }
            return;
        }
        if (env.name === "event" || env.name === "gap") {
            await stream.send({
                kind: "event",
                name: env.name,
                payload:
                    env.name === "event"
                        ? { event: env.payload ?? null, kind: "event" }
                        : { gap: env.payload ?? null, kind: "gap" },
            });
        }
    };
    const streamInstancePort = async (
        inst: string,
        portName: string,
        stream: MessageStream,
        input: JsonValue,
        context: ControlObjectInvocationContext,
    ): Promise<void> => {
        const rec = Input.isRecord(input) ? input : {};
        const fromSeq =
            typeof rec.fromSeq === "number" && Number.isSafeInteger(rec.fromSeq) && rec.fromSeq >= 0
                ? rec.fromSeq
                : 0;
        const streamOp = options
            .resolveHost?.(inst)
            ?.ports.find((p) => p.name === portName)
            ?.streams?.find((s) => s.name === "subscribe");
        if (streamOp !== undefined) {
            const portCtx = toPortContext(inst, context);
            const relay = new Proxy(stream, {
                get(target, prop) {
                    if (prop === "send") {
                        return (message: unknown) =>
                            forwardEnvelope(target, message as ControlStreamMessage);
                    }
                    const value = Reflect.get(target, prop, target);
                    return typeof value === "function" ? value.bind(target) : value;
                },
            });
            await streamOp.handle(
                relay,
                { id: portCtx.requestId, name: "subscribe", payload: { fromSeq } },
                portCtx,
            );
            return;
        }
        const upstream = await createPortClient(endpoint(), asInstanceName(inst), portName).open(
            "subscribe",
            { fromSeq },
        );
        const stop = () => {
            void upstream.close().catch(() => undefined);
            void stream.close().catch(() => undefined);
        };
        const offCancel = stream.onCancel(stop);
        const offClose = stream.onClose(stop);
        context.signal?.addEventListener("abort", stop, { once: true });
        try {
            while (true) {
                const msg = await upstream.readMessage();
                if (msg.type !== "data") break;
                await forwardEnvelope(stream, msg.message as ControlStreamMessage);
            }
        } finally {
            offCancel();
            offClose();
            context.signal?.removeEventListener("abort", stop);
            stop();
        }
    };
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
    ): JsonValue | undefined => {
        const principal = (context as { readonly principal?: Principal }).principal;
        if (!principal || isOwnerPrincipal(principal)) return input;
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
        const configured = options.configuredInstances?.() ?? [];
        const entryConfig = configured.find((item) => item.name === entry.name);
        const entryDisabledExtensions = [
            ...listDisabledInstanceExtensions(entryConfig?.extensions),
            ...(options.registry.get(entry.name)?.config.disabledExtensions ?? []),
        ];
        const entryOAuthScopes =
            entryConfig?.mcp.auth.mode === "oauth2"
                ? entryConfig.mcp.auth.oauth2.requiredScopes
                : undefined;
        const policy: DelegatedInstancePolicy = {
            controlInstances: (entry.controlMounts?.instances ??
                []) as readonly ControlInstanceAdminOperation[],
            ...(entryDisabledExtensions.length > 0
                ? { disabledExtensions: entryDisabledExtensions }
                : {}),
            ...(entryConfig?.mcp.auth.mode === undefined
                ? {}
                : { mcpAuthMode: entryConfig.mcp.auth.mode }),
            ...(entryOAuthScopes !== undefined && entryOAuthScopes.length > 0
                ? { mcpOAuthRequiredScopes: entryOAuthScopes }
                : {}),
            ...(entry.remoteAcl === undefined ? {} : { remoteAcl: entry.remoteAcl }),
            ...(entryConfig?.security.mode === undefined
                ? {}
                : { securityMode: entryConfig.security.mode }),
        };
        const throwViolation = (
            violation:
                | {
                      readonly code: "invalidTarget" | "ownerAccessDenied";
                      readonly field: string;
                      readonly message: string;
                  }
                | undefined,
        ): void => {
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
            throwViolation(validateDelegatedInstanceCreate(input, entry.name, policy));
            return applyDelegatedCreateDefaults(input, policy);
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
            const targetConfig = configured.find((item) => item.name === targetName);
            const targetDisabledExtensions = [
                ...listDisabledInstanceExtensions(targetConfig?.extensions),
                ...(options.registry.get(targetName)?.config.disabledExtensions ?? []),
            ];
            throwViolation(
                validateDelegatedInstanceUpdate(input.patch, {
                    entryDisabledExtensions,
                    entryInstance: entry.name,
                    policy,
                    ...(targetConfig === undefined ? {} : { targetConfig }),
                    targetDisabledExtensions,
                }),
            );
        }
        return input;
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
            const normalizedInput = assertDelegatedAdmin(op, input, context);
            return handle(normalizedInput, context, targetHandle);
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
                handler: async (handle, method, input, context) => {
                    if (method !== "read")
                        throw Errors.invalidTarget(`Unknown instance logs method: ${method}`);
                    const inst = parseInstanceChildPath(handle.path, "logs");
                    const query = Input.isRecord(input) ? input : undefined;
                    if (options.resolveHost?.(inst) !== undefined) {
                        return await callInstancePort(inst, "process", "readLogs", query, context);
                    }
                    return (await processFor(inst).readLogs(
                        query as Parameters<ProcessTransport["readLogs"]>[0],
                        context.signal,
                    )) as never;
                },
            },
            {
                definition: {
                    id: "instance.approvals",
                    kind: "control",
                    methods: [
                        { name: "list", visibility: "owner" },
                        { name: "get", visibility: "owner" },
                        { mutating: true, name: "decide", visibility: "owner" },
                        { name: "subscribe", visibility: "owner" },
                    ],
                    scope: "control",
                },
                handler: async (handle, method, input, context) => {
                    const inst = parseInstanceChildPath(handle.path, "approvals");
                    const rec = Input.isRecord(input) ? input : {};
                    if (method === "list") {
                        const payload =
                            rec.pendingOnly === true ? { pendingOnly: true } : undefined;
                        return await callInstancePort(inst, "approval", "list", payload, context);
                    }
                    if (method === "get") {
                        const approvalId = Input.string(rec.approvalId ?? rec.id, "approvalId", {
                            trim: true,
                        });
                        return await callInstancePort(
                            inst,
                            "approval",
                            "get",
                            { approvalId },
                            context,
                        );
                    }
                    if (method === "decide") {
                        const approvalId = Input.string(rec.approvalId ?? rec.id, "approvalId", {
                            trim: true,
                        });
                        const decision = Input.string(rec.decision, "decision", { trim: true });
                        return await callInstancePort(
                            inst,
                            "approval",
                            "decide",
                            {
                                approvalId,
                                decision,
                                ...(rec.policyPatch === undefined
                                    ? {}
                                    : { policyPatch: rec.policyPatch }),
                                ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
                                ...(typeof rec.remember === "boolean"
                                    ? { remember: rec.remember }
                                    : {}),
                            },
                            context,
                        );
                    }
                    throw Errors.invalidTarget(`Unknown instance.approvals method: ${method}`);
                },
                streamHandler: (handle, stream, input, context) =>
                    streamInstancePort(
                        parseInstanceChildPath(handle.path, "approvals"),
                        "approval",
                        stream,
                        input,
                        context,
                    ),
            },
            {
                definition: {
                    id: "instance.tasks",
                    kind: "control",
                    methods: [
                        { name: "list", visibility: "owner" },
                        { name: "getWaits", visibility: "owner" },
                        { name: "getGoals", visibility: "owner" },
                        { name: "subscribe", visibility: "owner" },
                    ],
                    scope: "control",
                },
                handler: async (handle, method, input, context) => {
                    const inst = parseInstanceChildPath(handle.path, "tasks");
                    const rec = Input.isRecord(input) ? input : {};
                    if (method === "list" || method === "getGoals") {
                        const result = await callInstancePort(
                            inst,
                            "task",
                            "getGoals",
                            undefined,
                            context,
                        );
                        if (Input.isRecord(result) && Array.isArray(result.goals)) {
                            return {
                                ...result,
                                goals: result.goals.map((goal) =>
                                    Input.isRecord(goal) &&
                                    typeof goal.ctxId !== "string" &&
                                    typeof goal.createdByCtxId === "string"
                                        ? { ...goal, ctxId: goal.createdByCtxId }
                                        : goal,
                                ),
                            };
                        }
                        return result;
                    }
                    if (method === "getWaits") {
                        const ctxId = Input.string(rec.ctxId, "ctxId", { trim: true });
                        return await callInstancePort(inst, "task", "getWaits", { ctxId }, context);
                    }
                    throw Errors.invalidTarget(`Unknown instance.tasks method: ${method}`);
                },
                streamHandler: (handle, stream, input, context) =>
                    streamInstancePort(
                        parseInstanceChildPath(handle.path, "tasks"),
                        "task",
                        stream,
                        input,
                        context,
                    ),
            },
            {
                definition: {
                    id: "instance.terminals",
                    kind: "control",
                    methods: [
                        { name: "list", visibility: "owner" },
                        { name: "get", visibility: "owner" },
                        { mutating: true, name: "kill", visibility: "owner" },
                    ],
                    scope: "control",
                },
                handler: async (handle, method, input, context) => {
                    const inst = parseInstanceChildPath(handle.path, "terminals");
                    const rec = Input.isRecord(input) ? input : {};
                    if (method === "list") {
                        return await callInstancePort(inst, "terminal", "list", undefined, context);
                    }
                    if (method === "get") {
                        const terminalId = Input.string(rec.terminalId ?? rec.id, "terminalId", {
                            trim: true,
                        });
                        const generation =
                            typeof rec.generation === "number" &&
                            Number.isSafeInteger(rec.generation)
                                ? rec.generation
                                : 0;
                        return await callInstancePort(
                            inst,
                            "terminal",
                            "get",
                            { generation, terminalId },
                            context,
                        );
                    }
                    if (method === "kill") {
                        const terminalId = Input.string(rec.terminalId ?? rec.id, "terminalId", {
                            trim: true,
                        });
                        const generation =
                            typeof rec.generation === "number" &&
                            Number.isSafeInteger(rec.generation)
                                ? rec.generation
                                : 0;
                        const version =
                            typeof rec.version === "number" && Number.isSafeInteger(rec.version)
                                ? rec.version
                                : 0;
                        return await callInstancePort(
                            inst,
                            "terminal",
                            "kill",
                            { generation, terminalId, version },
                            context,
                        );
                    }
                    throw Errors.invalidTarget(`Unknown instance.terminals method: ${method}`);
                },
            },
            {
                definition: {
                    id: "instances.workspaceEnvs",
                    kind: "control",
                    methods: [
                        { name: "list", visibility: "owner" },
                        { name: "get", visibility: "owner" },
                        { mutating: true, name: "set", visibility: "owner" },
                        { mutating: true, name: "unset", visibility: "owner" },
                        { mutating: true, name: "delete", visibility: "owner" },
                        { name: "validate", visibility: "owner" },
                    ],
                    scope: "control",
                },
                handler: async (_handle, method, input) => {
                    if (method === "list") return (await envStore().list()) as never;
                    if (method === "get") {
                        const payload = readWorkspaceEnvLookupPayload(input);
                        return ((await envStore().resolve(payload.instance, payload.workspace)) ??
                            null) as never;
                    }
                    if (method === "set") {
                        return (await envStore().set(readWorkspaceEnvSetPayload(input))) as never;
                    }
                    if (method === "unset") {
                        const base = readWorkspaceEnvLookupPayload(input);
                        const record = input as Record<string, JsonValue>;
                        return (await envStore().unset({
                            ...base,
                            targetInstance: Input.string(
                                record.targetInstance,
                                "targetInstance",
                                { trim: true },
                                () => Errors.invalidTarget("unset requires targetInstance."),
                            ),
                        })) as never;
                    }
                    if (method === "delete") {
                        return (await envStore().delete(
                            readWorkspaceEnvLookupPayload(input),
                        )) as never;
                    }
                    if (method === "validate") {
                        return (await envStore().validate(
                            readWorkspaceEnvLookupPayload(input),
                            knownInstanceNames(),
                        )) as never;
                    }
                    throw Errors.invalidTarget(`Unknown instances.workspaceEnvs method: ${method}`);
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

function parseInstanceChildPath(path: string, suffix: string): string {
    const prefix = "/instances/";
    const tail = `/${suffix}`;
    if (!path.startsWith(prefix) || !path.endsWith(tail)) {
        throw Errors.invalidTarget(`Invalid instance ${suffix} path: ${path}`);
    }
    const inst = path.slice(prefix.length, path.length - tail.length);
    if (inst.length === 0 || inst.includes("/")) {
        throw Errors.invalidTarget(`Invalid instance ${suffix} path: ${path}`);
    }
    return inst;
}
