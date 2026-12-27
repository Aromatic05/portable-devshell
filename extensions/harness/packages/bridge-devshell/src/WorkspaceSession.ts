import { randomUUID } from "node:crypto";

import type { JsonValue, ProjectAttachedEnvironment } from "@portable-devshell/harness-contracts";
import * as DS from "@portable-devshell/shared";

import * as E from "./Errors.js";
import * as TP from "./ToolProjection.js";

export interface BridgeToolDefinition {
    readonly name: string;
    readonly devshellName: string;
    readonly description: string;
    readonly inputSchema: JsonValue;
    readonly supportsRemote: boolean;
}
export interface BridgeToolResult {
    readonly text: string;
    readonly isError?: boolean;
    readonly structured?: JsonValue;
}
export interface OpenWorkspaceSessionOptions {
    readonly instance?: string;
    readonly workspace: string;
    readonly remoteManagement?: boolean;
    readonly allowedInstances?: readonly string[];
    readonly attachedEnvironments?: readonly ProjectAttachedEnvironment[];
    readonly codeMode?: boolean;
    readonly taskHandles?: boolean;
    readonly signal?: AbortSignal;
}
export interface BridgeToolCallRequest {
    readonly toolName: string;
    readonly input: JsonValue;
    readonly instance?: string;
    readonly operationId?: string;
    readonly signal?: AbortSignal;
    readonly onProgress?: (chunk: string) => void;
}
export interface ControlBridgeSession {
    readonly instance: string;
    readonly workspace: string;
    readonly remoteManagement: boolean;
    readonly tools: readonly BridgeToolDefinition[];
    callTool(request: BridgeToolCallRequest): Promise<BridgeToolResult>;
    rebindWorkspace(workspace: string, signal?: AbortSignal): Promise<string>;
    close(): Promise<void>;
}
export interface CreateWorkspaceSessionDeps {
    readonly endpoint: DS.Endpoint;
    readonly options: OpenWorkspaceSessionOptions;
    readonly sessionCloseTimeoutMs: number;
    readonly closeSignal: AbortSignal;
    readonly isConnectorClosed: () => boolean;
    readonly onOffline: () => void;
    readonly registerSession: (session: ControlBridgeSession, endpoint: DS.Endpoint) => void;
    readonly unregisterSession: (session: ControlBridgeSession) => void;
}

