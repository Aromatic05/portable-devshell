import { createObjectClient } from "../../client/Object.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";

export interface ContextSecretRecord {
    readonly bytes: number;
    readonly createdAtMs: number;
    readonly expiresAtMs?: number;
    readonly instance?: string;
    readonly key: string;
    readonly once: boolean;
    readonly source: string;
}

export interface SecretSetRequest {
    readonly bytesBase64: string;
    readonly ctxId: string;
    readonly instance?: string;
    readonly key: string;
    readonly once?: boolean;
    readonly source?: "cli" | "webui" | "tui" | "stdin";
    readonly ttlSec?: number;
}

export interface SecretTransport {
    delete(
        ctxId: string,
        key: string,
        signal?: AbortSignal,
    ): Promise<{ readonly deleted: boolean; readonly key: string }>;
    list(
        ctxId: string,
        signal?: AbortSignal,
    ): Promise<readonly ContextSecretRecord[]>;
    set(
        input: SecretSetRequest,
        signal?: AbortSignal,
    ): Promise<ContextSecretRecord>;
}

export function createSecretTransport(endpoint: Endpoint): SecretTransport {
    const objects = createObjectClient(endpoint);
    return {
        delete: (ctxId, key, signal) =>
            objects.invoke<{ readonly deleted: boolean; readonly key: string }>(
                "/control/secret",
                "delete",
                { ctxId, key },
                { signal },
            ),
        list: async (ctxId, signal) => {
            const response = await objects.invoke<{
                readonly secrets: readonly ContextSecretRecord[];
            }>("/control/secret", "list", { ctxId }, { signal });
            return response.secrets;
        },
        set: (input, signal) =>
            objects.invoke<ContextSecretRecord>(
                "/control/secret",
                "set",
                {
                    bytesBase64: input.bytesBase64,
                    ctxId: input.ctxId,
                    ...(input.instance === undefined
                        ? {}
                        : { instance: input.instance }),
                    key: input.key,
                    ...(input.once === true ? { once: true } : {}),
                    ...(input.source === undefined
                        ? {}
                        : { source: input.source }),
                    ...(input.ttlSec === undefined
                        ? {}
                        : { ttlSec: input.ttlSec }),
                },
                { signal },
            ),
    };
}
