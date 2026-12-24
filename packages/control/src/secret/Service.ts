import {
    asInstanceName,
    controlErrorCodes,
    createPortClient,
    createRemoteError,
    Input,
    type Endpoint,
} from "@portable-devshell/shared";

import type { SecretVisibility } from "@portable-devshell/extension/secret";
import { isEntryInstanceAllowedTarget } from "../instance/Public.js";
import type { InstanceRegistry } from "../instance/Api.js";
import type {
    ContextSecretSetInput,
    ContextSecretStoreApi,
    ContextSecretSummary,
    DeclaredExtensionSecretSlot,
    ExtensionSecretSlotReader,
    PersistentSecretSetInput,
    PersistentSecretStoreApi,
    PersistentSecretSummary,
    SecretPutResult,
    SecretPutToFileInput,
    SecretServiceApi,
    SecretSetFromFileInput,
} from "./Api.js";
import { defaultVisibilityForScope, validateSecretVisibility } from "./PersistentSecretStore.js";

interface SecretServiceOptions {
    readonly declaredSlots?: ExtensionSecretSlotReader;
    readonly endpoint: Endpoint;
    readonly instances: InstanceRegistry;
    readonly isInstanceMasked?: (ctxId: string, instance: string) => boolean;
    readonly persistent?: PersistentSecretStoreApi;
    readonly store: ContextSecretStoreApi;
}

export class SecretService implements SecretServiceApi {
    readonly #options: SecretServiceOptions;

    constructor(options: SecretServiceOptions) {
        this.#options = options;
    }

    set(input: ContextSecretSetInput): ContextSecretSummary {
        return this.#options.store.set(input);
    }

    list(ctxId: string): readonly ContextSecretSummary[] {
        return this.#options.store.list(ctxId);
    }

