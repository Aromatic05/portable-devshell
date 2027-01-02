import type { JsonValue } from "@portable-devshell/harness-contracts";
import * as DS from "@portable-devshell/shared";

import {
    ControlOfflineError,
    ToolUnavailableError,
    isAbortError,
    isControlOfflineError,
    waitWithAbort,
    waitWithTimeout,
} from "./Errors.js";
import {
    execLocalCommand,
    formatShellCommand,
    serializeRemoteEnv,
    type ExecCommandOptions,
    type ExecCommandResult,
} from "./LocalExec.js";
import {
    BRIDGE_INSTANCE_LIST_TOOL,
    assertInstanceAllowed,
    formatProjectedToolResult,
    fromBridgeToolName,
    prepareProjectedToolInput,
    projectToolsForTarget,
    resolveEffectiveAllowedInstances,
    type DevShellInstanceInfo,
    type DevShellTarget,
    type ProjectedToolDefinition,
    type ProjectedToolResult,
} from "./ToolProjection.js";
import { WorkerManagedProcess, type WorkerSpawnOptions } from "./WorkerProcess.js";

const DEFAULT_SESSION_CLOSE_TIMEOUT_MS = 3_000;
const MAX_POOLED_SESSIONS = 32;

export interface DevShellPoolOptions {
    readonly controlUrl?: string;
    readonly controlToken?: string;
    readonly socketPath?: string;
    readonly xdgRuntimeDir?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly connectChannel?: (signal?: AbortSignal) => Promise<DS.Channel>;
    readonly sessionCloseTimeoutMs?: number;
    /** Instance names treated as local for `execCommand` (defaults to `["local"]`). */
    readonly localInstanceNames?: readonly string[];
}

export interface ExecTarget {
    readonly instance?: string;
    readonly workspace: string;
    readonly forceRemote?: boolean;
}

export interface CallProjectedToolOptions {
    readonly instance?: string;
    readonly operationId?: string;
    readonly onProgress?: (chunk: string) => void;
}

interface ActiveToolSession {
    readonly key: string;
    readonly instance: string;
    readonly requestedWorkspace: string;
    readonly workspace: string;
    readonly remoteAllowed: boolean;
    readonly tools: readonly DS.AgentToolDefinitionLike[];
    readonly endpoint: DS.Endpoint;
    readonly ownsEndpoint: boolean;
    readonly transport: DS.ToolTransport;
    readonly autoContext: DS.AutoContextSession;
    readonly taskHandles: DS.AgentTaskHandleRegistry;
    inFlightCalls: number;
}

export class DevShellPool {
    readonly #options: DevShellPoolOptions;
    readonly #sessionCloseTimeoutMs: number;
    readonly #localInstances: ReadonlySet<string>;
    readonly #sessionMutex = new DS.KeyedMutex();
    /** Isolated Control sessions keyed by `(instance, workspace)` so workspaces never bleed across sessions. */
    readonly #sessionsByKey = new Map<string, ActiveToolSession>();
    readonly #primaryEndpointInstances = new Set<string>();
    readonly #readyInstances = new Set<string>();
    readonly #closeController = new AbortController();

    #endpoint?: DS.Endpoint;
    #connectPromise?: Promise<DS.Endpoint>;
    readonly #resolvedLocalInstances = new Map<string, string>();
    #closed = false;
    #connectCount = 0;
    #sessionOpenCount = 0;

    constructor(options: DevShellPoolOptions = {}) {
        this.#options = options;
        this.#sessionCloseTimeoutMs =
            options.sessionCloseTimeoutMs ?? DEFAULT_SESSION_CLOSE_TIMEOUT_MS;
        this.#localInstances = new Set(options.localInstanceNames ?? ["local"]);
    }

    get connectCount(): number {
        return this.#connectCount;
    }

    get sessionOpenCount(): number {
        return this.#sessionOpenCount;
    }

    isConnected(): boolean {
        return !this.#closed && Boolean(this.#endpoint?.connected);
    }

