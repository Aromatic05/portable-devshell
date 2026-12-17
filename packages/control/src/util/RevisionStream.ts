import { controlErrorCodes, createRemoteError, type JsonValue, type MessageStream } from "@portable-devshell/shared";
import { isRecord } from "./Input.js";

export interface RevisionChangeSlice<TChange> {
    readonly changes: readonly TChange[];
    readonly kind: "events" | "gap";
    readonly latestRevision: number;
    readonly oldestAvailableRevision: number;
}

export interface RevisionChangeSource<TChange extends { readonly revision: number }> {
    onChange(listener: (change: TChange) => void): () => void;
    readSince(fromRevision: number): RevisionChangeSlice<TChange>;
}

export class RevisionChangeHub<TChange extends { readonly revision: number }> implements RevisionChangeSource<TChange> {
    readonly #history: TChange[] = [];
    readonly #historyLimit: number;
    readonly #listeners = new Set<(change: TChange) => void>();
    #revision = 0;

    constructor(label: string, historyLimit = 128) {
        if (!Number.isSafeInteger(historyLimit) || historyLimit < 1) {
            throw new TypeError(`${label} change history limit must be a positive integer.`);
        }
        this.#historyLimit = historyLimit;
    }

    get revision(): number { return this.#revision; }

    onChange(listener: (change: TChange) => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    protected commitChange(create: (revision: number) => TChange): TChange {
        this.#revision += 1;
        const change = Object.freeze(create(this.#revision));
        this.#history.push(change);
        if (this.#history.length > this.#historyLimit) this.#history.shift();
        for (const listener of [...this.#listeners]) {
            try { listener(change); } catch { /* Observer failure never blocks committed changes. */ }
        }
        return change;
    }

    protected commit(create: (revision: number) => TChange): number {
        return this.commitChange(create).revision;
    }

    readSince(fromRevision: number): RevisionChangeSlice<TChange> {
        const requested = Math.max(1, Math.trunc(fromRevision));
        const oldestAvailableRevision = this.#history[0]?.revision ?? this.#revision + 1;
        const isGap = requested < oldestAvailableRevision || requested > this.#revision + 1;
        return Object.freeze({
            changes: Object.freeze(isGap ? [] : this.#history.filter((c) => c.revision >= requested)),
            kind: isGap ? "gap" : "events",
            latestRevision: this.#revision,
            oldestAvailableRevision,
        });
    }
}

export function readRevisionFromPayload(payload: JsonValue | undefined, operation: string): number {
    if (!isRecord(payload) || typeof payload.fromRevision !== "number" || !Number.isSafeInteger(payload.fromRevision) || payload.fromRevision < 0) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: `${operation} requires a non-negative integer fromRevision.`,
            retryable: false,
        });
    }
    return payload.fromRevision;
}

export function attachRevisionChangeStream<TChange extends { readonly revision: number }>(
    stream: MessageStream,
    hub: RevisionChangeSource<TChange>,
    fromRevision: number,
    formatPayload: (change: TChange) => JsonValue,
): void {
    let closed = false;
    let tail: Promise<void> = Promise.resolve();
    const close = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        void stream.close().catch((error: unknown) => console.warn(error));
    };
    const enqueue = (send: () => Promise<void>) => { tail = tail.then(send).catch(close); };
    const sendChange = (change: TChange) => closed ? Promise.resolve() : stream.send({ name: "event", payload: formatPayload(change), seq: change.revision });

    const slice = hub.readSince(fromRevision);
    const unsubscribe = hub.onChange((change) => enqueue(() => sendChange(change)));
    stream.onClose(close);
    stream.onCancel(close);
    if (slice.kind === "gap") {
        enqueue(() => closed ? Promise.resolve() : stream.send({
            name: "gap",
            payload: { latestSeq: slice.latestRevision, oldestAvailableSeq: slice.oldestAvailableRevision, requestedFromSeq: fromRevision },
        }));
        return;
    }
    for (const change of slice.changes) enqueue(() => sendChange(change));
}
