import type {
    ExtensionSecretCapability,
    ExtensionSecretMetadata,
    ExtensionSecretValue,
} from "@portable-devshell/extension/secret";

import type { PersistentSecretStoreApi } from "../../../../secret/Api.js";

export interface ExtensionSecretCapabilityControlOptions {
    allowed: boolean;
    extensionId: string;
    onConsumed?: (scope: string, key: string) => void;
    vault?: PersistentSecretStoreApi;
}

/**
 * Host-owned persistent Secret capability scoped strictly to `extension:<self>`.
 * Extension code can only read `model-hidden` and `model-blind` secrets in its
 * own namespace; `user-only` secrets, other Extensions' namespaces, and `ctxId`
 * secrets are inaccessible.
 */
export class ExtensionSecretCapabilityControl implements ExtensionSecretCapability {
    readonly #allowed: boolean;
    readonly #extensionId: string;
    readonly #onConsumed?: (scope: string, key: string) => void;
    readonly #scope: string;
    readonly #vault?: PersistentSecretStoreApi;

    constructor(options: ExtensionSecretCapabilityControlOptions) {
        this.#allowed = options.allowed;
        this.#extensionId = options.extensionId;
        this.#onConsumed = options.onConsumed;
        this.#scope = `extension:${options.extensionId}`;
        this.#vault = options.vault;
    }

    async get(key: string): Promise<ExtensionSecretValue | undefined> {
        this.#assertAllowed();
        const resolved = this.#requireVault().get(this.#scope, key);
        if (resolved === undefined) return undefined;
        if (resolved.metadata.visibility === "user-only") return undefined;
        this.#onConsumed?.(this.#scope, key);
        return Object.freeze({
            base64: resolved.base64,
            key: resolved.key,
            metadata: toPublicMetadata(resolved.metadata),
            ...(resolved.utf8 === undefined ? {} : { utf8: resolved.utf8 }),
        });
    }

    async has(key: string): Promise<boolean> {
        this.#assertAllowed();
        const resolved = this.#requireVault().get(this.#scope, key);
        if (resolved === undefined) return false;
        return resolved.metadata.visibility !== "user-only";
    }

    async list(): Promise<readonly ExtensionSecretMetadata[]> {
        this.#assertAllowed();
        return this.#requireVault()
            .list({
                scope: this.#scope,
                visibilities: ["model-hidden", "model-blind"],
            })
            .map(toPublicMetadata);
    }

    #assertAllowed(): void {
        if (this.#allowed) return;
        throw new Error(
            `Extension ${this.#extensionId} did not declare the secrets capability.`,
        );
    }

    #requireVault(): PersistentSecretStoreApi {
        if (this.#vault === undefined) {
            throw new Error(
                "Control persistent secret vault is unavailable.",
            );
        }
        return this.#vault;
    }
}

function toPublicMetadata(
    entry: {
        readonly bytes: number;
        readonly createdAtMs: number;
        readonly expiresAtMs?: number;
        readonly key: string;
        readonly persistence: "persistent";
        readonly scope: string;
        readonly updatedAtMs: number;
        readonly visibility: "model-hidden" | "model-blind" | "user-only";
    },
): ExtensionSecretMetadata {
    return Object.freeze({
        bytes: entry.bytes,
        createdAtMs: entry.createdAtMs,
        ...(entry.expiresAtMs === undefined
            ? {}
            : { expiresAtMs: entry.expiresAtMs }),
        key: entry.key,
        persistence: entry.persistence,
        scope: entry.scope,
        updatedAtMs: entry.updatedAtMs,
        visibility: entry.visibility,
    });
}
