import { CONTROL_HOST } from "../../client/Control.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import { createPortClient } from "../../transport/endpoint/PortClient.js";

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
    const port = createPortClient(endpoint, CONTROL_HOST, "secret");
    return {
        delete: (ctxId, key, signal) =>
            port.request<{ readonly deleted: boolean; readonly key: string }>(
                "delete",
                { ctxId, key },
                signal,
            ),
        list: async (ctxId, signal) => {
            const response = await port.request<{
                readonly secrets: readonly ContextSecretRecord[];
            }>("list", { ctxId }, signal);
            return response.secrets;
        },
        set: (input, signal) =>
            port.request<ContextSecretRecord>(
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
                signal,
            ),
    };
}
