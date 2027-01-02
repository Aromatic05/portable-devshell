import { randomBytes } from "node:crypto";

import type { RpcScope } from "./DomainRouteRegistry.js";

export type WsTicketPurpose = "rpc" | "terminal" | "auth-terminal";
export type RpcAuthScope = RpcScope;

export const VALID_WS_TICKET_PURPOSES: ReadonlySet<WsTicketPurpose> = new Set([
    "rpc",
    "terminal",
    "auth-terminal",
]);

export const WS_PATH_PURPOSE: Readonly<Record<string, WsTicketPurpose>> = {
    "/rpc": "rpc",
    "/ws/terminal": "terminal",
    "/ws/auth-terminal": "auth-terminal",
};

export function parseWsTicketPurpose(raw: unknown): WsTicketPurpose | undefined {
    return typeof raw === "string" && VALID_WS_TICKET_PURPOSES.has(raw as WsTicketPurpose)
        ? (raw as WsTicketPurpose)
        : undefined;
}

export const DEFAULT_WS_TICKET_TTL_MS = 30_000;
export const MAX_PENDING_WS_TICKETS = 1024;

export interface WsTicketRecord {
    readonly scope: RpcAuthScope;
    readonly purpose?: WsTicketPurpose;
    readonly expiresAt: number;
}

export interface IssuedWsTicket {
    readonly ticket: string;
    readonly scope: RpcAuthScope;
    readonly expiresAt: number;
}

export interface WsTicketStoreOptions {
    readonly ttlMs?: number;
    readonly maxPending?: number;
    readonly now?: () => number;
}

/** In-memory store for short-lived, strictly single-use WebSocket upgrade tickets. */
export class WsTicketStore {
    private readonly tickets = new Map<string, WsTicketRecord>();
    private readonly ttlMs: number;
    private readonly maxPending: number;
    private readonly now: () => number;

    constructor(opts: WsTicketStoreOptions = {}) {
        this.ttlMs = Math.max(1, opts.ttlMs ?? DEFAULT_WS_TICKET_TTL_MS);
        this.maxPending = Math.max(1, opts.maxPending ?? MAX_PENDING_WS_TICKETS);
        this.now = opts.now ?? Date.now;
    }

    get size(): number {
        return this.tickets.size;
    }

    issue(scope: RpcAuthScope, purpose?: WsTicketPurpose): IssuedWsTicket {
        const now = this.now();
        this.pruneExpired(now);
        while (this.tickets.size >= this.maxPending) {
            const oldest = this.tickets.keys().next().value;
            if (oldest === undefined) break;
            this.tickets.delete(oldest);
        }
        const ticket = randomBytes(32).toString("base64url");
        const expiresAt = now + this.ttlMs;
        this.tickets.set(ticket, {
            scope,
            ...(purpose !== undefined ? { purpose } : {}),
            expiresAt,
        });
        return { ticket, scope, expiresAt };
    }

    consume(ticket: string, expectedPurpose?: WsTicketPurpose): WsTicketRecord | undefined {
        const entry = this.tickets.get(ticket);
        if (!entry) return undefined;
        if (entry.expiresAt <= this.now()) {
            this.tickets.delete(ticket);
            return undefined;
        }
        if (
            entry.purpose !== undefined &&
            expectedPurpose !== undefined &&
            entry.purpose !== expectedPurpose
        ) {
            return undefined;
        }
        this.tickets.delete(ticket);
        return entry;
    }

    clear(): void {
        this.tickets.clear();
    }

    private pruneExpired(now: number): void {
        for (const [key, entry] of this.tickets) {
            if (entry.expiresAt <= now) this.tickets.delete(key);
        }
    }
}
