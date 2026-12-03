import {
    asInstanceName,
    controlErrorCodes,
    createPortClient,
    createRemoteError,
    type Endpoint,
} from "@portable-devshell/shared";

import type { InstanceRegistry } from "../instance/Api.js";
import type {
    ContextSecretSetInput,
    ContextSecretStoreApi,
    ContextSecretSummary,
    SecretPutResult,
    SecretPutToFileInput,
    SecretServiceApi,
    SecretSetFromFileInput,
} from "./Api.js";

export interface SecretServiceOptions {
    readonly endpoint: Endpoint;
    readonly instances: InstanceRegistry;
    readonly store: ContextSecretStoreApi;
}

interface WorkerSecretReadReply {
    readonly bytes: number;
    readonly bytesBase64: string;
    readonly transport?: string;
}

interface WorkerSecretFileWriteReply {
    readonly bytes: number;
    readonly mode: string;
    readonly path: string;
}

interface WorkerSecretSshWriteReply {
    readonly bytes: number;
    readonly host: string;
    readonly mode: string;
    readonly remotePath: string;
    readonly transport: string;
}

export class SecretService implements SecretServiceApi {
    readonly #endpoint: Endpoint;
    readonly #instances: InstanceRegistry;
    readonly #store: ContextSecretStoreApi;

    constructor(options: SecretServiceOptions) {
        this.#endpoint = options.endpoint;
        this.#instances = options.instances;
        this.#store = options.store;
    }

    set(input: ContextSecretSetInput): ContextSecretSummary {
        return this.#store.set(input);
    }

    list(ctxId: string): readonly ContextSecretSummary[] {
        return this.#store.list(ctxId);
    }

    delete(ctxId: string, key: string): { readonly deleted: boolean; readonly key: string } {
        return {
            deleted: this.#store.delete(ctxId, key),
            key,
        };
    }

    async setFromFile(
        input: SecretSetFromFileInput,
        signal?: AbortSignal,
    ): Promise<ContextSecretSummary> {
        this.#assertTargetAllowed(input.instance, input.entryInstance);
        const port = createPortClient(
            this.#endpoint,
            asInstanceName(input.instance),
            "secret",
        );
        let reply: WorkerSecretReadReply;
        if (input.ssh !== undefined) {
            reply = await port.request<WorkerSecretReadReply>(
                "secret.ssh.read",
                {
                    host: input.ssh.host,
                    remotePath: input.ssh.remotePath,
                    ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
                    ...(input.transport === undefined ? {} : { transport: input.transport }),
                },
                signal,
            );
        } else if (input.path !== undefined && input.path.length > 0) {
            reply = await port.request<WorkerSecretReadReply>(
                "secret.file.read",
                {
                    path: input.path,
                    ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
                    ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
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

        const decoded = Buffer.from(reply.bytesBase64, "base64");
        try {
            return this.#store.set({
                bytes: new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength),
                ctxId: input.ctxId,
                ...(input.scopeInstance === undefined
                    ? {}
                    : { instance: input.scopeInstance }),
                key: input.key,
                ...(input.once === undefined ? {} : { once: input.once }),
                source: input.ssh !== undefined ? "ssh-file" : "worker-file",
                ...(input.ttlSec === undefined ? {} : { ttlSec: input.ttlSec }),
            });
        } finally {
            decoded.fill(0);
        }
    }

