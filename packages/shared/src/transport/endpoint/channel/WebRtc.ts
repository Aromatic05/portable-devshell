import { Errors } from "../../../util/Errors.js";
import { ChannelBase, asChannelError, type Channel } from "./Channel.js";
import { WebChannel, type WebChannelConnectOptions } from "./Web.js";

const DEFAULT_STUN_SERVERS = ["stun:stun.cloudflare.com:3478"] as const;
const WEBRTC_DATA_CHANNEL_LABEL = "devshell-rpc";
const MAX_SCTP_CHUNK_BYTES = 16 * 1024;
const SCTP_HIGH_WATER_BYTES = 512 * 1024;
const SCTP_LOW_WATER_BYTES = 256 * 1024;
const CONFIG_TIMEOUT_MS = 3_000;
const SIGNAL_TIMEOUT_MS = 6_000;
const ICE_GATHER_TIMEOUT_MS = 1_500;
const ICE_SRFLX_SETTLE_MS = 250;
const WEBRTC_CONNECT_TIMEOUT_MS = 5_000;
const ICE_DISCONNECT_GRACE_MS = 6_000;

export type BrowserTransportMode = "webrtc" | "relay";
export type BrowserIceCandidateType =
    | "host"
    | "srflx"
    | "prflx"
    | "relay"
    | "unknown";

export interface BrowserWebRtcDiagnostics {
    readonly answerCandidates: readonly string[];
    readonly gatherMs?: number;
    readonly iceConnectionState?: string;
    readonly iceMs?: number;
    readonly offerCandidates: readonly string[];
    readonly reason?: string;
    readonly signalMs?: number;
    readonly stunServers: readonly string[];
    readonly timestamp: string;
}

export interface BrowserTransportLinkInfo {
    readonly candidateType?: BrowserIceCandidateType;
    readonly diagnostics?: BrowserWebRtcDiagnostics;
    readonly fallbackReason?: string;
    readonly mode: BrowserTransportMode;
    readonly rttMs?: number;
}

export interface RtcDataChannelLike {
    binaryType: string;
    readonly bufferedAmount: number;
    bufferedAmountLowThreshold: number;
    readonly label: string;
    readonly readyState: string;
    close(): void;
    send(data: ArrayBufferView | ArrayBuffer): void;
    addEventListener(type: "open", listener: () => void): void;
    addEventListener(type: "close", listener: () => void): void;
    addEventListener(type: "error", listener: (event: unknown) => void): void;
    addEventListener(type: "bufferedamountlow", listener: () => void): void;
    addEventListener(
        type: "message",
        listener: (event: { data: unknown }) => void,
    ): void;
    removeEventListener(type: "open", listener: () => void): void;
    removeEventListener(type: "close", listener: () => void): void;
    removeEventListener(type: "error", listener: (event: unknown) => void): void;
    removeEventListener(type: "bufferedamountlow", listener: () => void): void;
    removeEventListener(
        type: "message",
        listener: (event: { data: unknown }) => void,
    ): void;
}

export interface RtcSessionDescriptionLike {
    readonly sdp?: string;
    readonly type: string;
}

export interface RtcPeerConnectionLike {
    readonly iceConnectionState: string;
    readonly iceGatheringState: string;
    readonly localDescription: RtcSessionDescriptionLike | null;
    close(): void;
    createDataChannel(
        label: string,
        options?: { ordered?: boolean },
    ): RtcDataChannelLike;
    createOffer(): Promise<RtcSessionDescriptionLike>;
    getStats?(): Promise<
        | { forEach(callback: (value: Record<string, unknown>) => void): void }
        | Iterable<Record<string, unknown>>
    >;
    setLocalDescription(description: RtcSessionDescriptionLike): Promise<void>;
    setRemoteDescription(description: RtcSessionDescriptionLike): Promise<void>;
    addEventListener(
        type: "icecandidate",
        listener: (event: { candidate?: { candidate?: string } | null }) => void,
    ): void;
    addEventListener(
        type: "iceconnectionstatechange",
        listener: () => void,
    ): void;
    addEventListener(
        type: "icegatheringstatechange",
        listener: () => void,
    ): void;
    removeEventListener(
        type: "icecandidate",
        listener: (event: { candidate?: { candidate?: string } | null }) => void,
    ): void;
    removeEventListener(
        type: "iceconnectionstatechange",
        listener: () => void,
    ): void;
    removeEventListener(
        type: "icegatheringstatechange",
        listener: () => void,
    ): void;
}

