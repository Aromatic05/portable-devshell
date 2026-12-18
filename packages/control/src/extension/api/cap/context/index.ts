import { Input, type ContextRecord } from "@portable-devshell/shared";
import type {
    ExtensionContextObserveCapability,
    ExtensionContextQuery,
    ExtensionContextRecord,
} from "@portable-devshell/extension/context";

export class ExtensionContextObserveCapabilityControl implements ExtensionContextObserveCapability {
    readonly #allowed: boolean;
    readonly #extensionId: string;
    readonly #listContexts: (query: ExtensionContextQuery) => Promise<readonly ContextRecord[]>;

    constructor(options: {
        allowed: boolean;
        extensionId: string;
        listContexts: (query: ExtensionContextQuery) => Promise<readonly ContextRecord[]>;
    }) {
        this.#allowed = options.allowed;
        this.#extensionId = options.extensionId;
        this.#listContexts = options.listContexts;
    }

    async list(query: ExtensionContextQuery = {}): Promise<readonly ExtensionContextRecord[]> {
        if (!this.#allowed) {
            throw new Error(
                `Extension ${this.#extensionId} did not declare the context.observe capability.`,
            );
        }
        if (!Input.isRecord(query))
            throw new TypeError("Extension context.observe list query must be an object.");
        for (const field of ["instance", "workspace"] as const) {
            const val = query[field];
            if (val !== undefined && (typeof val !== "string" || val.trim().length === 0)) {
                throw new TypeError(
                    `Extension context.observe list ${field} must be a non-empty string.`,
                );
            }
        }
        if (
            query.status !== undefined &&
            query.status !== "active" &&
            query.status !== "expired" &&
            query.status !== "disabled"
        ) {
            throw new TypeError(
                "Extension context.observe list status must be active, expired, or disabled.",
            );
        }
        return (await this.#listContexts(query)).map((record) => ({
            createdAt: record.createdAt,
            ctxId: record.ctxId,
            environments: record.environments.map((env) => ({
                ...Input.compact({ workspace: env.workspace }),
                instance: env.instance,
            })),
            expiresAt: record.expiresAt,
            lastAccessedAt: record.lastAccessedAt,
            status: record.status,
        }));
    }
}
