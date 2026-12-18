import {
    CONTROL_WEB_BASE_PATH,
    CONTROL_WEB_RPC_SUBPROTOCOL,
    ServerSession,
    connectBrowserControlChannel,
    createPortClient,
    type WebSocketClientLike,
} from "@portable-devshell/shared";
import { WireDecoder, WireKind, decodeFrame, type DecodedFrame } from "../src/Wire.js";

const DEFAULT_STUN_SERVERS = ["stun:stun.cloudflare.com:3478"];
const ICE_GATHER_TIMEOUT_MS = 2_000;
const WEBRTC_CONNECT_TIMEOUT_MS = 5_000;
const ICE_DISCONNECT_GRACE_MS = 2_500;

function rpcUrl(): string {
    const segments = location.pathname.split("/");
    const index = segments.lastIndexOf(CONTROL_WEB_BASE_PATH.slice(1));
    const path = index < 0 ? CONTROL_WEB_BASE_PATH : segments.slice(0, index + 1).join("/");
    return (location.protocol === "https:" ? "wss:" : "ws:") + "//" + location.host + path + "/rpc";
}

export class RemoteComputer {
    private readonly server = new ServerSession({
        clientKind: "web",
        connectChannel: (signal) =>
            connectBrowserControlChannel(
                {
                    protocols: [CONTROL_WEB_RPC_SUBPROTOCOL],
                    url: rpcUrl(),
                    webSocketFactory: (url, protocols) =>
                        new WebSocket(url, protocols) as unknown as WebSocketClientLike,
                },
                signal,
            ),
    });
    private readonly port = createPortClient(this.server.endpoint, "@control", "object");
    private readonly viewerPath = "/extensions/computer/capabilities/computer-viewer";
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
        return this.port.request<T>("invoke", {
            path: this.viewerPath,
            method: "request",
            input: { op, ...payload },
        });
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
        let settled = false;
        let resolveWatchDone!: () => void;
        let rejectWatchDone!: (error: Error) => void;
        const watchDone = new Promise<void>((resolve, reject) => {
            resolveWatchDone = resolve;
            rejectWatchDone = reject;
        });
        const finishWatch = (error?: Error) => {
            if (settled) return;
            settled = true;
            relayController?.abort();
            this.closeWebRtc();
            if (error !== undefined) rejectWatchDone(error);
            else resolveWatchDone();
        };
        controller.signal.addEventListener("abort", () => {
            finishWatch();
        });

