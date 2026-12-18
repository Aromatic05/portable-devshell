import { Input } from "@portable-devshell/shared";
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
    readonly #options: ExtensionSecretCapabilityControlOptions;
    readonly #scope: string;

    constructor(options: ExtensionSecretCapabilityControlOptions) {
        this.#options = options;
        this.#scope = `extension:${options.extensionId}`;
    }

    async get(key: string): Promise<ExtensionSecretValue | undefined> {
        const resolved = this.#vault().get(this.#scope, key);
        if (resolved === undefined || resolved.metadata.visibility === "user-only")
            return undefined;
        this.#options.onConsumed?.(this.#scope, key);
        return Object.freeze({
            ...Input.compact({ utf8: resolved.utf8 }),
            base64: resolved.base64,
            key: resolved.key,
            metadata: toPublicMetadata(resolved.metadata),
        });
    }

    async has(key: string): Promise<boolean> {
        const resolved = this.#vault().get(this.#scope, key);
        return resolved !== undefined && resolved.metadata.visibility !== "user-only";
    }

    async list(): Promise<readonly ExtensionSecretMetadata[]> {
        return this.#vault()
            .list({ scope: this.#scope, visibilities: ["model-hidden", "model-blind"] })
            .map(toPublicMetadata);
    }

    #vault(): PersistentSecretStoreApi {
        if (!this.#options.allowed) {
            throw new Error(
                `Extension ${this.#options.extensionId} did not declare the secrets capability.`,
            );
        }
        if (this.#options.vault === undefined)
            throw new Error("Control persistent secret vault is unavailable.");
        return this.#options.vault;
    }
}

function toPublicMetadata(entry: {
    readonly bytes: number;
    readonly createdAtMs: number;
    readonly expiresAtMs?: number;
    readonly key: string;
    readonly persistence: "persistent";
    readonly scope: string;
    readonly updatedAtMs: number;
    readonly visibility: "model-hidden" | "model-blind" | "user-only";
}): ExtensionSecretMetadata {
    return Object.freeze({
        ...Input.compact({ expiresAtMs: entry.expiresAtMs }),
        bytes: entry.bytes,
        createdAtMs: entry.createdAtMs,
        key: entry.key,
        persistence: entry.persistence,
        scope: entry.scope,
        updatedAtMs: entry.updatedAtMs,
        visibility: entry.visibility,
    });
}