    async putToFile(
        input: SecretPutToFileInput,
        signal?: AbortSignal,
    ): Promise<SecretPutResult> {
        this.#assertTargetAllowed(input.instance, input.entryInstance);
        const resolved = this.#store.readBytes(input.ctxId, input.key, input.instance);
        if (resolved === undefined) {
            throw createRemoteError({
                code: "secret.notFound",
                details: { key: input.key },
                message: `Secret ${input.key} was not found in the current context.`,
                retryable: false,
            });
        }

        const port = createPortClient(
            this.#endpoint,
            asInstanceName(input.instance),
            "secret",
        );
        try {
            if (input.ssh !== undefined) {
                const reply = await port.request<WorkerSecretSshWriteReply>(
                    "secret.ssh.write",
                    {
                        bytesBase64: resolved.base64,
                        host: input.ssh.host,
                        overwrite: input.overwrite === true,
                        remotePath: input.ssh.remotePath,
                        ...(input.mode === undefined ? {} : { mode: input.mode }),
                        ...(input.transport === undefined
                            ? {}
                            : { transport: input.transport }),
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
                const reply = await port.request<WorkerSecretFileWriteReply>(
                    "secret.file.write",
                    {
                        bytesBase64: resolved.base64,
                        overwrite: input.overwrite === true,
                        path: input.path,
                        ...(input.mode === undefined ? {} : { mode: input.mode }),
                        ...(input.workspace === undefined
                            ? {}
                            : { workspace: input.workspace }),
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

    #assertTargetAllowed(targetInstance: string, entryInstance?: string): void {
        const target = this.#instances.get(targetInstance);
        if (target === undefined) {
            throw createRemoteError({
                code: controlErrorCodes.instanceNotFound,
                details: { instance: targetInstance },
                message: `Instance ${targetInstance} was not found or is disabled.`,
                retryable: false,
            });
        }
        if (entryInstance === undefined || entryInstance === targetInstance) {
            return;
        }
        const allowed = isEntryInstanceAllowedTarget(
            this.#instances,
            entryInstance,
            targetInstance,
        );
        if (!allowed) {
            throw createRemoteError({
                code: controlErrorCodes.instanceNotFound,
                details: { instance: targetInstance },
                message: `Instance ${targetInstance} is not authorized by ${entryInstance} remote ACL.`,
                retryable: false,
            });
        }
    }
}

export async function dispatchSecretStoreRequest(
    service: SecretServiceApi,
    raw: unknown,
    signal?: AbortSignal,
): Promise<unknown> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new TypeError("secret.store request must be an object.");
    }
    const req = raw as Record<string, unknown>;
    const op = req.op;
    if (op === "list") {
        return { secrets: service.list(String(req.ctxId ?? "")) };
    }
    if (op === "delete") {
        return service.delete(String(req.ctxId ?? ""), String(req.key ?? ""));
    }
    if (op === "set") {
        const decoded = Buffer.from(String(req.bytesBase64 ?? ""), "base64");
        try {
            return service.set({
                bytes: new Uint8Array(
                    decoded.buffer,
                    decoded.byteOffset,
                    decoded.byteLength,
                ),
                ctxId: String(req.ctxId ?? ""),
                ...(typeof req.instance === "string" && req.instance.length > 0
                    ? { instance: req.instance }
                    : {}),
                key: String(req.key ?? ""),
                ...(req.once === true ? { once: true } : {}),
                source:
                    req.source === "stdin" ||
                    req.source === "webui" ||
                    req.source === "tui" ||
                    req.source === "worker-file" ||
                    req.source === "ssh-file"
                        ? req.source
                        : "cli",
                ...(typeof req.ttlSec === "number" ? { ttlSec: req.ttlSec } : {}),
            });
        } finally {
            decoded.fill(0);
        }
    }
    if (op === "setFromFile") {
        const ssh = parseOptionalSsh(req.ssh);
        return await service.setFromFile(
            {
                ctxId: String(req.ctxId ?? ""),
                ...(typeof req.entryInstance === "string" && req.entryInstance.length > 0
                    ? { entryInstance: req.entryInstance }
                    : {}),
                instance: String(req.instance ?? ""),
                key: String(req.key ?? ""),
                ...(typeof req.maxBytes === "number" ? { maxBytes: req.maxBytes } : {}),
                ...(req.once === true ? { once: true } : {}),
                ...(typeof req.path === "string" && req.path.length > 0
                    ? { path: req.path }
                    : {}),
                ...(typeof req.scopeInstance === "string" && req.scopeInstance.length > 0
                    ? { scopeInstance: req.scopeInstance }
                    : {}),
                ...(ssh === undefined ? {} : { ssh }),
                ...(req.transport === "auto" ||
                req.transport === "sftp" ||
                req.transport === "ssh-pipe"
                    ? { transport: req.transport }
                    : {}),
                ...(typeof req.ttlSec === "number" ? { ttlSec: req.ttlSec } : {}),
                ...(typeof req.workspace === "string" && req.workspace.length > 0
                    ? { workspace: req.workspace }
                    : {}),
            },
            signal,
        );
    }
    if (op === "putToFile") {
        const ssh = parseOptionalSsh(req.ssh);
        return await service.putToFile(
            {
                ctxId: String(req.ctxId ?? ""),
                ...(typeof req.entryInstance === "string" && req.entryInstance.length > 0
                    ? { entryInstance: req.entryInstance }
                    : {}),
                instance: String(req.instance ?? ""),
                key: String(req.key ?? ""),
                ...(typeof req.mode === "number" ? { mode: req.mode } : {}),
                ...(req.overwrite === true ? { overwrite: true } : {}),
                ...(typeof req.path === "string" && req.path.length > 0
                    ? { path: req.path }
                    : {}),
                ...(ssh === undefined ? {} : { ssh }),
                ...(req.transport === "auto" ||
                req.transport === "sftp" ||
                req.transport === "ssh-pipe"
                    ? { transport: req.transport }
                    : {}),
                ...(typeof req.workspace === "string" && req.workspace.length > 0
                    ? { workspace: req.workspace }
                    : {}),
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
import { isEntryInstanceAllowedTarget } from "../instance/Public.js";