export async function openBridgeWorkspaceSession(
    deps: CreateWorkspaceSessionDeps,
): Promise<ControlBridgeSession> {
    const { endpoint, options } = deps;
    let sessionClosed = false;
    let detachTransportClose: (() => void) | undefined;
    let sessionOpened = false;
    let primaryTool: ReturnType<typeof DS.createToolTransport> | undefined;

    const assertOpen = () => {
        if (deps.isConnectorClosed()) throw new Error("ControlIpcConnector has been closed.");
    };
    const assertSessionOpen = () => {
        if (sessionClosed) throw new Error("ControlBridgeSession has been closed.");
    };

    try {
        const [instances, configView] = await E.waitForValueOrAbort(
            Promise.all([
                DS.createInstanceTransport(endpoint).list(),
                DS.createConfigTransport(endpoint)
                    .get()
                    .catch(() => undefined),
            ]),
            options.signal,
        );
        options.signal?.throwIfAborted();
        assertOpen();

        const selectedInstance = DS.selectDefaultInstanceName(
            instances,
            configView?.instances,
            options.instance,
        );
        const selected = instances.find((c) => c.name === selectedInstance);
        if (!selected) throw new Error(`Unknown devshell instance: ${selectedInstance}`);

        const policy = TP.resolveRemoteAccessPolicy({
            primaryInstance: selectedInstance,
            allowedInstances: options.allowedInstances,
            attachedEnvironments: options.attachedEnvironments,
            remoteManagement: options.remoteManagement,
        });
        const aclOpts = {
            ...E.compactProps({ allowedInstances: policy.effectiveAllowedInstances }),
            primaryInstance: selectedInstance,
        };
        TP.assertInstanceAllowed(selectedInstance, aclOpts);

        const entryConfig = configView?.instances.find((c) => c.name === selectedInstance);
        const requestedRemote =
            options.attachedEnvironments !== undefined
                ? (options.remoteManagement ?? policy.hasRemoteAttached)
                : (options.remoteManagement ?? true);
        const remoteManagement =
            requestedRemote &&
            DS.hasRemoteInstanceAccess(entryConfig?.security.remote) &&
            TP.hasAllowedRemoteTarget(policy.effectiveAllowedInstances, selectedInstance) &&
            (options.attachedEnvironments === undefined ||
                policy.hasRemoteAttached ||
                policy.explicitRemoteOverride);

        const presetRemoteWorkspaces = new Map(
            (options.attachedEnvironments ?? [])
                .map((e) => [e.instance.trim(), e.workspace?.trim() ?? ""] as const)
                .filter(([n, ws]) => n && ws),
        );

        if (!selected.snapshot.ready) {
            const h = await E.waitForValueOrAbort(
                DS.createProcessTransport(endpoint, selectedInstance).start(
                    E.compactProps({ signal: options.signal }),
                ),
                options.signal,
            );
            await E.waitForValueOrAbort(h.snapshot, options.signal);
        }
        options.signal?.throwIfAborted();
        assertOpen();

        primaryTool = DS.createToolTransport(endpoint, selectedInstance);
        const opened = await E.waitForValueOrAbort(
            primaryTool.openSession(options.workspace),
            options.signal,
        );
        sessionOpened = true;
        options.signal?.throwIfAborted();
        assertOpen();

        const useTaskHandles = options.taskHandles ?? true;
        const bridgeTools = buildBridgeToolDefs(
            opened.tools,
            remoteManagement,
            options.codeMode ?? true,
            useTaskHandles,
        );
        const taskHandles = useTaskHandles ? new DS.AgentTaskHandleRegistry() : undefined;
        const createAutoSession = makeAutoSessionFactory(
            endpoint,
            selectedInstance,
            remoteManagement,
            presetRemoteWorkspaces,
        );

        let currentWorkspace = opened.workspace;
        let currentAutoSession = createAutoSession(currentWorkspace);
        let workspaceDirty = false;
        let rebindChain: Promise<void> = Promise.resolve();
        const inFlightCalls = new Set<Promise<unknown>>();
        const readyInstances = new Set<string>([
            selectedInstance,
            ...instances.filter((e) => e.snapshot.ready).map((e) => e.name),
        ]);
        const startingInstances = new Map<string, Promise<void>>();
        const activeTool = primaryTool;

        const queueRebind = <T>(fn: () => Promise<T>): Promise<T> => {
            const run = rebindChain.then(fn);
            rebindChain = run.then(
                () => undefined,
                () => undefined,
            );
            return run;
        };

        const rethrowOffline = (error: unknown, action: string): never => {
            if (E.isControlOfflineError(error)) {
                if (!sessionClosed) {
                    sessionClosed = true;
                    detachTransportClose?.();
                    detachTransportClose = undefined;
                    deps.unregisterSession(session);
                    endpoint.close();
                }
                deps.onOffline();
                throw new E.ControlOfflineError(
                    `DevShell Control became unreachable while ${action}.`,
                    { cause: error },
                );
            }
            throw error;
        };

        const session: ControlBridgeSession = {
            instance: selectedInstance,
            get workspace() {
                return currentWorkspace;
            },
            remoteManagement,
            tools: bridgeTools,
            callTool: async (request) => {
                request.signal?.throwIfAborted();
                assertSessionOpen();
                await E.waitForValueOrAbort(rebindChain, request.signal);
                request.signal?.throwIfAborted();
                assertSessionOpen();

                if (workspaceDirty) {
                    await E.waitForValueOrAbort(
                        queueRebind(async () => {
                            if (!workspaceDirty || sessionClosed) return;
                            const reopened = await E.waitForValueOrAbort(
                                activeTool.openSession(currentWorkspace),
                                request.signal,
                            );
                            currentWorkspace = reopened.workspace;
                            currentAutoSession = createAutoSession(currentWorkspace);
                            workspaceDirty = false;
                        }),
                        request.signal,
                    );
                    assertSessionOpen();
                }

                const devshellName = TP.toDevshellToolName(request.toolName);
                if (!devshellName) throw new Error(`Unknown DevShell tool: ${request.toolName}`);

                const mergedInput = mergeRequestedInstance(request.input, request.instance);
                const updateCursor = !DS.hasExplicitAgentTaskCursor(devshellName, mergedInput);
                const prepared = DS.prepareAgentModelToolInput(devshellName, mergedInput, {
                    defaultInstance: selectedInstance,
                    ...E.compactProps({ taskHandles }),
                });
                const resolvedInstance = TP.extractRequestedInstance({
                    toolName: request.toolName,
                    input: prepared,
                    ...E.compactProps({ instance: request.instance }),
                });
                TP.assertInstanceAllowed(resolvedInstance, aclOpts);
                if (
                    resolvedInstance !== undefined &&
                    resolvedInstance !== selectedInstance &&
                    !remoteManagement
                )
                    throw new E.InstanceAccessDeniedError();

                const activeAutoSession = currentAutoSession;
                const callPromise = (async (): Promise<BridgeToolResult> => {
                    try {
                        return await activeAutoSession.execute(
                            devshellName,
                            prepared,
                            async ({ ctxId, instance: target, isRemote, payload, workspace }) => {
                                TP.assertInstanceAllowed(target, aclOpts);
                                if (isRemote)
                                    await ensureRemoteInstanceReady(
                                        endpoint,
                                        target,
                                        readyInstances,
                                        startingInstances,
                                        deps.closeSignal,
                                        request.signal,
                                    );
                                const transport = isRemote
                                    ? DS.createToolTransport(endpoint, target)
                                    : activeTool;
                                const projOpts = {
                                    defaultInstance: selectedInstance,
                                    ...(isRemote ? { instance: target } : {}),
                                    ...E.compactProps({ taskHandles }),
                                };
                                let rawResult: JsonValue;
                                try {
                                    rawResult = await transport.callStreaming(
                                        devshellName,
                                        payload,
                                        workspace,
                                        {
                                            ...(ctxId !== undefined
                                                ? { ctxId, source: "mcp" as const }
                                                : {}),
                                            operationId: request.operationId ?? randomUUID(),
                                            recording: "caller",
                                            ...E.compactProps({ signal: request.signal }),
                                            ...(request.onProgress
                                                ? {
                                                      onProgress: (p: JsonValue) => {
                                                          const c = DS.projectAgentModelToolResult(
                                                              devshellName,
                                                              p,
                                                              { ...projOpts, updateCursor: false },
                                                          );
                                                          if (c.length) request.onProgress?.(c);
                                                      },
                                                  }
                                                : {}),
                                        },
                                    );
                                } catch (callError) {
                                    if (isRemote && E.isInstanceNotReadyError(callError))
                                        readyInstances.delete(target);
                                    throw callError;
                                }
                                return formatBridgeToolResult(
                                    devshellName,
                                    rawResult,
                                    projOpts,
                                    updateCursor,
                                );
                            },
                            request.signal,
                        );
                    } catch (error) {
                        return rethrowOffline(error, `invoking ${request.toolName}`);
                    }
                })();

                inFlightCalls.add(callPromise);
                try {
                    return await callPromise;
                } finally {
                    inFlightCalls.delete(callPromise);
                }
            },
            rebindWorkspace: (nextWorkspace, signal) =>
                queueRebind(async () => {
                    if (inFlightCalls.size)
                        await E.waitForValueOrAbort(
                            Promise.allSettled([...inFlightCalls]).then(() => undefined),
                            signal,
                        );
                    signal?.throwIfAborted();
                    assertSessionOpen();
                    if (nextWorkspace === currentWorkspace && !workspaceDirty)
                        return currentWorkspace;
                    const prevWs = currentWorkspace;
                    try {
                        const reopened = await E.waitForValueOrAbort(
                            activeTool.openSession(nextWorkspace),
                            signal,
                        );
                        const nextAuto = createAutoSession(reopened.workspace);
                        try {
                            await nextAuto.ensureContext(signal);
                            signal?.throwIfAborted();
                        } catch (err) {
                            if (reopened.workspace !== prevWs) {
                                try {
                                    await activeTool.openSession(prevWs);
                                } catch {
                                    workspaceDirty = true;
                                    currentAutoSession.invalidate();
                                }
                            }
                            throw err;
                        }
                        currentWorkspace = reopened.workspace;
                        currentAutoSession = nextAuto;
                        workspaceDirty = false;
                        return currentWorkspace;
                    } catch (error) {
                        return rethrowOffline(error, "rebinding workspace");
                    }
                }),
            close: async () => {
                if (sessionClosed) return;
                sessionClosed = true;
                detachTransportClose?.();
                detachTransportClose = undefined;
                deps.unregisterSession(session);
                try {
                    await E.waitWithTimeout(activeTool.closeSession(), deps.sessionCloseTimeoutMs);
                } finally {
                    endpoint.close();
                }
            },
        };

        assertOpen();
        detachTransportClose = endpoint.onTransportClose(() => {
            sessionClosed = true;
            deps.unregisterSession(session);
        });
        deps.registerSession(session, endpoint);
        return session;
    } catch (error) {
        if (!sessionClosed) {
            sessionClosed = true;
            detachTransportClose?.();
            if (sessionOpened && primaryTool)
                await E.waitWithTimeout(primaryTool.closeSession(), deps.sessionCloseTimeoutMs);
            endpoint.close();
        }
        if (E.isControlOfflineError(error)) {
            deps.onOffline();
            throw new E.ControlOfflineError(
                "DevShell Control became unreachable while opening a workspace session.",
                { cause: error },
            );
        }
        throw error;
    }
}

