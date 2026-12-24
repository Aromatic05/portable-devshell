import {
    Protocol,
    type ContextRecord,
    type ContextTransport,
    type Endpoint,
} from "@portable-devshell/shared";
import type { AddressInfo } from "node:net";
import { createMcpContextSelector } from "../protocol/Public.js";
import type { McpEndpointCallContext } from "../protocol/Api.js";
import { McpAppActionStore } from "./ActionStore.js";
import { McpAppLeaseStore, type McpAppLeaseSummary } from "./app/Lease.js";
import { McpAppPresenceStore } from "./app/Presence.js";
import { createMcpAppViewModel } from "./ViewModel.js";
import { McpAppRoute } from "./Route.js";
import type { McpHttpRoute } from "../server/Api.js";

/** Owner for MCP App capabilities, durable action receipts, and presentation state. */
export class McpAppRuntime {
    readonly leases: McpAppLeaseStore;
    readonly actions: McpAppActionStore;
    readonly presence = new McpAppPresenceStore();
    readonly view?: ReturnType<typeof createMcpAppViewModel>;
    readonly #routes = new Map<McpHttpRoute, McpAppRoute>();
    #initializePromise?: Promise<void>;
    readonly #pendingContextCleanup = new Set<string>();
    #contextCleanup?: Promise<void>;
    #cleanupRetry?: ReturnType<typeof setTimeout>;
    #cleanupRetryCount = 0;
    #closed = false;

    constructor(options: { filePath?: string; endpoint?: Endpoint }) {
        this.leases = new McpAppLeaseStore({ filePath: options.filePath });
        this.actions = new McpAppActionStore({
            filePath: options.filePath === undefined ? undefined : `${options.filePath}.actions`,
        });
        this.view =
            options.endpoint === undefined
                ? undefined
                : createMcpAppViewModel(options.endpoint, this.actions);
    }

    /** One App Domain owns the Live Route for every attached HTTP host generation. */
    attachHost(
        host: McpHttpRoute,
        contexts: Pick<ContextTransport, "validateForInstance">,
        publicBaseUrl?: string,
    ): McpAppRoute {
        let route = this.#routes.get(host);
        if (route === undefined) {
            route = new McpAppRoute(host, this, contexts, publicBaseUrl);
            this.#routes.set(host, route);
        }
        return route;
    }

    detachHost(host: McpHttpRoute): void {
        this.#routes.get(host)?.close();
        this.#routes.delete(host);
    }

