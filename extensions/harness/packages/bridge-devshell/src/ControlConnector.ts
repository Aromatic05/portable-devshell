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
    type ServerTransport,
} from "@portable-devshell/shared";

import {
    HIDDEN_INTERNAL_BRIDGE_TOOLS,
    InstanceAccessDeniedError,
    assertInstanceAllowed,
    extractRequestedInstance,
    hasAllowedRemoteTarget,
    resolveEffectiveAllowedInstances,
    stripInstanceFromInputSchema,
    toBridgeToolName,
    toDevshellToolName,
} from "./ToolProjection.js";

export const DEFAULT_SESSION_CLOSE_TIMEOUT_MS = 3_000;
export const DEFAULT_REPROBE_INTERVAL_MS = 5_000;
export const MAX_BRIDGE_RESULT_IMAGES = 4;
export const MAX_BRIDGE_IMAGE_BYTES = 5 * 1024 * 1024;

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

export interface BridgeToolResultImage {
    readonly dataUrl: string;
    readonly mimeType?: string;
}

export interface BridgeToolResult {
    readonly text: string;
    readonly isError?: boolean;
    readonly structured?: JsonValue;
    readonly images?: readonly BridgeToolResultImage[];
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

async function waitForValueOrAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) {
        return await promise;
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
        return await Promise.race([promise, abortPromise]);
    } finally {
        if (onAbort) {
            signal.removeEventListener("abort", onAbort);
        }
    }
}

async function waitForPromiseOrAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
    await waitForValueOrAbort(promise, signal);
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
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) {
        return true;
    }
    return error instanceof Error && (error.name === "AbortError" || error.message === "Aborted");
}

