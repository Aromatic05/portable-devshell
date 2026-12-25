import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
    type McpOAuthProtectedResource,
    type McpOAuth2Config,
    type McpOAuthApprovalConfig,
    type McpHost,
} from "@portable-devshell/mcp";
import { ControlHttpServer } from "../http/index.js";
import type { ControlHttpLease as HttpHost } from "../http/Api.js";
import {
    buildMobilePairUri,
    controlErrorCodes,
    controlRemoteRpcPath,
    controlWebBasePath,
    createRemoteError,
    type ControlConfig,
    type ControlMobilePairResult,
    type ControlMobilePairUrlSource,
    type ControlNetworkConfig,
    type ControlWebAuthConfig,
    Http,
} from "@portable-devshell/shared";

const DEFAULT_WEBRTC_STUN_SERVERS = ["stun:stun.cloudflare.com:3478"] as const;

export const resolveControlWebAssetsDirectory = (): string =>
    fileURLToPath(new URL("../../../../web/dist/", import.meta.url));

import type { ExtensionRuntime } from "../../extension/Api.js";
import type { ObjectRegistry } from "../../object/Api.js";
import { toMcpOAuthApprovalConfig } from "../mcp/Runtime.js";
import type { ControlTransportListener } from "../transport/channel/Listener.js";
import { ControlWebSocketAccessService } from "./auth/Access.js";
import { ControlWebOAuthFlow } from "./auth/OAuth.js";
import { ControlWebSessionService } from "./auth/Session.js";
import { ControlWebSocketListener } from "./Socket.js";
import { ExtensionWebGateway } from "./extension/application/Gateway.js";

export interface ControlWebTransportPort {
    replaceListener(
        previous: ControlTransportListener,
        next: ControlTransportListener,
    ): Promise<void>;
}

interface ControlWebRuntimeOptions {
    config: ControlConfig;
    extensions: ExtensionRuntime;
    homeDirectory?: string;
    http: ControlHttpServer;
    mcp: {
        readonly host?: Pick<McpHost, "oauthProtectedResource" | "server"> &
            Partial<Pick<McpHost, "status">>;
        readonly oauthApproval: ControlConfig["mcp"]["oauth2"];
        readonly publicBaseUrl?: string;
        oauthResource(
            config: McpOAuth2Config,
            publicBaseUrl: string,
            storageDir: string,
            approval: McpOAuthApprovalConfig,
            trustProxy: boolean,
        ): McpOAuthProtectedResource;
    };
    oauthDirectory: string;
    objectRegistry?: ObjectRegistry;
}

interface WebRuntimeGeneration {
    flow?: ControlWebOAuthFlow;
    host: HttpHost;
    listener: ControlWebSocketListener;
    sessions: ControlWebSessionService;
    unsubscribeRevocations: () => void;
}

export class ControlWebRuntime {
    readonly #options: ControlWebRuntimeOptions;
    #auth!: ControlWebAuthConfig;
    #mcpSharesListener!: boolean;
    #enabled!: boolean;
    #flow?: ControlWebOAuthFlow;
    #flowUninstall?: () => void;
    #host?: HttpHost;
    #listener?: ControlWebSocketListener;
    #sessions?: ControlWebSessionService;
    #unsubscribeRevocations?: () => void;
    #network?: ControlNetworkConfig;
    #publicBaseUrl?: string;
    #webConfig!: ControlConfig["web"];
    #mcpConfig!: ControlConfig["mcp"];
    #trustProxy!: boolean;

    constructor(options: ControlWebRuntimeOptions) {
        this.#options = options;
        this.#applyConfig(options.config);
        this.#host = this.#createHost(options.config);
        const runtime = this.#create();
        this.#flow = runtime?.flow;
        this.#listener = runtime?.listener;
        this.#sessions = runtime?.sessions;
        this.#unsubscribeRevocations = runtime?.unsubscribeRevocations;
    }

    get listener(): ControlWebSocketListener | undefined {
        return this.#listener;
    }

    listSessions(): readonly { readonly expiresAt: string; readonly id: string }[] {
        return this.#sessions?.listSessions() ?? [];
    }

    revokeSession(sessionId: string): boolean {
        return this.#sessions?.revokeSession(sessionId) ?? false;
    }

    listPairCodes(): readonly { readonly expiresAt: string; readonly id: string }[] {
        return this.#sessions?.listPairCodes() ?? [];
    }