        const startRelay = async () => {
            if (controller.signal.aborted || webrtcActive) return;
            relayController?.abort();
            const currentRelay = (relayController = new AbortController());
            onLinkChange?.("relay");
            let stream: Awaited<ReturnType<typeof this.port.open>> | undefined;
            try {
                stream = await this.port.open(
                    "subscribe",
                    { path: this.viewerPath, input: { instance } },
                    currentRelay.signal,
                );
                const decoder = new WireDecoder();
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
                    finishWatch(error instanceof Error ? error : new Error(String(error)));
                }
            } finally {
                if (stream !== undefined) {
                    await stream.close().catch(() => undefined);
                }
                if (!currentRelay.signal.aborted && !controller.signal.aborted && !webrtcActive) {
                    finishWatch();
                }
            }
        };

        const tryUpgradeWebRtc = async () => {
            if (typeof RTCPeerConnection === "undefined" || controller.signal.aborted) return;
            const viewerId =
                typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
                    ? crypto.randomUUID()
                    : `viewer-${Date.now()}-${Math.random().toString(36).slice(2)}`;
            let stunServers = DEFAULT_STUN_SERVERS;
            try {
                const cfg = await this.request<{ stunServers?: string[] }>("webrtcConfig");
                if (Array.isArray(cfg?.stunServers) && cfg.stunServers.length > 0) {
                    stunServers = cfg.stunServers;
                }
            } catch {
                // Use default STUN servers if older Control does not expose webrtcConfig.
            }
            if (controller.signal.aborted) return;

            const pc = new RTCPeerConnection({
                iceServers: stunServers.map((urls) => ({ urls })),
            });
            this.peerConnection = pc;
            this.webrtcViewer = { instance, viewerId };
            const dc = pc.createDataChannel("frames", { ordered: true });
            dc.binaryType = "arraybuffer";
            const webrtcDecoder = new WireDecoder();

            let disconnectGraceTimer: number | undefined;
            const clearTimers = () => {
                window.clearTimeout(connectTimeout);
                if (disconnectGraceTimer !== undefined) {
                    window.clearTimeout(disconnectGraceTimer);
                    disconnectGraceTimer = undefined;
                }
            };

            const fallbackToRelay = () => {
                clearTimers();
                const wasActive = webrtcActive;
                webrtcActive = false;
                this.closeWebRtc();
                if (wasActive && !controller.signal.aborted && !settled) {
                    void startRelay();
                }
            };
            const connectTimeout = window.setTimeout(() => {
                if (!webrtcActive && !controller.signal.aborted) {
                    clearTimers();
                    this.closeWebRtc();
                }
            }, WEBRTC_CONNECT_TIMEOUT_MS);

            controller.signal.addEventListener("abort", clearTimers, { once: true });

            dc.onmessage = (event) => {
                if (controller.signal.aborted || settled) return;
                const bytes =
                    event.data instanceof ArrayBuffer
                        ? new Uint8Array(event.data)
                        : event.data instanceof Uint8Array
                          ? event.data
                          : undefined;
                if (bytes === undefined) return;
                try {
                    for (const record of webrtcDecoder.push(bytes)) {
                        if (record.kind === WireKind.frame) {
                            const frame = decodeFrame(record.data);
                            if (!webrtcActive) {
                                window.clearTimeout(connectTimeout);
                                webrtcActive = true;
                                onLinkChange?.("webrtc");
                                relayController?.abort();
                            }
                            onFrame(frame);
                        }
                    }
                } catch {
                    // Corrupted or desynchronized DataChannel stream: fall back to Relay immediately.
                    fallbackToRelay();
                }
            };
            dc.onclose = fallbackToRelay;
            pc.oniceconnectionstatechange = () => {
                const state = pc.iceConnectionState;
                if (state === "failed" || state === "closed") {
                    fallbackToRelay();
                } else if (state === "disconnected") {
                    if (disconnectGraceTimer === undefined) {
                        disconnectGraceTimer = window.setTimeout(() => {
                            disconnectGraceTimer = undefined;
                            if (
                                pc.iceConnectionState === "disconnected" ||
                                pc.iceConnectionState === "failed" ||
                                pc.iceConnectionState === "closed"
                            ) {
                                fallbackToRelay();
                            }
                        }, ICE_DISCONNECT_GRACE_MS);
                    }
                } else if (state === "connected" || state === "completed") {
                    if (disconnectGraceTimer !== undefined) {
                        window.clearTimeout(disconnectGraceTimer);
                        disconnectGraceTimer = undefined;
                    }
                }
            };

            try {
                const offer = await pc.createOffer();
                await pc.setLocalDescription(offer);
                await waitForIceGathering(pc, ICE_GATHER_TIMEOUT_MS);
                if (controller.signal.aborted || pc.localDescription?.sdp === undefined) {
                    clearTimers();
                    this.closeWebRtc();
                    return;
                }
                const answer = await this.request<{ sdp: string }>("webrtcOffer", {
                    instance,
                    sdp: pc.localDescription.sdp,
                    viewerId,
                });
                if (controller.signal.aborted) {
                    clearTimers();
                    this.closeWebRtc();
                    return;
                }
                await pc.setRemoteDescription({ sdp: answer.sdp, type: "answer" });
            } catch {
                // WebRTC upgrade is best-effort; relay remains active.
                clearTimers();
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
