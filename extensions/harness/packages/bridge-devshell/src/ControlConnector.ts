import { randomUUID } from "node:crypto";

import type { JsonValue } from "@portable-devshell/harness-contracts";
import {
    AgentTaskHandleRegistry,
    AutoContextSession,
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    connectControlChannel,
    createConfigTransport,
    createContextTransport,
    createInstanceTransport,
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
    type ServerTransport,
} from "@portable-devshell/shared";

import {
    InstanceAccessDeniedError,
    assertInstanceAllowed,
    extractRequestedInstance,
    hasAllowedRemoteTarget,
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

export function isControlOfflineError(error: unknown): boolean {
    if (error instanceof ControlOfflineError) return true;
    let current: unknown = error;
    for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
        if (typeof current !== "object") break;
        const code = "code" in current ? String((current as { code?: unknown }).code) : undefined;
        if (
            code === "ENOENT" ||
            code === "ECONNREFUSED" ||
            code === "EPIPE" ||
            code === "ECONNRESET" ||
            code === "EHOSTUNREACH" ||
            code === "ENETUNREACH" ||
            code === "control.notRunning" ||
            code === "control.offline"
        ) {
            return true;
        }
        current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
    }
    return false;
}

async function waitForPromiseOrAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (!signal) {
        await promise;
        return;
    }
    signal.throwIfAborted();
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
            reject(signal.reason ?? new Error("Aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
        await Promise.race([promise, abortPromise]);
    } finally {
        if (onAbort) {
            signal.removeEventListener("abort", onAbort);
        }
    }
}

async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
    const signal = AbortSignal.timeout(timeoutMs);
    let onAbort: (() => void) | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
        onAbort = () => {
            resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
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
        if (onAbort !== undefined) {
            signal.removeEventListener("abort", onAbort);
        }
    }
}

