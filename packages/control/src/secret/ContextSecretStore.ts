import { TextDecoder } from "node:util";
import { createRemoteError } from "@portable-devshell/shared";
import { ObjectRegistry } from "../object/Public.js";
import type {
    ContextSecretSetInput,
    ContextSecretSource,
    ContextSecretStoreApi,
    ContextSecretSummary,
    ResolvedContextSecret,
} from "./Api.js";

const SECRET_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/u;
export const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_ALLOWED_ENTRY_BYTES = 1024 * 1024;
const DEFAULT_MAX_ENTRIES_PER_CONTEXT = 32;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function resolveMaxEntryBytes(value?: number): number {
    const cap = value ?? DEFAULT_MAX_ENTRY_BYTES;
    if (!Number.isInteger(cap) || cap < 1 || cap > MAX_ALLOWED_ENTRY_BYTES)
        throw new RangeError(
            `maxEntryBytes must be an integer between 1 and ${MAX_ALLOWED_ENTRY_BYTES}.`,
        );
    return cap;
}

export function assertSecretSizeAndTtl(
    key: string,
    bytes: Uint8Array,
    maxEntryBytes: number,
    ttlSec?: number,
): void {
    if (bytes.byteLength > maxEntryBytes) {
        throw createRemoteError({
            code: "secret.tooLarge",
            details: { bytes: bytes.byteLength, maxBytes: maxEntryBytes },
            message: `Secret ${key} exceeds maximum size of ${maxEntryBytes} bytes.`,
            retryable: false,
        });
    }
    if (ttlSec !== undefined && (!Number.isFinite(ttlSec) || ttlSec <= 0)) {
        throw createRemoteError({
            code: "secret.invalidTtl",
            message: "Secret TTL must be a positive number of seconds.",
            retryable: false,
        });
    }
}

export function decodeStrictUtf8(bytes: Uint8Array): string | undefined {
    if (bytes.includes(0)) return undefined;
    try {
        return STRICT_UTF8_DECODER.decode(bytes);
    } catch {
        return undefined;
    }
}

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
    readonly objectRegistry?: ObjectRegistry;
}

const secretPathOf = (ctxId: string, key: string): string => `/contexts/${ctxId}/secrets/k_${key}`;

export class ContextSecretStore implements ContextSecretStoreApi {
    readonly #registry: ObjectRegistry;
    readonly #buckets = new Map<string, Map<string, StoredSecret>>();
    readonly #maxEntriesPerContext: number;
    readonly #maxEntryBytes: number;
    readonly #maxTotalBytes: number;
    readonly #now: () => number;
    #totalBytes = 0;

    constructor(options: ContextSecretStoreOptions = {}) {
        this.#registry = options.objectRegistry ?? new ObjectRegistry();
        this.#maxEntryBytes = resolveMaxEntryBytes(options.maxEntryBytes);
        this.#maxEntriesPerContext =
            options.maxEntriesPerContext ?? DEFAULT_MAX_ENTRIES_PER_CONTEXT;
        this.#maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
        this.#now = options.now ?? (() => Date.now());
    }

