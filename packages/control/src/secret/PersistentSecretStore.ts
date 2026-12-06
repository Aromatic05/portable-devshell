import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TextDecoder } from "node:util";

import type { SecretVisibility } from "@portable-devshell/extension/secret";
import { createRemoteError } from "@portable-devshell/shared";

import type {
    ContextSecretSource,
    PersistentSecretSetInput,
    PersistentSecretStoreApi,
    PersistentSecretSummary,
    ResolvedPersistentSecret,
} from "./Api.js";
import { validateSecretKey } from "./ContextSecretStore.js";

const VAULT_SCHEMA_VERSION = 1;
const MASTER_KEY_BYTES = 32;
const IV_BYTES = 12;
const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024;
const MAX_ALLOWED_ENTRY_BYTES = 1024 * 1024;
const DEFAULT_MAX_ENTRIES_PER_SCOPE = 128;
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

const EXTENSION_SCOPE_PATTERN = /^extension:[a-z][a-z0-9-]*$/u;
const INSTANCE_SCOPE_PATTERN = /^instance:[a-z0-9][a-z0-9-]*$/u;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const VALID_VISIBILITIES = new Set<SecretVisibility>([
    "model-hidden",
    "model-blind",
    "user-only",
]);

interface StoredVaultEntry {
    readonly bytes: number;
    readonly ciphertext: string;
    readonly createdAtMs: number;
    readonly expiresAtMs?: number;
    readonly iv: string;
    readonly source: ContextSecretSource;
    readonly tag: string;
    readonly updatedAtMs: number;
    readonly visibility: SecretVisibility;
}

interface VaultFileDocument {
    readonly entries: Record<string, Record<string, StoredVaultEntry>>;
    readonly version: 1;
}

export interface PersistentSecretStoreOptions {
    readonly directory: string;
    readonly maxEntriesPerScope?: number;
    readonly maxEntryBytes?: number;
    readonly maxTotalBytes?: number;
    readonly now?: () => number;
}

export function validatePersistentSecretScope(scope: string): string {
    if (
        scope === "control" ||
        EXTENSION_SCOPE_PATTERN.test(scope) ||
        INSTANCE_SCOPE_PATTERN.test(scope)
    ) {
        return scope;
    }
    throw createRemoteError({
        code: "secret.invalidScope",
        details: { scope },
        message:
            'Persistent secret scope must be "control", "extension:<id>", or "instance:<name>".',
        retryable: false,
    });
}

export function validateSecretVisibility(
    value: unknown,
    fallback: SecretVisibility = "model-hidden",
): SecretVisibility {
    if (value === undefined) return fallback;
    if (typeof value === "string" && VALID_VISIBILITIES.has(value as SecretVisibility)) {
        return value as SecretVisibility;
    }
    throw createRemoteError({
        code: "secret.invalidVisibility",
        details: { visibility: String(value) },
        message: 'Secret visibility must be "model-hidden", "model-blind", or "user-only".',
        retryable: false,
    });
}

export function defaultVisibilityForScope(scope: string): SecretVisibility {
    return scope.startsWith("extension:") ? "model-hidden" : "user-only";
}

/**
 * Control-owned encrypted persistent secret vault stored under `<controlDir>/secrets/`.
 * Strictly isolated from `config.toml`, business SQLite databases, and ephemeral `ctxId` secrets.
 */
export class PersistentSecretStore implements PersistentSecretStoreApi {
    readonly #directory: string;
    readonly #keyPath: string;
    readonly #vaultPath: string;
    readonly #maxEntriesPerScope: number;
    readonly #maxEntryBytes: number;
    readonly #maxTotalBytes: number;
    readonly #now: () => number;
    readonly #scopes = new Map<string, Map<string, StoredVaultEntry>>();
    #masterKey?: Buffer;
    #loaded = false;
    #totalBytes = 0;

