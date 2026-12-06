import { type SignedPeerCredential,
    ApprovalViewModel,
    ArtifactViewModel,
    ConfigViewModel,
    MessagePreferenceViewModel,
    ContextViewModel,
    MessageHistoryViewModel,
    Endpoint,
    ExtensionViewModel,
    GoalViewModel,
    InstanceConfigViewModel,
    AuthViewModel,
    MessageViewModel,
    OverviewViewModel,
    PEER_CONTROL_PORT,
    PeerLinkManager,
    ProcessViewModel,
    ServerSession,
    ToolCallViewModel,
    connectControlChannel,
    createPortClient,
    createApprovalTransport,
    createArtifactTransport,
    createConfigTransport,
    createMessagePreferenceTransport,
    createInstanceTransport,
    createContextTransport,
    createExtensionRuntimeTransport,
    createTaskTransport,
    createAuthTransport,
    createMessageTransport,
    createOverviewTransport,
    createConnectionTransport,
    createProcessTransport,
    createServerTransport,
    createSecretTransport,
    createTerminalTransport,
    createToolTransport,
    createTuiPageTransport,
    createWebPageTransport,
    type ArtifactTransport,
    type ConfigTransport,
    type InstanceTransport,
    type ControlChannelOptions,
    type MessageTransport,
    type ConnectionTransport,
    type PeerOfferExchangeResult,
    type ServerTransport,
    type SecretTransport,
    type TerminalTransport,
    type TaskTransport,
    type ToolTransport,
} from "@portable-devshell/shared";
import {
    createWorkerBridgePeerDialer,
    type PeerRoutedTerminalScope,
} from "../../terminal/control/WebRtcDialer.js";

export interface TuiClientOptions extends ControlChannelOptions {}

/**
 * TUI-local domain container. It composes the explicit domain view models and
 * the domain transports they were built over on exactly one physical Endpoint.
 * It owns references and lifecycle only: it holds no aggregate snapshot and no
 * combined subscription surface.
 */
export class TuiDomainSession {
    readonly server: ServerSession;
    readonly config: ConfigViewModel;
    readonly overview: OverviewViewModel;
    readonly mcp: AuthViewModel;
    readonly extension: ExtensionViewModel;
    readonly instances: InstanceConfigViewModel;
    readonly artifact: ArtifactViewModel;
    readonly context: ContextViewModel;
    readonly messageHistory: MessageHistoryViewModel;
    readonly messagePreferences: MessagePreferenceViewModel;
    readonly messages: MessageViewModel;
    readonly goals: GoalViewModel;
    readonly toolCalls: ToolCallViewModel;

    readonly artifactTransport: ArtifactTransport;
    readonly configTransport: ConfigTransport;
    readonly instanceTransport: InstanceTransport;
    readonly messageTransport: MessageTransport;
    readonly reverse: ConnectionTransport;
    readonly serverTransport: ServerTransport;
    readonly secretTransport: SecretTransport;
    readonly peerManager: PeerLinkManager;
    readonly #peerControlPort: ReturnType<typeof createPortClient>;

    readonly #approvals = new Map<string, ApprovalViewModel>();
    readonly #endpoint: Endpoint;
    readonly #runtimes = new Map<string, ProcessViewModel>();
    readonly #unsubscribeInstances: () => void;
    #knownInstances?: Map<string, string | undefined>;
    #generation = 0;
    #trustedConnection?: object;
    #closed = false;