export type RtcPeerConnectionFactory = (config: {
    iceServers: Array<{ urls: string }>;
}) => RtcPeerConnectionLike;

export type WebRtcFetchLike = (
    input: string,
    init?: {
        body?: string;
        credentials?: "include" | "omit" | "same-origin";
        headers?: Record<string, string>;
        method?: string;
        signal?: AbortSignal;
    },
) => Promise<{
    readonly ok: boolean;
    readonly status: number;
    json(): Promise<unknown>;
}>;

export interface WebRtcConnectOptions {
    readonly configUrl: string;
    readonly connectTimeoutMs?: number;
    readonly fetch?: WebRtcFetchLike;
    readonly gatherTimeoutMs?: number;
    readonly offerUrl: string;
    readonly onLinkRefine?: (link: BrowserTransportLinkInfo) => void;
    readonly peerConnectionFactory?: RtcPeerConnectionFactory;
}

export interface BrowserControlChannelOptions extends WebChannelConnectOptions {
    readonly configUrl?: string;
    readonly fetch?: WebRtcFetchLike;
    readonly offerUrl?: string;
    readonly onLinkChange?: (link: BrowserTransportLinkInfo) => void;
    readonly peerConnectionFactory?: RtcPeerConnectionFactory;
    readonly webrtc?: boolean;
    readonly webrtcConnectTimeoutMs?: number;
    readonly webrtcGatherTimeoutMs?: number;
}

export class WebRtcDataChannel extends ChannelBase {
    readonly #dc: RtcDataChannelLike;
    readonly #pc: RtcPeerConnectionLike;
    readonly #pendingIncoming: Uint8Array[] = [];
    #disconnectGraceTimer?: ReturnType<typeof setTimeout>;
    #messageTail: Promise<void> = Promise.resolve();
    #sendTail: Promise<void> = Promise.resolve();
    #subscribed = false;