export class ControlIpcConnector implements ControlClientLike {
    readonly #config: ControlConnectionConfig;
    readonly #sessionCloseTimeoutMs: number;
    readonly #reprobeIntervalMs: number;
    readonly #now: () => number;
    readonly #sessions = new Set<ControlBridgeSession>();
    readonly #sessionEndpoints = new Map<ControlBridgeSession, Endpoint>();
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
        if (this.#endpoint !== undefined && this.#endpoint.connected) {
            return true;
        }
        for (const endpoint of this.#sessionEndpoints.values()) {
            if (endpoint.connected) return true;
        }
        return false;
    }

    /**
     * Attempt to establish and negotiate the Control IPC connection.
     * Returns `false` without throwing when Control is offline so callers
     * (such as `harness-daemon`) can smoothly run in standalone mode.
     */
    async probe(signal?: AbortSignal): Promise<boolean> {
        if (this.#closed) return false;
        try {
            await this.#ensureEndpoint(signal);
            const connected = this.isConnected();
            if (connected) {
                this.#lastFailedProbeAt = undefined;
            } else {
                this.#lastFailedProbeAt = this.#now();
            }
            return connected;
        } catch (error) {
            if (isControlOfflineError(error)) {
                this.#lastFailedProbeAt = this.#now();
                return false;
            }
            throw error;
        }
    }

    /**
     * Rate-limited auto-reconnect helper. When disconnected, attempts to re-probe
     * Control IPC at most once per `reprobeIntervalMs` (default 5s) so callers
     * recover automatically after Control restarts without spamming failed connects.
     */
    async reprobeIfDisconnected(signal?: AbortSignal): Promise<boolean> {
        if (this.#closed) return false;
        if (this.isConnected()) return true;
        if (this.#reprobePromise !== undefined) {
            return await this.#reprobePromise;
        }
        const now = this.#now();
        if (
            this.#lastFailedProbeAt !== undefined &&
            now - this.#lastFailedProbeAt < this.#reprobeIntervalMs
        ) {
            return false;
        }
        const promise = this.probe(signal)
            .catch(() => {
                this.#lastFailedProbeAt = this.#now();
                return false;
            })
            .finally(() => {
                if (this.#reprobePromise === promise) {
                    this.#reprobePromise = undefined;
                }
            });
        this.#reprobePromise = promise;
        return await promise;
    }

    async listInstances(signal?: AbortSignal): Promise<readonly ControlInstanceInfo[]> {
        signal?.throwIfAborted();
        const endpoint = await this.#ensureEndpoint(signal);
        try {
            const [instances, configView] = await Promise.all([
                createInstanceTransport(endpoint).list(),
                createConfigTransport(endpoint)
                    .get()
                    .catch(() => undefined),
            ]);
            signal?.throwIfAborted();
            const configByName = new Map(
                (configView?.instances ?? []).map((entry) => [entry.name, entry] as const),
            );
            return instances.map((entry): ControlInstanceInfo => {
                const configEntry = configByName.get(entry.name);
                const kind = entry.provider ?? configEntry?.provider;
                const remoteAllowed =
                    configEntry === undefined
                        ? undefined
                        : hasRemoteInstanceAccess(configEntry.security.remote);
                return {
                    name: entry.name,
                    ready: entry.snapshot.ready,
                    ...(kind === undefined ? {} : { kind }),
                    ...(entry.homeDirectory === undefined
                        ? {}
                        : { homeDirectory: entry.homeDirectory }),
                    ...(remoteAllowed === undefined ? {} : { remoteAllowed }),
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
        if (this.#closed) {
            throw new Error("ControlIpcConnector has been closed.");
        }
        const endpoint = await this.#connectNegotiatedEndpoint(options.signal);
        let sessionClosed = false;
        let detachTransportClose: (() => void) | undefined;

        try {
            const [instances, configView] = await Promise.all([
                createInstanceTransport(endpoint).list(),
                createConfigTransport(endpoint)
                    .get()
                    .catch(() => undefined),
            ]);
            options.signal?.throwIfAborted();
            const selectedInstance = selectDefaultInstanceName(
                instances,
                configView?.instances,
                options.instance,
            );
            const selected = instances.find((candidate) => candidate.name === selectedInstance);
            if (selected === undefined) {
                throw new Error(`Unknown devshell instance: ${selectedInstance}`);
            }

            const allowedInstances =
                options.allowedInstances === undefined ? undefined : [...options.allowedInstances];
            assertInstanceAllowed(selectedInstance, {
                ...(allowedInstances === undefined ? {} : { allowedInstances }),
                primaryInstance: selectedInstance,
            });

            const entryConfig = configView?.instances.find(
                (candidate) => candidate.name === selectedInstance,
            );
            const aclAllowsRemote = hasRemoteInstanceAccess(entryConfig?.security.remote);
            const allowlistPermitsRemote = hasAllowedRemoteTarget(
                allowedInstances,
                selectedInstance,
            );
            const remoteManagement =
                (options.remoteManagement ?? true) && aclAllowsRemote && allowlistPermitsRemote;

            const runtime = createProcessTransport(endpoint, selectedInstance);
            if (!selected.snapshot.ready) {
                await (
                    await runtime.start()
                ).snapshot;
            }
            options.signal?.throwIfAborted();

            const primaryTool = createToolTransport(endpoint, selectedInstance);
            const opened = await primaryTool.openSession(options.workspace);
            options.signal?.throwIfAborted();

            const rawTools: AgentToolDefinitionLike[] = opened.tools.map((tool) => ({
                ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
                description: tool.description,
                inputSchema: tool.inputSchema,
                name: tool.name,
            }));
            const useTaskHandles = options.taskHandles ?? true;
            const projectedTools = projectAgentModelTools(rawTools, {
                codeMode: options.codeMode ?? true,
                remoteManagement,
                taskHandles: useTaskHandles,
            });
            const bridgeTools: readonly BridgeToolDefinition[] = projectedTools.map((tool) => {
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

            const context = createContextTransport(endpoint);
            const taskHandles = useTaskHandles ? new AgentTaskHandleRegistry() : undefined;
            const createAutoSession = (boundWorkspace: string): AutoContextSession =>
                new AutoContextSession({
                    ensureContext: async (signal) => {
                        if (context.ensureAutoSession === undefined) {
                            return undefined;
                        }
                        const ensured = await context.ensureAutoSession(
                            {
                                autoRemote: remoteManagement,
                                instance: selectedInstance,
                                workspace: boundWorkspace,
                            },
                            signal,
                        );
                        return ensured.ctxId;
                    },
                    primaryInstance: selectedInstance,
                    primaryWorkspace: boundWorkspace,
                    remoteEnabled: remoteManagement,
                    resolveRemoteWorkspace: async (ctxId, entryInstance, targetInstance, signal) =>
                        await resolveAutoRemoteWorkspace(
                            context,
                            ctxId,
                            entryInstance,
                            targetInstance,
                            signal,
                        ),
                });

            let currentWorkspace = opened.workspace;
            let currentAutoSession = createAutoSession(currentWorkspace);
            let rebindChain: Promise<void> = Promise.resolve();
            const inFlightCalls = new Set<Promise<unknown>>();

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
                    if (sessionClosed) {
                        throw new Error("ControlBridgeSession has been closed.");
                    }
                    await waitForPromiseOrAbort(rebindChain, request.signal);
                    request.signal?.throwIfAborted();
                    if (sessionClosed) {
                        throw new Error("ControlBridgeSession has been closed.");
                    }

                    const devshellName = toDevshellToolName(request.toolName);
                    if (devshellName === undefined) {
                        throw new Error(`Unknown DevShell tool: ${request.toolName}`);
                    }
                    const mergedInput = mergeRequestedInstance(request.input, request.instance);
                    const updateCursor = !hasExplicitAgentTaskCursor(devshellName, mergedInput);
                    const prepared = prepareAgentModelToolInput(
                        devshellName,
                        mergedInput,
                        taskHandles === undefined
                            ? { defaultInstance: selectedInstance }
                            : { defaultInstance: selectedInstance, taskHandles },
                    );

                    // Enforce allowedInstances AFTER task-handle resolution so resolved remote
                    // handles cannot bypass session-level instance ACLs.
                    const resolvedInstance = extractRequestedInstance({
                        toolName: request.toolName,
                        input: prepared,
                        ...(request.instance === undefined ? {} : { instance: request.instance }),
                    });
                    assertInstanceAllowed(resolvedInstance, {
                        ...(allowedInstances === undefined ? {} : { allowedInstances }),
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
                                        ...(allowedInstances === undefined
                                            ? {}
                                            : { allowedInstances }),
                                        primaryInstance: selectedInstance,
                                    });
                                    const transport = isRemote
                                        ? createToolTransport(endpoint, targetInstance)
                                        : primaryTool;
                                    const rawResult = await transport.callStreaming(
                                        devshellName,
                                        payload,
                                        workspace,
                                        {
                                            ...(ctxId === undefined
                                                ? {}
                                                : { ctxId, source: "mcp" as const }),
                                            operationId: request.operationId ?? randomUUID(),
                                            recording: "caller",
                                            ...(request.signal === undefined
                                                ? {}
                                                : { signal: request.signal }),
                                            ...(request.onProgress === undefined
                                                ? {}
                                                : {
                                                      onProgress: (progress) => {
                                                          const chunk = projectAgentModelToolResult(
                                                              devshellName,
                                                              progress,
                                                              {
                                                                  defaultInstance: selectedInstance,
                                                                  ...(isRemote
                                                                      ? { instance: targetInstance }
                                                                      : {}),
                                                                  ...(taskHandles === undefined
                                                                      ? {}
                                                                      : { taskHandles }),
                                                                  updateCursor: false,
                                                              },
                                                          );
                                                          if (chunk.length > 0) {
                                                              request.onProgress?.(chunk);
                                                          }
                                                      },
                                                  }),
                                        },
                                    );
                                    const extracted = extractToolResultPresentation(rawResult);
                                    const projectedText = projectAgentModelToolResult(
                                        devshellName,
                                        extracted.structured,
                                        {
                                            defaultInstance: selectedInstance,
                                            ...(isRemote ? { instance: targetInstance } : {}),
                                            ...(taskHandles === undefined ? {} : { taskHandles }),
                                            updateCursor,
                                        },
                                    );
                                    const structuredJson =
                                        extracted.texts.length === 0
                                            ? undefined
                                            : JSON.stringify(extracted.structured);
                                    const extraTexts = extracted.texts.filter(
                                        (entry) =>
                                            entry.length > 0 &&
                                            entry !== projectedText &&
                                            entry !== structuredJson,
                                    );
                                    const text = [projectedText, ...extraTexts]
                                        .filter(Boolean)
                                        .join("\n");
                                    const isError =
                                        extracted.isError === true ||
                                        hasStructuredErrorField(extracted.structured);
                                    return {
                                        text,
                                        ...(isError ? { isError: true } : {}),
                                        structured: extracted.structured,
                                    };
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
                            await waitForPromiseOrAbort(
                                Promise.allSettled([...inFlightCalls]).then(() => undefined),
                                signal,
                            );
                        }
                        signal?.throwIfAborted();
                        if (sessionClosed) {
                            throw new Error("ControlBridgeSession has been closed.");
                        }
                        if (nextWorkspace === currentWorkspace) {
                            return currentWorkspace;
                        }
                        const previousWorkspace = currentWorkspace;
                        try {
                            const reopened = await primaryTool.openSession(nextWorkspace);
                            const nextAutoSession = createAutoSession(reopened.workspace);
                            try {
                                await nextAutoSession.ensureContext(signal);
                                signal?.throwIfAborted();
                            } catch (error) {
                                if (reopened.workspace !== previousWorkspace) {
                                    await primaryTool
                                        .openSession(previousWorkspace)
                                        .catch(() => undefined);
                                }
                                throw error;
                            }
                            currentWorkspace = reopened.workspace;
                            currentAutoSession = nextAutoSession;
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

    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        const openSessions = [...this.#sessions];
        this.#sessions.clear();
        this.#sessionEndpoints.clear();
        await Promise.allSettled(openSessions.map(async (session) => await session.close()));
        this.#endpoint?.close();
        this.#endpoint = undefined;
        this.#connectPromise = undefined;
    }

    async #ensureEndpoint(signal?: AbortSignal): Promise<Endpoint> {
        signal?.throwIfAborted();
        if (this.#closed) {
            throw new Error("ControlIpcConnector has been closed.");
        }
        if (this.#endpoint !== undefined) {
            if (this.#endpoint.connected) {
                return this.#endpoint;
            }
            this.#endpoint.close();
            this.#endpoint = undefined;
        }
        if (this.#connectPromise !== undefined) {
            return await this.#connectPromise;
        }
        const promise = this.#connectNegotiatedEndpoint(signal)
            .then((endpoint) => {
                if (this.#closed) {
                    endpoint.close();
                    throw new Error("ControlIpcConnector has been closed.");
                }
                this.#endpoint = endpoint;
                this.#lastFailedProbeAt = undefined;
                endpoint.onTransportClose(() => {
                    if (this.#endpoint === endpoint) {
                        this.#endpoint = undefined;
                    }
                });
                return endpoint;
            })
            .finally(() => {
                if (this.#connectPromise === promise) {
                    this.#connectPromise = undefined;
                }
            });
        this.#connectPromise = promise;
        return await promise;
    }

    async #connectNegotiatedEndpoint(signal?: AbortSignal): Promise<Endpoint> {
        signal?.throwIfAborted();
        const endpoint = createControlEndpoint(this.#config);
        try {
            await negotiateControlProtocol(createServerTransport(endpoint, { clientKind: "cli" }));
            return endpoint;
        } catch (error) {
            endpoint.close();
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

function createControlEndpoint(config: ControlConnectionConfig): Endpoint {
    const environment = config.environment ?? process.env;
    const controlUrl =
        config.controlUrl !== undefined ? config.controlUrl : environment.DEVSHELL_CONTROL_URL;
    const controlToken =
        config.controlToken !== undefined
            ? config.controlToken
            : environment.DEVSHELL_CONTROL_TOKEN;
    const xdgRuntimeDir =
        config.xdgRuntimeDir !== undefined ? config.xdgRuntimeDir : environment.XDG_RUNTIME_DIR;
    return new Endpoint({
        connectChannel: async (signal) =>
            await connectControlChannel(
                {
                    ...(config.connectChannel === undefined
                        ? {}
                        : { connectChannel: config.connectChannel }),
                    ...(controlToken === undefined ? {} : { controlToken }),
                    ...(controlUrl === undefined ? {} : { controlUrl }),
                    environment,
                    ...(config.socketPath === undefined ? {} : { socketPath: config.socketPath }),
                    ...(xdgRuntimeDir === undefined ? {} : { xdgRuntimeDir }),
                },
                signal,
            ),
    });
}

async function negotiateControlProtocol(service: ServerTransport): Promise<void> {
    const hello = await service.hello();
    if (hello.protocolVersion !== CONTROL_PROTOCOL_VERSION) {
        throw new Error(
            `Incompatible devshell Control protocol version: ${hello.protocolVersion}.`,
        );
    }
}

function mergeRequestedInstance(input: JsonValue, requestedInstance?: string): JsonValue {
    if (requestedInstance === undefined) return input;
    const trimmed = requestedInstance.trim();
    if (trimmed.length === 0) {
        throw new Error("instance must be a non-empty string.");
    }
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
        return input;
    }
    const existing = input.instance;
    if (typeof existing === "string" && existing.trim().length > 0 && existing.trim() !== trimmed) {
        throw new Error("Conflicting instance values in request and tool input.");
    }
    return {
        ...input,
        instance: trimmed,
    };
}

function hasStructuredErrorField(value: JsonValue): boolean {
    return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        typeof value.error === "object" &&
        value.error !== null &&
        !Array.isArray(value.error)
    );
}
