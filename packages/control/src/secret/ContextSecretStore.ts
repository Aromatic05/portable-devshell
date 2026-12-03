import { TextDecoder } from "node:util";

import { createRemoteError } from "@portable-devshell/shared";

import type {
    ContextSecretSetInput,
    ContextSecretSource,
    ContextSecretStoreApi,
    ContextSecretSummary,
    ResolvedContextSecret,
} from "./Api.js";

const SECRET_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/u;
const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024;
const MAX_ALLOWED_ENTRY_BYTES = 1024 * 1024;
const DEFAULT_MAX_ENTRIES_PER_CONTEXT = 32;
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

interface StoredSecret {
    bytes: Uint8Array;
    readonly createdAtMs: number;
    readonly expiresAtMs?: number;
    readonly instance?: string;
    readonly key: string;
    readonly once: boolean;
    readonly source: ContextSecretSource;
}

export interface ContextSecretStoreOptions {
    readonly maxEntriesPerContext?: number;
    readonly maxEntryBytes?: number;
    readonly maxTotalBytes?: number;
    readonly now?: () => number;
}

export class ContextSecretStore implements ContextSecretStoreApi {
    readonly #contexts = new Map<string, Map<string, StoredSecret>>();
    readonly #maxEntriesPerContext: number;
    readonly #maxEntryBytes: number;
    readonly #maxTotalBytes: number;
    readonly #now: () => number;
    #totalBytes = 0;

    constructor(options: ContextSecretStoreOptions = {}) {
        const entryCap = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
        if (!Number.isInteger(entryCap) || entryCap < 1 || entryCap > MAX_ALLOWED_ENTRY_BYTES) {
            throw new RangeError(
                `maxEntryBytes must be an integer between 1 and ${MAX_ALLOWED_ENTRY_BYTES}.`,
            );
        }
        this.#maxEntryBytes = entryCap;
        this.#maxEntriesPerContext =
            options.maxEntriesPerContext ?? DEFAULT_MAX_ENTRIES_PER_CONTEXT;
        this.#maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
        this.#now = options.now ?? (() => Date.now());
    }

    set(input: ContextSecretSetInput): ContextSecretSummary {
        validateContextId(input.ctxId);
        validateSecretKey(input.key);
        if (input.bytes.byteLength > this.#maxEntryBytes) {
            throw createRemoteError({
                code: "secret.tooLarge",
                details: {
                    bytes: input.bytes.byteLength,
                    maxBytes: this.#maxEntryBytes,
                },
                message: `Secret ${input.key} exceeds maximum size of ${this.#maxEntryBytes} bytes.`,
                retryable: false,
            });
        }
        if (
            input.ttlSec !== undefined &&
            (!Number.isFinite(input.ttlSec) || input.ttlSec <= 0)
        ) {
            throw createRemoteError({
                code: "secret.invalidTtl",
                message: "Secret TTL must be a positive number of seconds.",
                retryable: false,
            });
        }

        const now = this.#now();
        this.#pruneExpiredAll(now);

        let bucket = this.#contexts.get(input.ctxId);
        if (bucket === undefined) {
            bucket = new Map();
            this.#contexts.set(input.ctxId, bucket);
        }

        const existing = bucket.get(input.key);
        const existingBytes = existing?.bytes.byteLength ?? 0;
        if (
            existing === undefined &&
            bucket.size >= this.#maxEntriesPerContext
        ) {
            throw createRemoteError({
                code: "secret.contextLimitExceeded",
                details: { maxEntries: this.#maxEntriesPerContext },
                message: `Context already holds the maximum of ${this.#maxEntriesPerContext} secrets.`,
                retryable: false,
            });
        }

        const nextTotal =
            this.#totalBytes - existingBytes + input.bytes.byteLength;
        if (nextTotal > this.#maxTotalBytes) {
            throw createRemoteError({
                code: "secret.memoryLimitExceeded",
                details: { maxTotalBytes: this.#maxTotalBytes },
                message: `Control secret memory limit of ${this.#maxTotalBytes} bytes exceeded.`,
                retryable: false,
            });
        }

        const copy = new Uint8Array(input.bytes.byteLength);
        copy.set(input.bytes);

        if (existing !== undefined) {
            existing.bytes.fill(0);
            this.#totalBytes -= existingBytes;
        }

        const entry: StoredSecret = {
            bytes: copy,
            createdAtMs: now,
            ...(input.ttlSec === undefined
                ? {}
                : { expiresAtMs: now + Math.round(input.ttlSec * 1000) }),
            ...(input.instance === undefined ? {} : { instance: input.instance }),
            key: input.key,
            once: input.once === true,
            source: input.source,
        };
        bucket.set(input.key, entry);
        this.#totalBytes += copy.byteLength;
        return toSummary(entry);
    }

    list(ctxId: string): readonly ContextSecretSummary[] {
        validateContextId(ctxId);
        const bucket = this.#pruneExpiredContext(ctxId, this.#now());
        if (bucket === undefined) return [];
        return [...bucket.values()]
            .sort((left, right) => left.key.localeCompare(right.key))
            .map(toSummary);
    }

    delete(ctxId: string, key: string): boolean {
        validateContextId(ctxId);
        const bucket = this.#contexts.get(ctxId);
        if (bucket === undefined) return false;
        const entry = bucket.get(key);
        if (entry === undefined) return false;
        this.#wipeAndRemove(ctxId, bucket, entry);
        return true;
    }

    clearContext(ctxId: string): void {
        const bucket = this.#contexts.get(ctxId);
        if (bucket === undefined) return;
        for (const entry of bucket.values()) {
            this.#totalBytes -= entry.bytes.byteLength;
            entry.bytes.fill(0);
        }
        bucket.clear();
        this.#contexts.delete(ctxId);
    }

    clearAll(): void {
        for (const ctxId of [...this.#contexts.keys()]) {
            this.clearContext(ctxId);
        }
        this.#totalBytes = 0;
    }

    resolveForRewrite(
        ctxId: string,
        key: string,
        instance?: string,
    ): ResolvedContextSecret | undefined {
        const entry = this.#lookupActive(ctxId, key, instance);
        if (entry === undefined) return undefined;
        return toResolved(entry);
    }

    consumeOnce(ctxId: string, key: string): void {
        const bucket = this.#contexts.get(ctxId);
        if (bucket === undefined) return;
        const entry = bucket.get(key);
        if (entry === undefined || !entry.once) return;
        this.#wipeAndRemove(ctxId, bucket, entry);
    }

    readBytes(
        ctxId: string,
        key: string,
        instance?: string,
    ): ResolvedContextSecret | undefined {
        const entry = this.#lookupActive(ctxId, key, instance);
        if (entry === undefined) return undefined;
        const resolved = toResolved(entry);
        if (entry.once) {
            const bucket = this.#contexts.get(ctxId);
            if (bucket !== undefined) this.#wipeAndRemove(ctxId, bucket, entry);
        }
        return resolved;
    }

    listActiveForMasking(
        ctxId: string,
        instance?: string,
    ): readonly ResolvedContextSecret[] {
        const bucket = this.#pruneExpiredContext(ctxId, this.#now());
        if (bucket === undefined) return [];
        const results: ResolvedContextSecret[] = [];
        for (const entry of bucket.values()) {
            if (
                entry.instance !== undefined &&
                instance !== undefined &&
                entry.instance !== instance
            ) {
                continue;
            }
            results.push(toResolved(entry));
        }
        return results;
    }

    #lookupActive(
        ctxId: string,
        key: string,
        instance?: string,
    ): StoredSecret | undefined {
        if (!ctxId) return undefined;
        const bucket = this.#pruneExpiredContext(ctxId, this.#now());
        if (bucket === undefined) return undefined;
        const entry = bucket.get(key);
        if (entry === undefined) return undefined;
        if (
            entry.instance !== undefined &&
            instance !== undefined &&
            entry.instance !== instance
        ) {
            return undefined;
        }
        return entry;
    }

    #pruneExpiredAll(now: number): void {
        for (const ctxId of [...this.#contexts.keys()]) {
            this.#pruneExpiredContext(ctxId, now);
        }
    }

    #pruneExpiredContext(
        ctxId: string,
        now: number,
    ): Map<string, StoredSecret> | undefined {
        const bucket = this.#contexts.get(ctxId);
        if (bucket === undefined) return undefined;
        for (const entry of [...bucket.values()]) {
            if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= now) {
                this.#wipeAndRemove(ctxId, bucket, entry);
            }
        }
        return this.#contexts.get(ctxId);
    }