    constructor(pc: RtcPeerConnectionLike, dc: RtcDataChannelLike) {
        super();
        this.#pc = pc;
        this.#dc = dc;
        dc.binaryType = "arraybuffer";
        try {
            dc.bufferedAmountLowThreshold = SCTP_LOW_WATER_BYTES;
        } catch {
            // Some browser/mock implementations may not support setting this threshold.
        }
        dc.addEventListener("message", this.#onMessage);
        dc.addEventListener("error", this.#onError);
        dc.addEventListener("close", this.#onClose);
        pc.addEventListener(
            "iceconnectionstatechange",
            this.#onIceConnectionStateChange,
        );
    }

    override onData(listener: (data: Uint8Array) => void): () => void {
        const off = super.onData(listener);
        this.#subscribed = true;
        if (this.#pendingIncoming.length > 0) {
            queueMicrotask(() => {
                while (!this.closed && this.#pendingIncoming.length > 0) {
                    const next = this.#pendingIncoming.shift()!;
                    this.emitData(next);
                }
            });
        }
        return off;
    }

    async write(data: Uint8Array): Promise<void> {
        if (this.closed) throw this.closeError("WebRTC channel is closed.");
        const copy = Uint8Array.from(data);
        const operation = this.#sendTail.then(async () => {
            if (this.closed || this.#dc.readyState !== "open") {
                throw this.closeError("WebRTC channel is closed.");
            }
            for (
                let offset = 0;
                offset < copy.byteLength;
                offset += MAX_SCTP_CHUNK_BYTES
            ) {
                if (this.closed || this.#dc.readyState !== "open") {
                    throw this.closeError("WebRTC channel is closed.");
                }
                if (this.#dc.bufferedAmount > SCTP_HIGH_WATER_BYTES) {
                    await this.#waitForBufferDrain();
                    if (this.closed || this.#dc.readyState !== "open") {
                        throw this.closeError("WebRTC channel is closed.");
                    }
                }
                const end = Math.min(
                    offset + MAX_SCTP_CHUNK_BYTES,
                    copy.byteLength,
                );
                const chunk = copy.subarray(offset, end);
                this.#dc.send(chunk);
            }
        });
        this.#sendTail = operation.catch(() => undefined);
        try {
            await operation;
        } catch (error) {
            const normalized = asChannelError(error);
            this.close(normalized);
            throw normalized;
        }
    }

    close(error?: Error): void {
        if (this.closed) return;
        this.#cleanup();
        this.finish(error);
    }

    #waitForBufferDrain(): Promise<void> {
        return new Promise<void>((resolve) => {
            if (this.closed || this.#dc.bufferedAmount <= SCTP_LOW_WATER_BYTES) {
                resolve();
                return;
            }
            let settled = false;
            const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                this.#dc.removeEventListener("bufferedamountlow", done);
                this.#dc.removeEventListener("close", done);
                resolve();
            };
            const timer = setTimeout(done, 100);
            this.#dc.addEventListener("bufferedamountlow", done);
            this.#dc.addEventListener("close", done);
        });
    }

    readonly #onMessage = (event: { data: unknown }): void => {
        this.#messageTail = this.#messageTail
            .then(async () => {
                const bytes = await toBytes(event.data);
                if (this.closed) return;
                if (!this.#subscribed) {
                    if (this.#pendingIncoming.length >= 256) {
                        this.close(
                            new Error("WebRTC pending receive queue overflow."),
                        );
                        return;
                    }
                    this.#pendingIncoming.push(bytes);
                    return;
                }
                this.emitData(bytes);
            })
            .catch((error: unknown) => this.close(asChannelError(error)));
    };

    readonly #onError = (): void => {
        this.close(new Error("WebRTC DataChannel failed."));
    };

    readonly #onClose = (): void => {
        this.close();
    };

    readonly #onIceConnectionStateChange = (): void => {
        if (this.closed) return;
        const state = this.#pc.iceConnectionState;
        if (state === "failed" || state === "closed") {
            this.close(new Error(`WebRTC ICE connection ${state}.`));
        } else if (state === "disconnected") {
            if (this.#disconnectGraceTimer === undefined) {
                this.#disconnectGraceTimer = setTimeout(() => {
                    this.#disconnectGraceTimer = undefined;
                    if (
                        !this.closed &&
                        (this.#pc.iceConnectionState === "disconnected" ||
                            this.#pc.iceConnectionState === "failed" ||
                            this.#pc.iceConnectionState === "closed")
                    ) {
                        this.close(
                            new Error("WebRTC ICE connection disconnected."),
                        );
                    }
                }, ICE_DISCONNECT_GRACE_MS);
            }
        } else if (state === "connected" || state === "completed") {
            if (this.#disconnectGraceTimer !== undefined) {
                clearTimeout(this.#disconnectGraceTimer);
                this.#disconnectGraceTimer = undefined;
            }
        }
    };

    #cleanup(): void {
        if (this.#disconnectGraceTimer !== undefined) {
            clearTimeout(this.#disconnectGraceTimer);
            this.#disconnectGraceTimer = undefined;
        }
        this.#dc.removeEventListener("message", this.#onMessage);
        this.#dc.removeEventListener("error", this.#onError);
        this.#dc.removeEventListener("close", this.#onClose);
        this.#pc.removeEventListener(
            "iceconnectionstatechange",
            this.#onIceConnectionStateChange,
        );
        try {
            this.#dc.close();
        } catch {
            // Best-effort teardown.
        }
        try {
            this.#pc.close();
        } catch {
            // Best-effort teardown.
        }
    }
}

