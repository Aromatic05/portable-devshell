import {
    CONTROL_WEB_BASE_PATH,
    CONTROL_WEB_RPC_SUBPROTOCOL,
    Endpoint,
    ServerSession,
    WebChannel,
    createPortClient,
    createServerTransport,
    type WebSocketClientLike,
} from "@portable-devshell/shared";
import { WireDecoder, WireKind, decodeFrame, type DecodedFrame } from "../src/Wire.js";

function rpcUrl(): string {
    const segments = location.pathname.split("/");
    const index = segments.lastIndexOf(CONTROL_WEB_BASE_PATH.slice(1));
    const path = index < 0 ? CONTROL_WEB_BASE_PATH : segments.slice(0, index + 1).join("/");
    return (location.protocol === "https:" ? "wss:" : "ws:") + "//" + location.host + path + "/rpc";
}

export class RemoteComputer {
    private readonly endpoint = new Endpoint({
        connectChannel: (signal) =>
            WebChannel.connect(
                {
                    protocols: [CONTROL_WEB_RPC_SUBPROTOCOL],
                    url: rpcUrl(),
                    webSocketFactory: (url, protocols) =>
                        new WebSocket(url, protocols) as unknown as WebSocketClientLike,
                },
                signal,
            ),
    });
    private readonly port = createPortClient(this.endpoint, "@control", "computer");
    private readonly server = new ServerSession(
        this.endpoint,
        createServerTransport(this.endpoint, { clientKind: "web" }),
    );
    private subscription?: AbortController;

    private async connect(): Promise<void> {
        if (this.server.state.status !== "online") await this.server.connect();
        if (this.server.state.status !== "online") {
            throw this.server.state.failure ?? new Error("Control is unavailable.");
        }
    }

    async request<T>(op: string, payload?: Record<string, unknown>): Promise<T> {
        await this.connect();
        return this.port.request<T>("request", { op, ...payload });
    }

    stop(): void {
        this.subscription?.abort();
        this.subscription = undefined;
    }

    async watch(instance: string, onFrame: (frame: DecodedFrame) => void): Promise<void> {
        this.stop();
        const controller = (this.subscription = new AbortController());
        await this.connect();
        const stream = await this.port.open("frames", { instance }, controller.signal);
        const decoder = new WireDecoder();
        try {
            while (!controller.signal.aborted) {
                const data = await stream.read();
                if (data === undefined) break;
                for (const record of decoder.push(data)) {
                    if (record.kind === WireKind.frame) onFrame(decodeFrame(record.data));
                }
            }
        } finally {
            await stream.close();
        }
    }
}
