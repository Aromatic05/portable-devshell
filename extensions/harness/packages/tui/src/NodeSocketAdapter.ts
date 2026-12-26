import WebSocket, { type RawData } from "ws";
import type { WebSocketFactory, WebSocketLike } from "@portable-devshell/harness-client-runtime";

export interface NodeWebSocketAdapterOptions {
    readonly token?: string;
    readonly gatewayToken?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly handshakeTimeoutMs?: number;
    readonly protocols?: string | readonly string[];
}

type EventListenerFn = (event: unknown) => void;
const hasHeader = (h: Readonly<Record<string, string>>, name: string) =>
    Object.keys(h).some((k) => k.toLowerCase() === name.toLowerCase());

export function buildAuthHeaders(options?: NodeWebSocketAdapterOptions): Record<string, string> {
    const headers: Record<string, string> = { ...options?.headers };
    const token = options?.token?.trim();
    const gwToken = options?.gatewayToken?.trim() || token;
    if (token && !hasHeader(headers, "authorization")) headers.Authorization = `Bearer ${token}`;
    if (gwToken && !hasHeader(headers, "x-devshell-gateway-token"))
        headers["x-devshell-gateway-token"] = gwToken;
    return headers;
}

const rawDataToString = (d: RawData): string =>
    typeof d === "string"
        ? d
        : Buffer.isBuffer(d)
          ? d.toString("utf8")
          : Array.isArray(d)
            ? Buffer.concat(d).toString("utf8")
            : Buffer.from(d).toString("utf8");

export class NodeWebSocketAdapter implements WebSocketLike {
    private readonly socket: WebSocket;
    private readonly detachers = new Map<string, Map<EventListenerFn, () => void>>();
    constructor(url: string, options?: NodeWebSocketAdapterOptions) {
        const headers = buildAuthHeaders(options);
        const opts: WebSocket.ClientOptions = {
            ...(Object.keys(headers).length ? { headers } : {}),
            ...(options?.handshakeTimeoutMs !== undefined
                ? { handshakeTimeout: options.handshakeTimeoutMs }
                : {}),
        };
        const p = options?.protocols;
        this.socket =
            p !== undefined
                ? new WebSocket(url, typeof p === "string" ? p : [...p], opts)
                : new WebSocket(url, opts);
        this.socket.on("error", () => {});
    }
    get readyState() {
        return this.socket.readyState;
    }
    send(data: string): void {
        this.socket.send(data);
    }
    close(code?: number, reason?: string): void {
        const rs = this.socket.readyState;
        if (rs === WebSocket.CONNECTING) this.socket.terminate();
        else if (rs !== WebSocket.CLOSING && rs !== WebSocket.CLOSED)
            this.socket.close(code, reason);
    }
    addEventListener(type: string, listener: EventListenerFn): void {
        const map = this.detachers.get(type) ?? this.detachers.set(type, new Map()).get(type)!;
        if (map.has(listener)) return;
        const handlers: Record<string, (...args: unknown[]) => void> = {
            open: () => listener({ type: "open" }),
            message: (d) => listener({ type: "message", data: rawDataToString(d as RawData) }),
            error: (e) =>
                listener({ type: "error", error: e as Error, message: (e as Error).message }),
            close: (code, reason) =>
                listener({ type: "close", code, reason: (reason as Buffer).toString("utf8") }),
        };
        const fn = handlers[type];
        if (!fn) return;
        map.set(listener, () => this.socket.off(type, fn));
        this.socket.on(type, fn);
    }
    removeEventListener(type: string, listener: EventListenerFn): void {
        const map = this.detachers.get(type);
        const detach = map?.get(listener);
        if (!detach) return;
        map!.delete(listener);
        detach();
    }
}

export function createNodeWebSocketFactory(
    options?: NodeWebSocketAdapterOptions,
): WebSocketFactory & ((url: string, protocols?: string | readonly string[]) => WebSocketLike) {
    return (url: string, protocols?: string | readonly string[]): WebSocketLike =>
        new NodeWebSocketAdapter(
            url,
            protocols !== undefined ? { ...options, protocols } : options,
        );
}
