import {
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
    ProcessViewModel,
    ServerSession,
    ToolCallViewModel,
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
    type BrowserTransportLinkInfo,
    type Channel,
    type ConnectionTransport,
    type MessageTransport,
    type SecretTransport,
    type ServerTransport,
    type TerminalTransport,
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

export class WebDomainSession {
    readonly artifact: ArtifactViewModel;
    readonly artifactTransport;
    readonly config: ConfigViewModel;
    readonly context: ContextViewModel;
    readonly secretTransport: SecretTransport;
    readonly messageHistory: MessageHistoryViewModel;
    readonly messagePreferences: MessagePreferenceViewModel;
    readonly extension: ExtensionViewModel;
    readonly goals: GoalViewModel;
    readonly instances: InstanceConfigViewModel;
    readonly mcp: AuthViewModel;
    readonly messages: MessageViewModel;
    readonly overview: OverviewViewModel;
    readonly reverse: ConnectionTransport;
    readonly server: ServerSession;
    readonly serverTransport: ServerTransport;
    readonly toolCalls: ToolCallViewModel;

    readonly #instanceOwners = new Map<string, AbortController>();
    readonly #approvals = new Map<string, ApprovalViewModel>();
    readonly #endpoint: Endpoint;
    readonly #runtimes = new Map<string, ProcessViewModel>();
    readonly #messageTransport: MessageTransport;
    readonly #transportLinkListeners = new Set<() => void>();
    readonly #unsubscribeInstances: () => void;
    readonly #unsubscribeTransportClose: () => void;
    #autoFailoverInProgress = false;
    #webrtcCooldownUntilMs = 0;
    #transportLink?: BrowserTransportLinkInfo;
    #knownInstances?: Map<string, string | undefined>;
    #generation = 0;
    #closed = false;

    constructor(options: WebDomainSessionOptions) {
        this.#endpoint = new Endpoint({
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
        });
        this.#unsubscribeTransportClose = this.#endpoint.onTransportClose(
            () => {
                if (
                    this.#closed ||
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
                void this.#reconnectInternal()
                    .catch(() => undefined)
                    .finally(() => {
                        this.#autoFailoverInProgress = false;
                    });
            },
        );
        this.#messageTransport = createMessageTransport(this.#endpoint);

        this.serverTransport = createServerTransport(this.#endpoint, {
            clientKind: "web",
        });
        this.server = new ServerSession(this.#endpoint, this.serverTransport);
        this.config = new ConfigViewModel(createConfigTransport(this.#endpoint));
        this.messagePreferences = new MessagePreferenceViewModel(
            createMessagePreferenceTransport(this.#endpoint),
        );
        this.overview = new OverviewViewModel(
            createOverviewTransport(this.#endpoint),
            { refreshIntervalMs: options.overviewRefreshIntervalMs },
        );
        this.mcp = new AuthViewModel(createAuthTransport(this.#endpoint), {
            pollIntervalMs: options.mcpPollIntervalMs,
        });
        this.extension = new ExtensionViewModel(
            createExtensionRuntimeTransport(this.#endpoint),
            createTuiPageTransport(this.#endpoint),
            createWebPageTransport(this.#endpoint),
        );
        this.instances = new InstanceConfigViewModel(
            createInstanceTransport(this.#endpoint),
        );
        this.artifactTransport = createArtifactTransport(this.#endpoint);
        this.artifact = new ArtifactViewModel(this.artifactTransport);
        this.context = new ContextViewModel(createContextTransport(this.#endpoint));
        this.secretTransport = createSecretTransport(this.#endpoint);
        this.messageHistory = new MessageHistoryViewModel({
            transport: this.#messageTransport,
        });
        this.messages = new MessageViewModel({
            transport: this.#messageTransport,
        });
        this.goals = new GoalViewModel({
            transport: (instance) =>
                createTaskTransport(this.#endpoint, instance),
        });
        this.toolCalls = new ToolCallViewModel({
            cursor: async (instance, signal) =>
                (
                    await createProcessTransport(
                        this.#endpoint,
                        instance,
                    ).snapshot(signal)
                ).lastSeq,
            transport: (instance) =>
                createToolTransport(this.#endpoint, instance),
        });
        this.reverse = createConnectionTransport(this.#endpoint);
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

    instanceSignal(instance: string, signal?: AbortSignal): AbortSignal {
        let owner = this.#instanceOwners.get(instance);
        if (owner === undefined) {
            owner = new AbortController();
            this.#instanceOwners.set(instance, owner);
            if (this.#closed) owner.abort(new Error("Web session closed."));
        }
        return signal === undefined ? owner.signal : AbortSignal.any([owner.signal, signal]);
    }

    ownsInstanceModel(instance: string, model: ProcessViewModel | ApprovalViewModel): boolean {
        return this.#runtimes.get(instance) === model || this.#approvals.get(instance) === model;
    }

    releaseInstance(instance: string): void {
        this.#instanceOwners.get(instance)?.abort(new Error("Instance was replaced; the outcome of an already sent operation is unknown. Refresh before retrying."));
        this.#instanceOwners.delete(instance);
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
            this.config.get(),
            this.instances.list(),
            this.context.load(),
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
        // Explicit user-initiated reconnect clears WebRTC cooldown so direct/P2P can be retried.
        this.#webrtcCooldownUntilMs = 0;
        await this.#reconnectInternal();
    }

    async #reconnectInternal(): Promise<void> {
        if (this.#closed) return;
        const generation = ++this.#generation;
        await this.server.reconnect();
        if (this.#closed || generation !== this.#generation) return;
        await Promise.all([
            this.config.refresh(),
            this.instances.refresh(),
            this.context.load(),
            this.artifact.load(),
            this.overview.refresh(),
            this.mcp.refresh(),
            this.extension.refreshCatalogs(),
            this.messagePreferences.refresh(),
        ]);
        if (this.#closed || generation !== this.#generation) return;
        this.overview.start();
        this.mcp.start();
    }

    get transportLink(): BrowserTransportLinkInfo | undefined {
        return this.#transportLink;
    }

    subscribeTransportLink(listener: () => void): () => void {
        this.#transportLinkListeners.add(listener);
        return () => this.#transportLinkListeners.delete(listener);
    }

    #setTransportLink(link: BrowserTransportLinkInfo): void {
        if (this.#closed) return;
        this.#transportLink = link;
        for (const listener of [...this.#transportLinkListeners]) listener();
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#generation += 1;
        this.#unsubscribeInstances();
        this.#unsubscribeTransportClose();
        this.#transportLinkListeners.clear();
        for (const owner of this.#instanceOwners.values()) owner.abort(new Error("Web session closed."));
        this.#instanceOwners.clear();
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