function isInstanceNotReadyError(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;
    const code = "code" in error ? (error as { code?: unknown }).code : undefined;
    return code === "core.instanceNotReady" || code === "mcp.instanceNotReady";
}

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
        signal?.throwIfAborted();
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
            if (isAbortError(error, signal)) {
                throw error;
            }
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
        signal?.throwIfAborted();
        if (this.#closed) return false;
        if (this.isConnected()) return true;
        if (this.#reprobePromise !== undefined) {
            return await waitForValueOrAbort(this.#reprobePromise, signal);
        }
        const now = this.#now();
        if (
            this.#lastFailedProbeAt !== undefined &&
            now - this.#lastFailedProbeAt < this.#reprobeIntervalMs
        ) {
            return false;
        }
        // Bind the shared reprobe to the connector's lifetime signal, NEVER to one caller's signal,
        // so aborting one caller neither poisons sibling callers nor triggers a false cooldown lockout.
        const promise = this.probe(this.#closeController.signal)
            .catch(() => {
                if (!this.#closed) {
                    this.#lastFailedProbeAt = this.#now();
                }
                return false;
            })
            .finally(() => {
                if (this.#reprobePromise === promise) {
                    this.#reprobePromise = undefined;
                }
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
            if (this.#closed) {
                throw new Error("ControlIpcConnector has been closed.");
            }
            const selectedInstance = selectDefaultInstanceName(
                instances,
                configView?.instances,
                options.instance,
            );
            const selected = instances.find((candidate) => candidate.name === selectedInstance);
            if (selected === undefined) {
                throw new Error(`Unknown devshell instance: ${selectedInstance}`);
            }

            const hasRemoteAttached =
                options.attachedEnvironments?.some((env) => {
                    const name = env.instance.trim();
                    return name.length > 0 && name !== selectedInstance;
                }) ?? false;
            const explicitRemoteOverride =
                options.attachedEnvironments !== undefined &&
                !hasRemoteAttached &&
                options.remoteManagement === true &&
                options.allowedInstances !== undefined &&
                hasAllowedRemoteTarget(options.allowedInstances, selectedInstance);
            const allowedInstances = resolveEffectiveAllowedInstances(
                options.allowedInstances,
                options.attachedEnvironments,
                selectedInstance,
                explicitRemoteOverride,
            );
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
            const requestedRemoteManagement =
                options.attachedEnvironments !== undefined
                    ? (options.remoteManagement ?? hasRemoteAttached)
                    : (options.remoteManagement ?? true);
            const remoteManagement =
                requestedRemoteManagement &&
                aclAllowsRemote &&
                allowlistPermitsRemote &&
                (options.attachedEnvironments === undefined ||
                    hasRemoteAttached ||
                    explicitRemoteOverride);

            const presetRemoteWorkspaces = new Map<string, string>();
            for (const env of options.attachedEnvironments ?? []) {
                const instanceName = env.instance.trim();
                const workspacePath = env.workspace?.trim();
                if (
                    instanceName.length > 0 &&
                    workspacePath !== undefined &&
                    workspacePath.length > 0
                ) {
                    presetRemoteWorkspaces.set(instanceName, workspacePath);
                }
            }

            const runtime = createProcessTransport(endpoint, selectedInstance);
            if (!selected.snapshot.ready) {
                const startHandle = await waitForValueOrAbort(
                    runtime.start(options.signal === undefined ? {} : { signal: options.signal }),
                    options.signal,
                );
                await waitForValueOrAbort(startHandle.snapshot, options.signal);
            }
            options.signal?.throwIfAborted();
            if (this.#closed) {
                throw new Error("ControlIpcConnector has been closed.");
            }

            const primaryTool = createToolTransport(endpoint, selectedInstance);
            primaryToolRef = primaryTool;
            const opened = await waitForValueOrAbort(
                primaryTool.openSession(options.workspace),
                options.signal,
            );
            sessionOpened = true;
            options.signal?.throwIfAborted();
            if (this.#closed) {
                throw new Error("ControlIpcConnector has been closed.");
            }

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
            const bridgeTools: readonly BridgeToolDefinition[] = projectedTools
                .filter((tool) => !HIDDEN_INTERNAL_BRIDGE_TOOLS.has(toBridgeToolName(tool.name)))
                .map((tool) => {
                    const supportsRemote =
                        remoteManagement && toolSupportsRemoteInstance(tool.name);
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
            const objects = createObjectClient(endpoint);
            const attachedWorkspacesByCtx = new Map<string, string>();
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
                    resolveRemoteWorkspace: async (
                        ctxId,
                        entryInstance,
                        targetInstance,
                        signal,
                    ) => {
                        const presetWorkspace = presetRemoteWorkspaces.get(targetInstance);
                        if (presetWorkspace !== undefined) {
                            const cacheKey = `${ctxId}\0${targetInstance}`;
                            const desiredWorkspace =
                                attachedWorkspacesByCtx.get(cacheKey) ?? presetWorkspace;
                            const attached = await objects.invoke<JsonValue>(
                                `/contexts/${ctxId}`,
                                "attach",
                                {
                                    instance: targetInstance,
                                    workspace: desiredWorkspace,
                                },
                                signal === undefined ? {} : { signal },
                            );
                            const attachedWorkspace =
                                typeof attached === "object" &&
                                attached !== null &&
                                !Array.isArray(attached) &&
                                typeof attached.workspace === "string" &&
                                attached.workspace.trim().length > 0
                                    ? attached.workspace.trim()
                                    : desiredWorkspace;
                            attachedWorkspacesByCtx.set(cacheKey, attachedWorkspace);
                            return attachedWorkspace;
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

            let currentWorkspace = opened.workspace;
            let currentAutoSession = createAutoSession(currentWorkspace);
            let workspaceDirty = false;
            let rebindChain: Promise<void> = Promise.resolve();
            const inFlightCalls = new Set<Promise<unknown>>();

            const readyInstances = new Set<string>([selectedInstance]);
            for (const entry of instances) {
                if (entry.snapshot.ready) {
                    readyInstances.add(entry.name);
                }
            }
            const startingInstances = new Map<string, Promise<void>>();

            const ensureRemoteInstanceReady = async (
                targetInstance: string,
                signal?: AbortSignal,
            ): Promise<void> => {
                signal?.throwIfAborted();
                if (readyInstances.has(targetInstance)) {
                    return;
                }
                const existing = startingInstances.get(targetInstance);
                if (existing !== undefined) {
                    await waitForValueOrAbort(existing, signal);
                    return;
                }
                const startPromise = (async (): Promise<void> => {
                    const remoteRuntime = createProcessTransport(endpoint, targetInstance);
                    const snapshotEnvelope = await remoteRuntime
                        .snapshot(this.#closeController.signal)
                        .catch(() => undefined);
                    if (snapshotEnvelope?.snapshot.ready === true) {
                        readyInstances.add(targetInstance);
                        return;
                    }
                    const handle = await remoteRuntime.start({
                        signal: this.#closeController.signal,
                    });
                    await handle.snapshot;
                    readyInstances.add(targetInstance);
                })().finally(() => {
                    if (startingInstances.get(targetInstance) === startPromise) {
                        startingInstances.delete(targetInstance);
                    }
                });
                startingInstances.set(targetInstance, startPromise);
                await waitForValueOrAbort(startPromise, signal);
            };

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
                        await waitForPromiseOrAbort(resync, request.signal);
                        if (sessionClosed) {
                            throw new Error("ControlBridgeSession has been closed.");
                        }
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
                                    if (isRemote) {
                                        await ensureRemoteInstanceReady(
                                            targetInstance,
                                            request.signal,
                                        );
                                    }
                                    const transport = isRemote
                                        ? createToolTransport(endpoint, targetInstance)
                                        : primaryTool;
                                    let rawResult: JsonValue;
                                    try {
                                        rawResult = await transport.callStreaming(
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
                                                              const chunk =
                                                                  projectAgentModelToolResult(
                                                                      devshellName,
                                                                      progress,
                                                                      {
                                                                          defaultInstance:
                                                                              selectedInstance,
                                                                          ...(isRemote
                                                                              ? {
                                                                                    instance:
                                                                                        targetInstance,
                                                                                }
                                                                              : {}),
                                                                          ...(taskHandles ===
                                                                          undefined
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
                                    } catch (callError) {
                                        if (isRemote && isInstanceNotReadyError(callError)) {
                                            readyInstances.delete(targetInstance);
                                        }
                                        throw callError;
                                    }
                                    const extracted = extractToolResultPresentation(rawResult);
                                    const images = extractBridgeToolImages(
                                        rawResult,
                                        extracted.images,
                                    );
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
                                        ...(images.length > 0 ? { images } : {}),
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
                        if (nextWorkspace === currentWorkspace && !workspaceDirty) {
                            return currentWorkspace;
                        }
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
                                        // Rollback failed: worker session may remain bound to `reopened.workspace`.
                                        // Mark dirty so the next call or rebind resynchronizes cleanly.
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

            // Re-check #closed right before registering so close() mid-open leaks zero sockets.
            if (this.#closed) {
                throw new Error("ControlIpcConnector has been closed.");
            }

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
            return await waitForValueOrAbort(this.#connectPromise, signal);
        }
        // Bind the shared connection attempt to #closeController.signal, not one caller's signal,
        // so aborting one caller cannot poison concurrent callers sharing #connectPromise.
        const promise = this.#connectNegotiatedEndpoint(this.#closeController.signal)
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
        // Prevent unhandled rejection if every caller aborts before the shared connect fails.
        promise.catch(() => undefined);
        this.#connectPromise = promise;
        return await waitForValueOrAbort(promise, signal);
    }

    async #connectNegotiatedEndpoint(signal?: AbortSignal): Promise<Endpoint> {
        signal?.throwIfAborted();
        const endpoint = createControlEndpoint(this.#config);
        try {
            await negotiateControlProtocol(
                createServerTransport(endpoint, { clientKind: "cli" }),
                signal,
            );
            signal?.throwIfAborted();
            return endpoint;
        } catch (error) {
            endpoint.close();
            if (isAbortError(error, signal)) {
                throw error;
            }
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

async function negotiateControlProtocol(
    service: ServerTransport,
    signal?: AbortSignal,
): Promise<void> {
    const hello = await waitForValueOrAbort(service.hello(), signal);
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
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    if (typeof value.error === "string") {
        return value.error.trim().length > 0;
    }
    return typeof value.error === "object" && value.error !== null && !Array.isArray(value.error);
}

const IMAGE_DATA_URL_REGEX = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/u;

function estimateBase64Bytes(cleanBase64: string): number {
    let padding = 0;
    if (cleanBase64.endsWith("==")) {
        padding = 2;
    } else if (cleanBase64.endsWith("=")) {
        padding = 1;
    }
    return Math.max(0, Math.floor((cleanBase64.length * 3) / 4) - padding);
}

function normalizeBridgeToolImage(
    rawData: string,
    explicitMimeType?: string,
): BridgeToolResultImage | undefined {
    const trimmed = rawData.trim();
    if (trimmed.length === 0) return undefined;

    const dataUrlMatch = IMAGE_DATA_URL_REGEX.exec(trimmed);
    if (dataUrlMatch?.[1] && dataUrlMatch[2]) {
        const mimeType = (explicitMimeType?.trim() || dataUrlMatch[1].trim()).toLowerCase();
        if (!mimeType.startsWith("image/")) return undefined;
        const cleanBase64 = dataUrlMatch[2].replace(/\s+/gu, "");
        if (cleanBase64.length === 0 || estimateBase64Bytes(cleanBase64) > MAX_BRIDGE_IMAGE_BYTES) {
            return undefined;
        }
        return {
            dataUrl: `data:${mimeType};base64,${cleanBase64}`,
            mimeType,
        };
    }

    const mimeType = explicitMimeType?.trim().toLowerCase();
    if (!mimeType || !mimeType.startsWith("image/")) {
        return undefined;
    }
    const cleanBase64 = trimmed.replace(/\s+/gu, "");
    if (
        cleanBase64.length === 0 ||
        !/^[A-Za-z0-9+/=]+$/u.test(cleanBase64) ||
        estimateBase64Bytes(cleanBase64) > MAX_BRIDGE_IMAGE_BYTES
    ) {
        return undefined;
    }
    return {
        dataUrl: `data:${mimeType};base64,${cleanBase64}`,
        mimeType,
    };
}

export function extractBridgeToolImages(
    rawResult: JsonValue,
    extractedImages?: readonly { readonly data: string; readonly mimeType: string }[],
): readonly BridgeToolResultImage[] {
    const collected: BridgeToolResultImage[] = [];
    const seen = new Set<string>();

    const pushCandidate = (rawData: string, mimeType?: string): void => {
        if (collected.length >= MAX_BRIDGE_RESULT_IMAGES) return;
        const normalized = normalizeBridgeToolImage(rawData, mimeType);
        if (!normalized || seen.has(normalized.dataUrl)) return;
        seen.add(normalized.dataUrl);
        collected.push(normalized);
    };

    if (extractedImages && extractedImages.length > 0) {
        for (const image of extractedImages) {
            pushCandidate(image.data, image.mimeType);
            if (collected.length >= MAX_BRIDGE_RESULT_IMAGES) {
                return collected;
            }
        }
        return collected;
    }

    if (
        typeof rawResult === "object" &&
        rawResult !== null &&
        !Array.isArray(rawResult) &&
        Array.isArray(rawResult.content)
    ) {
        for (const entry of rawResult.content) {
            if (collected.length >= MAX_BRIDGE_RESULT_IMAGES) break;
            if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
                continue;
            }
            const entryType = typeof entry.type === "string" ? entry.type : undefined;
            if (entryType === "image") {
                const mimeType =
                    typeof entry.mimeType === "string"
                        ? entry.mimeType
                        : typeof entry.mediaType === "string"
                          ? entry.mediaType
                          : undefined;
                if (typeof entry.data === "string") {
                    pushCandidate(entry.data, mimeType);
                } else if (typeof entry.dataUrl === "string") {
                    pushCandidate(entry.dataUrl, mimeType);
                }
            } else if (
                entryType === "image_url" &&
                typeof entry.image_url === "object" &&
                entry.image_url !== null &&
                !Array.isArray(entry.image_url) &&
                typeof entry.image_url.url === "string"
            ) {
                pushCandidate(entry.image_url.url);
            }
        }
    }

    return collected;
}
