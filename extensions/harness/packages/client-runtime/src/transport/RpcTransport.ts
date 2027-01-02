import {
    HARNESS_WS_SUBPROTOCOL,
    STREAM_GAP_CODE,
    type BootstrapSnapshot,
    type ChangeEventEnvelope,
    type JsonValue,
    type RpcErrorShape,
    type RpcRequestEnvelope,
    type RpcResponseEnvelope,
    type ServerWsEnvelope,
    type SyncSinceResponse,
    type TransientFrame,
} from "@portable-devshell/harness-contracts";

export type { SyncSinceResponse };

const readEventLogId = (v: unknown): string | undefined => {
    const id = (v as { readonly eventLogId?: unknown } | undefined)?.eventLogId;
    return typeof id === "string" && id.length > 0 ? id : undefined;
};

type TransportState = "connecting" | "connected" | "reconnecting" | "disconnected";

export interface WebSocketLike {
    readonly readyState: number;
    send(data: string): void;
    close(code?: number, reason?: string): void;
    addEventListener?(type: string, listener: (event: unknown) => void): void;
    removeEventListener?(type: string, listener: (event: unknown) => void): void;
    on?(event: string, listener: (...args: unknown[]) => void): void;
    off?(event: string, listener: (...args: unknown[]) => void): void;
}

export type WebSocketFactory = (url: string, protocols: readonly string[]) => WebSocketLike;

export type FetchLike = (
    input: string,
    init?: {
        readonly method?: string;
        readonly headers?: Readonly<Record<string, string>>;
        readonly body?: FormData | Blob | string;
        readonly signal?: AbortSignal;
    },
) => Promise<{
    readonly ok: boolean;
    readonly status: number;
    readonly statusText: string;
    json(): Promise<unknown>;
    text(): Promise<string>;
}>;

export type WsTicketPurpose = "rpc" | "terminal" | "auth-terminal";

export type WsTicketExchangeResult =
    | { readonly kind: "ticket"; readonly ticket: string; readonly expiresAt?: number }
    | { readonly kind: "unsupported" }
    | { readonly kind: "unauthorized"; readonly status: 401 | 403; readonly message: string };

export class WsTicketAuthError extends Error {
    readonly status: 401 | 403;

    constructor(status: 401 | 403, message: string) {
        super(message);
        this.name = "WsTicketAuthError";
        this.status = status;
    }
}

export interface RpcRequestOptions {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

export class RpcError extends Error {
    readonly code: string;
    readonly details?: JsonValue;