function makeAutoSessionFactory(
    endpoint: DS.Endpoint,
    primaryInstance: string,
    remoteEnabled: boolean,
    presetRemoteWorkspaces: ReadonlyMap<string, string>,
): (boundWorkspace: string) => DS.AutoContextSession {
    const context = DS.createContextTransport(endpoint);
    const objects = DS.createObjectClient(endpoint);
    const attachedByCtx = new Map<string, string>();
    return (boundWorkspace) =>
        new DS.AutoContextSession({
            ensureContext: async (signal) =>
                context.ensureAutoSession
                    ? (
                          await context.ensureAutoSession(
                              {
                                  autoRemote: remoteEnabled,
                                  instance: primaryInstance,
                                  workspace: boundWorkspace,
                              },
                              signal,
                          )
                      ).ctxId
                    : undefined,
            primaryInstance,
            primaryWorkspace: boundWorkspace,
            remoteEnabled,
            resolveRemoteWorkspace: async (ctxId, entryInstance, target, signal) => {
                const preset = presetRemoteWorkspaces.get(target);
                if (preset !== undefined) {
                    const cacheKey = `${ctxId}\0${target}`;
                    const desired = attachedByCtx.get(cacheKey) ?? preset;
                    const attached = await objects.invoke<JsonValue>(
                        `/contexts/${ctxId}`,
                        "attach",
                        { instance: target, workspace: desired },
                        E.compactProps({ signal }),
                    );
                    const ws =
                        E.isJsonObject(attached) &&
                        typeof attached.workspace === "string" &&
                        attached.workspace.trim()
                            ? attached.workspace.trim()
                            : desired;
                    attachedByCtx.set(cacheKey, ws);
                    return ws;
                }
                return DS.resolveAutoRemoteWorkspace(context, ctxId, entryInstance, target, signal);
            },
        });
}

