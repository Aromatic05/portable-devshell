import {
    PEER_CONTROL_PORT,
    isSecurePacket,
    Rpc,
    controlErrorCodes,
    createEnvironmentTransport,
    createProcessTransport,
    createRemoteError,
    createToolTransport,
    listDisabledInstanceExtensions,
    type ControlConfig,
    type ControlInstanceLoadFailure,
    type Endpoint,
} from "@portable-devshell/shared";
import type { Instance } from "@portable-devshell/core";

import type { ControlState } from "../State.js";
import type { ArtifactRuntime } from "../artifact/Api.js";
import type {
    ConfigDomainSchemaProvider,
    ConfigEditorPort,
    ConfigRuntimeChangeSet,
} from "../config/Api.js";
import { CliExtensionCommandService, TuiExtensionPageService } from "../extension/Public.js";
import type {
    InstanceCreateCoordinator,
    InstanceEditorCoordinator,
    InstanceRegistry,
    ReverseCredentials,
} from "../instance/Api.js";
import { createInstanceAccessors, isEntryInstanceAllowedTarget } from "../instance/Public.js";
import { createOperationalOverviewRuntime } from "../overview/index.js";
import { OperationalOverviewInstanceCollector } from "../overview/Public.js";
import { ControlRouteRegistry } from "./Route.js";
import {
    PeerCoordinator,
    defaultPeerLinkPolicy,
    defaultPeerPolicy,
    defaultPeerVisibility,
} from "./peer/index.js";
import { ControlHttpServer } from "./http/index.js";
import type { ControlHttpLease } from "./http/Api.js";
import type { McpControlModule } from "./mcp/Module.js";
import type { ReverseIngress } from "./reverse/Ingress.js";
import type { ReverseDirectHost } from "./reverse/DirectHost.js";
import type { ControlTransportListener } from "./transport/channel/Listener.js";
import { ControlSocketListener } from "./transport/channel/Socket.js";
import { ControlTransportServer } from "./transport/endpoint/Server.js";
import { ControlWebRuntime } from "./web/Runtime.js";
import { WebApplicationCatalog } from "./web/extension/application/Gateway.js";
import { WebExtensionPageService } from "./web/extension/page/Snapshot.js";
import { ControlServerConfig } from "./Config.js";

interface ControlServerOptions {
    config: () => ControlConfig;
    configEditor: ConfigEditorPort;
    configRegistry?: ConfigDomainSchemaProvider;
    extensionSandbox?: boolean;
    http: ControlHttpServer;
    instanceCreate: InstanceCreateCoordinator;
    instanceEditor: InstanceEditorCoordinator;
    instanceLoadFailures?: () => readonly ControlInstanceLoadFailure[];
    instances: InstanceRegistry;
    mcp: McpControlModule;
    onConnectionDetached(connectionId: string): void;
    restart: () => Promise<void>;
    reverse: {
        credentials?: ReverseCredentials;
        directHost?: ReverseDirectHost;
        ingress?: ReverseIngress;
    };
    shutdown: () => Promise<void>;
    socketPath: string;
    state: ControlState;
    web: ControlWebRuntime;
}

export class ControlServer {
    readonly #artifact: ArtifactRuntime;
    readonly #config: ControlServerConfig;
    readonly #readConfig: () => ControlConfig;
    readonly #peer: PeerCoordinator;
    readonly #workerEndpoints = new Map<string, Endpoint>();
    readonly #clientPeerHosts = new Map<string, string>();
    readonly #peerWorkerCleanups = new Map<string, () => void>();
    readonly #unregisterPeerWorkers: Array<() => void> = [];
    readonly #internalControlEndpoint: Endpoint;
    readonly #mcp: McpControlModule;
    readonly #http: ControlHttpServer;
    #artifactHttp?: ControlHttpLease;
    #artifactUninstall?: () => void;
    #reverseHttp?: ControlHttpLease;
    #httpRoutesConfig?: Pick<
        ControlConfig["mcp"],
        "enabled" | "listenHost" | "listenPort" | "publicBaseUrl"
    >;
    readonly #reverseCredentials?: ReverseCredentials;
    readonly #reverseDirectHost?: ReverseDirectHost;
    readonly #reverseIngress?: ReverseIngress;
    readonly #routes: ControlRouteRegistry;
    readonly #socketListener: ControlSocketListener;
    readonly #transport: ControlTransportServer;
    readonly #web: ControlWebRuntime;
    #webPrepared = false;
    #ready = false;
    readonly #startupFailures = new Set<string>();

