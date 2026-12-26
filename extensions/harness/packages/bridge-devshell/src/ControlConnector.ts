import { randomUUID } from "node:crypto";

import type { JsonValue, ProjectAttachedEnvironment } from "@portable-devshell/harness-contracts";
import {
    AgentTaskHandleRegistry,
    AutoContextSession,
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    connectControlChannel,
    createConfigTransport,
    createContextTransport,
    createInstanceTransport,
    createObjectClient,
    createProcessTransport,
    createServerTransport,
    createToolTransport,
    extractToolResultPresentation,
    hasExplicitAgentTaskCursor,
    hasRemoteInstanceAccess,
    prepareAgentModelToolInput,
    projectAgentModelToolResult,
    projectAgentModelTools,
    resolveAutoRemoteWorkspace,
    selectDefaultInstanceName,
    toolSupportsRemoteInstance,
    type AgentToolDefinitionLike,
    type Channel,
} from "@portable-devshell/shared";

import {
    HIDDEN_INTERNAL_BRIDGE_TOOLS,
    InstanceAccessDeniedError,
    assertInstanceAllowed,
    compactProps,
    extractRequestedInstance,
    hasAllowedRemoteTarget,
    isJsonObject,
    resolveRemoteAccessPolicy,
    stripInstanceFromInputSchema,
    toBridgeToolName,
    toDevshellToolName,
} from "./ToolProjection.js";

export const DEFAULT_SESSION_CLOSE_TIMEOUT_MS = 3_000;
export const DEFAULT_REPROBE_INTERVAL_MS = 5_000;

export interface ControlConnectionConfig {
    readonly controlUrl?: string;
    readonly controlToken?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly xdgRuntimeDir?: string;
    readonly socketPath?: string;
    readonly connectChannel?: (signal?: AbortSignal) => Promise<Channel>;
    readonly sessionCloseTimeoutMs?: number;
    readonly reprobeIntervalMs?: number;
    readonly now?: () => number;
}

export interface ControlInstanceInfo {
    readonly name: string;
    readonly ready: boolean;
    readonly kind?: string;
    readonly homeDirectory?: string;
    readonly remoteAllowed?: boolean;
}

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

export interface ControlClientLike {
    isConnected(): boolean;
    probe?(signal?: AbortSignal): Promise<boolean>;
    reprobeIfDisconnected?(signal?: AbortSignal): Promise<boolean>;
    listInstances(signal?: AbortSignal): Promise<readonly ControlInstanceInfo[]>;
    openWorkspaceSession(options: OpenWorkspaceSessionOptions): Promise<ControlBridgeSession>;
    close(): Promise<void>;
}

export class ControlOfflineError extends Error {
    readonly code = "control.offline";
    readonly retryable = true;

    constructor(
        message = "DevShell Control is offline or unreachable; harness-daemon can continue in standalone mode.",
        options?: { cause?: unknown },
    ) {
        super(message, options);
        this.name = "ControlOfflineError";
    }
}

const OFFLINE_ERROR_CODES = new Set([
    "ENOENT",
    "ECONNREFUSED",
    "EPIPE",
    "ECONNRESET",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "control.notRunning",
    "control.offline",
]);

export function isControlOfflineError(error: unknown): boolean {
    if (error instanceof ControlOfflineError) return true;
    let current: unknown = error;
    for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
        if (typeof current !== "object") break;
        const code = "code" in current ? String((current as { code?: unknown }).code) : undefined;
        if (code !== undefined && OFFLINE_ERROR_CODES.has(code)) return true;
        current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
    }
    return false;
}

async function waitForValueOrAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return await promise;
    signal.throwIfAborted();
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason ?? new Error("Aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
        return await Promise.race([promise, abortPromise]);
    } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
    }
}