async function ensureRemoteInstanceReady(
    endpoint: DS.Endpoint,
    target: string,
    readyInstances: Set<string>,
    startingInstances: Map<string, Promise<void>>,
    closeSignal: AbortSignal,
    signal?: AbortSignal,
): Promise<void> {
    signal?.throwIfAborted();
    if (readyInstances.has(target)) return;
    let p = startingInstances.get(target);
    if (!p) {
        const created = (async () => {
            const rt = DS.createProcessTransport(endpoint, target);
            const snap = await rt.snapshot(closeSignal).catch(() => undefined);
            if (snap?.snapshot.ready !== true)
                await (
                    await rt.start({ signal: closeSignal })
                ).snapshot;
            readyInstances.add(target);
        })().finally(() => {
            if (startingInstances.get(target) === created) startingInstances.delete(target);
        });
        startingInstances.set(target, created);
        p = created;
    }
    await E.waitForValueOrAbort(p, signal);
}

function buildBridgeToolDefs(
    tools: readonly DS.AgentToolDefinitionLike[],
    remoteManagement: boolean,
    codeMode: boolean,
    taskHandles: boolean,
): readonly BridgeToolDefinition[] {
    const raw: DS.AgentToolDefinitionLike[] = tools.map((t) => ({
        ...E.compactProps({ _meta: t._meta }),
        description: t.description,
        inputSchema: t.inputSchema,
        name: t.name,
    }));
    return DS.projectAgentModelTools(raw, { codeMode, remoteManagement, taskHandles })
        .filter((t) => !TP.HIDDEN_INTERNAL_BRIDGE_TOOLS.has(TP.toBridgeToolName(t.name)))
        .map((t) => {
            const supportsRemote = remoteManagement && DS.toolSupportsRemoteInstance(t.name);
            return {
                name: TP.toBridgeToolName(t.name),
                devshellName: t.name,
                description: t.description,
                inputSchema: supportsRemote
                    ? t.inputSchema
                    : TP.stripInstanceFromInputSchema(t.inputSchema),
                supportsRemote,
            };
        });
}

