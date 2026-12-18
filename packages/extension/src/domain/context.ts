export type ExtensionContextStatus = "active" | "expired" | "disabled";

export interface ExtensionContextEnvironment {
    readonly instance: string;
    readonly workspace?: string;
}

/** One Context attachment reached a terminal state for a specific Instance. */
export interface ExtensionContextEnvironmentRetiredEvent {
    readonly ctxId: string;
    readonly instance: string;
    readonly reason: "disabled" | "expired";
}

export interface ExtensionContextRecord {
    readonly createdAt: string;
    readonly ctxId: string;
    readonly environments: readonly ExtensionContextEnvironment[];
    readonly expiresAt: string;
    readonly lastAccessedAt: string;
    readonly status: ExtensionContextStatus;
}

export interface ExtensionContextQuery {
    readonly instance?: string;
    readonly status?: ExtensionContextStatus;
    readonly workspace?: string;
}

/** Read-only access to host-owned Context discovery state. */
export interface ExtensionContextObserveCapability {
    list(query?: ExtensionContextQuery): Promise<readonly ExtensionContextRecord[]>;
}

export type ContextScopeCleanup = (reason: Error, sessionClosing: boolean) => Promise<void> | void;

const OWNER_HOLDER = Symbol("owner");
type SessionHolder = string | typeof OWNER_HOLDER;

/** Tracks per-(instance, ctxId) abort/cleanup hooks and session holders across Context and Instance retirements. */
export class ContextScopeTracker {
    readonly #cleanups = new Map<string, { instance: string; entries: Set<ContextScopeCleanup> }>();
    readonly #holders = new Map<string, { instance: string; holders: Set<SessionHolder> }>();

    #key(instance: string, ctxId: string): string {
        return JSON.stringify([instance, ctxId]);
    }

    track(instance: string, ctxId: string, cleanup: ContextScopeCleanup): () => void {
        const key = this.#key(instance, ctxId);
        let bucket = this.#cleanups.get(key);
        if (bucket === undefined)
            this.#cleanups.set(key, (bucket = { entries: new Set(), instance }));
        bucket.entries.add(cleanup);
        return () => {
            bucket.entries.delete(cleanup);
            if (bucket.entries.size === 0 && this.#cleanups.get(key) === bucket)
                this.#cleanups.delete(key);
        };
    }

    async run<T>(
        instance: string,
        ctxId: string | undefined,
        parent: AbortSignal,
        operation: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> {
        if (ctxId === undefined) return await operation(parent);
        const controller = new AbortController();
        if (parent.aborted) {
            controller.abort(parent.reason);
            return await operation(controller.signal);
        }
        const onParentAbort = () => controller.abort(parent.reason);
        parent.addEventListener("abort", onParentAbort, { once: true });
        const untrack = this.track(instance, ctxId, (reason) => controller.abort(reason));
        try {
            return await operation(controller.signal);
        } finally {
            parent.removeEventListener("abort", onParentAbort);
            untrack();
        }
    }

    attachSession(sessionKey: string, instance: string, ctxId: string | undefined): void {
        let entry = this.#holders.get(sessionKey);
        if (entry === undefined)
            this.#holders.set(sessionKey, (entry = { holders: new Set(), instance }));
        entry.holders.add(ctxId ?? OWNER_HOLDER);
    }

    clearSession(sessionKey: string): void {
        this.#holders.delete(sessionKey);
    }

    async retireContext(
        instance: string,
        ctxId: string,
        reason: Error,
        closeSession: (sessionKey: string) => Promise<void>,
    ): Promise<void> {
        const key = this.#key(instance, ctxId);
        const bucket = this.#cleanups.get(key);
        this.#cleanups.delete(key);
        if (bucket !== undefined) {
            await Promise.allSettled([...bucket.entries].map((cleanup) => cleanup(reason, false)));
        }
        const toClose: string[] = [];
        for (const [sessionKey, entry] of this.#holders) {
            if (entry.instance !== instance || !entry.holders.delete(ctxId)) continue;
            if (entry.holders.size === 0) {
                this.#holders.delete(sessionKey);
                toClose.push(sessionKey);
            }
        }
        if (toClose.length > 0)
            await Promise.allSettled(toClose.map((sessionKey) => closeSession(sessionKey)));
    }

    async retireInstance(instance: string | undefined, reason: Error): Promise<void> {
        const cleanups: ContextScopeCleanup[] = [];
        for (const [key, bucket] of this.#cleanups) {
            if (instance !== undefined && bucket.instance !== instance) continue;
            this.#cleanups.delete(key);
            cleanups.push(...bucket.entries);
        }
        for (const [sessionKey, entry] of this.#holders) {
            if (instance === undefined || entry.instance === instance)
                this.#holders.delete(sessionKey);
        }
        if (cleanups.length > 0)
            await Promise.allSettled(cleanups.map((cleanup) => cleanup(reason, true)));
    }
}

export function routeCtxId(invocation: {
    readonly subject?: { readonly id: string; readonly kind: string };
}): string | undefined {
    return invocation.subject?.kind === "context" && invocation.subject.id.length > 0
        ? invocation.subject.id
        : undefined;
}