    isLocalInstance(instance?: string): boolean {
        if (!instance || !instance.trim()) return true;
        return this.#localInstances.has(instance.trim());
    }

    async probe(signal?: AbortSignal): Promise<boolean> {
        signal?.throwIfAborted();
        if (this.#closed) return false;
        try {
            await this.#ensureEndpoint(signal);
            return this.isConnected();
        } catch (error) {
            if (isAbortError(error, signal)) throw error;
            if (isControlOfflineError(error)) return false;
            throw error;
        }
    }

    async listInstances(signal?: AbortSignal): Promise<readonly DevShellInstanceInfo[]> {
        signal?.throwIfAborted();
        return await this.#wrapControlCall("listing instances", async () => {
            const endpoint = await this.#ensureEndpoint(signal);
            const { instances, configView } = await this.#fetchControlCatalog(endpoint, signal);
            const configByName = new Map(
                (configView?.instances ?? []).map((entry) => [entry.name, entry] as const),
            );
            return instances.map((entry): DevShellInstanceInfo => {
                const cfg = configByName.get(entry.name);
                return {
                    name: entry.name,
                    ready: entry.snapshot.ready,
                    enabled: entry.enabled,
                    ...(entry.provider !== undefined ? { provider: entry.provider } : {}),
                    status: entry.snapshot.status,
                    ...(entry.homeDirectory !== undefined
                        ? { homeDirectory: entry.homeDirectory }
                        : {}),
                    ...(cfg !== undefined
                        ? { remoteAllowed: DS.hasRemoteInstanceAccess(cfg.security.remote) }
                        : {}),
                };
            });
        });
    }

    async listProjectedTools(
        target: DevShellTarget,
        signal?: AbortSignal,
    ): Promise<readonly ProjectedToolDefinition[]> {
        signal?.throwIfAborted();
        return await this.#wrapControlCall("listing tools", async () => {
            const session = await this.#ensureToolSession(target, signal);
            return this.#projectTools(session, target);
        });
    }

    async callProjectedTool(
        target: DevShellTarget,
        toolName: string,
        input: JsonValue,
        signal?: AbortSignal,
        options: CallProjectedToolOptions = {},
    ): Promise<ProjectedToolResult> {
        signal?.throwIfAborted();
        return await this.#wrapControlCall(`invoking "${toolName}"`, async () => {
            const session = await this.#ensureToolSession(target, signal);
            session.inFlightCalls += 1;
            try {
                const projectedTools = this.#projectTools(session, target);
                const normalized =
                    toolName === BRIDGE_INSTANCE_LIST_TOOL
                        ? toolName
                        : fromBridgeToolName(toolName);
                const matched = projectedTools.find(
                    (tool) => tool.name === toolName || tool.devshellName === normalized,
                );
                if (!matched) throw new ToolUnavailableError(toolName);
                if (matched.name === BRIDGE_INSTANCE_LIST_TOOL) {
                    return await this.#handleInstanceListTool(session.instance, target, signal);
                }

                const allowedInstances = resolveEffectiveAllowedInstances(session.instance, target);
                const taskHandles =
                    target.taskHandles === false
                        ? undefined
                        : (target.taskHandleRegistry ?? session.taskHandles);
                const mergedInput = injectExplicitInstance(input, options.instance);
                const { prepared, explicitCursor } = prepareProjectedToolInput(
                    matched.devshellName,
                    mergedInput,
                    {
                        defaultInstance: session.instance,
                        ...(taskHandles ? { taskHandles } : {}),
                    },
                );
                const extracted = DS.extractAutoSessionTarget(
                    matched.devshellName,
                    prepared,
                    session.instance,
                );
                assertInstanceAllowed(
                    extracted.isRemote ? extracted.targetInstance : undefined,
                    session.instance,
                    allowedInstances,
                    matched.supportsRemote,
                );

                if (extracted.isRemote) {
                    await this.#ensureInstanceReady(
                        session.endpoint,
                        extracted.targetInstance,
                        signal,
                    );
                }

                const rawResult = await session.autoContext.execute(
                    matched.devshellName,
                    prepared,
                    async (invocation) => {
                        const effectiveWorkspace = invocation.isRemote
                            ? (presetRemoteWorkspace(target, invocation.instance) ??
                              invocation.workspace)
                            : invocation.workspace;
                        const transport =
                            invocation.instance === session.instance
                                ? session.transport
                                : DS.createToolTransport(session.endpoint, invocation.instance);
                        return await transport.callStreaming(
                            matched.devshellName,
                            invocation.payload,
                            effectiveWorkspace,
                            {
                                ...(invocation.ctxId
                                    ? { ctxId: invocation.ctxId, source: "mcp" as const }
                                    : {}),
                                ...(invocation.isRemote ? { autoRemote: true } : {}),
                                ...(options.operationId
                                    ? { operationId: options.operationId }
                                    : {}),
                                ...(signal ? { signal } : {}),
                                ...(options.onProgress
                                    ? {
                                          onProgress: (progress) =>
                                              options.onProgress?.(
                                                  typeof progress === "string"
                                                      ? progress
                                                      : JSON.stringify(progress),
                                              ),
                                      }
                                    : {}),
                            },
                        );
                    },
                    signal,
                );

                return formatProjectedToolResult(matched.devshellName, rawResult, {
                    defaultInstance: session.instance,
                    ...(extracted.isRemote ? { instance: extracted.targetInstance } : {}),
                    ...(taskHandles ? { taskHandles } : {}),
                    updateCursor: !explicitCursor,
                });
            } finally {
                session.inFlightCalls -= 1;
            }
        });
    }

    async execCommand(
        target: ExecTarget,
        cmd: string | readonly string[],
        options: ExecCommandOptions = {},
    ): Promise<ExecCommandResult> {
        const effectiveCwd = options.cwd ?? target.workspace;
        if (!target.forceRemote && this.isLocalInstance(target.instance)) {
            return await execLocalCommand(cmd, { ...options, cwd: effectiveCwd });
        }

        const startedAt = Date.now();
        const remoteEnv = serializeRemoteEnv(options.env);
        const waitMs =
            options.timeoutMs !== undefined && options.timeoutMs > 0
                ? Math.min(options.timeoutMs, 179_000)
                : 60_000;
        const result = await this.callProjectedTool(
            {
                instance: target.instance,
                workspace: target.workspace,
                remoteManagement: true,
                taskHandles: false,
                includeInstanceList: false,
            },
            "bash_run",
            {
                command: formatShellCommand(cmd),
                cwd: effectiveCwd,
                waitMs,
                ...(remoteEnv ? { env: remoteEnv } : {}),
            },
            options.signal,
        );
        return parseStructuredBashResult(
            result.structured,
            result.text,
            Date.now() - startedAt,
            result.isError === true,
        );
    }

    async openTerminalTransport(
        instance: string,
        signal?: AbortSignal,
    ): Promise<DS.TerminalTransport> {
        return await this.#withResolvedInstance(
            instance,
            "Terminal",
            "opening terminal",
            signal,
            (endpoint, resolved) => DS.createTerminalTransport(endpoint, resolved),
        );
    }

    async openProcess(
        instance: string,
        input: DS.ProcessExecInput,
        signal?: AbortSignal,
    ): Promise<DS.MessageStream> {
        return await this.#withResolvedInstance(
            instance,
            "Process",
            "starting process",
            signal,
            async (endpoint, resolved) => {
                await this.#ensureInstanceReady(endpoint, resolved, signal);
                const transport = DS.createProcessTransport(endpoint, resolved);
                if (transport.exec === undefined) {
                    throw new Error(`Process exec transport is unavailable on "${resolved}".`);
                }
                return await transport.exec(input, signal);
            },
        );
    }

    async #withResolvedInstance<T>(
        instance: string,
        label: string,
        action: string,
        signal: AbortSignal | undefined,
        fn: (endpoint: DS.Endpoint, resolvedInstance: string) => Promise<T> | T,
    ): Promise<T> {
        signal?.throwIfAborted();
        const trimmed = instance.trim();
        if (!trimmed) throw new Error(`${label} instance name must not be empty.`);
        return await this.#wrapControlCall(`${action} on "${trimmed}"`, async () => {
            const endpoint = await this.#ensureEndpoint(signal);
            const resolved = this.isLocalInstance(trimmed)
                ? this.#resolveInstanceName(
                      trimmed,
                      await this.#fetchControlCatalog(endpoint, signal),
                  )
                : trimmed;
            return await fn(endpoint, resolved);
        });
    }

    createProcessSpawner(
        instance: string,
    ): (options: WorkerSpawnOptions) => Promise<WorkerManagedProcess> {
        const trimmed = instance.trim();
        if (!trimmed) throw new Error("Process instance name must not be empty.");
        return async (options) => {
            const env = serializeRemoteEnv(options.env);
            const stream = await this.openProcess(
                trimmed,
                {
                    executable: options.command,
                    args: [...options.args],
                    ...(options.cwd ? { cwd: options.cwd } : {}),
                    ...(env ? { env } : {}),
                    owned: true,
                },
                options.signal,
            );
            return new WorkerManagedProcess(stream);
        };
    }

    /**
     * Releases pooled Control tool session(s) for `instance` (and optionally a specific `workspace`).
     */
    async invalidateSession(instance: string, workspace?: string): Promise<void> {
        const trimmed = instance.trim();
        if (!trimmed) return;
        const targets = [...this.#sessionsByKey.values()].filter(
            (s) =>
                s.instance === trimmed &&
                (workspace === undefined ||
                    s.requestedWorkspace === workspace ||
                    s.workspace === workspace),
        );
        for (const session of targets) {
            await this.#sessionMutex.run(session.key, async () => {
                if (this.#sessionsByKey.get(session.key) !== session) return;
                await this.#closeToolSession(session);
            });
        }
    }

    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        if (!this.#closeController.signal.aborted) {
            this.#closeController.abort(new Error("DevShellPool closed."));
        }
        const active = [...this.#sessionsByKey.values()];
        this.#sessionsByKey.clear();
        this.#primaryEndpointInstances.clear();
        this.#readyInstances.clear();
        this.#resolvedLocalInstances.clear();
        await Promise.allSettled(
            active.map(async (session) => {
                await waitWithTimeout(
                    session.transport.closeSession().catch(() => undefined),
                    this.#sessionCloseTimeoutMs,
                );
                if (session.ownsEndpoint) session.endpoint.close();
            }),
        );
        this.#endpoint?.close();
        this.#endpoint = undefined;
        this.#connectPromise = undefined;
        await this.#sessionMutex.drain();
    }

    #projectTools(session: ActiveToolSession, target: DevShellTarget): ProjectedToolDefinition[] {
        return projectToolsForTarget(session.tools, {
            remoteManagement: (target.remoteManagement ?? true) && session.remoteAllowed,
            codeMode: target.codeMode,
            taskHandles: target.taskHandles,
            includeInstanceList: target.includeInstanceList,
        });
    }

    async #wrapControlCall<T>(action: string, fn: () => Promise<T>): Promise<T> {
        try {
            return await fn();
        } catch (error) {
            if (isControlOfflineError(error)) {
                this.#handleDisconnect();
                if (error instanceof ControlOfflineError) throw error;
                throw new ControlOfflineError(
                    `DevShell Control became unreachable while ${action}.`,
                    { cause: error },
                );
            }
            throw error;
        }
    }

    async #ensureEndpoint(signal?: AbortSignal): Promise<DS.Endpoint> {
        signal?.throwIfAborted();
        if (this.#closed) throw new ControlOfflineError("DevShellPool has been closed.");
        if (this.#endpoint) {
            if (this.#endpoint.connected) return this.#endpoint;
            this.#handleDisconnect();
        }
        if (this.#connectPromise) return await waitWithAbort(this.#connectPromise, signal);

        const promise = this.#connectEndpoint(this.#closeController.signal)
            .then((endpoint) => {
                if (this.#closed) {
                    endpoint.close();
                    throw new ControlOfflineError("DevShellPool has been closed.");
                }
                this.#endpoint = endpoint;
                endpoint.onTransportClose(() => {
                    if (this.#endpoint === endpoint) this.#handleDisconnect();
                });
                return endpoint;
            })
            .finally(() => {
                if (this.#connectPromise === promise) this.#connectPromise = undefined;
            });
        promise.catch(() => undefined);
        this.#connectPromise = promise;
        return await waitWithAbort(promise, signal);
    }

    async #connectEndpoint(signal?: AbortSignal): Promise<DS.Endpoint> {
        signal?.throwIfAborted();
        const env = this.#options.environment ?? process.env;
        const controlUrl =
            this.#options.controlUrl ??
            env.PORTABLE_DEVSHELL_CONTROL_URL ??
            env.DEVSHELL_CONTROL_URL;
        const controlToken =
            this.#options.controlToken ??
            env.PORTABLE_DEVSHELL_CONTROL_TOKEN ??
            env.DEVSHELL_CONTROL_TOKEN;
        const xdgRuntimeDir = this.#options.xdgRuntimeDir ?? env.XDG_RUNTIME_DIR;

        const endpoint = new DS.Endpoint({
            connectChannel: (connectSignal) =>
                DS.connectControlChannel(
                    {
                        environment: env,
                        ...(this.#options.connectChannel
                            ? { connectChannel: this.#options.connectChannel }
                            : {}),
                        ...(controlToken ? { controlToken } : {}),
                        ...(controlUrl ? { controlUrl } : {}),
                        ...(this.#options.socketPath
                            ? { socketPath: this.#options.socketPath }
                            : {}),
                        ...(xdgRuntimeDir ? { xdgRuntimeDir } : {}),
                    },
                    connectSignal,
                ),
        });

        try {
            const hello = await waitWithAbort(
                DS.createServerTransport(endpoint, { clientKind: "cli" }).hello(),
                signal,
            );
            if (hello.protocolVersion !== DS.CONTROL_PROTOCOL_VERSION) {
                throw new Error(
                    `Incompatible DevShell Control protocol version: ${hello.protocolVersion}.`,
                );
            }
            signal?.throwIfAborted();
            this.#connectCount += 1;
            return endpoint;
        } catch (error) {
            endpoint.close();
            if (isAbortError(error, signal)) throw error;
            if (isControlOfflineError(error, { allowEnoent: true })) {
                throw new ControlOfflineError(
                    "DevShell Control is offline or unreachable; local mode remains available.",
                    { cause: error },
                );
            }
            throw error;
        }
    }

    #handleDisconnect(): void {
        const endpoint = this.#endpoint;
        this.#endpoint = undefined;
        this.#resolvedLocalInstances.clear();
        this.#primaryEndpointInstances.clear();
        for (const [key, session] of this.#sessionsByKey.entries()) {
            if (!session.ownsEndpoint || session.endpoint === endpoint) {
                this.#sessionsByKey.delete(key);
            }
        }
        this.#readyInstances.clear();
        endpoint?.close();
    }

    #evictEndpointSessions(endpoint: DS.Endpoint): void {
        for (const [key, session] of this.#sessionsByKey.entries()) {
            if (session.endpoint === endpoint) {
                this.#sessionsByKey.delete(key);
            }
        }
    }

    async #closeToolSession(session: ActiveToolSession): Promise<void> {
        this.#sessionsByKey.delete(session.key);
        if (!session.ownsEndpoint && session.endpoint === this.#endpoint) {
            this.#primaryEndpointInstances.delete(session.instance);
        }
        await waitWithTimeout(
            session.transport.closeSession().catch(() => undefined),
            this.#sessionCloseTimeoutMs,
        );
        if (session.ownsEndpoint) session.endpoint.close();
    }

    #resolveInstanceName(
        requested: string | undefined,
        catalog: { instances: readonly DS.InstanceListEntry[]; configView?: DS.ConfigView },
    ): string {
        const trimmed = requested?.trim();
        if (trimmed && catalog.instances.some((item) => item.name === trimmed)) {
            return trimmed;
        }
        if (!trimmed || this.isLocalInstance(trimmed)) {
            const localReady = catalog.instances.find(
                (item) => item.provider === "local" && item.snapshot.ready,
            );
            if (localReady) return localReady.name;
            const localEnabled = catalog.instances.find(
                (item) => item.provider === "local" && item.enabled,
            );
            if (localEnabled) return localEnabled.name;
            const fallback = DS.selectDefaultInstanceName(
                catalog.instances,
                catalog.configView?.instances,
            );
            if (fallback) return fallback;
        }
        return trimmed ?? "";
    }

    async #fetchControlCatalog(
        endpoint: DS.Endpoint,
        signal?: AbortSignal,
    ): Promise<{ instances: readonly DS.InstanceListEntry[]; configView?: DS.ConfigView }> {
        const [instances, configView] = await waitWithAbort(
            Promise.all([
                DS.createInstanceTransport(endpoint).list(),
                DS.createConfigTransport(endpoint)
                    .get()
                    .catch(() => undefined),
            ]),
            signal,
        );
        signal?.throwIfAborted();
        return { instances, configView };
    }

    #touchSession(session: ActiveToolSession): void {
        this.#sessionsByKey.delete(session.key);
        this.#sessionsByKey.set(session.key, session);
    }

    async #ensureToolSession(
        target: DevShellTarget,
        signal?: AbortSignal,
    ): Promise<ActiveToolSession> {
        signal?.throwIfAborted();
        const primaryEndpoint = await this.#ensureEndpoint(signal);
        const requestedInstance = target.instance?.trim() || undefined;
        let instanceName = requestedInstance;
        let prefetched:
            { instances: readonly DS.InstanceListEntry[]; configView?: DS.ConfigView } | undefined;

        if (!instanceName || this.isLocalInstance(instanceName)) {
            const aliasKey = instanceName ?? "";
            const candidateName = this.#resolvedLocalInstances.get(aliasKey) ?? instanceName;
            const directHit = candidateName
                ? this.#sessionsByKey.get(`${candidateName}\0${target.workspace}`)
                : undefined;
            if (directHit && directHit.endpoint.connected) {
                this.#touchSession(directHit);
                return directHit;
            }
            prefetched = await this.#fetchControlCatalog(primaryEndpoint, signal);
            instanceName = this.#resolveInstanceName(instanceName, prefetched);
            if (instanceName) this.#resolvedLocalInstances.set(aliasKey, instanceName);
        }

        const sessionKey = `${instanceName}\0${target.workspace}`;
        // Lock per (instance, workspace) so concurrent calls for the same workspace reuse cleanly
        // while distinct workspaces get isolated Control connections.
        return await this.#sessionMutex.run(sessionKey, async () => {
            signal?.throwIfAborted();
            const existing = this.#sessionsByKey.get(sessionKey);
            if (existing && existing.endpoint.connected) {
                this.#touchSession(existing);
                return existing;
            }

            const { instances, configView } =
                prefetched ?? (await this.#fetchControlCatalog(primaryEndpoint, signal));

            const selectedEntry = instances.find((item) => item.name === instanceName);
            if (!selectedEntry) throw new Error(`Unknown DevShell instance: ${instanceName}`);
            if (!selectedEntry.snapshot.ready) {
                await this.#ensureInstanceReady(primaryEndpoint, instanceName, signal);
            } else {
                this.#readyInstances.add(instanceName);
            }

            const entryCfg = configView?.instances.find((item) => item.name === instanceName);
            const remoteAllowed =
                entryCfg === undefined
                    ? true
                    : DS.hasRemoteInstanceAccess(entryCfg.security.remote);

            // Claim primaryEndpoint synchronously per instance before awaiting so concurrent
            // workspaces on the same instance never race onto the same Control connection.
            const ownsEndpoint = this.#primaryEndpointInstances.has(instanceName);
            if (!ownsEndpoint) this.#primaryEndpointInstances.add(instanceName);
            let sessionEndpoint: DS.Endpoint;
            try {
                sessionEndpoint = ownsEndpoint
                    ? await this.#connectEndpoint(signal)
                    : primaryEndpoint;
            } catch (error) {
                if (!ownsEndpoint && primaryEndpoint === this.#endpoint) {
                    this.#primaryEndpointInstances.delete(instanceName);
                }
                throw error;
            }
            if (ownsEndpoint) {
                sessionEndpoint.onTransportClose(() => {
                    this.#evictEndpointSessions(sessionEndpoint);
                });
            }

            let opened: Awaited<ReturnType<DS.ToolTransport["openSession"]>>;
            const transport = DS.createToolTransport(sessionEndpoint, instanceName);
            try {
                opened = await waitWithAbort(transport.openSession(target.workspace), signal);
            } catch (error) {
                if (ownsEndpoint) sessionEndpoint.close();
                else if (sessionEndpoint === this.#endpoint) {
                    this.#primaryEndpointInstances.delete(instanceName);
                }
                throw error;
            }

            const contextTransport = DS.createContextTransport(sessionEndpoint);
            const autoContext = new DS.AutoContextSession({
                primaryInstance: instanceName,
                primaryWorkspace: opened.workspace,
                remoteEnabled: remoteAllowed,
                ensureContext: async (sig) =>
                    (
                        await contextTransport
                            .ensureAutoSession?.(
                                {
                                    autoRemote: remoteAllowed,
                                    instance: instanceName,
                                    workspace: opened.workspace,
                                    principal: "local",
                                },
                                sig,
                            )
                            .catch(() => undefined)
                    )?.ctxId,
                resolveRemoteWorkspace: (ctxId, entryInstance, targetInstance, sig) =>
                    DS.resolveAutoRemoteWorkspace(
                        contextTransport,
                        ctxId,
                        entryInstance,
                        targetInstance,
                        sig,
                    ),
            });

            const nextSession: ActiveToolSession = {
                key: sessionKey,
                instance: instanceName,
                requestedWorkspace: target.workspace,
                workspace: opened.workspace,
                remoteAllowed,
                tools: opened.tools,
                endpoint: sessionEndpoint,
                ownsEndpoint,
                transport,
                autoContext,
                taskHandles: new DS.AgentTaskHandleRegistry(),
                inFlightCalls: 0,
            };
            this.#sessionsByKey.set(sessionKey, nextSession);
            this.#sessionOpenCount += 1;
            if (this.#sessionsByKey.size > MAX_POOLED_SESSIONS) {
                for (const candidate of this.#sessionsByKey.values()) {
                    if (candidate === nextSession || candidate.inFlightCalls > 0) continue;
                    void this.#closeToolSession(candidate).catch(() => undefined);
                    if (this.#sessionsByKey.size <= MAX_POOLED_SESSIONS) break;
                }
            }
            return nextSession;
        });
    }

    async #ensureInstanceReady(
        endpoint: DS.Endpoint,
        instance: string,
        signal?: AbortSignal,
    ): Promise<void> {
        if (this.#readyInstances.has(instance)) return;
        const processTransport = DS.createProcessTransport(endpoint, instance);
        const snap = await processTransport.snapshot(signal).catch(() => undefined);
        if (snap?.snapshot.ready !== true) {
            const started = await waitWithAbort(processTransport.start({ signal }), signal);
            await waitWithAbort(started.snapshot, signal);
        }
        this.#readyInstances.add(instance);
    }

    async #handleInstanceListTool(
        primaryInstance: string,
        target: DevShellTarget,
        signal?: AbortSignal,
    ): Promise<ProjectedToolResult> {
        const all = await this.listInstances(signal);
        const allowed = resolveEffectiveAllowedInstances(primaryInstance, target);
        const visible = allowed ? all.filter((entry) => allowed.includes(entry.name)) : all;
        const structured: JsonValue = {
            instances: visible.map((item) => ({
                name: item.name,
                ready: item.ready,
                enabled: item.enabled,
                ...(item.provider ? { provider: item.provider } : {}),
                ...(item.homeDirectory ? { homeDirectory: item.homeDirectory } : {}),
                ...(item.remoteAllowed !== undefined ? { remoteAllowed: item.remoteAllowed } : {}),
            })),
        };
        const text =
            visible.length === 0
                ? "No DevShell instances are available."
                : visible
                      .map((item) =>
                          [
                              `- ${item.name}`,
                              item.ready ? "ready" : "not-ready",
                              ...(item.provider ? [`provider=${item.provider}`] : []),
                              ...(item.name === primaryInstance ? ["primary"] : []),
                          ].join(" | "),
                      )
                      .join("\n");
        return { text, structured };
    }
}