export async function connectWebRtcChannel(
    options: WebRtcConnectOptions,
    signal?: AbortSignal,
): Promise<{
    readonly channel: WebRtcDataChannel;
    readonly link: BrowserTransportLinkInfo;
}> {
    if (isAborted(signal)) throw Errors.abort(signal, "WebRTC connection was aborted.");
    const createPeer =
        options.peerConnectionFactory ?? defaultPeerConnectionFactory();
    const fetchFn = options.fetch ?? defaultFetch();
    if (createPeer === undefined || fetchFn === undefined) {
        throw new Error("WebRTC is unavailable in this runtime.");
    }

    const configResponse = await fetchWithTimeout(
        fetchFn,
        options.configUrl,
        { credentials: "same-origin", method: "GET" },
        CONFIG_TIMEOUT_MS,
        signal,
    );
    if (!configResponse.ok) {
        throw new Error(
            `WebRTC config endpoint returned HTTP ${configResponse.status}.`,
        );
    }
    const configPayload = (await configResponse.json()) as {
        enabled?: unknown;
        stunServers?: unknown;
    };
    if (configPayload?.enabled !== true) {
        throw new Error("WebRTC transport is disabled on Control.");
    }
    const stunServers =
        Array.isArray(configPayload.stunServers) &&
        configPayload.stunServers.length > 0
            ? configPayload.stunServers.filter(
                  (entry): entry is string =>
                      typeof entry === "string" && entry.trim().length > 0,
              )
            : [...DEFAULT_STUN_SERVERS];

    if (isAborted(signal)) throw Errors.abort(signal, "WebRTC connection was aborted.");

    const pc = createPeer({
        iceServers: stunServers.map((urls) => ({ urls })),
    });
    const dc = pc.createDataChannel(WEBRTC_DATA_CHANNEL_LABEL, {
        ordered: true,
    });
    dc.binaryType = "arraybuffer";

    const connectTimeoutMs =
        options.connectTimeoutMs ?? WEBRTC_CONNECT_TIMEOUT_MS;
    const gatherTimeoutMs = options.gatherTimeoutMs ?? ICE_GATHER_TIMEOUT_MS;

    let offerCandidates: string[] = [];
    let answerCandidates: string[] = [];
    let gatherMs: number | undefined;
    let signalMs: number | undefined;
    let iceMs: number | undefined;

    const buildDiagnostics = (reason?: string): BrowserWebRtcDiagnostics => ({
        answerCandidates,
        ...(gatherMs === undefined ? {} : { gatherMs }),
        iceConnectionState: pc.iceConnectionState,
        ...(iceMs === undefined ? {} : { iceMs }),
        offerCandidates,
        ...(reason === undefined ? {} : { reason }),
        ...(signalMs === undefined ? {} : { signalMs }),
        stunServers,
        timestamp: new Date().toISOString(),
    });

    const cleanupOnFailure = () => {
        try {
            dc.close();
        } catch {
            // Best-effort cleanup.
        }
        try {
            pc.close();
        } catch {
            // Best-effort cleanup.
        }
    };

    const openTracker = createDataChannelOpenTracker(pc, dc);

    try {
        const gatherStart = Date.now();
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await waitForIceGathering(pc, gatherTimeoutMs, signal);
        gatherMs = Date.now() - gatherStart;
        if (isAborted(signal)) throw Errors.abort(signal, "WebRTC connection was aborted.");
        const localSdp = pc.localDescription?.sdp;
        if (typeof localSdp !== "string" || localSdp.length === 0) {
            throw new Error("Local WebRTC SDP offer is empty.");
        }
        offerCandidates = summarizeSdpCandidates(localSdp);

        const signalStart = Date.now();
        const offerResponse = await fetchWithTimeout(
            fetchFn,
            options.offerUrl,
            {
                body: JSON.stringify({ sdp: localSdp }),
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                method: "POST",
            },
            Math.max(SIGNAL_TIMEOUT_MS, connectTimeoutMs),
            signal,
        );
        signalMs = Date.now() - signalStart;
        if (!offerResponse.ok) {
            throw new Error(
                `WebRTC offer endpoint returned HTTP ${offerResponse.status}.`,
            );
        }
        const answerPayload = (await offerResponse.json()) as {
            sdp?: unknown;
        };
        if (
            typeof answerPayload?.sdp !== "string" ||
            answerPayload.sdp.length === 0
        ) {
            throw new Error("Invalid WebRTC SDP answer from Control.");
        }
        answerCandidates = summarizeSdpCandidates(answerPayload.sdp);
        await pc.setRemoteDescription({
            sdp: answerPayload.sdp,
            type: "answer",
        });

        // Start the ICE/DTLS/SCTP connect timeout ONLY after remote SDP is applied
        // so slow tunnel signaling or ICE gathering cannot starve ICE negotiation.
        const iceStart = Date.now();
        await openTracker.wait(connectTimeoutMs, signal);
        iceMs = Date.now() - iceStart;

        const diagnostics = buildDiagnostics();
        const initialLink = await inspectWebRtcLink(pc, diagnostics);
        const channel = new WebRtcDataChannel(pc, dc);
        publishBrowserDiagnostics("connected", initialLink);

        // Chromium sometimes populates selected candidate-pair / RTT stats
        // shortly after dc.onopen; perform one non-blocking refinement pass.
        if (
            options.onLinkRefine !== undefined &&
            (initialLink.candidateType === "unknown" ||
                initialLink.rttMs === undefined)
        ) {
            const refineTimer = setTimeout(() => {
                if (channel.closed) return;
                void inspectWebRtcLink(pc, diagnostics).then((refined) => {
                    if (channel.closed) return;
                    if (
                        refined.candidateType !== initialLink.candidateType ||
                        refined.rttMs !== initialLink.rttMs
                    ) {
                        publishBrowserDiagnostics("connected", refined);
                        options.onLinkRefine?.(refined);
                    }
                });
            }, 250);
            channel.onClose(() => clearTimeout(refineTimer));
        }

        return {
            channel,
            link: initialLink,
        };
    } catch (error) {
        openTracker.dispose();
        const normalized = asChannelError(error);
        const diag = buildDiagnostics(normalized.message);
        cleanupOnFailure();
        throw Object.assign(normalized, { webrtcDiagnostics: diag });
    }
}