    constructor(options: ControlServerOptions) {
        const { state } = options;
        this.#artifact = state.artifact;
        this.#readConfig = options.config;
        this.#internalControlEndpoint = state.internalEndpoint;
        this.#mcp = options.mcp;
        this.#http = options.http;
        this.#reverseCredentials = options.reverse.credentials;
        this.#reverseDirectHost = options.reverse.directHost;
        this.#reverseIngress = options.reverse.ingress;
        const checkWorkerTargetAcl = (
            initiator: { readonly kind: string; readonly host: string; readonly instance?: string },
            target: { readonly host: string; readonly instance?: string },
        ): string | undefined => {
            if (initiator.kind !== "worker") return undefined;
            const entryInstance = initiator.instance;
            const targetInstance = target.instance;
            if (
                entryInstance === undefined ||
                targetInstance === undefined ||
                !isEntryInstanceAllowedTarget(options.instances, entryInstance, targetInstance)
            ) {
                return `Instance ${targetInstance ?? target.host} is not accessible from ${entryInstance ?? initiator.host}.`;
            }
            return undefined;
        };
        this.#peer = new PeerCoordinator({
            linkPolicy: (input) => {
                const base = defaultPeerLinkPolicy(input);
                if (!base.allowed) return base;
                const denial = checkWorkerTargetAcl(input.initiator, input.target);
                return denial === undefined ? base : { allowed: false, reason: denial };
            },
            policy: (input) => {
                const base = defaultPeerPolicy(input);
                if (!base.allowed) return base;
                const denial = checkWorkerTargetAcl(input.initiator, input.target);
                return denial === undefined ? base : { allowed: false, reason: denial };
            },
            canDiscover: (input) => {
                if (!defaultPeerVisibility(input)) return false;
                if (input.isLocalAdmin) return true;
                if (input.caller?.kind === "worker") {
                    if (input.caller.host === input.target.host) return true;
                    const entryInstance = input.caller.instance;
                    const targetInstance = input.target.instance;
                    return (
                        input.target.kind === "worker" &&
                        entryInstance !== undefined &&
                        targetInstance !== undefined &&
                        isEntryInstanceAllowedTarget(
                            options.instances,
                            entryInstance,
                            targetInstance,
                        )
                    );
                }
                return true;
            },
        });
        this.#unregisterPeerWorkers.push(
            options.instances.onAdding((instance) => this.#registerPeerWorker(instance)),
        );
        this.#unregisterPeerWorkers.push(
            options.instances.onDetached((instance) => {
                const workerHost = `${instance.config.name}-worker`;
                this.#peerWorkerCleanups.get(workerHost)?.();
                this.#peerWorkerCleanups.delete(workerHost);
            }),
        );
        if (state.objectCore !== undefined) {
            this.#unregisterPeerWorkers.push(
                state.objectCore.registry.onChange((event) => {
                    if (event.kind !== "instance") return;
                    void this.#peer
                        .revalidatePolicies("Instance configuration changed.")
                        .catch(() => undefined);
                }),
            );
        }

        const tuiPages = new TuiExtensionPageService(state.extensions);
        const webApplications = new WebApplicationCatalog(state.extensions);
        const webPages = new WebExtensionPageService(state.extensions);
        const { isExtensionEnabled, resolveInstanceId } = createInstanceAccessors(
            options.instances,
            options.config,
        );
        this.#routes = new ControlRouteRegistry({
            artifact: state.artifact.service,
            ...(state.code === undefined ? {} : { code: state.code }),
            cliCommands: new CliExtensionCommandService(state.extensions, {
                ...(isExtensionEnabled === undefined ? {} : { isExtensionEnabled }),
                resolveInstanceId,
                surface: "native",
                secretService: state.secretService,
            }),
            config: options.configEditor,
            ...(options.configRegistry === undefined
                ? {}
                : { configRegistry: options.configRegistry }),
            contexts: state.contexts.api,
            contextAdmin: state.contexts.api,
            ...(options.config === undefined
                ? {}
                : {
                      configuredDefaultInstance: () => options.config!().control.defaultInstance,
                      configuredInstances: () => options.config!().instances,
                  }),
            controlReady: () => this.#ready,
            createMobilePair: () =>
                options.web.createMobilePair(
                    this.#readConfig(),
                ) as unknown as import("@portable-devshell/shared").JsonValue,
            activeExtensions: async () =>
                (await state.extensions.control.list())
                    .filter((entry) => entry.state === "active")
                    .map((entry) => entry.id),
            controlDegradedServices: async () => {
                const issues = [...this.#startupFailures];
                const mcp = options.mcp.status();
                if (
                    mcp !== null &&
                    typeof mcp === "object" &&
                    !Array.isArray(mcp) &&
                    mcp.running === true &&
                    mcp.appReady === false
                )
                    issues.push("mcpapp");
                try {
                    const extensions = await state.extensions.control.list();
                    const comment = extensions.find((entry) => entry.id === "comment");
                    if (comment?.state !== "active" || !comment.enabled)
                        issues.push("extension:comment");
                } catch {
                    issues.push("extensions");
                }
                return issues;
            },
            debug: state.debug,
            secret: state.secretService,
            skills: {
                extensions: state.extensions,
                ...(state.homeDirectory === undefined
                    ? {}
                    : { homeDirectory: state.homeDirectory }),
                listInstances: () =>
                    options.config().instances.map((inst) => {
                        const runtime = options.instances.get(inst.name);
                        const disabledExtensions = listDisabledInstanceExtensions(inst.extensions);
                        return {
                            ...(disabledExtensions.length === 0 ? {} : { disabledExtensions }),
                            enabled: inst.enabled,
                            name: inst.name,
                            provider: inst.provider,
                            ...(inst.security.remote === undefined
                                ? {}
                                : { remoteAcl: inst.security.remote }),
                            running: runtime !== undefined,
                            ...(inst.tags === undefined ? {} : { tags: inst.tags }),
                        };
                    }),
                ...(state.objectCore === undefined
                    ? {}
                    : { objectRegistry: state.objectCore.registry }),
                projectSkill: async ({ instance, name, signal, sourceDir }) => {
                    const prepared = await createEnvironmentTransport(
                        state.internalEndpoint,
                        instance,
                    ).prepareExtensionResource({
                        collection: "skills",
                        extensionId: "skill",
                    });
                    const completed = await state.artifact.transferHostPath(
                        sourceDir,
                        {
                            instance,
                            path: `./${name}`,
                            workspace: prepared.directory,
                        },
                        true,
                        signal,
                    );
                    return {
                        directory: `${prepared.directory.replace(/[\\/]+$/u, "")}/${name}`,
                        transferredBytes: completed.transferredBytes,
                    };
                },
            },
            toolCalls: {
                describePipeline: (instance) =>
                    state.toolRegistry.describePipeline?.(instance) ?? {
                        executors: [],
                        inboundReview: [],
                        inboundRewrite: [],
                        outboundReview: [],
                        outboundRewrite: [],
                    },
                hub: state.toolCallTraces,
                readToolCalls: async (instance, query, signal) => {
                    if (options.instances.get(instance) === undefined) return [];
                    return await createToolTransport(state.internalEndpoint, instance).listCalls(
                        query,
                        signal,
                    );
                },
            },
            extension: state.extensions.control,
            extensionState: {
                inspectExtension: (id) =>
                    state.extensions.inspectExtension?.(id) ?? Promise.resolve(undefined),
                objectRegistry: state.extensions.objectRegistry,
                snapshot: () =>
                    state.extensions.snapshot(() => ({
                        tuiPages: [...tuiPages.list()],
                        tuiSupported: true,
                        webApplications: [...webApplications.list()],
                        webPages: [...webPages.list()],
                        webSupported: true,
                    })),
            },
            instanceCreate: options.instanceCreate,
            instanceEditor: options.instanceEditor,
            ...(state.instanceEnvStore === undefined
                ? {}
                : { instanceEnvStore: state.instanceEnvStore }),
            ...(options.instanceLoadFailures === undefined
                ? {}
                : { instanceLoadFailures: options.instanceLoadFailures }),
            instances: options.instances,
            internalEndpoint: state.internalEndpoint,
            toolCallProvenance: options.mcp.toolProvenance,
            controlIngressHost: state.internalEndpoint.host,
            authAdmin: {
                listOAuthClients: async () =>
                    (await options.mcp.listOAuthClients()) as unknown as import("@portable-devshell/shared").JsonValue,
                listOAuthGrants: async () =>
                    (await options.mcp.listOAuthGrants()) as unknown as import("@portable-devshell/shared").JsonValue,
                listPairCodes: () =>
                    options.web.listPairCodes() as unknown as import("@portable-devshell/shared").JsonValue,
                listSessions: () =>
                    options.web.listSessions() as unknown as import("@portable-devshell/shared").JsonValue,
                revokeOAuthGrant: (grantId) => options.mcp.revokeOAuthGrant(grantId),
                revokePairCode: (codeId) => options.web.revokePairCode(codeId),
                revokeSession: (sessionId) => options.web.revokeSession(sessionId),
            },
            mcpAppLeases: {
                list: async () =>
                    (await options.mcp.listMcpAppLeases()) as unknown as import("@portable-devshell/shared").JsonValue,
                revoke: (target) => options.mcp.revokeMcpAppLease(target),
            },
            mcpStatus: () => options.mcp.status(),
            modelCommands: state.modelCommands,
            oauthApprovals: () => options.mcp.oauthApprovals,
            ...(state.objectCore === undefined ? {} : { objectCore: state.objectCore }),
            overview: createOperationalOverviewRuntime({
                instanceCollector: new OperationalOverviewInstanceCollector({
                    activityLimit: 20,
                    endpoint: state.internalEndpoint,
                }),
                instances: options.instances,
                oauthApprovals: () => options.mcp.oauthApprovals,
            }),
            peer: this.#peer,
            process: (name) => createProcessTransport(state.internalEndpoint, name),
            resolveContextEntryInstance: (ctxId) =>
                state.contexts.api.registry.getEntryInstance?.(ctxId),
            restart: options.restart,
            reverse: this.#reverseCredentials,
            reverseDirectHost: this.#reverseDirectHost,
            reverseIngress: this.#reverseIngress,
            ...(options.extensionSandbox === false ? { sandboxEnabled: false } : {}),
            shutdown: options.shutdown,
            tuiPages,
            webApplications,
            webPages,
        });
        this.#socketListener = new ControlSocketListener({
            socketPath: options.socketPath,
        });
        this.#web = options.web;
        const listeners: ControlTransportListener[] = [this.#socketListener];
        if (this.#web.listener !== undefined) listeners.push(this.#web.listener);
        this.#transport = new ControlTransportServer({
            authorizeForward: (envelope) => isSecurePacket(envelope.packet),
            listeners,
            onConnectionDetached: (connectionId) => {
                const host = this.#clientPeerHosts.get(connectionId);
                if (host !== undefined) {
                    this.#clientPeerHosts.delete(connectionId);
                    this.#peer.unregisterNode(
                        host,
                        "Control client connection closed.",
                        connectionId,
                    );
                }
                options.onConnectionDetached?.(connectionId);
            },
            onSessionNegotiated: ({ connectionId, host, peer }) => {
                const kind = peer === "tui" || peer === "cli" || peer === "web" ? peer : "cli";
                try {
                    this.#peer.registerNode({
                        host,
                        kind,
                        ownerToken: connectionId,
                        capabilities: ["peer_direct"],
                    });
                    this.#clientPeerHosts.set(connectionId, host);
                } catch (error) {
                    throw createRemoteError({
                        code: controlErrorCodes.clientIdentityInvalid,
                        message: error instanceof Error ? error.message : String(error),
                        retryable: false,
                    });
                }
            },
            routes: this.#routes,
        });
        this.#transport.setExternalForwarder({
            canReach: (host) => this.#workerEndpoints.get(host)?.connected === true,
            forward: (envelope) => this.#forwardAcrossEndpoints(envelope, this.#transport),
        });
        for (const instance of options.instances.list()) {
            this.#registerPeerWorker(instance);
        }
        this.#config = new ControlServerConfig({
            applyNetworkCandidates: (config) => {
                if (config.network !== undefined) {
                    this.#reverseDirectHost?.updateConfig(config.network);
                    this.#reverseIngress?.broadcastDirectEndpoints();
                    this.#web.updateNetwork(config.network);
                }
            },
            mcp: this.#mcp,
            replaceHttpRoutes: (config) => this.#replaceHttpRoutes(config),
            transport: this.#transport,
            web: this.#web,
        });
    }

    async applyRuntimeConfig(
        previous: ControlConfig,
        next: ControlConfig,
        changes: ConfigRuntimeChangeSet,
    ): Promise<boolean> {
        return await this.#config.apply(previous, next, changes);
    }

    async prepare(): Promise<void> {
        try {
            await this.#web.prepare();
        } catch (error) {
            this.#webPrepared = false;
            this.#startupFailures.add("web");
            console.warn("Web Host preparation failed; Control will continue:", error);
            return;
        }
        this.#webPrepared = true;
        this.#startupFailures.delete("web");
    }

    async startTransport(): Promise<void> {
        await this.#transport.start();
        await this.#internalControlEndpoint.connect("@control", "server");
    }

    async startHosts(): Promise<void> {
        this.#reverseCredentials?.startInviteCleanup();
        // Unified single-port TLS-peek mux MUST be registered on ControlHttpServer
        // before MCP or Web starts the shared Host listener; otherwise Host.start()
        // binds a plain http.Server and ignores the mux.
        await this.#configureUnifiedNetworkMux(this.#readConfig()).catch((error) => {
            this.#startupFailures.add("http");
            console.warn("Unified network TLS mux preparation failed:", error);
        });
        await this.#mcp.start().then(
            () => this.#startupFailures.delete("mcp"),
            (error) => {
                this.#startupFailures.add("mcp");
                console.warn("MCP Host unavailable; Control will continue:", error);
            },
        );
        await this.#replaceHttpRoutes(this.#readConfig()).then(
            () => this.#startupFailures.delete("http"),
            (error) => {
                this.#startupFailures.add("http");
                console.warn("Artifact/Reverse HTTP routes unavailable:", error);
            },
        );
        if (this.#webPrepared)
            await this.#web.startHost().then(
                () => this.#startupFailures.delete("web"),
                (error) => {
                    this.#startupFailures.add("web");
                    console.warn("Web Host unavailable; Control will continue:", error);
                },
            );
    }

    async #configureUnifiedNetworkMux(config: ControlConfig): Promise<void> {
        const networkConfig = config.network;
        if (networkConfig !== undefined) {
            this.#reverseDirectHost?.updateConfig(networkConfig);
        }
        const isUnified = networkConfig?.mode === "unified";
        const listenHost = networkConfig?.listenHost ?? config.mcp.listenHost;
        const listenPort = networkConfig?.listenPort ?? config.mcp.listenPort;
        const address = { listenHost, listenPort };
        if (isUnified) {
            if (this.#reverseDirectHost !== undefined) {
                await this.#reverseDirectHost.prepareShared(listenPort);
            }
            this.#http.setTlsMux(address, {
                ...(this.#reverseDirectHost === undefined
                    ? {}
                    : {
                          handleTlsSocket: (socket) =>
                              this.#reverseDirectHost?.handleTlsSocket(socket),
                      }),
                loopbackOnlyPlaintext: true,
            });
        } else {
            this.#http.setTlsMux(
                { listenHost: config.mcp.listenHost, listenPort: config.mcp.listenPort },
                undefined,
            );
        }
    }

    /** Control owns the Artifact and Reverse routes, independently of MCP generations. */
    async #replaceHttpRoutes(config: ControlConfig): Promise<void> {
        const endpoint = config.mcp;
        const current = this.#httpRoutesConfig;
        if (config.network !== undefined) {
            this.#reverseDirectHost?.updateConfig(config.network);
        }
        if (
            current !== undefined &&
            current.enabled === endpoint.enabled &&
            current.listenHost === endpoint.listenHost &&
            current.listenPort === endpoint.listenPort &&
            current.publicBaseUrl === endpoint.publicBaseUrl
        )
            return;

        const oldArtifact = this.#artifactHttp;
        const oldUninstall = this.#artifactUninstall;
        const oldReverse = this.#reverseHttp;
        let nextArtifact: ControlHttpLease | undefined;
        let nextReverse: ControlHttpLease | undefined;
        let nextUninstall: (() => void) | undefined;
        try {
            await this.#configureUnifiedNetworkMux(config);
            if (endpoint.enabled) {
                const address = {
                    listenHost: endpoint.listenHost,
                    listenPort: endpoint.listenPort,
                };
                const isUnified = config.network?.mode === "unified";
                nextArtifact = this.#http.acquire(address);
                await nextArtifact.start();
                if (isUnified && this.#reverseDirectHost !== undefined) {
                    const bound = nextArtifact.address;
                    if (bound !== null && typeof bound === "object") {
                        this.#reverseDirectHost.setSharedPort(bound.port);
                    }
                }
                if (this.#reverseIngress !== undefined) {
                    nextReverse = this.#http.acquire(address);
                    await nextReverse.start();
                }
            }
            if (this.#reverseIngress !== undefined) {
                if (nextReverse !== undefined) {
                    if (endpoint.publicBaseUrl !== undefined) {
                        this.#reverseCredentials?.setPublicBaseUrl(endpoint.publicBaseUrl);
                        this.#reverseIngress.setPublicBaseUrl(endpoint.publicBaseUrl);
                    }
                    this.#reverseIngress.install(nextReverse);
                    if (
                        this.#reverseDirectHost !== undefined &&
                        config.network?.mode !== "unified"
                    ) {
                        await this.#reverseDirectHost.start();
                    }
                } else {
                    this.#reverseIngress.uninstall();
                    await this.#reverseDirectHost?.stop();
                }
            }
            if (nextArtifact !== undefined) {
                nextUninstall = this.#artifact.installHttpRoute(
                    nextArtifact,
                    endpoint.publicBaseUrl,
                );
            }
        } catch (error) {
            const failures: unknown[] = [];
            try {
                if (current?.publicBaseUrl !== undefined) {
                    this.#reverseCredentials?.setPublicBaseUrl(current.publicBaseUrl);
                    this.#reverseIngress?.setPublicBaseUrl(current.publicBaseUrl);
                }
                if (oldReverse !== undefined) this.#reverseIngress?.install(oldReverse);
                else this.#reverseIngress?.uninstall();
            } catch (rollbackError) {
                failures.push(rollbackError);
            }
            try {
                nextUninstall?.();
            } catch (cleanupError) {
                failures.push(cleanupError);
            }
            const cleanup = await Promise.allSettled([
                nextArtifact?.dispose(),
                nextReverse?.dispose(),
            ]);
            for (const result of cleanup)
                if (result.status === "rejected") failures.push(result.reason);
            if (failures.length > 0)
                throw new AggregateError(
                    [error, ...failures],
                    "Control HTTP route replacement rollback failed.",
                );
            throw error;
        }

        this.#artifactHttp = nextArtifact;
        this.#artifactUninstall = nextUninstall;
        this.#reverseHttp = nextReverse;
        this.#httpRoutesConfig = {
            enabled: endpoint.enabled,
            listenHost: endpoint.listenHost,
            listenPort: endpoint.listenPort,
            ...(endpoint.publicBaseUrl === undefined
                ? {}
                : { publicBaseUrl: endpoint.publicBaseUrl }),
        };
        try {
            oldUninstall?.();
        } catch (error) {
            console.warn("Retired Artifact route cleanup failed:", error);
        }
        const retired = await Promise.allSettled([oldArtifact?.dispose(), oldReverse?.dispose()]);
        for (const result of retired)
            if (result.status === "rejected")
                console.warn("Retired Control HTTP lease cleanup failed:", result.reason);
    }

    /**
     * Marks Control fully ready. Called by `Control` after the domain
     * `state.reconcile` that follows `startHosts`, so `core.status` does not
     * advertise readiness while MCP/Web listeners are still coming up.
     */
    markReady(): void {
        this.#ready = true;
    }

    #registerPeerWorker(instance: Instance): () => void {
        const { endpoint, workerHost } = instance.workerTransport;
        this.#peerWorkerCleanups.get(workerHost)?.();
        this.#peerWorkerCleanups.delete(workerHost);
        const trustRequest = async (method: string, payload: Record<string, string | number>) => {
            if (!endpoint.connected) {
                throw new Error(`Worker ${workerHost} transport is disconnected.`);
            }
            const signal = AbortSignal.timeout(5000);
            const rpc = new Rpc(await endpoint.connect(workerHost, PEER_CONTROL_PORT, signal));
            try {
                return await rpc.request(method, payload, signal);
            } finally {
                rpc.close();
            }
        };
        const peerRpc = async (
            method: string,
            payload: Record<string, unknown>,
            signal?: AbortSignal,
            requireConnected = false,
        ): Promise<unknown> => {
            if (requireConnected && !endpoint.connected) {
                throw new Error(`Worker ${workerHost} transport is disconnected.`);
            }
            const effectiveSignal =
                signal ?? (requireConnected ? AbortSignal.timeout(5000) : undefined);
            const conn = await endpoint.connect(workerHost, PEER_CONTROL_PORT, effectiveSignal);
            const rpc = new Rpc(conn);
            try {
                return await rpc.request(method, payload, effectiveSignal);
            } finally {
                rpc.close();
            }
        };

        const unregisterNode = this.#peer.registerNode({
            host: workerHost,
            kind: "worker",
            instance: instance.config.name,
            ownerToken: instance.incarnation,
            capabilities: ["peer_direct"],
            isOnline: () => endpoint.connected,
            configureTrust: async (authorityKey) => {
                const reply = (await trustRequest("peer.trust", { authorityKey })) as {
                    publicKey?: string;
                };
                if (typeof reply?.publicKey !== "string")
                    throw new Error("Worker did not provide a public key.");
                return reply.publicKey;
            },
            installCredential: async (credential) => {
                await trustRequest("peer.installCredential", { credential });
            },
            revokeCredential: async (grantId, expiresAt) => {
                await trustRequest("peer.revokeCredential", { grantId, expiresAt });
            },
            resolveTerminalScope: ({ terminalId, generation, takeover }) => {
                const scope = instance.terminalDirectScope(terminalId);
                if (scope.generation === undefined) {
                    throw createRemoteError({
                        code: "target.invalid",
                        message: `Terminal ${terminalId} was not found on instance ${instance.config.name}.`,
                        retryable: false,
                    });
                }
                if (generation !== undefined && scope.generation !== generation) {
                    throw createRemoteError({
                        code: "instance.conflict",
                        message: `Terminal ${terminalId} generation changed.`,
                        retryable: false,
                    });
                }
                if (scope.pty === false && takeover === true) {
                    throw createRemoteError({
                        code: "target.invalid",
                        message: "Pipe tasks are read-only and do not support takeover.",
                        retryable: false,
                    });
                }
                return {
                    terminalId,
                    generation: scope.generation,
                    allowTakeover: scope.pty !== false && takeover !== false,
                    seqOffset: scope.seqOffset,
                };
            },
            dialOffer: async (stunServers, signal) => {
                const reply = (await peerRpc(
                    "peer.dial",
                    stunServers === undefined ? {} : { stunServers },
                    signal,
                )) as { dialId?: string; offerSdp?: string };
                if (typeof reply?.dialId !== "string" || typeof reply?.offerSdp !== "string") {
                    throw new Error(`Worker ${workerHost} returned an invalid peer.dial response.`);
                }
                return { dialId: reply.dialId, offerSdp: reply.offerSdp };
            },
            completeDial: async (dialId, grant, answerSdp, signal) => {
                await peerRpc("peer.completeDial", { dialId, grant, answerSdp }, signal);
            },
            cancelDial: async (dialId) => {
                await peerRpc("peer.cancelDial", { dialId }, undefined, true);
            },
            acceptOffer: async (grant, offerSdp, signal) => {
                const reply = (await peerRpc("peer.acceptOffer", { grant, offerSdp }, signal)) as {
                    answerSdp?: string;
                };
                if (typeof reply?.answerSdp !== "string" || reply.answerSdp.length === 0) {
                    throw new Error(`Worker ${workerHost} returned an invalid answerSdp.`);
                }
                return { answerSdp: reply.answerSdp };
            },
            revokeGrant: async (grantId, reason) => {
                await peerRpc("peer.revoke", { grantId, reason }, undefined, true);
            },
        });
        let offTransportClose: (() => void) | undefined;
        let offTransportOpen: (() => void) | undefined;
        const cleanup = () => {
            offTransportOpen?.();
            offTransportClose?.();
            endpoint.setExternalForwarder(undefined);
            if (this.#workerEndpoints.get(workerHost) === endpoint) {
                this.#workerEndpoints.delete(workerHost);
            }
            unregisterNode();
        };
        try {
            this.#workerEndpoints.set(workerHost, endpoint);
            // Star-topology switch: hook this Worker Endpoint once into the central
            // Control Envelope forwarder (O(N) wiring instead of O(N^2) pairwise routes).
            endpoint.setExternalForwarder({
                canReach: (host) => {
                    if (host === workerHost) return false;
                    const destWorker = this.#workerEndpoints.get(host);
                    if (destWorker !== undefined) return destWorker.connected;
                    const node = this.#peer.node(host);
                    return (
                        node !== undefined && node.kind !== "worker" && node.isOnline?.() !== false
                    );
                },
                forward: (envelope) => this.#forwardAcrossEndpoints(envelope, endpoint),
            });
            offTransportClose = endpoint.onTransportClose(() => {
                this.#peer.revokeByHost(workerHost, `Worker ${workerHost} transport disconnected.`);
            });
            // Initialize a fresh Control authority immediately after a verified
            // management connection opens, including reverse Worker reconnects.
            const initializeTrust = () => {
                void this.#peer.initializeTrust(workerHost).catch((error) => {
                    if (endpoint.connected && this.#workerEndpoints.get(workerHost) === endpoint)
                        console.warn(`Worker ${workerHost} trust initialization failed:`, error);
                });
            };
            offTransportOpen = endpoint.onTransportOpen(initializeTrust);
            if (endpoint.connected) initializeTrust();
        } catch (error) {
            cleanup();
            throw error;
        }
        this.#peerWorkerCleanups.set(workerHost, cleanup);
        return cleanup;
    }

    async #forwardAcrossEndpoints(
        envelope: Parameters<Endpoint["forwardEnvelope"]>[0],
        sourceEndpoint: Endpoint | ControlTransportServer,
    ): Promise<"forwarded" | "denied" | "unroutable"> {
        if (!isSecurePacket(envelope.packet)) return "denied";
        const destWorker = this.#workerEndpoints.get(envelope.dest.host);
        let target: Endpoint | ControlTransportServer | undefined;
        if (destWorker !== undefined) {
            // Destination is a registered Worker host: deliver only to that
            // Worker's connected Endpoint, never looping back to sourceEndpoint
            // or misrouting a Worker host to the client transport server.
            target = destWorker !== sourceEndpoint && destWorker.connected ? destWorker : undefined;
        } else if (sourceEndpoint !== this.#transport) {
            const destNode = this.#peer.node(envelope.dest.host);
            if (
                destNode !== undefined &&
                destNode.kind !== "worker" &&
                destNode.isOnline?.() !== false
            ) {
                target = this.#transport;
            }
        }
        if (target === undefined) return "unroutable";
        try {
            await target.forwardEnvelope(envelope);
            return "forwarded";
        } catch {
            return "unroutable";
        }
    }

    async stop(): Promise<void> {
        for (const cleanup of this.#peerWorkerCleanups.values()) {
            cleanup();
        }
        this.#peerWorkerCleanups.clear();
        this.#clientPeerHosts.clear();
        this.#peer.close();
        for (const unregister of this.#unregisterPeerWorkers.splice(0)) {
            unregister();
        }
        const failures: unknown[] = [];
        const steps: Array<() => unknown> = [
            () => {
                const uninstall = this.#artifactUninstall;
                this.#artifactUninstall = undefined;
                uninstall?.();
            },
            () => this.#reverseIngress?.uninstall(),
            () => this.#reverseDirectHost?.stop(),
            () => {
                const lease = this.#artifactHttp;
                this.#artifactHttp = undefined;
                return lease?.dispose();
            },
            () => {
                const lease = this.#reverseHttp;
                this.#reverseHttp = undefined;
                return lease?.dispose();
            },
            () => this.#reverseCredentials?.stopInviteCleanup(),
            () => this.#internalControlEndpoint.close(),
            () => this.#transport.close(),
            () => this.#web.stopHost(),
            () => this.#web.stop(),
            () => this.#mcp.stop(),
            () => this.#http.close(),
            () => this.#reverseIngress?.stop(),
            () => this.#routes.dispose(),
            () => this.#socketListener.removeEndpoint(),
        ];
        for (const step of steps) {
            try {
                await step();
            } catch (error) {
                failures.push(error);
            }
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, "Control server runtime failed to stop cleanly.");
        }
    }
}
