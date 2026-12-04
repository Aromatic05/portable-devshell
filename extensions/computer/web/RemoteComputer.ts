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
    private peerConnection?: RTCPeerConnection;
    private webrtcViewer?: { instance: string; viewerId: string };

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
        this.closeWebRtc();
    }

    private closeWebRtc(): void {
        if (this.peerConnection !== undefined) {
            try {
                this.peerConnection.close();
            } catch {
                // Ignore close errors.
            }
            this.peerConnection = undefined;
        }
        if (this.webrtcViewer !== undefined) {
            const { instance, viewerId } = this.webrtcViewer;
            this.webrtcViewer = undefined;
            void this.request("webrtcClose", { instance, viewerId }).catch(() => undefined);
        }
    }

    async watch(
        instance: string,
        onFrame: (frame: DecodedFrame) => void,
        onLinkChange?: (mode: "relay" | "webrtc") => void,
    ): Promise<void> {
        this.stop();
        const controller = (this.subscription = new AbortController());
        await this.connect();

        let relayController: AbortController | undefined;
        let webrtcActive = false;
        let resolveWatchDone!: () => void;
        let rejectWatchDone!: (error: Error) => void;
        const watchDone = new Promise<void>((resolve, reject) => {
            resolveWatchDone = resolve;
            rejectWatchDone = reject;
        });
        controller.signal.addEventListener("abort", () => {
            relayController?.abort();
            this.closeWebRtc();
            resolveWatchDone();
        });

        const startRelay = async () => {
            if (controller.signal.aborted || webrtcActive) return;
            relayController?.abort();
            const currentRelay = (relayController = new AbortController());
            onLinkChange?.("relay");
            const stream = await this.port.open("frames", { instance }, currentRelay.signal);
            const decoder = new WireDecoder();
            try {
                while (!currentRelay.signal.aborted && !controller.signal.aborted) {
                    const data = await stream.read();
                    if (data === undefined) break;
                    if (webrtcActive) continue;
                    for (const record of decoder.push(data)) {
                        if (record.kind === WireKind.frame) onFrame(decodeFrame(record.data));
                    }
                }
            } catch (error) {
                if (!currentRelay.signal.aborted && !controller.signal.aborted && !webrtcActive) {
                    rejectWatchDone(error instanceof Error ? error : new Error(String(error)));
                }
            } finally {
                await stream.close().catch(() => undefined);
                if (!currentRelay.signal.aborted && !controller.signal.aborted && !webrtcActive) {
                    resolveWatchDone();
                }
            }
        };

        const tryUpgradeWebRtc = async () => {
            if (typeof RTCPeerConnection === "undefined" || controller.signal.aborted) return;
            const viewerId =
                typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
                    ? crypto.randomUUID()
                    : `viewer-${Date.now()}-${Math.random().toString(36).slice(2)}`;
            const stunServers = ["stun:stun.cloudflare.com:3478"];
            const pc = new RTCPeerConnection({
                iceServers: stunServers.map((urls) => ({ urls })),
            });
            this.peerConnection = pc;
            this.webrtcViewer = { instance, viewerId };
            const dc = pc.createDataChannel("frames", { ordered: true });
            dc.binaryType = "arraybuffer";
            const webrtcDecoder = new WireDecoder();

            const fallbackToRelay = () => {
                window.clearTimeout(connectTimeout);
                const wasActive = webrtcActive;
                webrtcActive = false;
                this.closeWebRtc();
                if (wasActive && !controller.signal.aborted) {
                    void startRelay();
                }
            };
            const connectTimeout = window.setTimeout(() => {
                if (!webrtcActive && !controller.signal.aborted) {
                    this.closeWebRtc();
                }
            }, 5_000);

            dc.onmessage = (event) => {
                if (controller.signal.aborted) return;
                const bytes =
                    event.data instanceof ArrayBuffer
                        ? new Uint8Array(event.data)
                        : event.data instanceof Uint8Array
                            ? event.data
                            : undefined;
                if (bytes === undefined) return;
                for (const record of webrtcDecoder.push(bytes)) {
                    if (record.kind === WireKind.frame) {
                        if (!webrtcActive) {
                            window.clearTimeout(connectTimeout);
                            webrtcActive = true;
                            onLinkChange?.("webrtc");
                            relayController?.abort();
                        }
                        onFrame(decodeFrame(record.data));
                    }
                }
            };
            dc.onclose = fallbackToRelay;
            pc.oniceconnectionstatechange = () => {
                if (pc.iceConnectionState === "failed" || pc.iceConnectionState === "disconnected") {
                    fallbackToRelay();
                }
            };

            try {
                const offer = await pc.createOffer();
                await pc.setLocalDescription(offer);
                await waitForIceGathering(pc, 800);
                if (controller.signal.aborted || pc.localDescription?.sdp === undefined) {
                    this.closeWebRtc();
                    return;
                }
                const answer = await this.request<{ sdp: string }>("webrtcOffer", {
                    instance,
                    sdp: pc.localDescription.sdp,
                    stunServers,
                    viewerId,
                });
                if (controller.signal.aborted) {
                    this.closeWebRtc();
                    return;
                }
                await pc.setRemoteDescription({ sdp: answer.sdp, type: "answer" });
            } catch {
                // WebRTC upgrade is best-effort; relay remains active.
                this.closeWebRtc();
            }
        };

        void startRelay();
        void tryUpgradeWebRtc();
        await watchDone;
    }
}

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
            pc.removeEventListener("icegatheringstatechange", onState);
            resolve();
        }, timeoutMs);
        const onState = () => {
            if (pc.iceGatheringState === "complete") {
                window.clearTimeout(timer);
                pc.removeEventListener("icegatheringstatechange", onState);
                resolve();
            }
        };
        pc.addEventListener("icegatheringstatechange", onState);
    });
}