export async function connectBrowserControlChannel(
    options: BrowserControlChannelOptions,
    signal?: AbortSignal,
): Promise<Channel> {
    if (isAborted(signal)) throw Errors.abort(signal, "WebRTC connection was aborted.");
    const shouldTryWebRtc =
        options.webrtc !== false &&
        (options.peerConnectionFactory !== undefined ||
            defaultPeerConnectionFactory() !== undefined) &&
        (options.fetch !== undefined || defaultFetch() !== undefined);

    let fallbackReason: string | undefined;
    let diagnostics: BrowserWebRtcDiagnostics | undefined;

    if (shouldTryWebRtc) {
        const endpoints = deriveWebRtcEndpoints(options.url, {
            configUrl: options.configUrl,
            offerUrl: options.offerUrl,
        });
        if (endpoints !== undefined) {
            try {
                const { channel, link } = await connectWebRtcChannel(
                    {
                        configUrl: endpoints.configUrl,
                        connectTimeoutMs: options.webrtcConnectTimeoutMs,
                        fetch: options.fetch,
                        gatherTimeoutMs: options.webrtcGatherTimeoutMs,
                        offerUrl: endpoints.offerUrl,
                        onLinkRefine: options.onLinkChange,
                        peerConnectionFactory: options.peerConnectionFactory,
                    },
                    signal,
                );
                options.onLinkChange?.(link);
                return channel;
            } catch (error) {
                if (isAborted(signal)) throw error;
                fallbackReason = asChannelError(error).message;
                const maybeDiag = (
                    error as { webrtcDiagnostics?: BrowserWebRtcDiagnostics }
                )?.webrtcDiagnostics;
                diagnostics = maybeDiag;
                // Best-effort WebRTC upgrade failed or blocked by network/NAT;
                // transparently fall back to WSS relay.
            }
        }
    }

    const channel = await WebChannel.connect(options, signal);
    const relayLink: BrowserTransportLinkInfo = {
        mode: "relay",
        ...(fallbackReason === undefined ? {} : { fallbackReason }),
        ...(diagnostics === undefined ? {} : { diagnostics }),
    };
    if (fallbackReason !== undefined) {
        publishBrowserDiagnostics("fallback", relayLink);
    }
    options.onLinkChange?.(relayLink);
    return channel;
}