function injectExplicitInstance(input: JsonValue, explicitInstance?: string): JsonValue {
    if (!explicitInstance || typeof input !== "object" || input === null || Array.isArray(input)) {
        return input;
    }
    if ("instance" in input && typeof input.instance === "string" && input.instance.trim()) {
        return input;
    }
    return { ...input, instance: explicitInstance };
}

function presetRemoteWorkspace(target: DevShellTarget, instance: string): string | undefined {
    const ws = target.attachedEnvironments
        ?.find((e) => e.instance.trim() === instance)
        ?.workspace?.trim();
    return ws && ws.length > 0 ? ws : undefined;
}

function parseStructuredBashResult(
    structured: JsonValue,
    fallbackText: string,
    fallbackDurationMs: number,
    isError = false,
): ExecCommandResult {
    if (typeof structured === "object" && structured !== null && !Array.isArray(structured)) {
        const record = structured as Record<string, JsonValue>;
        const stdout = typeof record.stdout === "string" ? record.stdout : "";
        const errObj =
            typeof record.error === "object" &&
            record.error !== null &&
            !Array.isArray(record.error)
                ? (record.error as Record<string, JsonValue>)
                : undefined;
        const stderr =
            typeof record.stderr === "string"
                ? record.stderr
                : typeof errObj?.message === "string"
                  ? errObj.message
                  : isError
                    ? fallbackText
                    : "";
        let exitCode: number | null =
            typeof record.exitCode === "number"
                ? record.exitCode
                : record.error !== undefined || isError
                  ? 1
                  : null;
        if (isError && (exitCode === 0 || exitCode === null)) {
            exitCode = 1;
        }
        const termSignal =
            typeof record.termSignal === "string" || typeof record.termSignal === "number"
                ? String(record.termSignal)
                : undefined;
        const timedOut =
            record.termination === "timeout" ||
            record.detached === true ||
            (record.termination === "running" && record.waitReason === "timeout");
        const durationMs =
            typeof record.durationMs === "number" ? record.durationMs : fallbackDurationMs;
        const truncated = record.stdoutTruncated === true || record.stderrTruncated === true;
        return {
            stdout,
            stderr,
            exitCode,
            ...(termSignal ? { termSignal } : {}),
            ...(timedOut ? { timedOut: true } : {}),
            durationMs,
            ...(truncated ? { truncated: true } : {}),
        };
    }
    if (isError) {
        return {
            stdout: "",
            stderr: fallbackText,
            exitCode: 1,
            durationMs: fallbackDurationMs,
        };
    }
    return { stdout: fallbackText, stderr: "", exitCode: 0, durationMs: fallbackDurationMs };
}
