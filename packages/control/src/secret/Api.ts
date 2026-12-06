import type { ExtensionSecretSlotDeclaration } from "@portable-devshell/extension";
import type {
    SecretPersistence,
    SecretVisibility,
} from "@portable-devshell/extension/secret";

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
    readonly persistence?: SecretPersistence;
    readonly source: ContextSecretSource;
    readonly visibility?: SecretVisibility;
}

export interface PersistentSecretSetInput {
    readonly bytes: Uint8Array;
    readonly key: string;
    readonly scope: string;
    readonly source: ContextSecretSource;
    readonly ttlSec?: number;
    readonly visibility?: SecretVisibility;
}

export interface PersistentSecretSummary {
    readonly bytes: number;
    readonly createdAtMs: number;
    readonly expiresAtMs?: number;
    readonly key: string;
    readonly persistence: "persistent";
    readonly scope: string;
    readonly source: ContextSecretSource;
    readonly updatedAtMs: number;
    readonly visibility: SecretVisibility;
}

export interface ResolvedPersistentSecret {
    readonly base64: string;
    readonly binary: boolean;
    readonly bytes: Uint8Array;
    readonly key: string;
    readonly metadata: PersistentSecretSummary;
    readonly utf8?: string;
}

export interface PersistentSecretStoreApi {
    delete(scope: string, key: string): boolean;
    deleteScope(scope: string): number;
    get(scope: string, key: string): ResolvedPersistentSecret | undefined;
    has(scope: string, key: string): boolean;
    list(options?: {
        readonly scope?: string;
        readonly visibilities?: readonly SecretVisibility[];
    }): readonly PersistentSecretSummary[];
    listActiveForMasking(
        scopes?: readonly string[],
    ): readonly ResolvedPersistentSecret[];
    set(input: PersistentSecretSetInput): PersistentSecretSummary;
}

export interface DeclaredExtensionSecretSlot {
    readonly configured: boolean;
    readonly extensionId: string;
    readonly key: string;
    readonly optional: boolean;
    readonly scope: string;
    readonly summary: string;
    readonly visibility: SecretVisibility;
}

export type ExtensionSecretSlotReader = () => readonly {
    readonly extensionId: string;
    readonly slots: readonly ExtensionSecretSlotDeclaration[];
}[];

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
    deletePersistent?(
        scope: string,
        key: string,
    ): { readonly deleted: boolean; readonly key: string; readonly scope: string };
    deleteScope?(scope: string): { readonly deletedCount: number; readonly scope: string };
    list(ctxId: string): readonly ContextSecretSummary[];
    listDeclaredSlots?(extensionId?: string): readonly DeclaredExtensionSecretSlot[];
    listPersistent?(options?: {
        readonly scope?: string;
        readonly visibilities?: readonly SecretVisibility[];
    }): readonly PersistentSecretSummary[];
    putToFile(input: SecretPutToFileInput, signal?: AbortSignal): Promise<SecretPutResult>;
    set(input: ContextSecretSetInput): ContextSecretSummary;
    setFromFile(input: SecretSetFromFileInput, signal?: AbortSignal): Promise<ContextSecretSummary>;
    setPersistent?(input: PersistentSecretSetInput): PersistentSecretSummary;
}
