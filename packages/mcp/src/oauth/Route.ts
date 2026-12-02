import express, { type Express, type RequestHandler } from "express";
import type { McpHttpRoute } from "../server/Api.js";
import type { OAuthProtectedResourceMetadata } from "@modelcontextprotocol/server";
import type { McpOAuth2Config, McpOAuthApprovalConfig } from "./Config.js";
import { McpOAuthApprovalService } from "./interaction/Approval.js";
import { McpOAuthInteraction } from "./interaction/Interaction.js";
import {
    McpOAuthProviderRuntime,
    type McpOAuthAccessRevocation,
    type McpOAuthAccessTokenVerification,
} from "./provider/Provider.js";

export interface McpOAuthProtectedResourceOptions {
    approval?: McpOAuthApprovalConfig;
    approvals?: McpOAuthApprovalService;
    trustProxy?: boolean;
}

export class McpOAuthProtectedResource {
    readonly #approvals: McpOAuthApprovalService;
    readonly #interaction: McpOAuthInteraction;
    readonly #runtime: McpOAuthProviderRuntime;

    constructor(
        config: McpOAuth2Config,
        publicBaseUrl: string,
        storageDir: string,
        options: McpOAuthProtectedResourceOptions = {},
    ) {
        this.#approvals =
            options.approvals ?? new McpOAuthApprovalService(storageDir);
        this.#runtime = new McpOAuthProviderRuntime({
            approvals: this.#approvals,
            config,
            publicBaseUrl,
            storageDir,
            trustProxy: options.trustProxy,
        });
        this.#interaction = new McpOAuthInteraction({
            accountId: this.#runtime.accountId,
            approval: options.approval ?? { mode: "tui" },
            approvals: this.#approvals,
            basePath: this.#runtime.basePath,
            provider: async () => {
                await this.#runtime.warmup();
                return this.#runtime.provider;
            },
        });
    }

    get approvals(): McpOAuthApprovalService {
        return this.#approvals;
    }

    get issuerUrl(): URL {
        return this.#runtime.issuerUrl;
    }

    registerResource(resourceServerUrl: URL, config: McpOAuth2Config): () => void {
        return this.#runtime.registerResource(resourceServerUrl, config);
    }

    /** Provision an embedded Control Web client without exposing public DCR. */
    async registerFirstPartyWebClient(
        redirectUri: string,
        requiredScopes: readonly string[],
    ): Promise<string> {
        return await this.#runtime.registerFirstPartyWebClient(redirectUri, requiredScopes);
    }

    onAccessRevoked(
        listener: (revocation: McpOAuthAccessRevocation) => void,
    ): () => void {
        return this.#runtime.onAccessRevoked(listener);
    }

    async verifyAccessToken(
        resourceServerUrl: URL,
        token: string,
    ): Promise<McpOAuthAccessTokenVerification> {
        return await this.#runtime.verifyAccessToken(resourceServerUrl, token);
    }

    async warmup(): Promise<void> {
        await this.#runtime.warmup();
    }

    async prepareApprovals(): Promise<void> {
        await this.#runtime.prepareApprovals();
    }

    install(app: Express): void {
        this.#interaction.install(app);
        this.#installProvider(app);
    }

    /** Mount OAuth's own application on an injected HTTP route port. */
    attach(http: Pick<McpHttpRoute, "registerMiddleware">): () => void {
        const app = express();
        this.install(app);
        return http.registerMiddleware("/", (request, response, next) => {
            app(request as Parameters<Express>[0], response as Parameters<Express>[1], next);
        });
    }

    protectedResourceMetadataHandler(
        resourceServerUrl: URL,
        config?: McpOAuth2Config,
    ): RequestHandler {
        return this.#runtime.protectedResourceMetadataHandler(
            resourceServerUrl,
            config,
        );
    }

    protectedResourceMetadata(
        resourceServerUrl: URL,
        config?: McpOAuth2Config,
    ): OAuthProtectedResourceMetadata {
        return this.#runtime.protectedResourceMetadata(
            resourceServerUrl,
            config,
        );
    }

    requestAuthHandler(
        resourceServerUrl: URL,
        config?: McpOAuth2Config,
    ): RequestHandler {
        return this.#runtime.requestAuthHandler(resourceServerUrl, config);
    }

    #installProvider(app: Express): void {
        app.use(async (request, response, next) => {
            if (!this.#shouldHandleRequest(request.url)) {
                next();
                return;
            }
            await this.#runtime.warmup();
            this.#ensureOfflineConsent(request);
            await this.#runtime.provider.callback()(request, response);
        });
    }

    #ensureOfflineConsent(request: { url?: string }): void {
        const current = new URL(request.url ?? "/", "http://127.0.0.1");
        if (current.pathname !== `${this.#runtime.basePath}/authorize`) return;
        const scopes = new Set(
            (current.searchParams.get("scope") ?? "")
                .split(/\s+/u)
                .filter(Boolean),
        );
        if (!scopes.has("offline_access")) return;
        const prompts = new Set(
            (current.searchParams.get("prompt") ?? "")
                .split(/\s+/u)
                .filter(Boolean),
        );
        if (prompts.has("consent")) return;
        prompts.add("consent");
        current.searchParams.set("prompt", [...prompts].join(" "));
        request.url = `${current.pathname}${current.search}`;
    }

    #shouldHandleRequest(requestUrl: string | undefined): boolean {
        return this.#runtime.shouldHandleProviderPath(
            this.#requestPathname(requestUrl),
        );
    }

    #requestPathname(requestUrl: string | undefined): string {
        return new URL(requestUrl ?? "/", "http://127.0.0.1").pathname;
    }
}
