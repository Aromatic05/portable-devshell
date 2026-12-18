import { createObjectTransport } from "../../client/Object.js";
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
    list(ctxId: string, signal?: AbortSignal): Promise<readonly ContextSecretRecord[]>;
    set(input: SecretSetRequest, signal?: AbortSignal): Promise<ContextSecretRecord>;
}

export const createSecretTransport = (endpoint: Endpoint): SecretTransport =>
    createObjectTransport<SecretTransport>(
        endpoint,
        "/control/secret",
        { delete: ["ctxId", "key"], set: "passthrough" },
        (obj) => ({
            list: async (ctxId, signal) =>
                (
                    await obj.invoke<{ readonly secrets: readonly ContextSecretRecord[] }>(
                        "list",
                        { ctxId },
                        { signal },
                    )
                ).secrets,
        }),
    );
