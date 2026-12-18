import {
    ObjectSession,
    PeerLinkManager,
    ServerSession,
    connectControlChannel,
    createPeerTransport,
    type ControlChannelOptions,
    type PeerTransport,
    type SignedPeerCredential,
} from "@portable-devshell/shared";
import {
    createWorkerBridgePeerDialer,
    type PeerRoutedTerminalScope,
} from "../../terminal/control/WebRtcDialer.js";

export interface TuiClientOptions extends ControlChannelOptions {}

export class TuiDomainSession extends ObjectSession {
    readonly peerManager: PeerLinkManager;
    readonly #peers: PeerTransport;
    #trustedConnection?: object;

    constructor(options: TuiClientOptions = {}) {
        super(
            new ServerSession({
                clientKind: "tui",
                connectChannel: (signal) => connectControlChannel(options, signal),
            }),
        );
        const { endpoint } = this;
        const peers = (this.#peers = createPeerTransport(endpoint));
        this.peerManager = new PeerLinkManager({
            endpoint,
            dialer: createWorkerBridgePeerDialer(),
            signaler: {
                exchangeOffer: ({ targetHost, offerSdp }, signal) =>
                    peers.offer({ targetHost, offerSdp }, signal),
            },
        });
    }

    async resolveTerminalPeerScope(
        input: {
            readonly targetHost: string;
            readonly terminalId: string;
            readonly generation: number;
            readonly takeover?: boolean;
        },
        signal?: AbortSignal,
    ): Promise<PeerRoutedTerminalScope> {
        // Capture the actual authenticated management connection. A new
        // Control process is a new trust epoch; a routed packet cannot change it.
        await this.endpoint.connect("@control", "object", signal);
        const connection = this.endpoint.connectionIdentity;
        const checkConnection = () => {
            if (!connection || connection !== this.endpoint.connectionIdentity)
                throw new Error("Control connection changed during peer authorization.");
        };
        const issued = await this.#peers.authorize<
            SignedPeerCredential & {
                grantId: string;
                expiresAt: number;
                terminalScope: PeerRoutedTerminalScope;
            }
        >(
            {
                targetHost: input.targetHost,
                allowedPorts: ["terminal"],
                publicKey: await this.endpoint.securePublicKey(),
                metadata: {
                    terminalId: input.terminalId,
                    generation: input.generation,
                    ...(input.takeover === undefined ? {} : { takeover: input.takeover }),
                },
            },
            signal,
        );
        checkConnection();
        if (!issued.terminalScope || !issued.grantId || !Number.isSafeInteger(issued.expiresAt))
            throw new Error("Terminal credential is missing its scope or lease.");
        await this.endpoint.installPeerCredential(
            issued,
            this.#trustedConnection !== undefined && this.#trustedConnection !== connection,
        );
        checkConnection();
        this.#trustedConnection = connection;
        let released = false;
        return {
            ...issued.terminalScope,
            lease: {
                expiresAt: issued.expiresAt,
                refresh: async (signal) => {
                    checkConnection();
                    const renewed = await this.#peers.renew(issued.grantId, signal);
                    checkConnection();
                    if (
                        released ||
                        renewed.grantId !== issued.grantId ||
                        !Number.isSafeInteger(renewed.expiresAt) ||
                        renewed.expiresAt <= Date.now()
                    )
                        throw new Error("Invalid terminal credential renewal.");
                    await this.endpoint.installPeerCredential(renewed);
                    return renewed.expiresAt;
                },
                release: () => {
                    if (released) return;
                    released = true;
                    this.endpoint.revokePeerCredential(issued.grantId, issued.expiresAt);
                    if (connection === this.endpoint.connectionIdentity)
                        void this.#peers
                            .revoke({ grantId: issued.grantId }, AbortSignal.timeout(5000))
                            .catch(() => undefined);
                },
            },
        };
    }

    override releaseInstance(instance: string): void {
        const workerHost = `${instance}-worker`;
        const linkStatus = this.peerManager.status(workerHost);
        const linkGrantId = linkStatus.state !== "revoked" ? linkStatus.grantId : undefined;
        this.peerManager.revokePeer(workerHost, undefined, "Instance released.");
        this.peerManager.resetCooldown(workerHost);
        if (linkGrantId !== undefined && this.endpoint.connected) {
            void this.#peers
                .revoke(
                    { grantId: linkGrantId, reason: "Instance released." },
                    AbortSignal.timeout(5000),
                )
                .catch(() => undefined);
        }
        super.releaseInstance(instance);
    }

    protected override onReconnect(): void {
        this.peerManager.reset("Control session reconnected.");
    }

    override close(): void {
        if (this.closed) return;
        this.peerManager.close();
        super.close();
    }
}

export function createTuiDomainSession(options: TuiClientOptions = {}): TuiDomainSession {
    return new TuiDomainSession(options);
}