export function deriveWebRtcEndpoints(
    wsUrl: string,
    overrides: { configUrl?: string; offerUrl?: string } = {},
): { configUrl: string; offerUrl: string } | undefined {
    if (
        overrides.configUrl !== undefined &&
        overrides.offerUrl !== undefined
    ) {
        return {
            configUrl: overrides.configUrl,
            offerUrl: overrides.offerUrl,
        };
    }
    try {
        const parsed = new URL(wsUrl);
        const protocol = parsed.protocol === "wss:" ? "https:" : "http:";
        const basePath = parsed.pathname.endsWith("/rpc")
            ? parsed.pathname.slice(0, -"/rpc".length)
            : parsed.pathname.replace(/\/+$/u, "");
        return {
            configUrl:
                overrides.configUrl ??
                `${protocol}//${parsed.host}${basePath}/webrtc/config`,
            offerUrl:
                overrides.offerUrl ??
                `${protocol}//${parsed.host}${basePath}/webrtc/offer`,
        };
    } catch {
        return undefined;
    }
}

function defaultPeerConnectionFactory(): RtcPeerConnectionFactory | undefined {
    const Ctor = (
        globalThis as unknown as {
            RTCPeerConnection?: new (config: {
                iceServers: Array<{ urls: string }>;
            }) => RtcPeerConnectionLike;
        }
    ).RTCPeerConnection;
    if (typeof Ctor !== "function") return undefined;
    return (config) => new Ctor(config);
}

function defaultFetch(): WebRtcFetchLike | undefined {
    const fn = (globalThis as unknown as { fetch?: WebRtcFetchLike }).fetch;
    if (typeof fn !== "function") return undefined;
    return (input, init) => fn(input, init);
}

async function fetchWithTimeout(
    fetchFn: WebRtcFetchLike,
    url: string,
    init: {
        body?: string;
        credentials?: "include" | "omit" | "same-origin";
        headers?: Record<string, string>;
        method?: string;
    },
    timeoutMs: number,
    signal?: AbortSignal,
) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        controller.abort(new Error("WebRTC signaling request timed out."));
    }, timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted === true) onAbort();
    try {
        return await fetchFn(url, { ...init, signal: controller.signal });
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
    }
}

function waitForIceGathering(
    pc: RtcPeerConnectionLike,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<void> {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
        let settled = false;
        let settleTimer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
            clearTimeout(timer);
            if (settleTimer !== undefined) clearTimeout(settleTimer);
            pc.removeEventListener("icegatheringstatechange", onState);
            pc.removeEventListener("icecandidate", onCandidate);
            signal?.removeEventListener("abort", onAbort);
        };
        const done = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
        };
        const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(Errors.abort(signal!, "WebRTC connection was aborted."));
        };
        const onState = () => {
            if (pc.iceGatheringState === "complete") done();
        };
        const onCandidate = (event: {
            candidate?: { candidate?: string } | null;
        }) => {
            const line = event.candidate?.candidate;
            if (line === undefined || line === "") {
                done();
                return;
            }
            // Once STUN returns a server-reflexive candidate, wait briefly for
            // any additional candidates instead of stalling for dead NICs.
            if (line.includes(" typ srflx ") && settleTimer === undefined) {
                settleTimer = setTimeout(done, ICE_SRFLX_SETTLE_MS);
            }
        };
        const timer = setTimeout(done, timeoutMs);
        pc.addEventListener("icegatheringstatechange", onState);
        pc.addEventListener("icecandidate", onCandidate);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted === true) onAbort();
    });
}