    async close(): Promise<void> {
        this.#closed = true;
        if (this.#cleanupRetry !== undefined) clearTimeout(this.#cleanupRetry);
        const failures: unknown[] = [];
        for (const host of [...this.#routes.keys()]) {
            try {
                this.detachHost(host);
            } catch (error) {
                failures.push(error);
            }
        }
        this.presence.close();
        await this.flushContextCleanup().catch((error) => {
            // Context revocation can be retried from durable credentials on
            // next startup; do not reject the shutdown of the whole Control.
            console.warn("MCP App shutdown cleanup deferred:", error);
        });
        if (failures.length > 0)
            throw new AggregateError(failures, "MCP App shutdown cleanup failed");
    }

    async listLeases(): Promise<readonly McpAppLeaseSummary[]> {
        await this.initialize();
        return await this.leases.list();
    }

    async revokeLease(target: {
        readonly ctxId?: string;
        readonly instance?: string;
    }): Promise<{ readonly count: number; readonly revoked: boolean }> {
        await this.initialize();
        const count = await this.leases.revoke(target);
        if (target.ctxId !== undefined && target.instance !== undefined) {
            for (const route of this.#routes.values()) {
                try {
                    route.revokeContext(target.ctxId, target.instance);
                } catch {
                    /* isolate live route cleanup */
                }
            }
            this.presence.revoke(target.instance, target.ctxId);
        } else if (target.ctxId !== undefined) {
            for (const route of this.#routes.values()) {
                try {
                    route.revokeContext(target.ctxId);
                } catch {
                    /* isolate live route cleanup */
                }
            }
            this.presence.revokeContext(target.ctxId);
        } else if (target.instance !== undefined) {
            for (const route of this.#routes.values()) {
                try {
                    route.revokeInstance(target.instance);
                } catch {
                    /* isolate live route cleanup */
                }
            }
            this.presence.revokeInstance(target.instance);
        }
        return { count, revoked: count > 0 };
    }

    /** Control reports terminal Contexts; only App owns durable cleanup and retry. */
    onContextTerminated(ctxId: string): void {
        for (const route of this.#routes.values()) {
            try {
                route.revokeContext(ctxId);
            } catch (error) {
                console.warn("MCP App Live Context revocation failed:", error);
            }
        }
        this.presence.revokeContext(ctxId);
        this.#pendingContextCleanup.add(ctxId);
        this.#scheduleContextCleanup();
    }

    async flushContextCleanup(): Promise<void> {
        if (this.#cleanupRetry !== undefined) clearTimeout(this.#cleanupRetry);
        this.#cleanupRetry = undefined;
        await this.#contextCleanup?.catch(() => undefined);
        if (this.#pendingContextCleanup.size === 0) return;
        try {
            await this.#drainContextCleanup();
        } catch (error) {
            this.#scheduleCleanupRetry();
            throw error;
        }
    }

    #scheduleContextCleanup(): void {
        if (this.#contextCleanup !== undefined || this.#closed) return;
        if (this.#cleanupRetry !== undefined) clearTimeout(this.#cleanupRetry);
        this.#cleanupRetry = undefined;
        const pending = this.#drainContextCleanup();
        this.#contextCleanup = pending;
        void pending
            .catch((error: unknown) => {
                console.warn("MCP App Context cleanup failed; retry scheduled:", error);
            })
            .finally(() => {
                if (this.#contextCleanup === pending) this.#contextCleanup = undefined;
                if (this.#pendingContextCleanup.size > 0) this.#scheduleCleanupRetry();
            });
    }

    async #drainContextCleanup(): Promise<void> {
        await this.initialize();
        const failures: unknown[] = [];
        for (const ctxId of [...this.#pendingContextCleanup]) {
            try {
                await this.revokeContext(ctxId);
                this.#pendingContextCleanup.delete(ctxId);
            } catch (error) {
                failures.push(error);
            }
        }
        if (failures.length > 0)
            throw new AggregateError(failures, "MCP App Context cleanup failed");
        this.#cleanupRetryCount = 0;
    }

    #scheduleCleanupRetry(): void {
        if (
            this.#closed ||
            this.#cleanupRetry !== undefined ||
            this.#pendingContextCleanup.size === 0
        )
            return;
        const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(this.#cleanupRetryCount++, 5));
        this.#cleanupRetry = setTimeout(() => {
            this.#cleanupRetry = undefined;
            this.#scheduleContextCleanup();
        }, delayMs);
        this.#cleanupRetry.unref();
    }

    async initialize(): Promise<void> {
        if (this.#initializePromise !== undefined) return await this.#initializePromise;
        const pending = Promise.all([this.leases.initialize(), this.actions.initialize()]).then(
            () => undefined,
        );
        this.#initializePromise = pending;
        try {
            await pending;
        } catch (error) {
            if (this.#initializePromise === pending) this.#initializePromise = undefined;
            throw error;
        }
    }

    /** Reconcile durable credentials after a Control restart or Context ledger recovery. */
    async reconcileContexts(records: readonly ContextRecord[]): Promise<void> {
        await this.initialize();
        const retained = new Set(
            records.filter((record) => record.status !== "disabled").map((record) => record.ctxId),
        );
        const ids = new Set([
            ...(await this.leases.contextIds()),
            ...(await this.actions.contextIds()),
        ]);
        for (const ctxId of ids)
            if (!retained.has(ctxId)) {
                try {
                    await this.revokeContext(ctxId);
                    this.#pendingContextCleanup.delete(ctxId);
                } catch (error) {
                    this.#pendingContextCleanup.add(ctxId);
                    console.warn("MCP App Context reconciliation deferred:", error);
                }
            }
        if (this.#pendingContextCleanup.size > 0) this.#scheduleCleanupRetry();
    }

    /** Issues an Instance-bound capability for an authenticated MCP bootstrap result. */
    async bootstrap(options: {
        context: Pick<ContextTransport, "resolve">;
        fallbackBaseUrl?: string;
        instance: string;
        publicBaseUrl?: string;
        request: McpEndpointCallContext;
    }): Promise<{ ctxId: string; token: string; liveBaseUrl?: string } | undefined> {
        const record = await options.context.resolve({
            externalBindings: createMcpContextSelector("openai-session").bindings(options.request),
            instance: options.instance,
            principal: options.request.principal,
            touch: false,
        });
        if (
            record.status !== "active" ||
            !record.environments.some((entry) => entry.instance === options.instance)
        )
            return undefined;
        const token = await this.leases.issue(options.instance, record.ctxId);
        this.presence.open(options.instance, record.ctxId);
        const base =
            options.publicBaseUrl ??
            options.fallbackBaseUrl ??
            this.#resolveAttachedLoopbackBaseUrl();
        const liveBaseUrl =
            base === undefined
                ? undefined
                : base.replace(/\/+$/u, "") +
                  "/api/live/" +
                  encodeURIComponent(options.instance) +
                  "/workspace";
        return {
            ctxId: record.ctxId,
            token,
            ...(liveBaseUrl === undefined ? {} : { liveBaseUrl }),
        };
    }

    #resolveAttachedLoopbackBaseUrl(): string | undefined {
        for (const host of this.#routes.keys()) {
            const addr = (host as { address?: AddressInfo | string | null }).address;
            const resolved = formatLoopbackAddressBaseUrl(addr);
            if (resolved !== undefined) return resolved;
        }
        return undefined;
    }

    async revokeContext(ctxId: string): Promise<void> {
        await this.initialize();
        this.presence.revokeContext(ctxId);
        await this.leases.revokeContext(ctxId);
        await this.actions.revokeContext(ctxId);
    }

    async revokeInstance(instance: string): Promise<void> {
        await this.initialize();
        this.presence.revokeInstance(instance);
        await this.leases.revokeInstance(instance);
        await this.actions.revokeInstance(instance);
    }
}

function formatLoopbackAddressBaseUrl(address?: AddressInfo | string | null): string | undefined {
    if (
        address === undefined ||
        address === null ||
        typeof address !== "object" ||
        address.port <= 0 ||
        !Protocol.isLoopbackHost(address.address)
    ) {
        return undefined;
    }
    const host = address.address.includes(":") ? `[${address.address}]` : address.address;
    return `http://${host}:${address.port}`;
}