    constructor(options: PersistentSecretStoreOptions) {
        const entryCap = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
        if (
            !Number.isInteger(entryCap) ||
            entryCap < 1 ||
            entryCap > MAX_ALLOWED_ENTRY_BYTES
        ) {
            throw new RangeError(
                `maxEntryBytes must be an integer between 1 and ${MAX_ALLOWED_ENTRY_BYTES}.`,
            );
        }
        this.#directory = options.directory;
        this.#keyPath = join(options.directory, "vault.key");
        this.#vaultPath = join(options.directory, "vault.json");
        this.#maxEntryBytes = entryCap;
        this.#maxEntriesPerScope =
            options.maxEntriesPerScope ?? DEFAULT_MAX_ENTRIES_PER_SCOPE;
        this.#maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
        this.#now = options.now ?? (() => Date.now());
    }

    set(input: PersistentSecretSetInput): PersistentSecretSummary {
        this.#ensureLoaded();
        const scope = validatePersistentSecretScope(input.scope);
        validateSecretKey(input.key);
        const visibility = validateSecretVisibility(
            input.visibility,
            defaultVisibilityForScope(scope),
        );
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

        let bucket = this.#scopes.get(scope);
        if (bucket === undefined) {
            bucket = new Map();
            this.#scopes.set(scope, bucket);
        }
        const existing = bucket.get(input.key);
        const existingBytes = existing?.bytes ?? 0;
        if (existing === undefined && bucket.size >= this.#maxEntriesPerScope) {
            throw createRemoteError({
                code: "secret.scopeLimitExceeded",
                details: { maxEntries: this.#maxEntriesPerScope, scope },
                message: `Scope ${scope} already holds the maximum of ${this.#maxEntriesPerScope} persistent secrets.`,
                retryable: false,
            });
        }

        const nextTotal =
            this.#totalBytes - existingBytes + input.bytes.byteLength;
        if (nextTotal > this.#maxTotalBytes) {
            throw createRemoteError({
                code: "secret.vaultLimitExceeded",
                details: { maxTotalBytes: this.#maxTotalBytes },
                message: `Control persistent secret vault limit of ${this.#maxTotalBytes} bytes exceeded.`,
                retryable: false,
            });
        }

        const masterKey = this.#requireMasterKey(true);
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
        cipher.setAAD(Buffer.from(`${scope}\0${input.key}`, "utf8"));
        const encrypted = Buffer.concat([
            cipher.update(input.bytes),
            cipher.final(),
        ]);
        const tag = cipher.getAuthTag();

        const entry: StoredVaultEntry = {
            bytes: input.bytes.byteLength,
            ciphertext: encrypted.toString("base64"),
            createdAtMs: existing?.createdAtMs ?? now,
            ...(input.ttlSec === undefined
                ? {}
                : { expiresAtMs: now + Math.floor(input.ttlSec * 1000) }),
            iv: iv.toString("base64"),
            source: input.source,
            tag: tag.toString("base64"),
            updatedAtMs: now,
            visibility,
        };
        bucket.set(input.key, entry);
        this.#totalBytes = nextTotal;
        this.#persist();
        return toSummary(scope, input.key, entry);
    }

    get(scope: string, key: string): ResolvedPersistentSecret | undefined {
        this.#ensureLoaded();
        validatePersistentSecretScope(scope);
        validateSecretKey(key);
        const now = this.#now();
        const pruned = this.#pruneExpiredAll(now);
        if (pruned) this.#persist();
        const entry = this.#scopes.get(scope)?.get(key);
        if (entry === undefined) return undefined;
        return this.#decryptEntry(scope, key, entry);
    }

    has(scope: string, key: string): boolean {
        this.#ensureLoaded();
        validatePersistentSecretScope(scope);
        validateSecretKey(key);
        const now = this.#now();
        const pruned = this.#pruneExpiredAll(now);
        if (pruned) this.#persist();
        return this.#scopes.get(scope)?.has(key) === true;
    }

    list(options?: {
        readonly scope?: string;
        readonly visibilities?: readonly SecretVisibility[];
    }): readonly PersistentSecretSummary[] {
        this.#ensureLoaded();
        const now = this.#now();
        const pruned = this.#pruneExpiredAll(now);
        if (pruned) this.#persist();
        const targetScope =
            options?.scope === undefined
                ? undefined
                : validatePersistentSecretScope(options.scope);
        const allowedVisibilities =
            options?.visibilities === undefined
                ? undefined
                : new Set(options.visibilities);
        const out: PersistentSecretSummary[] = [];
        for (const [scope, bucket] of this.#scopes) {
            if (targetScope !== undefined && scope !== targetScope) continue;
            for (const [key, entry] of bucket) {
                if (
                    allowedVisibilities !== undefined &&
                    !allowedVisibilities.has(entry.visibility)
                ) {
                    continue;
                }
                out.push(toSummary(scope, key, entry));
            }
        }
        out.sort((left, right) =>
            left.scope === right.scope
                ? left.key.localeCompare(right.key)
                : left.scope.localeCompare(right.scope),
        );
        return out;
    }

    delete(scope: string, key: string): boolean {
        this.#ensureLoaded();
        validatePersistentSecretScope(scope);
        validateSecretKey(key);
        const bucket = this.#scopes.get(scope);
        if (bucket === undefined) return false;
        const entry = bucket.get(key);
        if (entry === undefined) return false;
        this.#totalBytes -= entry.bytes;
        bucket.delete(key);
        if (bucket.size === 0) this.#scopes.delete(scope);
        this.#persist();
        return true;
    }

    deleteScope(scope: string): number {
        this.#ensureLoaded();
        validatePersistentSecretScope(scope);
        const bucket = this.#scopes.get(scope);
        if (bucket === undefined || bucket.size === 0) return 0;
        let removed = 0;
        for (const entry of bucket.values()) {
            this.#totalBytes -= entry.bytes;
            removed += 1;
        }
        this.#scopes.delete(scope);
        this.#persist();
        return removed;
    }

    listActiveForMasking(
        scopes?: readonly string[],
    ): readonly ResolvedPersistentSecret[] {
        this.#ensureLoaded();
        const now = this.#now();
        const pruned = this.#pruneExpiredAll(now);
        if (pruned) this.#persist();
        const filter =
            scopes === undefined
                ? undefined
                : new Set(scopes.map(validatePersistentSecretScope));
        const out: ResolvedPersistentSecret[] = [];
        for (const [scope, bucket] of this.#scopes) {
            if (filter !== undefined && !filter.has(scope)) continue;
            for (const [key, entry] of bucket) {
                out.push(this.#decryptEntry(scope, key, entry));
            }
        }
        return out;
    }

    #decryptEntry(
        scope: string,
        key: string,
        entry: StoredVaultEntry,
    ): ResolvedPersistentSecret {
        const masterKey = this.#requireMasterKey(false);
        const decipher = createDecipheriv(
            "aes-256-gcm",
            masterKey,
            Buffer.from(entry.iv, "base64"),
        );
        decipher.setAAD(Buffer.from(`${scope}\0${key}`, "utf8"));
        decipher.setAuthTag(Buffer.from(entry.tag, "base64"));
        const plaintext = Buffer.concat([
            decipher.update(Buffer.from(entry.ciphertext, "base64")),
            decipher.final(),
        ]);
        const copy = new Uint8Array(plaintext.byteLength);
        copy.set(plaintext);
        plaintext.fill(0);
        const utf8 = decodeStrictUtf8(copy);
        return Object.freeze({
            base64: Buffer.from(copy).toString("base64"),
            binary: utf8 === undefined,
            bytes: copy,
            key,
            metadata: toSummary(scope, key, entry),
            ...(utf8 === undefined ? {} : { utf8 }),
        });
    }

    #ensureLoaded(): void {
        if (this.#loaded) return;
        this.#loaded = true;
        if (!existsSync(this.#vaultPath)) return;
        const raw = readFileSync(this.#vaultPath, "utf8");
        const parsed = JSON.parse(raw) as Partial<VaultFileDocument>;
        if (
            parsed.version !== VAULT_SCHEMA_VERSION ||
            typeof parsed.entries !== "object" ||
            parsed.entries === null
        ) {
            throw new Error("Invalid Control persistent secret vault format.");
        }
        let total = 0;
        for (const [scope, entries] of Object.entries(parsed.entries)) {
            if (typeof entries !== "object" || entries === null) continue;
            validatePersistentSecretScope(scope);
            const bucket = new Map<string, StoredVaultEntry>();
            for (const [key, entry] of Object.entries(entries)) {
                validateSecretKey(key);
                bucket.set(key, entry);
                total += entry.bytes;
            }
            if (bucket.size > 0) this.#scopes.set(scope, bucket);
        }
        this.#totalBytes = total;
    }

    #requireMasterKey(createIfMissing: boolean): Buffer {
        if (this.#masterKey !== undefined) return this.#masterKey;
        if (existsSync(this.#keyPath)) {
            const loaded = readFileSync(this.#keyPath);
            if (loaded.byteLength !== MASTER_KEY_BYTES) {
                throw new Error(
                    "Control persistent secret vault master key has invalid length.",
                );
            }
            this.#masterKey = loaded;
            return loaded;
        }
        if (!createIfMissing) {
            throw new Error(
                "Control persistent secret vault master key is missing.",
            );
        }
        mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
        try {
            chmodSync(this.#directory, 0o700);
        } catch {
            // ignore on filesystems that do not support chmod
        }
        const generated = randomBytes(MASTER_KEY_BYTES);
        const tmp = `${this.#keyPath}.${randomUUID()}`;
        try {
            writeFileSync(tmp, generated, { mode: 0o600, flag: "wx" });
            renameSync(tmp, this.#keyPath);
        } finally {
            rmSync(tmp, { force: true });
        }
        this.#masterKey = generated;
        return generated;
    }

    #persist(): void {
        mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
        const entries: Record<string, Record<string, StoredVaultEntry>> = {};
        for (const [scope, bucket] of this.#scopes) {
            if (bucket.size === 0) continue;
            const serialized: Record<string, StoredVaultEntry> = {};
            for (const [key, entry] of bucket) {
                serialized[key] = entry;
            }
            entries[scope] = serialized;
        }
        const doc: VaultFileDocument = {
            entries,
            version: VAULT_SCHEMA_VERSION,
        };
        const tmp = `${this.#vaultPath}.${randomUUID()}`;
        try {
            writeFileSync(tmp, JSON.stringify(doc, null, 2), {
                mode: 0o600,
                flag: "wx",
            });
            renameSync(tmp, this.#vaultPath);
        } finally {
            rmSync(tmp, { force: true });
        }
    }

    #pruneExpiredAll(now: number): boolean {
        let changed = false;
        for (const [scope, bucket] of this.#scopes) {
            for (const [key, entry] of bucket) {
                if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= now) {
                    this.#totalBytes -= entry.bytes;
                    bucket.delete(key);
                    changed = true;
                }
            }
            if (bucket.size === 0) this.#scopes.delete(scope);
        }
        return changed;
    }
}

function toSummary(
    scope: string,
    key: string,
    entry: StoredVaultEntry,
): PersistentSecretSummary {
    return Object.freeze({
        bytes: entry.bytes,
        createdAtMs: entry.createdAtMs,
        ...(entry.expiresAtMs === undefined
            ? {}
            : { expiresAtMs: entry.expiresAtMs }),
        key,
        persistence: "persistent" as const,
        scope,
        source: entry.source,
        updatedAtMs: entry.updatedAtMs,
        visibility: entry.visibility,
    });
}

function decodeStrictUtf8(bytes: Uint8Array): string | undefined {
    if (bytes.includes(0)) return undefined;
    try {
        return STRICT_UTF8_DECODER.decode(bytes);
    } catch {
        return undefined;
    }
}
