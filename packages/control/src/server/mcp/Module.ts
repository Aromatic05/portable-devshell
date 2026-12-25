import { join } from "node:path";
import {
    createMcpOAuthOidcDatabase,
    McpServer,
    McpHost,
    type McpAppLeaseSummary,
    type McpHttpAccess,
    type McpOAuthApprovalService,
    type McpOAuthClientSummary,
    type McpOAuthGrantSummary,
    type McpOAuthOidcDatabase,
    type McpOAuth2Config,
    type McpOAuthApprovalConfig,
    type McpOAuthProtectedResource,
} from "@portable-devshell/mcp";
import type {
    ContextTransport,
    ContextRecord,
    ControlConfig,
    Endpoint,
    JsonValue,
} from "@portable-devshell/shared";

import type { InstanceMcpRuntimePort } from "../../instance/Api.js";
import type { ObjectRegistry } from "../../object/Api.js";
import {
    type ToolCallProvenanceApi,
    createToolCallIngressTransport,
    Http,
} from "@portable-devshell/shared";
import type { InstanceRegistry } from "../../instance/Api.js";
import { McpEndpointFactory, McpRuntimeFactory } from "./Runtime.js";
import type { ControlPathHome } from "@portable-devshell/shared";
import type { ToolCallRegistry } from "../../toolcall/Api.js";

interface McpControlModuleOptions {
    config: ControlConfig;
    context: Pick<ContextTransport, "resolve" | "validateForInstance">;
    objectRegistry?: ObjectRegistry;
    contextRecords?: () => Promise<ContextRecord[]>;
    endpoint: Endpoint;
    controlPaths: ControlPathHome;
    factory?: McpRuntimeFactory;
    http: McpHttpAccess;
    instances: InstanceRegistry;
    toolRegistry: ToolCallRegistry;
    requestLogger?: (line: string) => void;
}

export class McpControlModule {
    readonly instancePort: InstanceMcpRuntimePort;
    readonly toolProvenance: ToolCallProvenanceApi;
    #publicBaseUrl?: string;
    #oauthApproval: ControlConfig["mcp"]["oauth2"];
    #host?: McpHost;
    readonly #options: McpControlModuleOptions;
    readonly #factory: McpRuntimeFactory;
    readonly #oauthDbs: readonly McpOAuthOidcDatabase[];
    readonly #runtimeState: McpServer;
    #unsubscribeContexts?: () => void;
    #unsubscribeOAuthRevoked?: () => void;