    constructor(options: TuiClientOptions = {}) {
        const endpoint = new Endpoint({
            connectChannel: (signal) => connectControlChannel(options, signal),
        });
        this.#endpoint = endpoint;
        const peerControlPort = createPortClient(
            endpoint,
            "@control",
            PEER_CONTROL_PORT,
        );
        this.#peerControlPort = peerControlPort;
        this.peerManager = new PeerLinkManager({
            endpoint,
            dialer: createWorkerBridgePeerDialer(),
            signaler: {
                exchangeOffer: async (input, signal) =>
                    (await peerControlPort.request(
                        "offer",
                        {
                            targetHost: input.targetHost,
                            offerSdp: input.offerSdp,
                        },
                        signal,
                    )) as unknown as PeerOfferExchangeResult,
            },
        });
        this.serverTransport = createServerTransport(endpoint, {
            clientKind: "tui",
        });
        this.secretTransport = createSecretTransport(endpoint);
        this.server = new ServerSession(endpoint, this.serverTransport);

        this.configTransport = createConfigTransport(endpoint);
        this.instanceTransport = createInstanceTransport(endpoint);
        this.config = new ConfigViewModel(this.configTransport);
        this.messagePreferences = new MessagePreferenceViewModel(
            createMessagePreferenceTransport(endpoint),
        );
        this.overview = new OverviewViewModel(createOverviewTransport(endpoint));
        this.mcp = new AuthViewModel(createAuthTransport(endpoint));
        this.extension = new ExtensionViewModel(
            createExtensionRuntimeTransport(endpoint),
            createTuiPageTransport(endpoint),
            createWebPageTransport(endpoint),
        );
        this.instances = new InstanceConfigViewModel(this.instanceTransport);

        this.artifactTransport = createArtifactTransport(endpoint);
        this.artifact = new ArtifactViewModel(this.artifactTransport);
        this.context = new ContextViewModel(createContextTransport(endpoint));
        this.messageTransport = createMessageTransport(endpoint);
        this.messageHistory = new MessageHistoryViewModel({
            transport: this.messageTransport,
        });
        this.messages = new MessageViewModel({
            transport: this.messageTransport,
        });
        this.goals = new GoalViewModel({
            transport: (instance) => createTaskTransport(endpoint, instance),
        });
        this.toolCalls = new ToolCallViewModel({
            cursor: async (instance) =>
                (await createProcessTransport(endpoint, instance).snapshot()).lastSeq,
            transport: (instance) => createToolTransport(endpoint, instance),
        });
        this.reverse = createConnectionTransport(endpoint);
        this.#unsubscribeInstances = this.instances.subscribe(() => {
            if (this.#closed) return;
            const state = this.instances.state;
            if (state.loading || state.refreshing || state.failure !== undefined || !state.supported) return;
            const current = new Map(state.instances.map(({ name, incarnation }) => [name, incarnation]));
            for (const [instance, incarnation] of this.#knownInstances ?? [])
                if (!current.has(instance) || current.get(instance) !== incarnation)
                    this.releaseInstance(instance);
            this.#knownInstances = current;
        });
    }