    revokePairCode(codeId: string): boolean {
        return this.#sessions?.revokePairCode(codeId) ?? false;
    }

    updateNetwork(network?: ControlNetworkConfig): void {
        this.#network = network;
        this.#listener?.updateWebRtcNetwork({
            excludeInterfaces: network?.excludeInterfaces ?? [],
            iceCandidates: network?.iceCandidates ?? [],
            includeInterfaces: network?.includeInterfaces ?? [],
            udpPortRange:
                network?.udpPortMin !== undefined && network?.udpPortMax !== undefined
                    ? [network.udpPortMin, network.udpPortMax]
                    : undefined,
        });
    }

    inviteLandingUrl(): string | undefined {
        if (!this.#enabled) return undefined;
        return resolveMobilePairWebUrl(
            {
                web: this.#webConfig,
                mcp: { ...this.#mcpConfig, publicBaseUrl: this.#options.mcp.publicBaseUrl },
            },
            this.#publicBaseUrl,
        ).url;
    }

    createMobilePair(config: ControlConfig): ControlMobilePairResult {
        if (!this.#enabled || this.#sessions === undefined) {
            throw createRemoteError({
                code: controlErrorCodes.configValidationFailed,
                message:
                    "Control Web console is disabled. Enable `web.enabled` in config to pair a mobile device.",
                retryable: false,
            });
        }
        const resolved = resolveMobilePairWebUrl(config, this.#publicBaseUrl);
        const authMode = this.#auth.mode;
        const issued = authMode !== "none" ? this.#sessions.issueMobilePairCode() : undefined;
        const pairUri = buildMobilePairUri({
            authMode,
            ...(issued === undefined ? {} : { code: issued.code }),
            url: resolved.url,
        });
        return {
            authMode,
            ...(issued === undefined ? {} : { code: issued.code, expiresAt: issued.expiresAt }),
            pairUri,
            source: resolved.source,
            url: resolved.url,
        };
    }

    async prepare(): Promise<void> {
        await this.#flow?.warmup();
        if (this.#flow !== undefined && this.#host !== undefined) {
            this.#flowUninstall = this.#flow.install(this.#host);
        }
    }

    async startHost(): Promise<void> {
        if (this.#host !== undefined) {
            await this.#host.start();
        }
    }

    async stopHost(): Promise<void> {
        if (this.#host !== undefined) {
            await this.#host.stop();
        }
    }

    stop(): void {
        const failures: unknown[] = [];
        try {
            this.#flowUninstall?.();
        } catch (error) {
            failures.push(error);
        }
        try {
            this.#flow?.close();
        } catch (error) {
            failures.push(error);
        }
        this.#unsubscribeRevocations?.();
        this.#unsubscribeRevocations = undefined;
        this.#flow = undefined;
        this.#flowUninstall = undefined;
        if (failures.length > 0) throw new AggregateError(failures, "Web OAuth cleanup failed.");
    }

    async replace(
        previousConfig: ControlConfig,
        nextConfig: ControlConfig,
        transport: ControlWebTransportPort,
    ): Promise<void> {
        const previousHost = await this.#replaceHost(previousConfig, nextConfig);
        const previousListener = this.#listener;
        const previousFlow = this.#flow;
        const previousFlowUninstall = this.#flowUninstall;
        const previousUnsubscribeRevocations = this.#unsubscribeRevocations;
        let previousFlowRemoved = false;
        let nextRuntime: WebRuntimeGeneration | undefined;
        let nextFlowUninstall: (() => void) | undefined;
        try {
            nextRuntime = this.#create();
            if (previousListener === undefined || nextRuntime === undefined) {
                throw new Error("Web listener hot replacement requires Web to remain enabled.");
            }
            await nextRuntime.flow?.warmup();
            if (previousFlowUninstall !== undefined) {
                previousFlowUninstall();
                previousFlowRemoved = true;
            }
            nextFlowUninstall = nextRuntime.flow?.install(nextRuntime.host);
            await transport.replaceListener(previousListener, nextRuntime.listener);
            this.#listener = nextRuntime.listener;
            this.#sessions = nextRuntime.sessions;
            this.#flow = nextRuntime.flow;
            this.#flowUninstall = nextFlowUninstall;
            this.#unsubscribeRevocations = nextRuntime.unsubscribeRevocations;
            previousUnsubscribeRevocations?.();
            if (previousHost !== undefined && previousHost !== this.#host) {
                await previousHost.dispose().catch(reportRetiredWebHostFailure);
            }
            try {
                previousFlow?.close();
            } catch (error) {
                reportRetiredWebHostFailure(error);
            }
        } catch (error) {
            const rollbackFailures: unknown[] = [];
            try {
                nextRuntime?.unsubscribeRevocations();
            } catch (rollbackError) {
                rollbackFailures.push(rollbackError);
            }
            try {
                nextFlowUninstall?.();
            } catch (rollbackError) {
                rollbackFailures.push(rollbackError);
            }
            try {
                nextRuntime?.flow?.close();
            } catch (rollbackError) {
                rollbackFailures.push(rollbackError);
            }
            await this.#restoreHost(previousHost, previousConfig).catch((rollbackError) => {
                rollbackFailures.push(rollbackError);
            });
            this.#listener = previousListener;
            this.#flow = previousFlow;
            if (previousFlowRemoved && previousFlow !== undefined && this.#host !== undefined) {
                try {
                    await previousFlow.warmup();
                    this.#flowUninstall = previousFlow.install(this.#host);
                } catch (rollbackError) {
                    rollbackFailures.push(rollbackError);
                }
            } else {
                this.#flowUninstall = previousFlowUninstall;
            }
            if (rollbackFailures.length > 0) {
                throw new AggregateError(
                    [error, ...rollbackFailures],
                    "Web hot replacement failed and runtime rollback was incomplete.",
                );
            }
            throw error;
        }
    }

    #create(): WebRuntimeGeneration | undefined {
        const http = this.#host;
        if (http === undefined || !this.#enabled) return undefined;
        const basePath = controlWebBasePath(this.#publicBaseUrl);
        const secureCookie = this.#publicBaseUrl?.startsWith("https://") ?? false;
        const sessions = new ControlWebSessionService({
            auth: this.#auth,
            basePath,
            secureCookie,
            storageFile: join(this.#options.oauthDirectory, "web-sessions.json"),
        });
        const flow = this.#createOAuthFlow(http, basePath, secureCookie, sessions);
        const registry = this.#options.objectRegistry;
        const unsubscribeSessionRevoked =
            registry === undefined
                ? undefined
                : sessions.onRevoked(() => {
                      registry.bumpPolicyEpoch({
                          kind: "policy",
                          path: "/auth/web/sessions",
                          removed: true,
                      });
                  });
        const unsubscribeOAuthRevoked =
            registry === undefined || flow === undefined
                ? undefined
                : flow.onAccessRevoked(() => {
                      registry.bumpPolicyEpoch({
                          kind: "policy",
                          path: "/auth/oauth/grants",
                          removed: true,
                      });
                  });
        const access = new ControlWebSocketAccessService({
            sessions,
            ...(flow === undefined
                ? {}
                : {
                      onBearerRevoked: (listener) => flow.onAccessRevoked(listener),
                      verifyBearer: async (token: string) => await flow.verifyAccessToken(token),
                  }),
        });
        return {
            ...(flow === undefined ? {} : { flow }),
            host: http,
            listener: new ControlWebSocketListener({
                access,
                assetDirectory: resolveControlWebAssetsDirectory(),
                basePath,
                http,
                ...(this.#publicBaseUrl === undefined
                    ? {}
                    : { publicBaseUrl: this.#publicBaseUrl }),
                remotePath: controlRemoteRpcPath(this.#publicBaseUrl),
                routeInstaller: (host, webSessions) =>
                    new ExtensionWebGateway({
                        basePath: `${basePath}/extensions`,
                        extensions: this.#options.extensions,
                        loginPath: `${basePath}/`,
                        ...(this.#publicBaseUrl === undefined
                            ? {}
                            : { publicBaseUrl: this.#publicBaseUrl }),
                        trustProxy: this.#trustProxy,
                    }).install(host, webSessions),
                sessions,
                trustProxy: this.#trustProxy,
                webrtc: {
                    enabled: this.#network?.direct !== false,
                    excludeInterfaces: this.#network?.excludeInterfaces ?? [],
                    ...(this.#options.homeDirectory === undefined
                        ? {}
                        : { homeDirectory: this.#options.homeDirectory }),
                    iceCandidates: this.#network?.iceCandidates ?? [],
                    includeInterfaces: this.#network?.includeInterfaces ?? [],
                    stunServers:
                        (this.#network?.stunServers.length ?? 0) > 0
                            ? [...this.#network!.stunServers]
                            : [...DEFAULT_WEBRTC_STUN_SERVERS],
                    ...(this.#network?.udpPortMin !== undefined &&
                    this.#network?.udpPortMax !== undefined
                        ? {
                              udpPortRange: [
                                  this.#network.udpPortMin,
                                  this.#network.udpPortMax,
                              ] as const,
                          }
                        : {}),
                },
            }),
            sessions,
            unsubscribeRevocations: () => {
                unsubscribeSessionRevoked?.();
                unsubscribeOAuthRevoked?.();
            },
        };
    }

    #createHost(config: ControlConfig): HttpHost | undefined {
        if (!config.web.enabled) return undefined;
        return this.#options.http.acquire({
            listenHost: config.web.listenHost,
            listenPort: config.web.listenPort,
        });
    }

    #createOAuthFlow(
        http: HttpHost,
        basePath: string,
        secureCookie: boolean,
        sessions: ControlWebSessionService,
    ): ControlWebOAuthFlow | undefined {
        const publicBaseUrl = this.#publicBaseUrl;
        if (this.#auth.mode !== "oauth2" || publicBaseUrl === undefined) return undefined;

        const mcpHost = this.#options.mcp.host;
        let sameMcpOrigin = false;
        if (this.#options.mcp.publicBaseUrl !== undefined) {
            try {
                sameMcpOrigin =
                    new URL(publicBaseUrl).origin ===
                    new URL(this.#options.mcp.publicBaseUrl).origin;
            } catch {
                sameMcpOrigin = false;
            }
        }
        const reused = sameMcpOrigin ? mcpHost?.oauthProtectedResource : undefined;
        const providerConfig = {
            documentationUrl: this.#auth.oauth2.documentationUrl,
            requiredScopes: [...this.#auth.oauth2.requiredScopes],
            resourceName: this.#auth.oauth2.resourceName,
        };
        const protectedResource =
            reused ??
            this.#options.mcp.oauthResource(
                providerConfig,
                new URL(publicBaseUrl).origin,
                this.#options.oauthDirectory,
                toMcpOAuthApprovalConfig(this.#options.mcp.oauthApproval),
                this.#trustProxy,
            );

        return new ControlWebOAuthFlow({
            basePath,
            config: providerConfig,
            installProvider:
                reused === undefined ||
                !this.#mcpSharesListener ||
                mcpHost?.status?.().authMode !== "oauth2",
            ownsProvider: reused === undefined,
            protectedResource,
            publicBaseUrl,
            secureCookie,
            sessions,
        });
    }

    async #replaceHost(
        previousConfig: ControlConfig,
        config: ControlConfig,
    ): Promise<HttpHost | undefined> {
        const previous = this.#host;
        const next = this.#createHost(config);
        const same =
            previous !== undefined &&
            next !== undefined &&
            next !== previous &&
            Http.sameEndpoint(previousConfig.web, config.web);
        try {
            if (same) await previous.stop();
            if (next !== undefined && next !== previous) {
                await next.start();
            }
        } catch (error) {
            const rollbackFailures: unknown[] = [];
            await next?.dispose().catch((cleanupError) => rollbackFailures.push(cleanupError));
            if (same)
                await previous
                    .start()
                    .catch((rollbackError) => rollbackFailures.push(rollbackError));
            if (rollbackFailures.length > 0)
                throw new AggregateError(
                    [error, ...rollbackFailures],
                    "Web host replacement failed and rollback was incomplete.",
                );
            throw error;
        }
        this.#applyConfig(config);
        this.#host = next;
        return previous;
    }

    async #restoreHost(host: HttpHost | undefined, config: ControlConfig): Promise<void> {
        const current = this.#host;
        this.#applyConfig(config);
        this.#host = host;
        const failures: unknown[] = [];
        if (current !== undefined && current !== host) {
            await current.dispose().catch((error) => failures.push(error));
        }
        if (host !== undefined) {
            await host.start().catch((error) => failures.push(error));
        }
        if (failures.length > 0)
            throw new AggregateError(failures, "Web Host rollback was incomplete.");
    }

    #applyConfig(config: ControlConfig): void {
        this.#webConfig = config.web;
        this.#mcpConfig = config.mcp;
        this.#mcpSharesListener = config.mcp.enabled && Http.sameEndpoint(config.mcp, config.web);
        this.#auth = config.web.auth;
        this.#enabled = config.web.enabled;
        this.#network = config.network;
        this.#publicBaseUrl = config.web.enabled ? config.web.publicBaseUrl : undefined;
        const host = config.web.listenHost
            .trim()
            .toLowerCase()
            .replace(/^\[|\]$/gu, "");
        this.#trustProxy =
            host === "127.0.0.1" ||
            host === "::1" ||
            host === "localhost" ||
            host.startsWith("127.");
    }
}

function reportRetiredWebHostFailure(error: unknown): void {
    console.warn(error instanceof Error ? error : new Error(String(error)));
}

export function resolveMobilePairWebUrl(
    config: Pick<ControlConfig, "mcp" | "web">,
    runtimePublicBaseUrl?: string,
): { source: ControlMobilePairUrlSource; url: string } {
    const basePath = controlWebBasePath(
        normalizeNonEmptyUrl(runtimePublicBaseUrl ?? config.web.publicBaseUrl),
    );
    const webPublic = normalizeNonEmptyUrl(config.web.publicBaseUrl ?? runtimePublicBaseUrl);
    if (webPublic !== undefined && !isLocalHostUrl(webPublic)) {
        return { source: "public", url: formatWebConsoleUrl(webPublic, basePath) };
    }
    if (config.mcp.enabled && Http.sameEndpoint(config.mcp, config.web)) {
        const mcpPublic = normalizeNonEmptyUrl(config.mcp.publicBaseUrl);
        if (mcpPublic !== undefined && !isLocalHostUrl(mcpPublic)) {
            return { source: "public", url: formatWebConsoleUrl(mcpPublic, basePath) };
        }
    }
    const listenHost = config.web.listenHost.trim().replace(/^\[|\]$/gu, "");
    const listenPort = config.web.listenPort;
    if (listenHost === "0.0.0.0" || listenHost === "::" || listenHost === "") {
        const lanIp = findPrimaryLanIpv4();
        if (lanIp !== undefined) {
            return {
                source: "lan",
                url: formatWebConsoleUrl(`http://${lanIp}:${listenPort}`, basePath),
            };
        }
    } else if (!isLoopbackHost(listenHost)) {
        const hostFormatted = listenHost.includes(":") ? `[${listenHost}]` : listenHost;
        return {
            source: "lan",
            url: formatWebConsoleUrl(`http://${hostFormatted}:${listenPort}`, basePath),
        };
    }
    const fallbackOrigin = webPublic ?? `http://127.0.0.1:${listenPort}`;
    return {
        source: "local",
        url: formatWebConsoleUrl(fallbackOrigin, basePath),
    };
}

function normalizeNonEmptyUrl(raw: string | undefined): string | undefined {
    const trimmed = raw?.trim();
    if (trimmed === undefined || trimmed.length === 0) return undefined;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
        return parsed.toString();
    } catch {
        return undefined;
    }
}

function isLocalHostUrl(url: string): boolean {
    try {
        return isLoopbackHost(new URL(url).hostname);
    } catch {
        return true;
    }
}

function isLoopbackHost(host: string): boolean {
    const normalized = host
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/gu, "");
    return (
        normalized === "127.0.0.1" ||
        normalized === "::1" ||
        normalized === "localhost" ||
        normalized === "0.0.0.0" ||
        normalized === "::" ||
        normalized.startsWith("127.")
    );
}

function formatWebConsoleUrl(baseUrl: string, basePath: string): string {
    const parsed = new URL(baseUrl);
    const cleanBase = basePath.endsWith("/") ? basePath : `${basePath}/`;
    parsed.pathname = cleanBase;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
}

function findPrimaryLanIpv4(): string | undefined {
    const interfaces = networkInterfaces();
    const candidates: string[] = [];
    for (const entries of Object.values(interfaces)) {
        if (entries === undefined) continue;
        for (const entry of entries) {
            if (entry.internal) continue;
            if (entry.family !== "IPv4") continue;
            if (entry.address.startsWith("169.254.")) continue;
            candidates.push(entry.address);
        }
    }
    // Prefer RFC1918 LAN or CGNAT (Tailscale 100.64/10) addresses deterministically
    return (
        candidates.find((ip) => ip.startsWith("192.168.")) ??
        candidates.find((ip) => ip.startsWith("10.")) ??
        candidates.find((ip) => ip.startsWith("172.")) ??
        candidates.find((ip) => ip.startsWith("100.")) ??
        candidates[0]
    );
}
