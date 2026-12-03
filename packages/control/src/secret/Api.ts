export type ContextSecretSource =
    | "cli"
    | "webui"
    | "tui"
    | "worker-file"
    | "ssh-file"
    | "stdin";

export interface ContextSecretSummary {
    readonly bytes: number;
    readonly createdAtMs: number;
    readonly expiresAtMs?: number;
    readonly instance?: string;
    readonly key: string;
    readonly once: boolean;
    readonly source: ContextSecretSource;
}

export interface ContextSecretSetInput {
    readonly bytes: Uint8Array;
    readonly ctxId: string;
    readonly instance?: string;
    readonly key: string;
    readonly once?: boolean;
    readonly source: ContextSecretSource;
    readonly ttlSec?: number;
}

export interface ResolvedContextSecret {
    readonly base64: string;
    readonly binary: boolean;
    readonly bytes: Uint8Array;
    readonly key: string;
    readonly once: boolean;
    readonly utf8?: string;
}

export interface ContextSecretStoreApi {
    clearAll(): void;
    clearContext(ctxId: string): void;
    delete(ctxId: string, key: string): boolean;
    list(ctxId: string): readonly ContextSecretSummary[];
    listActiveForMasking(
        ctxId: string,
        instance?: string,
    ): readonly ResolvedContextSecret[];
    readBytes(
        ctxId: string,
        key: string,
        instance?: string,
    ): ResolvedContextSecret | undefined;
    resolveForRewrite(
        ctxId: string,
        key: string,
        instance?: string,
    ): ResolvedContextSecret | undefined;
    consumeOnce(ctxId: string, key: string): void;
    set(input: ContextSecretSetInput): ContextSecretSummary;
}
