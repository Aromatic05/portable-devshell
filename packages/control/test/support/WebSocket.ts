import { CONTROL_REMOTE_RPC_SUBPROTOCOL, type Channel } from "@portable-devshell/shared";
import { controlWebSocketProtocols } from "@portable-devshell/shared/testing";
import WebSocket, { type RawData } from "ws";

export class NodeWebSocketChannel implements Channel {
    readonly #closeListeners = new Set<(error?: Error) => void>();
    readonly #dataListeners = new Set<(data: Uint8Array) => void>();
    readonly #socket: WebSocket;
    #closed = false;
    #closeError?: Error;

    private constructor(socket: WebSocket) {
        this.#socket = socket;
        socket.on("message", (data, isBinary) => this.#accept(data, isBinary));
        socket.once("error", (error) => this.#finish(error));
        socket.once("close", (code, reason) => {
            this.#finish(
                code === 1000
                    ? undefined
                    : new Error(`WebSocket closed: ${code} ${reason.toString()}`),
            );
        });
    }

    static async connect(url: string, cookie: string): Promise<NodeWebSocketChannel> {
        const parsed = new URL(url);
        const originScheme = parsed.protocol === "wss:" ? "https:" : "http:";
        const socket = new WebSocket(url, CONTROL_REMOTE_RPC_SUBPROTOCOL, {
            headers: { cookie, origin: `${originScheme}//${parsed.host}` },
        });
        await new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
        });
        return new NodeWebSocketChannel(socket);
    }

    static async connectWithToken(url: string, token: string): Promise<NodeWebSocketChannel> {
        const socket = new WebSocket(url, controlWebSocketProtocols(token));
        await new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
        });
        return new NodeWebSocketChannel(socket);
    }

    get closed(): boolean {
        return this.#closed;
    }

    async write(data: Uint8Array): Promise<void> {
        if (this.#closed || this.#socket.readyState !== WebSocket.OPEN) {
            throw this.#closeError ?? new Error("WebSocket channel is closed.");
        }
        await new Promise<void>((resolve, reject) => {
            this.#socket.send(data, { binary: true }, (error) =>
                error == null ? resolve() : reject(error),
            );
        });
    }

    onData(listener: (data: Uint8Array) => void): () => void {
        this.#dataListeners.add(listener);
        return () => this.#dataListeners.delete(listener);
    }

    onClose(listener: (error?: Error) => void): () => void {
        this.#closeListeners.add(listener);
        return () => this.#closeListeners.delete(listener);
    }

    close(error?: Error): void {
        if (
            this.#socket.readyState === WebSocket.OPEN ||
            this.#socket.readyState === WebSocket.CONNECTING
        ) {
            this.#socket.close(1000, "client closed");
        }
        this.#finish(error);
    }

    #accept(data: RawData, isBinary: boolean): void {
        if (!isBinary) {
            this.#finish(new Error("Expected binary WebSocket frame."));
            return;
        }
        const bytes = Buffer.isBuffer(data)
            ? data
            : Array.isArray(data)
              ? Buffer.concat(data)
              : Buffer.from(data as ArrayBuffer);
        for (const listener of [...this.#dataListeners]) {
            listener(bytes);
        }
    }

    #finish(error?: Error): void {
        if (this.#closed) {
            return;
        }
        this.#closed = true;
        this.#closeError = error;
        for (const listener of [...this.#closeListeners]) {
            listener(error);
        }
        this.#closeListeners.clear();
    }
}