    runtime(instance: string): ProcessViewModel {
        let viewModel = this.#runtimes.get(instance);
        if (viewModel === undefined) {
            viewModel = new ProcessViewModel(
                createProcessTransport(this.#endpoint, instance),
            );
            this.#runtimes.set(instance, viewModel);
        }
        return viewModel;
    }

    approval(instance: string): ApprovalViewModel {
        let viewModel = this.#approvals.get(instance);
        if (viewModel === undefined) {
            viewModel = new ApprovalViewModel(
                createApprovalTransport(this.#endpoint, instance),
            );
            this.#approvals.set(instance, viewModel);
        }
        return viewModel;
    }

    terminalTransport(instance: string): TerminalTransport {
        return createTerminalTransport(this.#endpoint, instance);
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
        await this.#endpoint.connect("@control", PEER_CONTROL_PORT, signal);
        const connection = this.#endpoint.connectionIdentity;
        const checkConnection = () => {
            if (!connection || connection !== this.#endpoint.connectionIdentity)
                throw new Error("Control connection changed during peer authorization.");
        };
        const issued = await this.#peerControlPort.request<SignedPeerCredential & {
            grantId: string; expiresAt: number; terminalScope: PeerRoutedTerminalScope;
        }>("authorize", {
            targetHost: input.targetHost, allowedPorts: ["terminal"],
            publicKey: await this.#endpoint.securePublicKey(),
            metadata: {
                terminalId: input.terminalId, generation: input.generation,
                ...(input.takeover === undefined ? {} : { takeover: input.takeover }),
            },
        }, signal);
        checkConnection();
        if (!issued.terminalScope || !issued.grantId || !Number.isSafeInteger(issued.expiresAt))
            throw new Error("Terminal credential is missing its scope or lease.");
        await this.#endpoint.installPeerCredential(issued,
            this.#trustedConnection !== undefined && this.#trustedConnection !== connection);
        checkConnection();
        this.#trustedConnection = connection;
        let released = false;
        return {
            ...issued.terminalScope,
            lease: {
                expiresAt: issued.expiresAt,
                refresh: async signal => {
                    checkConnection();
                    const renewed = await this.#peerControlPort.request<SignedPeerCredential & {
                        grantId: string; expiresAt: number;
                    }>("renew", { grantId: issued.grantId }, signal);
                    checkConnection();
                    if (released || renewed.grantId !== issued.grantId ||
                        !Number.isSafeInteger(renewed.expiresAt) || renewed.expiresAt <= Date.now())
                        throw new Error("Invalid terminal credential renewal.");
                    await this.#endpoint.installPeerCredential(renewed);
                    return renewed.expiresAt;
                },
                release: () => {
                    if (released) return;
                    released = true;
                    this.#endpoint.revokePeerCredential(issued.grantId, issued.expiresAt);
                    if (connection === this.#endpoint.connectionIdentity)
                        void this.#peerControlPort.request("revoke", { grantId: issued.grantId },
                            AbortSignal.timeout(5000)).catch(() => undefined);
                },
            },
        };
    }

    taskTransport(instance: string): TaskTransport {
        return createTaskTransport(this.#endpoint, instance);
    }

    get endpoint(): Endpoint {
        return this.#endpoint;
    }

    toolTransport(instance: string): ToolTransport {
        return createToolTransport(this.#endpoint, instance);
    }

    releaseInstance(instance: string): void {
        const workerHost = `${instance}-worker`;
        const linkStatus = this.peerManager.status(workerHost);
        const linkGrantId =
            linkStatus.state !== "revoked" ? linkStatus.grantId : undefined;
        this.peerManager.revokePeer(workerHost, undefined, "Instance released.");
        this.peerManager.resetCooldown(workerHost);
        if (linkGrantId !== undefined && this.#endpoint.connected) {
            void this.#peerControlPort
                .request(
                    "revoke",
                    { grantId: linkGrantId, reason: "Instance released." },
                    AbortSignal.timeout(5000),
                )
                .catch(() => undefined);
        }
        this.#runtimes.get(instance)?.close();
        this.#runtimes.delete(instance);
        this.#approvals.get(instance)?.close();
        this.#approvals.delete(instance);
        this.goals.release(instance);
        this.toolCalls.release(instance);
        this.messages.release(instance);
        this.messageHistory.release(instance);
    }

    async load(): Promise<void> {
        if (this.#closed) return;
        const generation = ++this.#generation;
        await this.server.connect();
        if (this.#closed || generation !== this.#generation) return;
        await Promise.all([
            this.config.refresh(),
            this.instances.refresh(),
            this.context.refresh(),
            this.artifact.load(),
            this.overview.refresh(),
            this.mcp.load(),
            this.extension.refreshCatalogs(),
            this.messageHistory.load(),
            this.messagePreferences.refresh(),
        ]);
        if (this.#closed || generation !== this.#generation) return;
        this.overview.start();
        this.mcp.start();
    }

    async reconnect(): Promise<void> {
        if (this.#closed) return;
        const generation = ++this.#generation;
        await this.server.reconnect();
        if (this.#closed || generation !== this.#generation) return;
        this.peerManager.reset("Control session reconnected.");
        await Promise.all([
            this.config.refresh(),
            this.instances.refresh(),
            this.context.refresh(),
            this.artifact.refresh(),
            this.overview.refresh(),
            this.mcp.refresh(),
            this.extension.refreshCatalogs(),
            this.messagePreferences.refresh(),
        ]);
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#generation += 1;
        this.#unsubscribeInstances();
        this.#knownInstances = undefined;
        this.peerManager.close();
        for (const viewModel of this.#runtimes.values()) viewModel.close();
        for (const viewModel of this.#approvals.values()) viewModel.close();
        this.#runtimes.clear();
        this.#approvals.clear();
        this.goals.close();
        this.toolCalls.close();
        this.messages.close();
        this.messageHistory.close();
        this.messagePreferences.close();
        this.context.close();
        this.artifact.close();
        this.instances.close();
        this.extension.close();
        this.mcp.close();
        this.overview.close();
        this.config.close();
        this.server.close();
    }
}

export function createTuiDomainSession(
    options: TuiClientOptions = {},
): TuiDomainSession {
    return new TuiDomainSession(options);
}