    constructor(options: McpControlModuleOptions) {
        this.#options = options;
        this.#factory = options.factory ?? new McpRuntimeFactory();
        this.#oauthDbs = [
            createMcpOAuthOidcDatabase(options.controlPaths.oauthDir),
            createMcpOAuthOidcDatabase(join(options.controlPaths.oauthDir, "web")),
        ];
        this.#runtimeState = new McpServer({
            context: options.context,
            endpoint: options.endpoint,
            tools: createToolCallIngressTransport(options.endpoint),
            storageDir: options.controlPaths.oauthDir,
            mcpAppLeaseFile: options.controlPaths.mcpAppLeasesFile,
            toolProvenanceFile: options.controlPaths.toolProvenanceFile,
        });
        if (this.#runtimeState.protocol === undefined)
            throw new Error("MCP protocol provenance runtime is unavailable.");
        this.toolProvenance = this.#runtimeState.protocol.provenance;
        const config = options.config;
        this.#oauthApproval = config.mcp.oauth2;
        this.#publicBaseUrl = config.mcp.publicBaseUrl;
        const endpointFactory = new McpEndpointFactory();
        this.instancePort = {
            registerInstance: (instance, auth) => {
                const descriptor = options.instances.get(instance);
                if (descriptor === undefined) return;
                this.#host?.registerInstance(endpointFactory.map(descriptor, auth));
            },
            unregisterInstance: (instance) => {
                this.#host?.unregisterInstance(instance);
            },
            retireMcpApp: async (instance) => {
                if (this.#host !== undefined) await this.#host.retireMcpApp(instance);
                else await this.#runtimeState.app.revokeInstance(instance);
            },
        };
        this.#host = this.#wireHost(config);
        this.#subscribeContexts();
        this.#bindHostOAuthRevocation(this.#host);
    }

    get host(): McpHost | undefined {
        return this.#host;
    }

    get oauthApproval(): ControlConfig["mcp"]["oauth2"] {
        return this.#oauthApproval;
    }

    get publicBaseUrl(): string | undefined {
        return this.#publicBaseUrl;
    }

    async listMcpAppLeases(): Promise<readonly McpAppLeaseSummary[]> {
        return await this.#runtimeState.app.listLeases();
    }

    async revokeMcpAppLease(target: {
        readonly ctxId?: string;
        readonly instance?: string;
    }): Promise<{ readonly count: number; readonly revoked: boolean }> {
        return await this.#runtimeState.app.revokeLease(target);
    }

    async listOAuthClients(): Promise<readonly McpOAuthClientSummary[]> {
        const lists = await Promise.all(this.#oauthDbs.map((db) => db.listClients()));
        const byId = new Map<string, McpOAuthClientSummary>();
        for (const entries of lists) {
            for (const entry of entries) {
                if (!byId.has(entry.clientId)) byId.set(entry.clientId, entry);
            }
        }
        return [...byId.values()].sort((a, b) => a.clientId.localeCompare(b.clientId));
    }

    async listOAuthGrants(): Promise<readonly McpOAuthGrantSummary[]> {
        const lists = await Promise.all(this.#oauthDbs.map((db) => db.listGrants()));
        const byId = new Map<string, McpOAuthGrantSummary>();
        for (const entries of lists) {
            for (const entry of entries) {
                if (!byId.has(entry.grantId)) byId.set(entry.grantId, entry);
            }
        }
        return [...byId.values()].sort((a, b) => a.grantId.localeCompare(b.grantId));
    }

    async revokeOAuthGrant(grantId: string): Promise<boolean> {
        const results = await Promise.all(this.#oauthDbs.map((db) => db.revokeGrant(grantId)));
        const revoked = results.some(Boolean);
        if (revoked) {
            this.#options.objectRegistry?.bumpPolicyEpoch({
                kind: "policy",
                path: "/auth/oauth/grants",
                removed: true,
            });
        }
        return revoked;
    }

    async replaceMcpHost(
        previousConfig: ControlConfig,
        config: ControlConfig,
    ): Promise<McpHost | undefined> {
        const next = this.#wireHost(config);
        const previous = this.#host;
        const sameEndpointAsPrevious =
            previous !== undefined && Http.sameEndpoint(previousConfig.mcp, config.mcp);
        try {
            if (sameEndpointAsPrevious) await this.stopHost(previous);
            if (next !== undefined) await this.#startHost(next);
        } catch (error) {
            const rollbackFailures: unknown[] = [];
            if (next !== undefined) {
                await next.dispose().catch((cleanupError) => rollbackFailures.push(cleanupError));
            }
            if (sameEndpointAsPrevious) {
                await this.#startHost(previous).catch((rollbackError) =>
                    rollbackFailures.push(rollbackError),
                );
            }
            if (rollbackFailures.length > 0) {
                throw new AggregateError(
                    [error, ...rollbackFailures],
                    "MCP host replacement failed and rollback was incomplete.",
                );
            }
            throw error;
        }
        this.#host = next;
        this.#bindHostOAuthRevocation(next);
        this.#oauthApproval = config.mcp.oauth2;
        this.#publicBaseUrl = config.mcp.enabled ? config.mcp.publicBaseUrl : undefined;
        return previous;
    }

    async restoreMcpHost(host: McpHost | undefined, config: ControlConfig): Promise<void> {
        const current = this.#host;
        this.#host = host;
        this.#bindHostOAuthRevocation(host);
        this.#oauthApproval = config.mcp.oauth2;
        this.#publicBaseUrl = config.mcp.enabled ? config.mcp.publicBaseUrl : undefined;
        const failures: unknown[] = [];
        if (current !== undefined && current !== host) {
            await this.stopHost(current).catch((error) => failures.push(error));
            if (current instanceof McpHost)
                await current.dispose().catch((error) => failures.push(error));
        }
        if (host !== undefined) await this.#startHost(host).catch((error) => failures.push(error));
        if (failures.length > 0) {
            throw new AggregateError(failures, "MCP host rollback was incomplete.");
        }
    }

    oauthResource(
        config: McpOAuth2Config,
        publicBaseUrl: string,
        storageDir: string,
        approval: McpOAuthApprovalConfig,
        trustProxy: boolean,
    ): McpOAuthProtectedResource {
        return this.#runtimeState.oauth.resource(
            config,
            publicBaseUrl,
            storageDir,
            approval,
            trustProxy,
        );
    }

    get oauthApprovals(): McpOAuthApprovalService | undefined {
        return this.#runtimeState.oauthApprovals;
    }

    status(): JsonValue {
        if (this.#host === undefined) {
            return {
                running: false,
                reason: "MCP runtime is disabled.",
            };
        }
        return (
            (this.#host as unknown as { status(): JsonValue } | undefined)?.status() ?? {
                running: false,
                reason: "MCP runtime is disabled.",
            }
        );
    }

    #bindHostOAuthRevocation(host: McpHost | undefined): void {
        this.#unsubscribeOAuthRevoked?.();
        this.#unsubscribeOAuthRevoked = undefined;
        const registry = this.#options.objectRegistry;
        if (registry === undefined || host?.oauthProtectedResource === undefined) return;
        this.#unsubscribeOAuthRevoked = host.oauthProtectedResource.onAccessRevoked(() => {
            registry.bumpPolicyEpoch({
                kind: "policy",
                path: "/auth/oauth/grants",
                removed: true,
            });
        });
    }

    #subscribeContexts(): void {
        if (this.#unsubscribeContexts !== undefined) return;
        this.#unsubscribeContexts = this.#options.objectRegistry?.onChange((event) => {
            if (
                event.kind !== "context" ||
                typeof event.detail !== "object" ||
                event.detail === null ||
                Array.isArray(event.detail)
            )
                return;
            const terminal = event.detail.terminalCtxIds;
            if (!Array.isArray(terminal)) return;
            for (const ctxId of terminal) {
                if (typeof ctxId === "string") this.#runtimeState.app.onContextTerminated(ctxId);
            }
        });
    }

    async start(): Promise<void> {
        this.#subscribeContexts();
        try {
            await this.#runtimeState.app.initialize();
            await this.#runtimeState.app.flushContextCleanup().catch((error) => {
                console.warn("MCP App startup Context cleanup deferred:", error);
            });
            if (this.#options.contextRecords !== undefined)
                await this.#runtimeState.app.reconcileContexts(
                    await this.#options.contextRecords(),
                );
        } catch (error) {
            console.warn("MCP App state unavailable; core MCP will continue:", error);
        }
        if (this.#host !== undefined) await this.#startHost(this.#host);
    }

    #wireHost(config: ControlConfig): McpHost | undefined {
        return this.#factory.wire(config, this.#options.instances, {
            storageDir: this.#options.controlPaths.oauthDir,
            runtimeState: this.#runtimeState,
            http: this.#options.http,
            toolProvenance: this.toolProvenance,
            toolSource: this.#options.toolRegistry,
            requestLogger: this.#options.requestLogger,
            mcpAppLeaseFile: this.#options.controlPaths.mcpAppLeasesFile,
        });
    }

    // Physical HTTP listening is controlled by ControlServer through this module.
    async #startHost(host: Pick<McpHost, "start" | "stop">): Promise<void> {
        if (!(host instanceof McpHost)) {
            await host.start();
            return;
        }
        try {
            await host.prepare();
            await host.server.start();
        } catch (error) {
            host.retire();
            throw error;
        }
    }

    async stopHost(host: Pick<McpHost, "start" | "stop">): Promise<void> {
        if (!(host instanceof McpHost)) {
            await host.stop();
            return;
        }
        host.retire();
        await host.server.stop();
    }

    async stop(): Promise<void> {
        this.#unsubscribeContexts?.();
        this.#unsubscribeContexts = undefined;
        this.#unsubscribeOAuthRevoked?.();
        this.#unsubscribeOAuthRevoked = undefined;
        const failures: unknown[] = [];
        await this.#runtimeState.app.flushContextCleanup().catch((error) => {
            console.warn("MCP App shutdown Context cleanup deferred:", error);
        });
        if (this.#host !== undefined) {
            if (this.#host instanceof McpHost) {
                this.#host.retire();
                await this.#host
                    .drain({ timeoutMs: 5_000, force: true })
                    .catch((error) => failures.push(error));
            }
            await this.stopHost(this.#host).catch((error) => failures.push(error));
            if (this.#host instanceof McpHost)
                await this.#host.dispose().catch((error) => failures.push(error));
        }
        await this.#runtimeState.close().catch((error) => failures.push(error));
        if (failures.length > 0) {
            throw new AggregateError(failures, "MCP module shutdown failed.");
        }
    }
}
