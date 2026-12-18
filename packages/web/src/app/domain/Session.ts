import {
    ObjectSession,
    ServerSession,
    type BrowserTransportLinkInfo,
    type Channel,
} from "@portable-devshell/shared";

export type WebChannelConnector = (
    signal?: AbortSignal,
    options?: {
        readonly onLinkChange?: (link: BrowserTransportLinkInfo) => void;
        readonly webrtc?: boolean;
    },
) => Promise<Channel>;

export interface WebDomainSessionOptions {
    connectChannel: WebChannelConnector;
    mcpPollIntervalMs?: number;
    overviewRefreshIntervalMs?: number;
}

const WEBRTC_FAILURE_COOLDOWN_MS = 60_000;

export class WebDomainSession extends ObjectSession {
    readonly #transportLinkListeners = new Set<() => void>();
    readonly #unsubscribeTransportClose: () => void;
    #autoFailoverInProgress = false;
    #webrtcCooldownUntilMs = 0;
    #transportLink?: BrowserTransportLinkInfo;

    constructor(options: WebDomainSessionOptions) {
        super(new ServerSession({
            clientKind: "web",
            connectChannel: (signal) => {
                const inCooldown = Date.now() < this.#webrtcCooldownUntilMs;
                return options.connectChannel(signal, {
                    onLinkChange: (link) => {
                        if (
                            link.mode === "relay" &&
                            link.fallbackReason !== undefined
                        ) {
                            this.#webrtcCooldownUntilMs =
                                Date.now() + WEBRTC_FAILURE_COOLDOWN_MS;
                        } else if (link.mode === "webrtc") {
                            this.#webrtcCooldownUntilMs = 0;
                        }
                        this.#setTransportLink(link);
                    },
                    ...(inCooldown ? { webrtc: false } : {}),
                });
            },
        }), options);
        this.#unsubscribeTransportClose = this.endpoint.onTransportClose(
            () => {
                if (
                    this.closed ||
                    this.#autoFailoverInProgress ||
                    this.#transportLink?.mode !== "webrtc"
                ) {
                    return;
                }
                // Automatic mid-session WebRTC-to-WSS failover when UDP path breaks,
                // with a cooldown so subsequent retries don't stall on WebRTC timeouts.
                this.#autoFailoverInProgress = true;
                this.#webrtcCooldownUntilMs =
                    Date.now() + WEBRTC_FAILURE_COOLDOWN_MS;
                void super.reconnect()
                    .catch(() => undefined)
                    .finally(() => {
                        this.#autoFailoverInProgress = false;
                    });
            },
        );
    }

    override reconnect(): Promise<void> {
        this.#webrtcCooldownUntilMs = 0;
        return super.reconnect();
    }

    get transportLink(): BrowserTransportLinkInfo | undefined {
        return this.#transportLink;
    }

    subscribeTransportLink(listener: () => void): () => void {
        this.#transportLinkListeners.add(listener);
        return () => this.#transportLinkListeners.delete(listener);
    }

    #setTransportLink(link: BrowserTransportLinkInfo): void {
        if (this.closed) return;
        this.#transportLink = link;
        for (const listener of [...this.#transportLinkListeners]) listener();
    }

    override close(): void {
        if (this.closed) return;
        this.#unsubscribeTransportClose();
        this.#transportLinkListeners.clear();
        super.close();
    }
}
