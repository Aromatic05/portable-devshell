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

function hasHeaderCaseInsensitive(
    headers: Readonly<Record<string, string>>,
    name: string,
): boolean {
    const target = name.toLowerCase();
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === target) {
            return true;
        }
    }
    return false;
}

export function buildAuthHeaders(options?: NodeWebSocketAdapterOptions): Record<string, string> {
    const headers: Record<string, string> = {};
    if (options?.headers !== undefined) {
        for (const [key, value] of Object.entries(options.headers)) {
            headers[key] = value;
        }
    }

    const token = options?.token?.trim();
    const gatewayToken = options?.gatewayToken?.trim();

    if (
        token !== undefined &&
        token.length > 0 &&
        !hasHeaderCaseInsensitive(headers, "authorization")
    ) {
        headers.Authorization = `Bearer ${token}`;
    }

    const effectiveGatewayToken =
        gatewayToken !== undefined && gatewayToken.length > 0 ? gatewayToken : token;
    if (
        effectiveGatewayToken !== undefined &&
        effectiveGatewayToken.length > 0 &&
        !hasHeaderCaseInsensitive(headers, "x-devshell-gateway-token")
    ) {
        headers["x-devshell-gateway-token"] = effectiveGatewayToken;
    }

    return headers;
}

function rawDataToString(data: RawData): string {
    if (typeof data === "string") {
        return data;
    }
    if (Buffer.isBuffer(data)) {
        return data.toString("utf8");
    }
    if (Array.isArray(data)) {
        return Buffer.concat(data).toString("utf8");
    }
    return Buffer.from(data).toString("utf8");
}

export class NodeWebSocketAdapter implements WebSocketLike {
    private readonly socket: WebSocket;
    private readonly listenerDetachers = new Map<string, Map<EventListenerFn, () => void>>();

    constructor(url: string, options?: NodeWebSocketAdapterOptions) {
        const headers = buildAuthHeaders(options);
        const clientOptions: WebSocket.ClientOptions = {
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            ...(options?.handshakeTimeoutMs !== undefined
                ? { handshakeTimeout: options.handshakeTimeoutMs }
                : {}),
        };
        const protocols = options?.protocols;
        this.socket =
            protocols !== undefined
                ? new WebSocket(
                      url,
                      typeof protocols === "string" ? protocols : [...protocols],
                      clientOptions,
                  )
                : new WebSocket(url, clientOptions);
        // Keep a persistent no-op error listener so detaching external listeners
        // during disconnect or handshake timeout can never crash Node with an
        // unhandled EventEmitter error.
        this.socket.on("error", () => {});
    }

    get readyState(): number {
        return this.socket.readyState;
    }

    send(data: string): void {
        this.socket.send(data);
    }

    close(code?: number, reason?: string): void {
        if (this.socket.readyState === WebSocket.CONNECTING) {
            this.socket.terminate();
            return;
        }
        if (
            this.socket.readyState === WebSocket.CLOSING ||
            this.socket.readyState === WebSocket.CLOSED
        ) {
            return;
        }
        this.socket.close(code, reason);
    }

    addEventListener(type: string, listener: EventListenerFn): void {
        let detachersForType = this.listenerDetachers.get(type);
        if (detachersForType === undefined) {
            detachersForType = new Map();
            this.listenerDetachers.set(type, detachersForType);
        }
        if (detachersForType.has(listener)) {
            return;
        }

        switch (type) {
            case "open": {
                const wrapper = (): void => {
                    listener({ type: "open" });
                };
                detachersForType.set(listener, () => {
                    this.socket.off("open", wrapper);
                });
                this.socket.on("open", wrapper);
                return;
            }
            case "message": {
                const wrapper = (data: RawData): void => {
                    listener({ type: "message", data: rawDataToString(data) });
                };
                detachersForType.set(listener, () => {
                    this.socket.off("message", wrapper);
                });
                this.socket.on("message", wrapper);
                return;
            }
            case "error": {
                const wrapper = (error: Error): void => {
                    listener({ type: "error", error, message: error.message });
                };
                detachersForType.set(listener, () => {
                    this.socket.off("error", wrapper);
                });
                this.socket.on("error", wrapper);
                return;
            }
            case "close": {
                const wrapper = (code: number, reason: Buffer): void => {
                    listener({
                        type: "close",
                        code,
                        reason: reason.toString("utf8"),
                    });
                };
                detachersForType.set(listener, () => {
                    this.socket.off("close", wrapper);
                });
                this.socket.on("close", wrapper);
                return;
            }
            default:
                return;
        }
    }

    removeEventListener(type: string, listener: EventListenerFn): void {
        const detachersForType = this.listenerDetachers.get(type);
        if (detachersForType === undefined) {
            return;
        }
        const detach = detachersForType.get(listener);
        if (detach === undefined) {
            return;
        }
        detachersForType.delete(listener);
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