async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
    });
    try {
        await Promise.race([
            promise.then(
                () => undefined,
                () => undefined,
            ),
            timeoutPromise,
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

const isAbortError = (error: unknown, signal?: AbortSignal): boolean =>
    Boolean(signal?.aborted) ||
    (error instanceof Error && (error.name === "AbortError" || error.message === "Aborted"));

const isInstanceNotReadyError = (error: unknown): boolean => {
    if (typeof error !== "object" || error === null) return false;
    const code = "code" in error ? (error as { code?: unknown }).code : undefined;
    return code === "core.instanceNotReady" || code === "mcp.instanceNotReady";
};

export class ControlIpcConnector implements ControlClientLike {
    readonly #config: ControlConnectionConfig;
    readonly #sessionCloseTimeoutMs: number;
    readonly #reprobeIntervalMs: number;
    readonly #now: () => number;
    readonly #sessions = new Set<ControlBridgeSession>();
    readonly #sessionEndpoints = new Map<ControlBridgeSession, Endpoint>();
    readonly #closeController = new AbortController();
    #endpoint?: Endpoint;
    #connectPromise?: Promise<Endpoint>;
    #reprobePromise?: Promise<boolean>;
    #lastFailedProbeAt?: number;
    #closed = false;

    constructor(config: ControlConnectionConfig = {}) {
        this.#config = config;
        this.#sessionCloseTimeoutMs =
            config.sessionCloseTimeoutMs ?? DEFAULT_SESSION_CLOSE_TIMEOUT_MS;
        this.#reprobeIntervalMs = config.reprobeIntervalMs ?? DEFAULT_REPROBE_INTERVAL_MS;
        this.#now = config.now ?? Date.now;
    }

    isConnected(): boolean {
        if (this.#closed) return false;
        if (this.#endpoint?.connected) return true;
        for (const endpoint of this.#sessionEndpoints.values()) {
            if (endpoint.connected) return true;
        }
        return false;
    }

    async probe(signal?: AbortSignal): Promise<boolean> {
        signal?.throwIfAborted();
        if (this.#closed) return false;
        try {
            await this.#ensureEndpoint(signal);
            const connected = this.isConnected();
            this.#lastFailedProbeAt = connected ? undefined : this.#now();
            return connected;
        } catch (error) {
            if (isAbortError(error, signal)) throw error;
            if (isControlOfflineError(error)) {
                this.#lastFailedProbeAt = this.#now();
                return false;
            }
            throw error;
        }
    }

    async reprobeIfDisconnected(signal?: AbortSignal): Promise<boolean> {
        signal?.throwIfAborted();
        if (this.#closed) return false;
        if (this.isConnected()) return true;
        if (this.#reprobePromise !== undefined) {
            return await waitForValueOrAbort(this.#reprobePromise, signal);
        }
        if (
            this.#lastFailedProbeAt !== undefined &&
            this.#now() - this.#lastFailedProbeAt < this.#reprobeIntervalMs
        ) {
            return false;
        }
        const promise = this.probe(this.#closeController.signal)
            .catch(() => {
                if (!this.#closed) this.#lastFailedProbeAt = this.#now();
                return false;
            })
            .finally(() => {
                if (this.#reprobePromise === promise) this.#reprobePromise = undefined;
            });
        this.#reprobePromise = promise;
        return await waitForValueOrAbort(promise, signal);
    }

    async listInstances(signal?: AbortSignal): Promise<readonly ControlInstanceInfo[]> {
        signal?.throwIfAborted();
        const endpoint = await this.#ensureEndpoint(signal);
        try {
            const [instances, configView] = await waitForValueOrAbort(
                Promise.all([
                    createInstanceTransport(endpoint).list(),
                    createConfigTransport(endpoint)
                        .get()
                        .catch(() => undefined),
                ]),
                signal,
            );
            signal?.throwIfAborted();
            const configByName = new Map(
                (configView?.instances ?? []).map((entry) => [entry.name, entry] as const),
            );
            return instances.map((entry): ControlInstanceInfo => {
                const cfg = configByName.get(entry.name);
                return {
                    name: entry.name,
                    ready: entry.snapshot.ready,
                    ...compactProps({
                        kind: entry.provider ?? cfg?.provider,
                        homeDirectory: entry.homeDirectory,
                        remoteAllowed: cfg
                            ? hasRemoteInstanceAccess(cfg.security.remote)
                            : undefined,
                    }),
                };
            });
        } catch (error) {
            if (isControlOfflineError(error)) {
                this.#markOffline();
                throw new ControlOfflineError(
                    "DevShell Control became unreachable while listing instances.",
                    { cause: error },
                );
            }
            throw error;
        }
    }

    async openWorkspaceSession(
        options: OpenWorkspaceSessionOptions,
    ): Promise<ControlBridgeSession> {
        options.signal?.throwIfAborted();
        if (this.#closed) throw new Error("ControlIpcConnector has been closed.");
        const endpoint = await this.#connectNegotiatedEndpoint(options.signal);
        let sessionClosed = false;
        let detachTransportClose: (() => void) | undefined;
        let sessionOpened = false;
        let primaryToolRef: ReturnType<typeof createToolTransport> | undefined;

        try {
            const [instances, configView] = await waitForValueOrAbort(
                Promise.all([
                    createInstanceTransport(endpoint).list(),
                    createConfigTransport(endpoint)
                        .get()
                        .catch(() => undefined),
                ]),
                options.signal,
            );
            options.signal?.throwIfAborted();
            if (this.#closed) throw new Error("ControlIpcConnector has been closed.");

            const selectedInstance = selectDefaultInstanceName(
                instances,
                configView?.instances,
                options.instance,
            );
            const selected = instances.find((c) => c.name === selectedInstance);
            if (!selected) throw new Error(`Unknown devshell instance: ${selectedInstance}`);

            const policy = resolveRemoteAccessPolicy({
                primaryInstance: selectedInstance,
                allowedInstances: options.allowedInstances,
                attachedEnvironments: options.attachedEnvironments,
                remoteManagement: options.remoteManagement,
            });
            const allowedInstances = policy.effectiveAllowedInstances;
            assertInstanceAllowed(selectedInstance, {
                ...compactProps({ allowedInstances }),
                primaryInstance: selectedInstance,
            });

            const entryConfig = configView?.instances.find((c) => c.name === selectedInstance);
            const requestedRemote =
                options.attachedEnvironments !== undefined
                    ? (options.remoteManagement ?? policy.hasRemoteAttached)
                    : (options.remoteManagement ?? true);
            const remoteManagement =
                requestedRemote &&
                hasRemoteInstanceAccess(entryConfig?.security.remote) &&
                hasAllowedRemoteTarget(allowedInstances, selectedInstance) &&
                (options.attachedEnvironments === undefined ||
                    policy.hasRemoteAttached ||
                    policy.explicitRemoteOverride);

            const presetRemoteWorkspaces = new Map<string, string>();
            for (const env of options.attachedEnvironments ?? []) {
                const name = env.instance.trim();
                const ws = env.workspace?.trim();
                if (name && ws) presetRemoteWorkspaces.set(name, ws);
            }

            if (!selected.snapshot.ready) {
                const startHandle = await waitForValueOrAbort(
                    createProcessTransport(endpoint, selectedInstance).start(
                        compactProps({ signal: options.signal }),
                    ),
                    options.signal,
                );
                await waitForValueOrAbort(startHandle.snapshot, options.signal);
            }
            options.signal?.throwIfAborted();
            if (this.#closed) throw new Error("ControlIpcConnector has been closed.");

            const primaryTool = createToolTransport(endpoint, selectedInstance);
            primaryToolRef = primaryTool;
            const opened = await waitForValueOrAbort(
                primaryTool.openSession(options.workspace),
                options.signal,
            );
            sessionOpened = true;
            options.signal?.throwIfAborted();
            if (this.#closed) throw new Error("ControlIpcConnector has been closed.");

            const useTaskHandles = options.taskHandles ?? true;
            const bridgeTools = buildBridgeToolDefs(
                opened.tools,
                remoteManagement,
                options.codeMode ?? true,
                useTaskHandles,
            );
            const taskHandles = useTaskHandles ? new AgentTaskHandleRegistry() : undefined;
            const createAutoSession = this.#makeAutoSessionFactory(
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

            const ensureRemoteReady = (targetInstance: string, signal?: AbortSignal) =>
                this.#ensureRemoteInstanceReady(
                    endpoint,
                    targetInstance,
                    readyInstances,
                    startingInstances,
                    signal,
                );

            const teardownDeadSession = (): void => {
                if (sessionClosed) return;
                sessionClosed = true;
                detachTransportClose?.();
                detachTransportClose = undefined;
                this.#sessions.delete(session);
                this.#sessionEndpoints.delete(session);
                endpoint.close();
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
                    if (sessionClosed) throw new Error("ControlBridgeSession has been closed.");
                    await waitForValueOrAbort(rebindChain, request.signal);
                    request.signal?.throwIfAborted();
                    if (sessionClosed) throw new Error("ControlBridgeSession has been closed.");

                    if (workspaceDirty) {
                        const resync = rebindChain.then(async () => {
                            if (!workspaceDirty || sessionClosed) return;
                            const reopened = await waitForValueOrAbort(
                                primaryTool.openSession(currentWorkspace),
                                request.signal,
                            );
                            currentWorkspace = reopened.workspace;
                            currentAutoSession = createAutoSession(currentWorkspace);
                            workspaceDirty = false;
                        });
                        rebindChain = resync.then(
                            () => undefined,
                            () => undefined,
                        );
                        await waitForValueOrAbort(resync, request.signal);
                        if (sessionClosed) throw new Error("ControlBridgeSession has been closed.");
                    }

                    const devshellName = toDevshellToolName(request.toolName);
                    if (!devshellName)
                        throw new Error(`Unknown DevShell tool: ${request.toolName}`);

                    const mergedInput = mergeRequestedInstance(request.input, request.instance);
                    const updateCursor = !hasExplicitAgentTaskCursor(devshellName, mergedInput);
                    const prepared = prepareAgentModelToolInput(devshellName, mergedInput, {
                        defaultInstance: selectedInstance,
                        ...compactProps({ taskHandles }),
                    });
                    const resolvedInstance = extractRequestedInstance({
                        toolName: request.toolName,
                        input: prepared,
                        ...compactProps({ instance: request.instance }),
                    });
                    assertInstanceAllowed(resolvedInstance, {
                        ...compactProps({ allowedInstances }),
                        primaryInstance: selectedInstance,
                    });
                    if (
                        resolvedInstance !== undefined &&
                        resolvedInstance !== selectedInstance &&
                        !remoteManagement
                    ) {
                        throw new InstanceAccessDeniedError();
                    }

                    const activeAutoSession = currentAutoSession;
                    const callPromise = (async (): Promise<BridgeToolResult> => {
                        try {
                            return await activeAutoSession.execute(
                                devshellName,
                                prepared,
                                async ({
                                    ctxId,
                                    instance: targetInstance,
                                    isRemote,
                                    payload,
                                    workspace,
                                }) => {
                                    assertInstanceAllowed(targetInstance, {
                                        ...compactProps({ allowedInstances }),
                                        primaryInstance: selectedInstance,
                                    });
                                    if (isRemote)
                                        await ensureRemoteReady(targetInstance, request.signal);
                                    const transport = isRemote
                                        ? createToolTransport(endpoint, targetInstance)
                                        : primaryTool;
                                    const projectionOpts = {
                                        defaultInstance: selectedInstance,
                                        ...(isRemote ? { instance: targetInstance } : {}),
                                        ...compactProps({ taskHandles }),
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
                                                ...compactProps({ signal: request.signal }),
                                                ...(request.onProgress
                                                    ? {
                                                          onProgress: (progress: JsonValue) => {
                                                              const chunk =
                                                                  projectAgentModelToolResult(
                                                                      devshellName,
                                                                      progress,
                                                                      {
                                                                          ...projectionOpts,
                                                                          updateCursor: false,
                                                                      },
                                                                  );
                                                              if (chunk.length > 0)
                                                                  request.onProgress?.(chunk);
                                                          },
                                                      }
                                                    : {}),
                                            },
                                        );
                                    } catch (callError) {
                                        if (isRemote && isInstanceNotReadyError(callError)) {
                                            readyInstances.delete(targetInstance);
                                        }
                                        throw callError;
                                    }
                                    return formatBridgeToolResult(
                                        devshellName,
                                        rawResult,
                                        projectionOpts,
                                        updateCursor,
                                    );
                                },
                                request.signal,
                            );
                        } catch (error) {
                            if (isControlOfflineError(error)) {
                                teardownDeadSession();
                                this.#markOffline();
                                throw new ControlOfflineError(
                                    `DevShell Control became unreachable while invoking ${request.toolName}.`,
                                    { cause: error },
                                );
                            }
                            throw error;
                        }
                    })();

                    inFlightCalls.add(callPromise);
                    try {
                        return await callPromise;
                    } finally {
                        inFlightCalls.delete(callPromise);
                    }
                },
                rebindWorkspace: async (nextWorkspace, signal) => {
                    const run = rebindChain.then(async () => {
                        if (inFlightCalls.size > 0) {
                            await waitForValueOrAbort(
                                Promise.allSettled([...inFlightCalls]).then(() => undefined),
                                signal,
                            );
                        }
                        signal?.throwIfAborted();
                        if (sessionClosed) throw new Error("ControlBridgeSession has been closed.");
                        if (nextWorkspace === currentWorkspace && !workspaceDirty)
                            return currentWorkspace;
                        const previousWorkspace = currentWorkspace;
                        try {
                            const reopened = await waitForValueOrAbort(
                                primaryTool.openSession(nextWorkspace),
                                signal,
                            );
                            const nextAutoSession = createAutoSession(reopened.workspace);
                            try {
                                await nextAutoSession.ensureContext(signal);
                                signal?.throwIfAborted();
                            } catch (error) {
                                if (reopened.workspace !== previousWorkspace) {
                                    try {
                                        await primaryTool.openSession(previousWorkspace);
                                    } catch {
                                        workspaceDirty = true;
                                        currentAutoSession.invalidate();
                                    }
                                }
                                throw error;
                            }
                            currentWorkspace = reopened.workspace;
                            currentAutoSession = nextAutoSession;
                            workspaceDirty = false;
                            return currentWorkspace;
                        } catch (error) {
                            if (isControlOfflineError(error)) {
                                teardownDeadSession();
                                this.#markOffline();
                                throw new ControlOfflineError(
                                    "DevShell Control became unreachable while rebinding workspace.",
                                    { cause: error },
                                );
                            }
                            throw error;
                        }
                    });
                    rebindChain = run.then(
                        () => undefined,
                        () => undefined,
                    );
                    return await run;
                },
                close: async () => {
                    if (sessionClosed) return;
                    sessionClosed = true;
                    detachTransportClose?.();
                    detachTransportClose = undefined;
                    this.#sessions.delete(session);
                    this.#sessionEndpoints.delete(session);
                    try {
                        await waitWithTimeout(
                            primaryTool.closeSession(),
                            this.#sessionCloseTimeoutMs,
                        );
                    } finally {
                        endpoint.close();
                    }
                },
            };

            if (this.#closed) throw new Error("ControlIpcConnector has been closed.");
            detachTransportClose = endpoint.onTransportClose(() => {
                sessionClosed = true;
                this.#sessions.delete(session);
                this.#sessionEndpoints.delete(session);
            });
            this.#sessions.add(session);
            this.#sessionEndpoints.set(session, endpoint);
            return session;
        } catch (error) {
            if (!sessionClosed) {
                sessionClosed = true;
                detachTransportClose?.();
                detachTransportClose = undefined;
                if (sessionOpened && primaryToolRef !== undefined) {
                    await waitWithTimeout(
                        primaryToolRef.closeSession(),
                        this.#sessionCloseTimeoutMs,
                    );
                }
                endpoint.close();
            }
            if (isControlOfflineError(error)) {
                this.#markOffline();
                throw new ControlOfflineError(
                    "DevShell Control became unreachable while opening a workspace session.",
                    { cause: error },
                );
            }
            throw error;
        }
    }

    #makeAutoSessionFactory(
        endpoint: Endpoint,
        primaryInstance: string,
        remoteEnabled: boolean,
        presetRemoteWorkspaces: ReadonlyMap<string, string>,
    ): (boundWorkspace: string) => AutoContextSession {
        const context = createContextTransport(endpoint);
        const objects = createObjectClient(endpoint);
        const attachedByCtx = new Map<string, string>();
        return (boundWorkspace) =>
            new AutoContextSession({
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
                resolveRemoteWorkspace: async (ctxId, entryInstance, targetInstance, signal) => {
                    const preset = presetRemoteWorkspaces.get(targetInstance);
                    if (preset !== undefined) {
                        const cacheKey = `${ctxId}\0${targetInstance}`;
                        const desired = attachedByCtx.get(cacheKey) ?? preset;
                        const attached = await objects.invoke<JsonValue>(
                            `/contexts/${ctxId}`,
                            "attach",
                            { instance: targetInstance, workspace: desired },
                            compactProps({ signal }),
                        );
                        const ws =
                            isJsonObject(attached) &&
                            typeof attached.workspace === "string" &&
                            attached.workspace.trim()
                                ? attached.workspace.trim()
                                : desired;
                        attachedByCtx.set(cacheKey, ws);
                        return ws;
                    }
                    return await resolveAutoRemoteWorkspace(
                        context,
                        ctxId,
                        entryInstance,
                        targetInstance,
                        signal,
                    );
                },
            });
    }

    async #ensureRemoteInstanceReady(
        endpoint: Endpoint,
        targetInstance: string,
        readyInstances: Set<string>,
        startingInstances: Map<string, Promise<void>>,
        signal?: AbortSignal,
    ): Promise<void> {
        signal?.throwIfAborted();
        if (readyInstances.has(targetInstance)) return;
        const existing = startingInstances.get(targetInstance);
        if (existing) {
            await waitForValueOrAbort(existing, signal);
            return;
        }
        const startPromise = (async (): Promise<void> => {
            const remoteRuntime = createProcessTransport(endpoint, targetInstance);
            const snap = await remoteRuntime
                .snapshot(this.#closeController.signal)
                .catch(() => undefined);
            if (snap?.snapshot.ready === true) {
                readyInstances.add(targetInstance);
                return;
            }
            const handle = await remoteRuntime.start({ signal: this.#closeController.signal });
            await handle.snapshot;
            readyInstances.add(targetInstance);
        })().finally(() => {
            if (startingInstances.get(targetInstance) === startPromise) {
                startingInstances.delete(targetInstance);
            }
        });
        startingInstances.set(targetInstance, startPromise);
        await waitForValueOrAbort(startPromise, signal);
    }

    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        if (!this.#closeController.signal.aborted) {
            this.#closeController.abort(new Error("ControlIpcConnector has been closed."));
        }
        const openSessions = [...this.#sessions];
        this.#sessions.clear();
        this.#sessionEndpoints.clear();
        await Promise.allSettled(openSessions.map(async (session) => await session.close()));
        this.#endpoint?.close();
        this.#endpoint = undefined;
        this.#connectPromise = undefined;
        this.#reprobePromise = undefined;
    }

    async #ensureEndpoint(signal?: AbortSignal): Promise<Endpoint> {
        signal?.throwIfAborted();
        if (this.#closed) throw new Error("ControlIpcConnector has been closed.");
        if (this.#endpoint !== undefined) {
            if (this.#endpoint.connected) return this.#endpoint;
            this.#endpoint.close();
            this.#endpoint = undefined;
        }
        if (this.#connectPromise !== undefined) {
            return await waitForValueOrAbort(this.#connectPromise, signal);
        }
        const promise = this.#connectNegotiatedEndpoint(this.#closeController.signal)
            .then((endpoint) => {
                if (this.#closed) {
                    endpoint.close();
                    throw new Error("ControlIpcConnector has been closed.");
                }
                this.#endpoint = endpoint;
                this.#lastFailedProbeAt = undefined;
                endpoint.onTransportClose(() => {
                    if (this.#endpoint === endpoint) this.#endpoint = undefined;
                });
                return endpoint;
            })
            .finally(() => {
                if (this.#connectPromise === promise) this.#connectPromise = undefined;
            });
        promise.catch(() => undefined);
        this.#connectPromise = promise;
        return await waitForValueOrAbort(promise, signal);
    }

    async #connectNegotiatedEndpoint(signal?: AbortSignal): Promise<Endpoint> {
        signal?.throwIfAborted();
        const environment = this.#config.environment ?? process.env;
        const endpoint = new Endpoint({
            connectChannel: async (connectSignal) =>
                await connectControlChannel(
                    {
                        environment,
                        ...compactProps({
                            connectChannel: this.#config.connectChannel,
                            controlToken:
                                this.#config.controlToken ?? environment.DEVSHELL_CONTROL_TOKEN,
                            controlUrl: this.#config.controlUrl ?? environment.DEVSHELL_CONTROL_URL,
                            socketPath: this.#config.socketPath,
                            xdgRuntimeDir:
                                this.#config.xdgRuntimeDir ?? environment.XDG_RUNTIME_DIR,
                        }),
                    },
                    connectSignal,
                ),
        });
        try {
            const hello = await waitForValueOrAbort(
                createServerTransport(endpoint, { clientKind: "cli" }).hello(),
                signal,
            );
            if (hello.protocolVersion !== CONTROL_PROTOCOL_VERSION) {
                throw new Error(
                    `Incompatible devshell Control protocol version: ${hello.protocolVersion}.`,
                );
            }
            signal?.throwIfAborted();
            return endpoint;
        } catch (error) {
            endpoint.close();
            if (isAbortError(error, signal)) throw error;
            if (isControlOfflineError(error)) {
                throw new ControlOfflineError(
                    "DevShell Control is offline or unreachable; harness-daemon can continue in standalone mode.",
                    { cause: error },
                );
            }
            throw error;
        }
    }

    #markOffline(): void {
        this.#endpoint?.close();
        this.#endpoint = undefined;
    }
}

function buildBridgeToolDefs(
    tools: readonly AgentToolDefinitionLike[],
    remoteManagement: boolean,
    codeMode: boolean,
    taskHandles: boolean,
): readonly BridgeToolDefinition[] {
    const rawTools: AgentToolDefinitionLike[] = tools.map((tool) => ({
        ...compactProps({ _meta: tool._meta }),
        description: tool.description,
        inputSchema: tool.inputSchema,
        name: tool.name,
    }));
    return projectAgentModelTools(rawTools, { codeMode, remoteManagement, taskHandles })
        .filter((tool) => !HIDDEN_INTERNAL_BRIDGE_TOOLS.has(toBridgeToolName(tool.name)))
        .map((tool) => {
            const supportsRemote = remoteManagement && toolSupportsRemoteInstance(tool.name);
            return {
                name: toBridgeToolName(tool.name),
                devshellName: tool.name,
                description: tool.description,
                inputSchema: supportsRemote
                    ? tool.inputSchema
                    : stripInstanceFromInputSchema(tool.inputSchema),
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
        taskHandles?: AgentTaskHandleRegistry;
    },
    updateCursor: boolean,
): BridgeToolResult {
    const extracted = extractToolResultPresentation(rawResult);
    const projectedText = projectAgentModelToolResult(devshellName, extracted.structured, {
        ...projectionOpts,
        updateCursor,
    });
    const structuredJson =
        extracted.texts.length === 0 ? undefined : JSON.stringify(extracted.structured);
    const extraTexts = extracted.texts.filter(
        (entry) => entry.length > 0 && entry !== projectedText && entry !== structuredJson,
    );
    const isError = extracted.isError === true || hasStructuredErrorField(extracted.structured);
    return {
        text: [projectedText, ...extraTexts].filter(Boolean).join("\n"),
        ...(isError ? { isError: true } : {}),
        structured: extracted.structured,
    };
}

function mergeRequestedInstance(input: JsonValue, requestedInstance?: string): JsonValue {
    if (requestedInstance === undefined) return input;
    const trimmed = requestedInstance.trim();
    if (!trimmed) throw new Error("instance must be a non-empty string.");
    if (!isJsonObject(input)) return input;
    const existing = input.instance;
    if (typeof existing === "string" && existing.trim() && existing.trim() !== trimmed) {
        throw new Error("Conflicting instance values in request and tool input.");
    }
    return { ...input, instance: trimmed };
}

function hasStructuredErrorField(value: JsonValue): boolean {
    if (!isJsonObject(value)) return false;
    if (typeof value.error === "string") return value.error.trim().length > 0;
    return isJsonObject(value.error);
}
