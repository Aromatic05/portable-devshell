import * as DS from "@portable-devshell/shared";

import * as E from "./Errors.js";
import {
    openBridgeWorkspaceSession,
    type ControlBridgeSession,
    type OpenWorkspaceSessionOptions,
} from "./WorkspaceSession.js";

export const DEFAULT_SESSION_CLOSE_TIMEOUT_MS = 3_000;
export const DEFAULT_REPROBE_INTERVAL_MS = 5_000;

export interface ControlConnectionConfig {
    readonly controlUrl?: string;
    readonly controlToken?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly xdgRuntimeDir?: string;
    readonly socketPath?: string;
    readonly connectChannel?: (signal?: AbortSignal) => Promise<DS.Channel>;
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
export interface ControlClientLike {
    isConnected(): boolean;
    probe?(signal?: AbortSignal): Promise<boolean>;
    reprobeIfDisconnected?(signal?: AbortSignal): Promise<boolean>;
    listInstances(signal?: AbortSignal): Promise<readonly ControlInstanceInfo[]>;
    openWorkspaceSession(options: OpenWorkspaceSessionOptions): Promise<ControlBridgeSession>;
    close(): Promise<void>;
}

export class ControlIpcConnector implements ControlClientLike {
    readonly #config: ControlConnectionConfig;
    readonly #sessionCloseTimeoutMs: number;
    readonly #reprobeIntervalMs: number;
    readonly #now: () => number;
    readonly #sessions = new Set<ControlBridgeSession>();
    readonly #sessionEndpoints = new Map<ControlBridgeSession, DS.Endpoint>();
    readonly #closeController = new AbortController();
    #endpoint?: DS.Endpoint;
    #connectPromise?: Promise<DS.Endpoint>;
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
        return [...this.#sessionEndpoints.values()].some((ep) => ep.connected);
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
            if (E.isAbortError(error, signal)) throw error;
            if (E.isControlOfflineError(error)) {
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
        if (this.#reprobePromise) return E.waitForValueOrAbort(this.#reprobePromise, signal);
        if (
            this.#lastFailedProbeAt !== undefined &&
            this.#now() - this.#lastFailedProbeAt < this.#reprobeIntervalMs
        )
            return false;
        const promise = this.probe(this.#closeController.signal)
            .catch(() => {
                if (!this.#closed) this.#lastFailedProbeAt = this.#now();
                return false;
            })
            .finally(() => {
                if (this.#reprobePromise === promise) this.#reprobePromise = undefined;
            });
        this.#reprobePromise = promise;
        return E.waitForValueOrAbort(promise, signal);
    }

    async listInstances(signal?: AbortSignal): Promise<readonly ControlInstanceInfo[]> {
        signal?.throwIfAborted();
        const endpoint = await this.#ensureEndpoint(signal);
        try {
            const [instances, configView] = await E.waitForValueOrAbort(
                Promise.all([
                    DS.createInstanceTransport(endpoint).list(),
                    DS.createConfigTransport(endpoint)
                        .get()
                        .catch(() => undefined),
                ]),
                signal,
            );
            signal?.throwIfAborted();
            const cfgByName = new Map(
                (configView?.instances ?? []).map((e) => [e.name, e] as const),
            );
            return instances.map((e): ControlInstanceInfo => {
                const cfg = cfgByName.get(e.name);
                return {
                    name: e.name,
                    ready: e.snapshot.ready,
                    ...E.compactProps({
                        kind: e.provider ?? cfg?.provider,
                        homeDirectory: e.homeDirectory,
                        remoteAllowed: cfg
                            ? DS.hasRemoteInstanceAccess(cfg.security.remote)
                            : undefined,
                    }),
                };
            });
        } catch (error) {
            if (E.isControlOfflineError(error)) {
                this.#markOffline();
                throw new E.ControlOfflineError(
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
        return openBridgeWorkspaceSession({
            endpoint,
            options,
            sessionCloseTimeoutMs: this.#sessionCloseTimeoutMs,
            closeSignal: this.#closeController.signal,
            isConnectorClosed: () => this.#closed,
            onOffline: () => this.#markOffline(),
            registerSession: (s, ep) => {
                this.#sessions.add(s);
                this.#sessionEndpoints.set(s, ep);
            },
            unregisterSession: (s) => {
                this.#sessions.delete(s);
                this.#sessionEndpoints.delete(s);
            },
        });
    }

    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        if (!this.#closeController.signal.aborted)
            this.#closeController.abort(new Error("ControlIpcConnector has been closed."));
        const open = [...this.#sessions];
        this.#sessions.clear();
        this.#sessionEndpoints.clear();
        await Promise.allSettled(open.map((s) => s.close()));
        this.#endpoint?.close();
        this.#endpoint = this.#connectPromise = this.#reprobePromise = undefined;
    }

    async #ensureEndpoint(signal?: AbortSignal): Promise<DS.Endpoint> {
        signal?.throwIfAborted();
        if (this.#closed) throw new Error("ControlIpcConnector has been closed.");
        if (this.#endpoint) {
            if (this.#endpoint.connected) return this.#endpoint;
            this.#endpoint.close();
            this.#endpoint = undefined;
        }
        if (this.#connectPromise) return E.waitForValueOrAbort(this.#connectPromise, signal);
        const promise = this.#connectNegotiatedEndpoint(this.#closeController.signal)
            .then((ep) => {
                if (this.#closed) {
                    ep.close();
                    throw new Error("ControlIpcConnector has been closed.");
                }
                this.#endpoint = ep;
                this.#lastFailedProbeAt = undefined;
                ep.onTransportClose(() => {
                    if (this.#endpoint === ep) this.#endpoint = undefined;
                });
                return ep;
            })
            .finally(() => {
                if (this.#connectPromise === promise) this.#connectPromise = undefined;
            });
        promise.catch(() => undefined);
        this.#connectPromise = promise;
        return E.waitForValueOrAbort(promise, signal);
    }

    async #connectNegotiatedEndpoint(signal?: AbortSignal): Promise<DS.Endpoint> {
        signal?.throwIfAborted();
        const env = this.#config.environment ?? process.env;
        const endpoint = new DS.Endpoint({
            connectChannel: (s) =>
                DS.connectControlChannel(
                    {
                        environment: env,
                        ...E.compactProps({
                            connectChannel: this.#config.connectChannel,
                            controlToken: this.#config.controlToken ?? env.DEVSHELL_CONTROL_TOKEN,
                            controlUrl: this.#config.controlUrl ?? env.DEVSHELL_CONTROL_URL,
                            socketPath: this.#config.socketPath,
                            xdgRuntimeDir: this.#config.xdgRuntimeDir ?? env.XDG_RUNTIME_DIR,
                        }),
                    },
                    s,
                ),
        });
        try {
            const hello = await E.waitForValueOrAbort(
                DS.createServerTransport(endpoint, { clientKind: "cli" }).hello(),
                signal,
            );
            if (hello.protocolVersion !== DS.CONTROL_PROTOCOL_VERSION)
                throw new Error(
                    `Incompatible devshell Control protocol version: ${hello.protocolVersion}.`,
                );
            signal?.throwIfAborted();
            return endpoint;
        } catch (error) {
            endpoint.close();
            if (E.isAbortError(error, signal)) throw error;
            if (E.isControlOfflineError(error))
                throw new E.ControlOfflineError(
                    "DevShell Control is offline or unreachable; harness-daemon can continue in standalone mode.",
                    { cause: error },
                );
            throw error;
        }
    }

    #markOffline(): void {
        this.#endpoint?.close();
        this.#endpoint = undefined;
    }
}
