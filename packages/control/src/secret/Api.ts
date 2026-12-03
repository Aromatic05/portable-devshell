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

export interface SecretSshLocation {
    readonly host: string;
    readonly remotePath: string;
}

export type SecretSshTransport = "auto" | "sftp" | "ssh-pipe";

export interface SecretSetFromFileInput {
    readonly ctxId: string;
    readonly entryInstance?: string;
    readonly instance: string;
    readonly key: string;
    readonly maxBytes?: number;
    readonly once?: boolean;
    readonly path?: string;
    readonly scopeInstance?: string;
    readonly ssh?: SecretSshLocation;
    readonly transport?: SecretSshTransport;
    readonly ttlSec?: number;
    readonly workspace?: string;
}

export interface SecretPutToFileInput {
    readonly ctxId: string;
    readonly entryInstance?: string;
    readonly instance: string;
    readonly key: string;
    readonly mode?: number;
    readonly overwrite?: boolean;
    readonly path?: string;
    readonly ssh?: SecretSshLocation;
    readonly transport?: SecretSshTransport;
    readonly workspace?: string;
}

export interface SecretPutResult {
    readonly bytes: number;
    readonly host?: string;
    readonly instance?: string;
    readonly mode: string;
    readonly path?: string;
    readonly remotePath?: string;
    readonly transport?: string;
}

export interface SecretServiceApi {
    delete(ctxId: string, key: string): { readonly deleted: boolean; readonly key: string };
    list(ctxId: string): readonly ContextSecretSummary[];
    putToFile(input: SecretPutToFileInput, signal?: AbortSignal): Promise<SecretPutResult>;
    set(input: ContextSecretSetInput): ContextSecretSummary;
    setFromFile(input: SecretSetFromFileInput, signal?: AbortSignal): Promise<ContextSecretSummary>;
}