    #wipeAndRemove(
        ctxId: string,
        bucket: Map<string, StoredSecret>,
        entry: StoredSecret,
    ): void {
        this.#totalBytes -= entry.bytes.byteLength;
        entry.bytes.fill(0);
        bucket.delete(entry.key);
        if (bucket.size === 0) this.#contexts.delete(ctxId);
    }
}

export function validateSecretKey(key: string): void {
    if (!SECRET_KEY_PATTERN.test(key)) {
        throw createRemoteError({
            code: "secret.invalidKey",
            details: { key },
            message:
                "Secret key must match ^[A-Za-z0-9_.-]{1,64}$ and cannot contain braces or whitespace.",
            retryable: false,
        });
    }
}

function validateContextId(ctxId: string): void {
    if (typeof ctxId !== "string" || ctxId.trim().length === 0) {
        throw createRemoteError({
            code: "secret.contextRequired",
            message:
                "Context-scoped secret operations require an active ctxId (unavailable in /stateless mode).",
            retryable: false,
        });
    }
}

function toSummary(entry: StoredSecret): ContextSecretSummary {
    return Object.freeze({
        bytes: entry.bytes.byteLength,
        createdAtMs: entry.createdAtMs,
        ...(entry.expiresAtMs === undefined
            ? {}
            : { expiresAtMs: entry.expiresAtMs }),
        ...(entry.instance === undefined ? {} : { instance: entry.instance }),
        key: entry.key,
        once: entry.once,
        source: entry.source,
    });
}

function toResolved(entry: StoredSecret): ResolvedContextSecret {
    const copy = new Uint8Array(entry.bytes.byteLength);
    copy.set(entry.bytes);
    const hasNul = copy.includes(0);
    let utf8: string | undefined;
    if (!hasNul) {
        try {
            utf8 = STRICT_UTF8_DECODER.decode(copy);
        } catch {
            utf8 = undefined;
        }
    }
    const base64 = Buffer.from(copy).toString("base64");
    return Object.freeze({
        base64,
        binary: utf8 === undefined,
        bytes: copy,
        key: entry.key,
        once: entry.once,
        ...(utf8 === undefined ? {} : { utf8 }),
    });
}