    delete(ctxId: string, key: string): { readonly deleted: boolean; readonly key: string } {
        return { deleted: this.#options.store.delete(ctxId, key), key };
    }

    setPersistent(input: PersistentSecretSetInput): PersistentSecretSummary {
        return requirePersistent(this.#options.persistent).set(input);
    }

    listPersistent(options?: {
        readonly scope?: string;
        readonly visibilities?: readonly SecretVisibility[];
    }): readonly PersistentSecretSummary[] {
        return requirePersistent(this.#options.persistent).list(options);
    }

    deletePersistent(
        scope: string,
        key: string,
    ): { readonly deleted: boolean; readonly key: string; readonly scope: string } {
        return {
            deleted: requirePersistent(this.#options.persistent).delete(scope, key),
            key,
            scope,
        };
    }

    deleteScope(scope: string): { readonly deletedCount: number; readonly scope: string } {
        return {
            deletedCount: requirePersistent(this.#options.persistent).deleteScope(scope),
            scope,
        };
    }

    listDeclaredSlots(extensionId?: string): readonly DeclaredExtensionSecretSlot[] {
        const declared = this.#options.declaredSlots?.() ?? [];
        const vault = this.#options.persistent;
        const out: DeclaredExtensionSecretSlot[] = [];
        for (const group of declared) {
            if (extensionId !== undefined && group.extensionId !== extensionId) {
                continue;
            }
            const scope = `extension:${group.extensionId}`;
            for (const slot of group.slots) {
                out.push(
                    Object.freeze({
                        configured: vault?.has(scope, slot.key) ?? false,
                        extensionId: group.extensionId,
                        key: slot.key,
                        optional: slot.optional === true,
                        scope,
                        summary: slot.summary,
                        visibility: slot.visibility ?? defaultVisibilityForScope(scope),
                    }),
                );
            }
        }
        out.sort((left, right) =>
            left.extensionId === right.extensionId
                ? left.key.localeCompare(right.key)
                : left.extensionId.localeCompare(right.extensionId),
        );
        return out;
    }

    async setFromFile(
        input: SecretSetFromFileInput,
        signal?: AbortSignal,
    ): Promise<ContextSecretSummary> {
        this.#assertTargetAllowed(input.instance, input.entryInstance, input.ctxId);
        const port = createPortClient(
            this.#options.endpoint,
            asInstanceName(input.instance),
            "secret",
        );
        let reply: { readonly bytes: number; readonly bytesBase64: string };
        if (input.ssh !== undefined) {
            reply = await port.request(
                "secret.ssh.read",
                {
                    host: input.ssh.host,
                    remotePath: input.ssh.remotePath,
                    ...Input.compact({ maxBytes: input.maxBytes, transport: input.transport }),
                },
                signal,
            );
        } else if (input.path !== undefined && input.path.length > 0) {
            reply = await port.request(
                "secret.file.read",
                {
                    path: input.path,
                    ...Input.compact({ maxBytes: input.maxBytes, workspace: input.workspace }),
                },
                signal,
            );
        } else {
            throw createRemoteError({
                code: "secret.invalidSource",
                message: "secret setFromFile requires either path or ssh.",
                retryable: false,
            });
        }

        return withDecodedBytes(reply.bytesBase64, (bytes) =>
            this.#options.store.set({
                bytes,
                ctxId: input.ctxId,
                key: input.key,
                source: input.ssh !== undefined ? "ssh-file" : "worker-file",
                ...Input.compact({
                    instance: input.scopeInstance,
                    once: input.once,
                    ttlSec: input.ttlSec,
                }),
            }),
        );
    }

    async putToFile(input: SecretPutToFileInput, signal?: AbortSignal): Promise<SecretPutResult> {
        this.#assertTargetAllowed(input.instance, input.entryInstance, input.ctxId);
        const resolved = this.#options.store.readBytes(input.ctxId, input.key, input.instance);
        if (resolved === undefined) {
            throw createRemoteError({
                code: "secret.notFound",
                details: { key: input.key },
                message: `Secret ${input.key} was not found in the current context.`,
                retryable: false,
            });
        }

        const port = createPortClient(
            this.#options.endpoint,
            asInstanceName(input.instance),
            "secret",
        );
        try {
            if (input.ssh !== undefined) {
                const reply = await port.request<{
                    bytes: number;
                    host: string;
                    mode: string;
                    remotePath: string;
                    transport: string;
                }>(
                    "secret.ssh.write",
                    {
                        bytesBase64: resolved.base64,
                        host: input.ssh.host,
                        overwrite: input.overwrite === true,
                        remotePath: input.ssh.remotePath,
                        ...Input.compact({ mode: input.mode, transport: input.transport }),
                    },
                    signal,
                );
                return {
                    bytes: reply.bytes,
                    host: reply.host,
                    mode: reply.mode,
                    remotePath: reply.remotePath,
                    transport: reply.transport,
                };
            }
            if (input.path !== undefined && input.path.length > 0) {
                const reply = await port.request<{ bytes: number; mode: string; path: string }>(
                    "secret.file.write",
                    {
                        bytesBase64: resolved.base64,
                        overwrite: input.overwrite === true,
                        path: input.path,
                        ...Input.compact({ mode: input.mode, workspace: input.workspace }),
                    },
                    signal,
                );
                return {
                    bytes: reply.bytes,
                    instance: input.instance,
                    mode: reply.mode,
                    path: reply.path,
                };
            }
            throw createRemoteError({
                code: "secret.invalidTarget",
                message: "secret putToFile requires either path or ssh.",
                retryable: false,
            });
        } finally {
            resolved.bytes.fill(0);
        }
    }

    #assertTargetAllowed(targetInstance: string, entryInstance?: string, ctxId?: string): void {
        const target = this.#options.instances.get(targetInstance);
        if (target === undefined) {
            throw createRemoteError({
                code: controlErrorCodes.instanceNotFound,
                details: { instance: targetInstance },
                message: `Instance ${targetInstance} was not found or is disabled.`,
                retryable: false,
            });
        }
        if (
            ctxId !== undefined &&
            this.#options.isInstanceMasked?.(ctxId, targetInstance) === true
        ) {
            throw createRemoteError({
                code: controlErrorCodes.instanceNotFound,
                details: { instance: targetInstance },
                message: `Instance ${targetInstance} is masked in context ${ctxId}.`,
                retryable: false,
            });
        }
        if (entryInstance === undefined || entryInstance === targetInstance) {
            return;
        }
        if (!isEntryInstanceAllowedTarget(this.#options.instances, entryInstance, targetInstance)) {
            throw createRemoteError({
                code: controlErrorCodes.instanceNotFound,
                details: { instance: targetInstance },
                message: `Instance ${targetInstance} is not authorized by ${entryInstance} remote ACL.`,
                retryable: false,
            });
        }
    }
}

export function requirePersistent<T>(value: T | undefined): T {
    if (value !== undefined) return value;
    throw createRemoteError({
        code: "secret.persistentUnavailable",
        message: "Control persistent secret vault is unavailable.",
        retryable: false,
    });
}

export function withDecodedBytes<T>(bytesBase64: string, fn: (bytes: Uint8Array) => T): T {
    const decoded = Buffer.from(bytesBase64, "base64");
    try {
        return fn(new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength));
    } finally {
        decoded.fill(0);
    }
}

const optStr = (value: unknown): string | undefined =>
    typeof value === "string" && value.length > 0 ? value : undefined;
const optNum = (value: unknown): number | undefined =>
    typeof value === "number" ? value : undefined;
const optTransport = (value: unknown): "auto" | "sftp" | "ssh-pipe" | undefined =>
    value === "auto" || value === "sftp" || value === "ssh-pipe" ? value : undefined;
const readSecretSource = (value: unknown) =>
    value === "stdin" ||
    value === "webui" ||
    value === "tui" ||
    value === "worker-file" ||
    value === "ssh-file"
        ? value
        : ("cli" as const);

export async function dispatchSecretStoreRequest(
    service: SecretServiceApi,
    raw: unknown,
    signal?: AbortSignal,
    options?: { readonly localOwner?: boolean },
): Promise<unknown> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new TypeError("secret.store request must be an object.");
    }
    const req = raw as Record<string, unknown>;
    const op = req.op;
    if (
        op === "persistentSet" ||
        op === "persistentList" ||
        op === "persistentDelete" ||
        op === "slots"
    ) {
        if (options?.localOwner !== true) {
            throw createRemoteError({
                code: controlErrorCodes.debugAccessDenied,
                message: `Persistent secret operation ${op} requires local owner authority.`,
                retryable: false,
            });
        }
        if (op === "slots") {
            return { slots: service.listDeclaredSlots?.(optStr(req.extensionId)) ?? [] };
        }
        if (op === "persistentList") {
            const visibilities = Array.isArray(req.visibilities)
                ? req.visibilities.map((v) => validateSecretVisibility(v))
                : undefined;
            return {
                secrets:
                    service.listPersistent?.(
                        Input.compact({ scope: optStr(req.scope), visibilities }),
                    ) ?? [],
            };
        }
        if (op === "persistentDelete") {
            return requirePersistent(service.deletePersistent).call(
                service,
                String(req.scope ?? ""),
                String(req.key ?? ""),
            );
        }
        const setPersistent = requirePersistent(service.setPersistent);
        return withDecodedBytes(String(req.bytesBase64 ?? ""), (bytes) =>
            setPersistent.call(service, {
                bytes,
                key: String(req.key ?? ""),
                scope: String(req.scope ?? ""),
                source: readSecretSource(req.source),
                ...Input.compact({
                    ttlSec: optNum(req.ttlSec),
                    visibility:
                        req.visibility === undefined
                            ? undefined
                            : validateSecretVisibility(req.visibility),
                }),
            }),
        );
    }
    if (op === "list") {
        return { secrets: service.list(String(req.ctxId ?? "")) };
    }
    if (op === "delete") {
        return service.delete(String(req.ctxId ?? ""), String(req.key ?? ""));
    }
    if (op === "set") {
        return withDecodedBytes(String(req.bytesBase64 ?? ""), (bytes) =>
            service.set({
                bytes,
                ctxId: String(req.ctxId ?? ""),
                key: String(req.key ?? ""),
                source: readSecretSource(req.source),
                ...Input.compact({
                    instance: optStr(req.instance),
                    once: req.once === true ? true : undefined,
                    ttlSec: optNum(req.ttlSec),
                }),
            }),
        );
    }
    if (op === "setFromFile") {
        return await service.setFromFile(
            {
                ctxId: String(req.ctxId ?? ""),
                instance: String(req.instance ?? ""),
                key: String(req.key ?? ""),
                ...Input.compact({
                    entryInstance: optStr(req.entryInstance),
                    maxBytes: optNum(req.maxBytes),
                    once: req.once === true ? true : undefined,
                    path: optStr(req.path),
                    scopeInstance: optStr(req.scopeInstance),
                    ssh: parseOptionalSsh(req.ssh),
                    transport: optTransport(req.transport),
                    ttlSec: optNum(req.ttlSec),
                    workspace: optStr(req.workspace),
                }),
            },
            signal,
        );
    }
    if (op === "putToFile") {
        return await service.putToFile(
            {
                ctxId: String(req.ctxId ?? ""),
                instance: String(req.instance ?? ""),
                key: String(req.key ?? ""),
                ...Input.compact({
                    entryInstance: optStr(req.entryInstance),
                    mode: optNum(req.mode),
                    overwrite: req.overwrite === true ? true : undefined,
                    path: optStr(req.path),
                    ssh: parseOptionalSsh(req.ssh),
                    transport: optTransport(req.transport),
                    workspace: optStr(req.workspace),
                }),
            },
            signal,
        );
    }
    throw new TypeError(`Unsupported secret.store operation: ${String(op)}`);
}

function parseOptionalSsh(
    raw: unknown,
): { readonly host: string; readonly remotePath: string } | undefined {
    if (raw === undefined) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new TypeError("ssh target must be an object with host and remotePath.");
    }
    const value = raw as Record<string, unknown>;
    if (
        typeof value.host !== "string" ||
        value.host.length === 0 ||
        typeof value.remotePath !== "string" ||
        value.remotePath.length === 0
    ) {
        throw new TypeError("ssh target requires non-empty host and remotePath.");
    }
    return { host: value.host, remotePath: value.remotePath };
}