    set(input: ContextSecretSetInput): ContextSecretSummary {
        validateContextId(input.ctxId);
        validateSecretKey(input.key);
        assertSecretSizeAndTtl(input.key, input.bytes, this.#maxEntryBytes, input.ttlSec);
        const now = this.#now();
        for (const ctxId of [...this.#buckets.keys()]) this.#prune(ctxId, now);
        const bucket = this.#buckets.get(input.ctxId);
        const existing = bucket?.get(input.key);
        const existingBytes = existing?.bytes.byteLength ?? 0;
        if (existing === undefined && (bucket?.size ?? 0) >= this.#maxEntriesPerContext) {
            throw createRemoteError({
                code: "secret.contextLimitExceeded",
                details: { maxEntries: this.#maxEntriesPerContext },
                message: `Context already holds the maximum of ${this.#maxEntriesPerContext} secrets.`,
                retryable: false,
            });
        }
        if (this.#totalBytes - existingBytes + input.bytes.byteLength > this.#maxTotalBytes) {
            throw createRemoteError({
                code: "secret.memoryLimitExceeded",
                details: { maxTotalBytes: this.#maxTotalBytes },
                message: `Control secret memory limit of ${this.#maxTotalBytes} bytes exceeded.`,
                retryable: false,
            });
        }
        const path = secretPathOf(input.ctxId, input.key);
        const copy = new Uint8Array(input.bytes.byteLength);
        copy.set(input.bytes);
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
        if (existing !== undefined) this.#registry.removeControlObject(path);
        try {
            this.#registry.state(path, "context.secret", { key: input.key }, "secret-ephemeral", {
                onDispose: () => this.#wipeEntry(input.ctxId, input.key, entry),
                ownerCtxId: input.ctxId,
            });
        } catch (error) {
            copy.fill(0);
            throw error;
        }
        const targetBucket =
            this.#buckets.get(input.ctxId) ??
            this.#buckets.set(input.ctxId, new Map()).get(input.ctxId)!;
        targetBucket.set(input.key, entry);
        this.#totalBytes += copy.byteLength;
        return toSummary(entry);
    }

    list(ctxId: string): readonly ContextSecretSummary[] {
        validateContextId(ctxId);
        const bucket = this.#prune(ctxId, this.#now());
        return bucket
            ? [...bucket.values()].sort((a, b) => a.key.localeCompare(b.key)).map(toSummary)
            : [];
    }

    delete(ctxId: string, key: string): boolean {
        validateContextId(ctxId);
        if (!this.#buckets.get(ctxId)?.has(key)) return false;
        this.#registry.removeControlObject(secretPathOf(ctxId, key));
        return true;
    }

    clearContext(ctxId: string): void {
        const bucket = this.#buckets.get(ctxId);
        if (!bucket) return;
        for (const key of [...bucket.keys()])
            this.#registry.removeControlObject(secretPathOf(ctxId, key));
    }

    clearAll(): void {
        for (const ctxId of [...this.#buckets.keys()]) this.clearContext(ctxId);
        this.#totalBytes = 0;
    }

    resolveForRewrite(
        ctxId: string,
        key: string,
        instance?: string,
    ): ResolvedContextSecret | undefined {
        const entry = this.#lookup(ctxId, key, instance);
        return entry ? toResolved(entry) : undefined;
    }

    consumeOnce(ctxId: string, key: string): void {
        if (this.#buckets.get(ctxId)?.get(key)?.once)
            this.#registry.removeControlObject(secretPathOf(ctxId, key));
    }

    readBytes(ctxId: string, key: string, instance?: string): ResolvedContextSecret | undefined {
        const entry = this.#lookup(ctxId, key, instance);
        if (!entry) return undefined;
        const resolved = toResolved(entry);
        if (entry.once) this.#registry.removeControlObject(secretPathOf(ctxId, key));
        return resolved;
    }

    listActiveForMasking(ctxId: string, instance?: string): readonly ResolvedContextSecret[] {
        const bucket = this.#prune(ctxId, this.#now());
        if (!bucket) return [];
        return [...bucket.values()]
            .filter(
                (e) =>
                    e.instance === undefined || instance === undefined || e.instance === instance,
            )
            .map(toResolved);
    }

    #lookup(ctxId: string, key: string, instance?: string): StoredSecret | undefined {
        if (!ctxId) return undefined;
        const entry = this.#prune(ctxId, this.#now())?.get(key);
        if (!entry) return undefined;
        return entry.instance !== undefined && instance !== undefined && entry.instance !== instance
            ? undefined
            : entry;
    }

    #prune(ctxId: string, now: number): Map<string, StoredSecret> | undefined {
        const bucket = this.#buckets.get(ctxId);
        if (!bucket) return undefined;
        for (const entry of [...bucket.values()]) {
            if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= now) {
                this.#registry.removeControlObject(secretPathOf(ctxId, entry.key));
            }
        }
        return this.#buckets.get(ctxId);
    }

    #wipeEntry(ctxId: string, key: string, entry: StoredSecret): void {
        const bucket = this.#buckets.get(ctxId);
        if (bucket?.get(key) !== entry) return;
        this.#totalBytes -= entry.bytes.byteLength;
        entry.bytes.fill(0);
        bucket.delete(key);
        if (bucket.size === 0) this.#buckets.delete(ctxId);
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

const toSummary = (entry: StoredSecret): ContextSecretSummary =>
    Object.freeze({
        bytes: entry.bytes.byteLength,
        createdAtMs: entry.createdAtMs,
        ...(entry.expiresAtMs === undefined ? {} : { expiresAtMs: entry.expiresAtMs }),
        ...(entry.instance === undefined ? {} : { instance: entry.instance }),
        key: entry.key,
        once: entry.once,
        source: entry.source,
    });

function toResolved(entry: StoredSecret): ResolvedContextSecret {
    const copy = new Uint8Array(entry.bytes.byteLength);
    copy.set(entry.bytes);
    const utf8 = decodeStrictUtf8(copy);
    return Object.freeze({
        base64: Buffer.from(copy).toString("base64"),
        binary: utf8 === undefined,
        bytes: copy,
        key: entry.key,
        once: entry.once,
        ...(utf8 === undefined ? {} : { utf8 }),
    });
}