function formatBridgeToolResult(
    devshellName: string,
    rawResult: JsonValue,
    projectionOpts: {
        defaultInstance: string;
        instance?: string;
        taskHandles?: DS.AgentTaskHandleRegistry;
    },
    updateCursor: boolean,
): BridgeToolResult {
    const ext = DS.extractToolResultPresentation(rawResult);
    const projected = DS.projectAgentModelToolResult(devshellName, ext.structured, {
        ...projectionOpts,
        updateCursor,
    });
    const sJson = ext.texts.length ? JSON.stringify(ext.structured) : undefined;
    const extra = ext.texts.filter((x) => x.length && x !== projected && x !== sJson);
    const isError =
        ext.isError === true ||
        (E.isJsonObject(ext.structured) &&
            ((typeof ext.structured.error === "string" && ext.structured.error.trim().length > 0) ||
                E.isJsonObject(ext.structured.error)));
    return {
        text: [projected, ...extra].filter(Boolean).join("\n"),
        ...(isError ? { isError: true } : {}),
        structured: ext.structured,
    };
}

function mergeRequestedInstance(input: JsonValue, requested?: string): JsonValue {
    if (requested === undefined) return input;
    const trimmed = requested.trim();
    if (!trimmed) throw new Error("instance must be a non-empty string.");
    if (!E.isJsonObject(input)) return input;
    if (
        typeof input.instance === "string" &&
        input.instance.trim() &&
        input.instance.trim() !== trimmed
    )
        throw new Error("Conflicting instance values in request and tool input.");
    return { ...input, instance: trimmed };
}