function createDataChannelOpenTracker(
    pc: RtcPeerConnectionLike,
    dc: RtcDataChannelLike,
): {
    dispose(): void;
    wait(timeoutMs: number, signal?: AbortSignal): Promise<void>;
} {
    let opened = dc.readyState === "open";
    let failure: Error | undefined;
    let waiter:
        | { reject(error: Error): void; resolve(): void }
        | undefined;

    const cleanup = () => {
        dc.removeEventListener("open", onOpen);
        dc.removeEventListener("close", onClose);
        dc.removeEventListener("error", onError);
        pc.removeEventListener("iceconnectionstatechange", onIceState);
    };
    const settleOk = () => {
        if (opened || failure !== undefined) return;
        opened = true;
        cleanup();
        waiter?.resolve();
        waiter = undefined;
    };
    const settleFail = (error: Error) => {
        if (opened || failure !== undefined) return;
        failure = error;
        cleanup();
        waiter?.reject(error);
        waiter = undefined;
    };
    const onOpen = () => settleOk();
    const onClose = () =>
        settleFail(new Error("WebRTC DataChannel closed during connect."));
    const onError = () =>
        settleFail(new Error("WebRTC DataChannel failed during connect."));
    const onIceState = () => {
        if (
            pc.iceConnectionState === "failed" ||
            pc.iceConnectionState === "closed"
        ) {
            settleFail(
                new Error(
                    `WebRTC ICE connection ${pc.iceConnectionState} during connect.`,
                ),
            );
        }
    };

    if (!opened) {
        dc.addEventListener("open", onOpen);
        dc.addEventListener("close", onClose);
        dc.addEventListener("error", onError);
        pc.addEventListener("iceconnectionstatechange", onIceState);
    }

    return {
        dispose() {
            cleanup();
            waiter = undefined;
        },
        wait(timeoutMs: number, signal?: AbortSignal): Promise<void> {
            if (isAborted(signal)) return Promise.reject(Errors.abort(signal, "WebRTC connection was aborted."));
            if (opened) return Promise.resolve();
            if (failure !== undefined) return Promise.reject(failure);
            return new Promise<void>((resolve, reject) => {
                let done = false;
                const finish = (error?: Error) => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    signal?.removeEventListener("abort", onAbort);
                    waiter = undefined;
                    if (error !== undefined) reject(error);
                    else resolve();
                };
                const onAbort = () => finish(Errors.abort(signal!, "WebRTC connection was aborted."));
                const timer = setTimeout(
                    () =>
                        finish(
                            new Error(
                                `WebRTC ICE/DataChannel connect timed out (ice=${pc.iceConnectionState}, dc=${dc.readyState}).`,
                            ),
                        ),
                    timeoutMs,
                );
                waiter = {
                    reject: (err) => finish(err),
                    resolve: () => finish(),
                };
                signal?.addEventListener("abort", onAbort, { once: true });
                if (isAborted(signal)) onAbort();
            });
        },
    };
}

function summarizeSdpCandidates(sdp: string): string[] {
    const out: string[] = [];
    for (const rawLine of sdp.split(/\r?\n/u)) {
        if (!rawLine.startsWith("a=candidate:")) continue;
        const parts = rawLine.slice("a=candidate:".length).trim().split(/\s+/u);
        // RFC 5245: foundation component protocol priority address port "typ" type ...
        const proto = parts[2] ?? "?";
        const addr = parts[4] ?? "?";
        const port = parts[5] ?? "?";
        const typIdx = parts.indexOf("typ");
        const candType = typIdx >= 0 ? (parts[typIdx + 1] ?? "?") : "?";
        out.push(`${candType} ${proto} ${addr}:${port}`);
    }
    return out;
}

function publishBrowserDiagnostics(
    status: "connected" | "fallback",
    link: BrowserTransportLinkInfo,
): void {
    const host = globalThis as Record<string, unknown>;
    if (typeof host.window === "undefined") return;
    host.__DEVSHELL_WEBRTC_DIAG__ = {
        ...link,
        status,
    };
    if (status === "connected") {
        console.info("[devshell-webrtc] connected", link);
    } else {
        console.warn("[devshell-webrtc] fallback to relay", link);
    }
}