    constructor(shape: RpcErrorShape) {
        super(shape.message);
        this.name = "RpcError";
        this.code = shape.code;
        if (shape.details !== undefined) this.details = shape.details;
    }
}

export interface RpcTransportCallbacks {
    readonly onConnectionState?: (state: TransportState, error?: string) => void;
    readonly onBootstrap?: (snapshot: BootstrapSnapshot) => void;
    readonly onEvent?: (event: ChangeEventEnvelope) => void;
    readonly onTransient?: (frame: TransientFrame) => void;
}

export interface RpcTransportOptions {
    readonly baseUrl: string;
    readonly basePath?: string;
    readonly wsPath?: string;
    readonly token?: string;
    readonly fetchImpl?: FetchLike;
    readonly webSocketFactory?: WebSocketFactory;
    readonly requestTimeoutMs?: number;
    readonly autoReconnect?: boolean;
    readonly reconnectInitialDelayMs?: number;
    readonly reconnectMaxDelayMs?: number;
    readonly reconnectFactor?: number;
    readonly reconnectJitterRatio?: number;
    readonly random?: () => number;
    readonly callbacks?: RpcTransportCallbacks;
}

interface PendingRequest {
    readonly resolve: (value: JsonValue | undefined) => void;
    readonly reject: (reason: Error) => void;
    readonly timer?: ReturnType<typeof setTimeout>;
    readonly cleanupAbort?: () => void;
}

const SOCKET_EVENTS = ["open", "message", "close", "error"] as const;
const DEFAULT_WS_TICKET_TIMEOUT_MS = 5_000;
const TEXT_DECODER = new TextDecoder();
const rpcErr = (code: string, message: string): RpcError => new RpcError({ code, message });
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function normalizeBasePath(basePath?: string): string {
    const trimmed = basePath?.trim() ?? "";
    if (!trimmed || trimmed === "/") return "";
    return (trimmed.startsWith("/") ? trimmed : `/${trimmed}`).replace(/\/+$/u, "");
}

function resolveUrl(
    baseUrl: string,
    path: string,
    basePath: string | undefined,
    mode: "http" | "ws",
): string {
    const url = new URL(baseUrl);
    const schemeMap: Readonly<Record<string, string>> =
        mode === "http"
            ? { "ws:": "http:", "wss:": "https:" }
            : { "http:": "ws:", "https:": "wss:" };
    if (schemeMap[url.protocol]) url.protocol = schemeMap[url.protocol]!;

    const [pathPart = "/", queryPart] = path.split("?", 2);
    const base = normalizeBasePath(url.pathname);
    const prefix = normalizeBasePath(basePath);
    const target = pathPart.startsWith("/") ? pathPart : `/${pathPart}`;
    const root = prefix && base !== prefix && !base.endsWith(prefix) ? `${base}${prefix}` : base;
    url.pathname = target === "/" ? root || "/" : `${root}${target}`;
    url.search = queryPart ? `?${queryPart}` : "";
    url.hash = "";
    return url.toString();
}

export const resolveHttpUrl = (baseUrl: string, path: string, basePath?: string): string =>
    resolveUrl(baseUrl, path, basePath, "http");
export const resolveWsUrl = (baseUrl: string, wsPath = "/rpc", basePath?: string): string =>
    resolveUrl(baseUrl, wsPath, basePath, "ws");

export interface WsTicketRequestOptions {
    readonly baseUrl: string;
    readonly basePath?: string;
    readonly token: string;
    readonly purpose: WsTicketPurpose;
    readonly fetchImpl?: FetchLike;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

export async function exchangeWsTicket(
    opts: WsTicketRequestOptions,
): Promise<WsTicketExchangeResult> {
    if (opts.signal?.aborted) {
        const err = new Error("WS ticket request aborted");
        err.name = "AbortError";
        throw err;
    }
    const fetchFn: FetchLike | undefined =
        opts.fetchImpl ??
        (typeof globalThis.fetch === "function"
            ? (input, init) => globalThis.fetch(input, init)
            : undefined);
    if (!fetchFn) throw new Error("No fetch implementation available for WS ticket exchange");

    const ctrl = new AbortController();
    const timer = setTimeout(
        () => ctrl.abort(),
        Math.max(100, opts.timeoutMs ?? DEFAULT_WS_TICKET_TIMEOUT_MS),
    );
    const onOuterAbort = () => ctrl.abort();
    opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
    try {
        const res = await fetchFn(
            resolveHttpUrl(opts.baseUrl, "/api/auth/ws-ticket", opts.basePath),
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${opts.token}`,
                },
                body: JSON.stringify({ purpose: opts.purpose }),
                signal: ctrl.signal,
            },
        );
        if (res.status === 404) return { kind: "unsupported" };
        if (res.status === 401 || res.status === 403) {
            return {
                kind: "unauthorized",
                status: res.status,
                message: `WS ticket authentication failed (${res.status})`,
            };
        }
        if (!res.ok) throw new Error(`WS ticket request failed (${res.status} ${res.statusText})`);
        const data = (await res.json()) as { ticket?: unknown; expiresAt?: unknown };
        if (typeof data?.ticket !== "string" || !data.ticket) {
            throw new Error("WS ticket response missing ticket");
        }
        return {
            kind: "ticket",
            ticket: data.ticket,
            ...(typeof data.expiresAt === "number" ? { expiresAt: data.expiresAt } : {}),
        };
    } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onOuterAbort);
    }
}

export async function resolveAuthenticatedWsUrl(
    opts: Omit<WsTicketRequestOptions, "token"> & {
        readonly wsPath: string;
        readonly token?: string;
    },
): Promise<string> {
    const url = new URL(resolveWsUrl(opts.baseUrl, opts.wsPath, opts.basePath));
    const token = opts.token?.trim();
    if (!token) return url.toString();
    const res = await exchangeWsTicket({ ...opts, token });
    if (res.kind === "unauthorized") throw new WsTicketAuthError(res.status, res.message);
    if (res.kind === "ticket") {
        url.searchParams.delete("token");
        url.searchParams.set("ticket", res.ticket);
    } else {
        url.searchParams.set("token", token);
    }
    return url.toString();
}

function defaultWsFactory(url: string, protocols: readonly string[]): WebSocketLike {
    const g: { WebSocket?: new (url: string, p?: string | string[]) => WebSocketLike } = globalThis;
    const Ctor = g.WebSocket;
    if (typeof Ctor !== "function")
        throw new Error("No global WebSocket available; provide options.webSocketFactory");
    return new Ctor(url, [...protocols]);
}

function decodeWsMessage(raw: unknown): string | undefined {
    const data =
        typeof raw === "object" && raw !== null && "data" in raw
            ? (raw as { readonly data: unknown }).data
            : raw;
    if (typeof data === "string") return data;
    if (data instanceof ArrayBuffer) return TEXT_DECODER.decode(new Uint8Array(data));
    if (ArrayBuffer.isView(data))
        return TEXT_DECODER.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return undefined;
}

function bindSocket(
    ws: WebSocketLike,
    handlers: Readonly<Record<(typeof SOCKET_EVENTS)[number], (arg?: unknown) => void>>,
): () => void {
    const dom = typeof ws.addEventListener === "function";
    if (!dom && typeof ws.on !== "function")
        throw new Error("WebSocketLike must support addEventListener or on()");
    for (const ev of SOCKET_EVENTS) {
        if (dom) ws.addEventListener!(ev, handlers[ev]);
        else ws.on!(ev, handlers[ev]);
    }
    return () => {
        for (const ev of SOCKET_EVENTS) {
            if (dom) ws.removeEventListener?.(ev, handlers[ev]);
            else ws.off?.(ev, handlers[ev]);
        }
    };
}

/** Browser & Node safe WebSocket RPC transport for `devshell-harness-rpc.v1` with resume & bootstrap fallback (R30). */
export class RpcTransport {
    private readonly cfg: {
        readonly baseUrl: string;
        readonly basePath: string | undefined;
        readonly wsPath: string;
        readonly token: string | undefined;
        readonly fetchImpl: FetchLike | undefined;
        readonly wsUrl: string;
        readonly wsFactory: WebSocketFactory;
        readonly timeoutMs: number;
        readonly autoReconnect: boolean;
        readonly initDelay: number;
        readonly maxDelay: number;
        readonly factor: number;
        readonly jitter: number;
        readonly random: () => number;
        readonly cb: RpcTransportCallbacks;
    };

    private socket: WebSocketLike | undefined;
    private unbindSocket: (() => void) | undefined;
    private ticketAbort: AbortController | undefined;
    private state: TransportState = "disconnected";
    private manualDisconnect = false;
    private disposed = false;
    private reconnectAttempt = 0;
    private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    private reqSeq = 0;
    private readonly pending = new Map<string, PendingRequest>();

    private hasBootstrapped = false;
    private lastRevision: number | undefined;
    private lastEventLogId: string | undefined;
    private unbindWakeListeners: (() => void) | undefined;
    private syncing = false;
    private activeSync: Promise<void> | undefined;
    private syncQueue: ChangeEventEnvelope[] = [];
    private gen = 0;

    constructor(opts: RpcTransportOptions) {
        const initDelay = Math.max(10, opts.reconnectInitialDelayMs ?? 500);
        const wsPath = opts.wsPath ?? "/rpc";
        this.cfg = {
            baseUrl: opts.baseUrl,
            basePath: opts.basePath,
            wsPath,
            token: opts.token?.trim() || undefined,
            fetchImpl: opts.fetchImpl,
            wsUrl: resolveWsUrl(opts.baseUrl, wsPath, opts.basePath),
            wsFactory: opts.webSocketFactory ?? defaultWsFactory,
            timeoutMs: Math.max(100, opts.requestTimeoutMs ?? 30_000),
            autoReconnect: opts.autoReconnect ?? true,
            initDelay,
            maxDelay: Math.max(initDelay, opts.reconnectMaxDelayMs ?? 15_000),
            factor: Math.max(1, opts.reconnectFactor ?? 2),
            jitter: Math.min(1, Math.max(0, opts.reconnectJitterRatio ?? 0.2)),
            random: opts.random ?? Math.random,
            cb: opts.callbacks ?? {},
        };
    }

    readonly getWsUrl = (): string => this.cfg.wsUrl;
    readonly getConnectionState = (): TransportState => this.state;
    readonly getLastRevision = (): number | undefined => this.lastRevision;

    readonly connect = (): void => {
        if (this.disposed) throw new Error("RpcTransport has been disposed");
        this.bindWakeListeners();
        if (
            this.ticketAbort ||
            (this.socket && (this.socket.readyState === 1 || this.socket.readyState === 0))
        )
            return;
        this.manualDisconnect = false;
        this.clearTimer();
        this.openSocket(this.hasBootstrapped ? "reconnecting" : "connecting");
    };

    readonly disconnect = (reason = "client disconnect"): void => {
        this.manualDisconnect = true;
        this.unbindWakeListeners?.();
        this.unbindWakeListeners = undefined;
        this.clearTimer();
        this.gen += 1;
        this.resetSync();
        this.teardownSocket(1000, reason);
        this.rejectAll(rpcErr("transport.disconnected", reason));
        this.setState("disconnected");
    };

    readonly dispose = (): void => {
        if (this.disposed) return;
        this.disposed = true;
        this.disconnect("transport disposed");
    };

    readonly request = <T = JsonValue>(
        method: string,
        params?: JsonValue,
        opts: RpcRequestOptions = {},
    ): Promise<T> => {
        if (this.disposed)
            return Promise.reject(rpcErr("transport.disposed", "Transport is disposed"));
        if (opts.signal?.aborted)
            return Promise.reject(rpcErr("transport.aborted", `Request ${method} aborted`));
        const ws = this.socket;
        if (!ws || ws.readyState !== 1)
            return Promise.reject(
                rpcErr("transport.not_connected", `Cannot call ${method}: WebSocket is not open`),
            );

        const id = `req_${++this.reqSeq}`;
        const env: RpcRequestEnvelope = {
            type: "req",
            id,
            method,
            ...(params !== undefined ? { params } : {}),
        };
        return new Promise<T>((resolve, reject) => {
            const timeoutMs = opts.timeoutMs ?? this.cfg.timeoutMs;
            const timer =
                timeoutMs > 0
                    ? setTimeout(
                          () =>
                              this.takePending(id) &&
                              reject(
                                  rpcErr(
                                      "transport.timeout",
                                      `RPC request ${method} timed out after ${timeoutMs}ms`,
                                  ),
                              ),
                          timeoutMs,
                      )
                    : undefined;
            let cleanupAbort: (() => void) | undefined;
            if (opts.signal) {
                const onAbort = () =>
                    this.takePending(id) &&
                    reject(rpcErr("transport.aborted", `RPC request ${method} aborted`));
                opts.signal.addEventListener("abort", onAbort, { once: true });
                cleanupAbort = () => opts.signal?.removeEventListener("abort", onAbort);
            }
            this.pending.set(id, {
                resolve: (v) => resolve(v as T),
                reject,
                ...(timer !== undefined ? { timer } : {}),
                ...(cleanupAbort ? { cleanupAbort } : {}),
            });
            try {
                ws.send(JSON.stringify(env));
            } catch (err) {
                this.takePending(id);
                reject(rpcErr("transport.send_failed", errText(err)));
            }
        });
    };

    readonly syncNow = (opts?: { readonly forceBootstrap?: boolean }): Promise<void> => {
        if (!opts?.forceBootstrap) return this.activeSync ?? this.performSync(this.gen, false);
        const gen = this.gen;
        if (this.activeSync) {
            return this.activeSync.then(() =>
                gen === this.gen ? this.performSync(gen, true) : undefined,
            );
        }
        return this.performSync(gen, true);
    };

    private bindWakeListeners(): void {
        if (this.unbindWakeListeners) return;
        const g = globalThis as {
            readonly window?: {
                addEventListener?: (type: string, fn: () => void) => void;
                removeEventListener?: (type: string, fn: () => void) => void;
            };
            readonly document?: {
                readonly visibilityState?: string;
                addEventListener?: (type: string, fn: () => void) => void;
                removeEventListener?: (type: string, fn: () => void) => void;
            };
        };
        const win = g.window;
        const doc = g.document;
        if (!win?.addEventListener && !doc?.addEventListener) return;

        const onWake = () => {
            if (this.disposed || this.manualDisconnect) return;
            this.reconnectAttempt = 0;
            if (this.socket && this.socket.readyState === 1) {
                void this.syncNow().catch(() => {});
            } else if (!this.ticketAbort && (!this.socket || this.socket.readyState > 1)) {
                this.clearTimer();
                this.openSocket(this.hasBootstrapped ? "reconnecting" : "connecting");
            }
        };
        const onVisibility = () => {
            if (doc?.visibilityState === "visible") onWake();
        };
        win?.addEventListener?.("online", onWake);
        doc?.addEventListener?.("visibilitychange", onVisibility);
        this.unbindWakeListeners = () => {
            win?.removeEventListener?.("online", onWake);
            doc?.removeEventListener?.("visibilitychange", onVisibility);
        };
    }

    private resetSync(): void {
        this.syncing = false;
        this.activeSync = undefined;
        this.syncQueue = [];
    }

    private takePending(id: string): PendingRequest | undefined {
        const entry = this.pending.get(id);
        if (!entry) return undefined;
        this.pending.delete(id);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        return entry;
    }

    private openSocket(nextState: "connecting" | "reconnecting"): void {
        this.teardownSocket();
        const gen = ++this.gen;
        this.setState(nextState);
        if (this.cfg.token) {
            void this.openSocketWithTicket(gen, this.cfg.token);
            return;
        }
        this.attachWebSocket(gen, this.cfg.wsUrl);
    }

    private async openSocketWithTicket(gen: number, token: string): Promise<void> {
        const ctrl = new AbortController();
        this.ticketAbort = ctrl;
        try {
            const targetUrl = await resolveAuthenticatedWsUrl({
                baseUrl: this.cfg.baseUrl,
                wsPath: this.cfg.wsPath,
                ...(this.cfg.basePath !== undefined ? { basePath: this.cfg.basePath } : {}),
                token,
                purpose: "rpc",
                ...(this.cfg.fetchImpl ? { fetchImpl: this.cfg.fetchImpl } : {}),
                signal: ctrl.signal,
            });
            if (this.ticketAbort === ctrl) this.ticketAbort = undefined;
            if (gen !== this.gen || this.disposed || this.manualDisconnect) return;
            this.attachWebSocket(gen, targetUrl);
        } catch (err) {
            if (this.ticketAbort === ctrl) this.ticketAbort = undefined;
            if (gen !== this.gen || this.disposed || this.manualDisconnect) return;
            if (err instanceof WsTicketAuthError) {
                this.resetSync();
                this.teardownSocket();
                this.rejectAll(rpcErr("auth.unauthorized", err.message));
                this.setState("disconnected", err.message);
                return;
            }
            this.handleDisconnect(gen, errText(err));
        }
    }

    private attachWebSocket(gen: number, wsUrl: string): void {
        let ws: WebSocketLike;
        try {
            ws = this.cfg.wsFactory(wsUrl, [HARNESS_WS_SUBPROTOCOL]);
        } catch (err) {
            this.handleDisconnect(gen, errText(err));
            return;
        }
        this.socket = ws;
        this.unbindSocket = bindSocket(ws, {
            open: () => gen === this.gen && void this.performSync(gen),
            message: (raw) => gen === this.gen && this.handleRaw(raw),
            close: () => gen === this.gen && this.handleDisconnect(gen, "WebSocket closed"),
            error: () => {},
        });
    }

    private performSync(gen: number, forceBootstrap = false): Promise<void> {
        const settled = this.executeSync(gen, forceBootstrap).finally(() => {
            if (this.activeSync === settled) this.activeSync = undefined;
        });
        this.activeSync = settled;
        return settled;
    }

    private async executeSync(gen: number, forceBootstrap = false): Promise<void> {
        this.syncing = true;
        this.syncQueue = [];
        try {
            const resumed =
                !forceBootstrap && this.hasBootstrapped && this.lastRevision !== undefined
                    ? await this.tryResume(gen, this.lastRevision)
                    : false;
            if (gen !== this.gen) return;
            if (!resumed) {
                const snap = await this.request<BootstrapSnapshot>("sync.bootstrap");
                if (gen !== this.gen) return;
                this.hasBootstrapped = true;
                this.lastRevision = snap.revision;
                this.lastEventLogId = readEventLogId(snap);
                this.cfg.cb.onBootstrap?.(snap);
            }
            const queued = this.syncQueue.sort((a, b) => a.revision - b.revision);
            this.syncQueue = [];
            this.syncing = false;
            for (const event of queued) this.deliverEvent(event);
            this.reconnectAttempt = 0;
            this.setState("connected");
        } catch (err) {
            if (gen !== this.gen) return;
            this.syncing = false;
            this.syncQueue = [];
            this.teardownSocket(1011, "sync failed");
            this.handleDisconnect(gen, errText(err));
        }
    }

    private async tryResume(gen: number, lastRevision: number): Promise<boolean> {
        try {
            const res = await this.request<SyncSinceResponse>("sync.since", { lastRevision });
            if (gen !== this.gen) return true;
            const resEventLogId = readEventLogId(res);
            if (
                res.gap ||
                (typeof res.latestRevision === "number" && res.latestRevision < lastRevision) ||
                Boolean(
                    resEventLogId && this.lastEventLogId && resEventLogId !== this.lastEventLogId,
                )
            ) {
                return false;
            }
            if (resEventLogId) this.lastEventLogId = resEventLogId;
            for (const ev of [...res.events].sort((a, b) => a.revision - b.revision))
                this.deliverEvent(ev);
            if (
                typeof res.latestRevision === "number" &&
                res.latestRevision > (this.lastRevision ?? -1)
            ) {
                this.lastRevision = res.latestRevision;
            }
            return true;
        } catch (err) {
            if (err instanceof RpcError && err.code === STREAM_GAP_CODE) return false;
            throw err;
        }
    }

    private handleRaw(raw: unknown): void {
        const text = decodeWsMessage(raw);
        if (!text) return;
        let frame: ServerWsEnvelope;
        try {
            frame = JSON.parse(text) as ServerWsEnvelope;
        } catch {
            return;
        }
        if (!frame || typeof frame !== "object") return;
        if (frame.type === "res") {
            const entry = this.takePending((frame as RpcResponseEnvelope).id);
            if (!entry) return;
            if (frame.ok) entry.resolve(frame.result);
            else
                entry.reject(
                    new RpcError(
                        frame.error ?? { code: "rpc.error", message: "Unknown RPC error" },
                    ),
                );
        } else if (frame.type === "event") {
            if (this.syncing) this.syncQueue.push(frame);
            else this.deliverEvent(frame);
        } else if (frame.type === "transient" && !this.syncing) {
            this.cfg.cb.onTransient?.(frame);
        }
    }

    private deliverEvent(event: ChangeEventEnvelope): void {
        if (this.lastRevision !== undefined && event.revision <= this.lastRevision) return;
        this.lastRevision = event.revision;
        this.cfg.cb.onEvent?.(event);
    }

    private handleDisconnect(gen: number, reason: string): void {
        if (gen !== this.gen) return;
        this.resetSync();
        this.teardownSocket();
        this.rejectAll(rpcErr("transport.disconnected", reason));

        if (this.manualDisconnect || this.disposed || !this.cfg.autoReconnect) {
            this.setState("disconnected", reason);
            return;
        }
        this.setState("reconnecting", reason);
        const base = Math.min(
            this.cfg.maxDelay,
            this.cfg.initDelay * Math.pow(this.cfg.factor, this.reconnectAttempt++),
        );
        const delayMs =
            this.cfg.jitter > 0
                ? Math.max(
                      10,
                      Math.round(base + (this.cfg.random() * 2 - 1) * base * this.cfg.jitter),
                  )
                : Math.round(base);
        this.clearTimer();
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            if (!this.manualDisconnect && !this.disposed) this.openSocket("reconnecting");
        }, delayMs);
    }

    private teardownSocket(code?: number, reason?: string): void {
        if (this.ticketAbort) {
            const ctrl = this.ticketAbort;
            this.ticketAbort = undefined;
            ctrl.abort();
        }
        const ws = this.socket;
        this.socket = undefined;
        this.unbindSocket?.();
        this.unbindSocket = undefined;
        try {
            ws?.close(code, reason);
        } catch {
            // Ignore close errors on already-closed sockets
        }
    }

    private rejectAll(error: Error): void {
        for (const id of Array.from(this.pending.keys())) this.takePending(id)?.reject(error);
    }

    private clearTimer(): void {
        if (this.reconnectTimer !== undefined) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
    }

    private setState(state: TransportState, error?: string): void {
        this.state = state;
        this.cfg.cb.onConnectionState?.(state, error);
    }
}
