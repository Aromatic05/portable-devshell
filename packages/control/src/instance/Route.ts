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
    asInstanceName,
    controlErrorCodes,
    ControlObject,
    createPortClient,
    createRemoteError,
    Errors,
    Input,
    isRemoteInstanceAllowed,
    listDisabledInstanceExtensions,
    requirePort,
    resolveEffectiveInstanceId,
    type ControlObjectInvocationContext,
    type ControlObjectSpec,
} from "@portable-devshell/shared";
import type { Principal } from "../object/Api.js";
import { attachObjectChangeStream, isOwnerPrincipal } from "../object/Public.js";
import {
    applyDelegatedCreateDefaults,
    buildDelegatedInstancePolicy,
    validateDelegatedInstanceCreate,
    validateDelegatedInstanceUpdate,
    type DelegatedValidationViolation,
} from "./Access.js";
import type { InstanceConfigControlObjectOptions } from "./Api.js";

const safeInt = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) ? v : 0);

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
    ): ControlPortContext =>
        context.portContext !== undefined
            ? { ...context.portContext, host: inst }
            : {
                  afterReply: () => undefined,
                  connectionId: "control-internal",
                  host: inst,
                  peer: "web",
                  requestId: randomUUID(),
                  signal: context.signal ?? new AbortController().signal,
                  sourceHost: "@control",
              };

    const callInstancePort = async (
        inst: string,
        portName: string,
        opName: string,
        payload: JsonValue | undefined,
        context: ControlObjectInvocationContext,
    ): Promise<JsonValue> => {
        const op = options
            .resolveHost?.(inst)
            ?.ports.find((p) => p.name === portName)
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

    const forwardEnvelope = async (stream: MessageStream, env: ControlStreamMessage) => {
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
    ) => {
        const fromSeq = Math.max(0, safeInt(Input.isRecord(input) ? input.fromSeq : 0));
        const streamOp = options
            .resolveHost?.(inst)
            ?.ports.find((p) => p.name === portName)
            ?.streams?.find((s) => s.name === "subscribe");
        if (streamOp !== undefined) {
            const portCtx = toPortContext(inst, context);
            const relay = new Proxy(stream, {
                get(target, prop) {
                    if (prop === "send") {
                        return (msg: unknown) =>
                            forwardEnvelope(target, msg as ControlStreamMessage);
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

    const knownInstanceNames = () => {
        const names = new Set((options.configuredInstances?.() ?? []).map((i) => i.name));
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
        const denyOp = (message: string, details?: Record<string, JsonValue>) =>
            createRemoteError({
                code: controlErrorCodes.ownerAccessDenied,
                ...(details ? { details } : {}),
                message,
                retryable: false,
            });
        if (space.kind !== "context") {
            throw denyOp(`/instances.${op} requires Owner or mounted Context authority.`);
        }
        const entry = options.objectRegistry.getInstanceById(space.entryInstanceId);
        if (!entry || !entry.enabled || entry.status !== "active") {
            throw denyOp(`Entry instance for /instances.${op} is inactive or unavailable.`);
        }
        const configured = options.configuredInstances?.() ?? [];
        const entryConfig = configured.find((item) => item.name === entry.name);
        const policy = buildDelegatedInstancePolicy({
            controlInstances: (entry.controlMounts?.instances ??
                []) as readonly ControlInstanceAdminOperation[],
            entryConfig,
            remoteAcl: entry.remoteAcl,
            runtimeDisabledExtensions: options.registry.get(entry.name)?.config.disabledExtensions,
        });
        const throwViolation = (v: DelegatedValidationViolation | undefined) => {
            if (!v) return;
            throw createRemoteError({
                code:
                    v.code === "invalidTarget"
                        ? controlErrorCodes.invalidTarget
                        : controlErrorCodes.ownerAccessDenied,
                details: { field: v.field, operation: `instances.${op}` },
                message: v.message,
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
            throw denyOp(
                `Instance "${targetName}" is not permitted by ${entry.name}'s remote ACL.`,
                {
                    instance: targetName,
                    operation: `instances.${op}`,
                },
            );
        }
        const ctx = options.objectRegistry.getContext(space.ctxId);
        const target = options.objectRegistry.getInstanceByName(targetName);
        if (target && ctx?.maskedInstanceIds?.includes(target.id)) {
            throw denyOp(`Instance "${targetName}" is masked in context "${space.ctxId}".`, {
                instance: targetName,
                operation: `instances.${op}`,
            });
        }
        if (op === "update" && Input.isRecord(input) && "patch" in input) {
            const targetConfig = configured.find((item) => item.name === targetName);
            throwViolation(
                validateDelegatedInstanceUpdate(input.patch, {
                    entryDisabledExtensions: policy.disabledExtensions,
                    entryInstance: entry.name,
                    policy,
                    ...(targetConfig === undefined ? {} : { targetConfig }),
                    targetDisabledExtensions: [
                        ...listDisabledInstanceExtensions(targetConfig?.extensions),
                        ...(options.registry.get(targetName)?.config.disabledExtensions ?? []),
                    ],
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
        ) => handle(assertDelegatedAdmin(op, input, context), context, targetHandle),
        mutating: true,
        visibility: "caller" as const,
    });

    const workspaceEnvOps = {
        delete: async (input?: JsonValue) =>
            (await envStore().delete(readWorkspaceEnvLookupPayload(input))) as never,
        get: async (input?: JsonValue) => {
            const p = readWorkspaceEnvLookupPayload(input);
            return ((await envStore().resolve(p.instance, p.workspace)) ?? null) as never;
        },
        list: async () => (await envStore().list()) as never,
        set: async (input?: JsonValue) =>
            (await envStore().set(readWorkspaceEnvSetPayload(input))) as never,
        unset: async (input: JsonValue | undefined, opName: string) => {
            const base = readWorkspaceEnvLookupPayload(input);
            const record = input as Record<string, JsonValue>;
            return (await envStore().unset({
                ...base,
                targetInstance: Input.string(
                    record.targetInstance,
                    "targetInstance",
                    { trim: true },
                    () => Errors.invalidTarget(`${opName} requires targetInstance.`),
                ),
            })) as never;
        },
        validate: async (input?: JsonValue) =>
            (await envStore().validate(
                readWorkspaceEnvLookupPayload(input),
                knownInstanceNames(),
            )) as never,
    };

    const ownerMethods = (names: readonly string[], mutating: readonly string[] = []) =>
        names.map((name) => ({
            ...(mutating.includes(name) ? { mutating: true } : {}),
            name,
            visibility: "owner" as const,
        }));

    const instancePortDef = (
        suffix: string,
        portName: string,
        methods: readonly string[],
        mutating: readonly string[],
        dispatch: (
            inst: string,
            method: string,
            rec: Record<string, JsonValue>,
            context: ControlObjectInvocationContext,
        ) => Promise<JsonValue>,
        streamable = false,
    ) => ({
        definition: {
            id: `instance.${suffix}`,
            kind: "control" as const,
            methods: ownerMethods(streamable ? [...methods, "subscribe"] : methods, mutating),
            scope: "control" as const,
        },
        handler: async (
            handle: { readonly path: string },
            method: string,
            input: JsonValue | undefined,
            context: ControlObjectInvocationContext,
        ) => {
            const inst = parseInstanceChildPath(handle.path, suffix);
            return await dispatch(inst, method, Input.isRecord(input) ? input : {}, context);
        },
        ...(streamable
            ? {
                  streamHandler: (
                      handle: { readonly path: string },
                      stream: MessageStream,
                      input: JsonValue,
                      context: ControlObjectInvocationContext,
                  ) =>
                      streamInstancePort(
                          parseInstanceChildPath(handle.path, suffix),
                          portName,
                          stream,
                          input,
                          context,
                      ),
              }
            : {}),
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
                        ...ownerMethods(["start", "stop", "refresh"], ["start", "stop", "refresh"]),
                    ],
                    scope: "instance",
                },
                handler: async (handle, method, _input, { signal }) => {
                    const name = handle.objectId;
                    if (method === "get") {
                        const found = readInstances(options).find((item) => item.name === name);
                        if (!found) throw Errors.invalidTarget(`Instance not found: ${name}`);
                        return found as unknown as JsonValue;
                    }
                    const proc = processFor(name);
                    if (method === "start")
                        return (await (
                            await proc.start({ signal })
                        ).snapshot) as unknown as JsonValue;
                    if (method === "stop") return (await proc.stop(signal)) as unknown as JsonValue;
                    if (method === "refresh")
                        return (await proc.refresh(signal)).snapshot as unknown as JsonValue;
                    throw Errors.invalidTarget(`Unknown instance method: ${method}`);
                },
            },
            {
                definition: {
                    id: "instance.logs",
                    kind: "control",
                    methods: ownerMethods(["read"]),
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
            instancePortDef(
                "approvals",
                "approval",
                ["list", "get", "decide"],
                ["decide"],
                async (inst, method, rec, context) => {
                    if (method === "list") {
                        return await callInstancePort(
                            inst,
                            "approval",
                            "list",
                            rec.pendingOnly === true ? { pendingOnly: true } : undefined,
                            context,
                        );
                    }
                    if (method === "get" || method === "decide") {
                        const approvalId = Input.string(rec.approvalId ?? rec.id, "approvalId", {
                            trim: true,
                        });
                        const payload: JsonValue =
                            method === "get"
                                ? { approvalId }
                                : {
                                      approvalId,
                                      decision: Input.string(rec.decision, "decision", {
                                          trim: true,
                                      }),
                                      ...(rec.policyPatch === undefined
                                          ? {}
                                          : { policyPatch: rec.policyPatch }),
                                      ...(typeof rec.reason === "string"
                                          ? { reason: rec.reason }
                                          : {}),
                                      ...(typeof rec.remember === "boolean"
                                          ? { remember: rec.remember }
                                          : {}),
                                  };
                        return await callInstancePort(inst, "approval", method, payload, context);
                    }
                    throw Errors.invalidTarget(`Unknown instance.approvals method: ${method}`);
                },
                true,
            ),
            instancePortDef(
                "tasks",
                "task",
                ["list", "getWaits", "getGoals"],
                [],
                async (inst, method, rec, context) => {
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
                                goals: result.goals.map((g) =>
                                    Input.isRecord(g) &&
                                    typeof g.ctxId !== "string" &&
                                    typeof g.createdByCtxId === "string"
                                        ? { ...g, ctxId: g.createdByCtxId }
                                        : g,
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
                true,
            ),
            instancePortDef(
                "terminals",
                "terminal",
                ["list", "get", "kill"],
                ["kill"],
                async (inst, method, rec, context) => {
                    if (method === "list") {
                        return await callInstancePort(inst, "terminal", "list", undefined, context);
                    }
                    if (method === "get" || method === "kill") {
                        const terminalId = Input.string(rec.terminalId ?? rec.id, "terminalId", {
                            trim: true,
                        });
                        const payload: JsonValue =
                            method === "get"
                                ? { generation: safeInt(rec.generation), terminalId }
                                : {
                                      generation: safeInt(rec.generation),
                                      terminalId,
                                      version: safeInt(rec.version),
                                  };
                        return await callInstancePort(inst, "terminal", method, payload, context);
                    }
                    throw Errors.invalidTarget(`Unknown instance.terminals method: ${method}`);
                },
            ),
            {
                definition: {
                    id: "instances.workspaceEnvs",
                    kind: "control",
                    methods: ownerMethods(
                        ["list", "get", "set", "unset", "delete", "validate"],
                        ["set", "unset", "delete"],
                    ),
                    scope: "control",
                },
                handler: async (_handle, method, input) => {
                    if (method === "unset") return await workspaceEnvOps.unset(input, "unset");
                    const op =
                        method === "list" ||
                        method === "get" ||
                        method === "set" ||
                        method === "delete" ||
                        method === "validate"
                            ? workspaceEnvOps[method]
                            : undefined;
                    if (!op) {
                        throw Errors.invalidTarget(
                            `Unknown instances.workspaceEnvs method: ${method}`,
                        );
                    }
                    return await op(input);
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
            deleteWorkspaceEnv: ControlObject.ownerWrite((input) => workspaceEnvOps.delete(input)),
            disable: callerWrite("disable", async (input) => await editor().disableInstance(input)),
            enable: callerWrite("enable", async (input) => await editor().enableInstance(input)),
            getWorkspaceEnv: ControlObject.ownerRead((input) => workspaceEnvOps.get(input)),
            list: ControlObject.ownerRead(() => readInstances(options) as never),
            listCleanupDebts: ControlObject.ownerRead(
                async () => (await editor().listCleanupDebts()) as never,
            ),
            listWorkspaceEnvs: ControlObject.ownerRead(() => workspaceEnvOps.list()),
            retryCleanupDebt: ControlObject.ownerWrite(async (input) => {
                const payload = input as { instanceName?: string } | undefined;
                if (
                    typeof payload?.instanceName !== "string" ||
                    payload.instanceName.length === 0
                ) {
                    throw new Error("An instance name is required to retry cleanup.");
                }
                const name = asInstanceName(payload.instanceName);
                const record = (await editor().listCleanupDebts()).find((e) => e.instance === name);
                if (record?.state === "orphaned") {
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
                }
                await editor().reconcileCleanupDebt(name);
                return (await editor().listCleanupDebts()) as never;
            }),
            setWorkspaceEnv: ControlObject.ownerWrite((input) => workspaceEnvOps.set(input)),
            snapshot: ControlObject.ownerRead(
                () =>
                    ({
                        instances: readInstances(options),
                        revision: options.objectRegistry.revision,
                    }) as never,
            ),
            unsetWorkspaceEnv: ControlObject.ownerWrite((input) =>
                workspaceEnvOps.unset(input, "unsetWorkspaceEnv"),
            ),
            update: callerWrite(
                "update",
                async (input) => await editor().updateInstanceConfig(input),
            ),
            validateCreate: ControlObject.ownerRead(
                (input) => create().validateDraft(input) as never,
            ),
            validateWorkspaceEnv: ControlObject.ownerRead((input) =>
                workspaceEnvOps.validate(input),
            ),
        },
        subscribe: (stream, request, context) => {
            const fromRevision = Input.revision(request.payload, "instance.subscribe");
            return attachObjectChangeStream(
                stream,
                options.objectRegistry,
                fromRevision,
                (c) => c.kind === "instance" && (c.detail === "registry" || c.detail === "config"),
                (c) => ({
                    kind: c.detail === "config" ? "config" : "registry",
                    revision: c.revision,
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
    const fail = () =>
        Errors.invalidTarget("Workspace env operation requires instance and workspace.");
    if (!Input.isRecord(payload)) throw fail();
    return {
        instance: Input.string(payload.instance, "instance", { trim: true }, fail),
        workspace: Input.string(payload.workspace, "workspace", { trim: true }, fail),
    };
}

function readWorkspaceEnvSetPayload(payload?: JsonValue): WorkspaceEnvSetInput {
    const base = readWorkspaceEnvLookupPayload(payload);
    const record = payload as Record<string, JsonValue>;
    if (!Array.isArray(record.environments)) {
        throw Errors.invalidTarget("setWorkspaceEnv requires an environments array.");
    }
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