async function inspectWebRtcLink(
    pc: RtcPeerConnectionLike,
    diagnostics?: BrowserWebRtcDiagnostics,
): Promise<BrowserTransportLinkInfo> {
    if (typeof pc.getStats !== "function") {
        return {
            candidateType: "unknown",
            ...(diagnostics === undefined ? {} : { diagnostics }),
            mode: "webrtc",
        };
    }
    try {
        const stats = await pc.getStats();
        const entries: Array<Record<string, unknown>> = [];
        if (
            typeof (stats as { forEach?: unknown }).forEach === "function"
        ) {
            (
                stats as {
                    forEach(
                        callback: (value: Record<string, unknown>) => void,
                    ): void;
                }
            ).forEach((value) => {
                if (typeof value === "object" && value !== null) {
                    entries.push(value);
                }
            });
        } else {
            for (const value of stats as Iterable<unknown>) {
                const entry = Array.isArray(value) ? value[1] : value;
                if (typeof entry === "object" && entry !== null) {
                    entries.push(entry as Record<string, unknown>);
                }
            }
        }
        const byId = new Map<string, Record<string, unknown>>();
        for (const entry of entries) {
            if (typeof entry.id === "string") byId.set(entry.id, entry);
        }
        const transport = entries.find(
            (entry) =>
                entry.type === "transport" &&
                typeof entry.selectedCandidatePairId === "string",
        );
        const selectedPair =
            (typeof transport?.selectedCandidatePairId === "string"
                ? byId.get(transport.selectedCandidatePairId)
                : undefined) ??
            entries.find(
                (entry) =>
                    entry.type === "candidate-pair" &&
                    (entry.selected === true ||
                        (entry.nominated === true &&
                            entry.state === "succeeded")),
            ) ??
            entries.find(
                (entry) =>
                    entry.type === "candidate-pair" &&
                    entry.state === "succeeded",
            );
        if (selectedPair === undefined) {
            return {
                candidateType: "unknown",
                ...(diagnostics === undefined ? {} : { diagnostics }),
                mode: "webrtc",
            };
        }
        const remote =
            typeof selectedPair.remoteCandidateId === "string"
                ? byId.get(selectedPair.remoteCandidateId)
                : undefined;
        const local =
            typeof selectedPair.localCandidateId === "string"
                ? byId.get(selectedPair.localCandidateId)
                : undefined;
        const remoteType = normalizeCandidateType(remote?.candidateType);
        const localType = normalizeCandidateType(local?.candidateType);
        const candidateType =
            remoteType === "relay" || localType === "relay"
                ? "relay"
                : remoteType === "srflx" ||
                    remoteType === "prflx" ||
                    localType === "srflx" ||
                    localType === "prflx"
                  ? remoteType === "srflx" || localType === "srflx"
                      ? "srflx"
                      : "prflx"
                  : remoteType === "host" || localType === "host"
                    ? "host"
                    : "unknown";
        const rttSec =
            typeof selectedPair.currentRoundTripTime === "number" &&
            Number.isFinite(selectedPair.currentRoundTripTime)
                ? selectedPair.currentRoundTripTime
                : undefined;
        return {
            candidateType,
            ...(diagnostics === undefined ? {} : { diagnostics }),
            mode: "webrtc",
            ...(rttSec === undefined
                ? {}
                : { rttMs: Math.round(rttSec * 1000) }),
        };
    } catch {
        return {
            candidateType: "unknown",
            ...(diagnostics === undefined ? {} : { diagnostics }),
            mode: "webrtc",
        };
    }
}

function normalizeCandidateType(value: unknown): BrowserIceCandidateType {
    if (
        value === "host" ||
        value === "srflx" ||
        value === "prflx" ||
        value === "relay"
    ) {
        return value;
    }
    return "unknown";
}

async function toBytes(value: unknown): Promise<Uint8Array> {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (
        typeof value === "object" &&
        value !== null &&
        "arrayBuffer" in value &&
        typeof (value as { arrayBuffer?: unknown }).arrayBuffer === "function"
    ) {
        return new Uint8Array(
            await (value as { arrayBuffer(): Promise<ArrayBuffer> }).arrayBuffer(),
        );
    }
    throw new Error("WebRTC DataChannel requires binary frames.");
}

function isAborted(signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true;
}

