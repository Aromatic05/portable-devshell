import {
    controlErrorCodes,
    createRemoteError,
    routeModule,
    type ControlPortContext,
    type ControlPortDefinition,
    type JsonValue,
} from "@portable-devshell/shared";

import type {
    ContextSecretSource,
    SecretServiceApi,
    SecretSshLocation,
    SecretSshTransport,
} from "./Api.js";
import { validateSecretVisibility } from "./PersistentSecretStore.js";

export function createSecretRouteModule(
    service: SecretServiceApi,
): ControlPortDefinition {
    return routeModule("secret", {
        delete: (request, context) => {
            requireAuthorizedSecretPeer(context);
            const value = readRecord(request.payload, "secret.delete");
            const ctxId = readString(value.ctxId, "ctxId");
            const key = readString(value.key, "key");
            return service.delete(ctxId, key) as unknown as JsonValue;
        },
        list: (request, context) => {
            requireAuthorizedSecretPeer(context);
            const value = readRecord(request.payload, "secret.list");
            const ctxId = readString(value.ctxId, "ctxId");
            return { secrets: service.list(ctxId) } as unknown as JsonValue;
        },
        persistentDelete: (request, context) => {
            requireAuthorizedSecretPeer(context);
            if (service.deletePersistent === undefined) {
                throw createRemoteError({
                    code: "secret.persistentUnavailable",
                    message: "Control persistent secret vault is unavailable.",
                    retryable: false,
                });
            }
            const value = readRecord(request.payload, "secret.persistentDelete");
            const scope = readString(value.scope, "scope");
            const key = readString(value.key, "key");
            return service.deletePersistent(scope, key) as unknown as JsonValue;
        },
        persistentList: (request, context) => {
            requireAuthorizedSecretPeer(context);
            const value =
                request.payload === undefined
                    ? {}
                    : readRecord(request.payload, "secret.persistentList");
            const scope = readOptionalString(value.scope);
            return {
                secrets:
                    service.listPersistent?.({
                        ...(scope === undefined ? {} : { scope }),
                    }) ?? [],
            } as unknown as JsonValue;
        },
        persistentSet: (request, context) => {
            requireAuthorizedSecretPeer(context);
            if (service.setPersistent === undefined) {
                throw createRemoteError({
                    code: "secret.persistentUnavailable",
                    message: "Control persistent secret vault is unavailable.",
                    retryable: false,
                });
            }
            const value = readRecord(request.payload, "secret.persistentSet");
            const bytesBase64 = readString(value.bytesBase64, "bytesBase64");
            const decoded = Buffer.from(bytesBase64, "base64");
            const ttlSec = readOptionalNumber(value.ttlSec);
            const source = readSource(value.source, context);
            const visibility =
                value.visibility === undefined
                    ? undefined
                    : validateSecretVisibility(value.visibility);
            try {
                return service.setPersistent({
                    bytes: new Uint8Array(
                        decoded.buffer,
                        decoded.byteOffset,
                        decoded.byteLength,
                    ),
                    key: readString(value.key, "key"),
                    scope: readString(value.scope, "scope"),
                    source,
                    ...(ttlSec === undefined ? {} : { ttlSec }),
                    ...(visibility === undefined ? {} : { visibility }),
                }) as unknown as JsonValue;
            } finally {
                decoded.fill(0);
            }
        },
        slots: (request, context) => {
            requireAuthorizedSecretPeer(context);
            const value =
                request.payload === undefined
                    ? {}
                    : readRecord(request.payload, "secret.slots");
            const extensionId = readOptionalString(value.extensionId);
            return {
                slots: service.listDeclaredSlots?.(extensionId) ?? [],
            } as unknown as JsonValue;
        },
        putToFile: async (request, context) => {
            requireAuthorizedSecretPeer(context);
            const value = readRecord(request.payload, "secret.putToFile");
            const ssh = readOptionalSsh(value.ssh);
            const path = readOptionalString(value.path);
            const workspace = readOptionalString(value.workspace);
            const mode = readOptionalNumber(value.mode);
            const transport = readOptionalTransport(value.transport);
            return (await service.putToFile(
                {
                    ctxId: readString(value.ctxId, "ctxId"),
                    instance: readString(value.instance, "instance"),
                    key: readString(value.key, "key"),
                    ...(mode === undefined ? {} : { mode }),
                    ...(value.overwrite === true ? { overwrite: true } : {}),
                    ...(path === undefined ? {} : { path }),
                    ...(ssh === undefined ? {} : { ssh }),
                    ...(transport === undefined ? {} : { transport }),
                    ...(workspace === undefined ? {} : { workspace }),
                },
                context.signal,
            )) as unknown as JsonValue;
        },
        set: (request, context) => {
            requireAuthorizedSecretPeer(context);
            const value = readRecord(request.payload, "secret.set");
            const bytesBase64 = readString(value.bytesBase64, "bytesBase64");
            const decoded = Buffer.from(bytesBase64, "base64");
            const ttlSec = readOptionalNumber(value.ttlSec);
            const scopeInstance = readOptionalString(value.instance);
            const source = readSource(value.source, context);
            try {
                return service.set({
                    bytes: new Uint8Array(
                        decoded.buffer,
                        decoded.byteOffset,
                        decoded.byteLength,
                    ),
                    ctxId: readString(value.ctxId, "ctxId"),
                    ...(scopeInstance === undefined
                        ? {}
                        : { instance: scopeInstance }),
                    key: readString(value.key, "key"),
                    ...(value.once === true ? { once: true } : {}),
                    source,
                    ...(ttlSec === undefined ? {} : { ttlSec }),
                }) as unknown as JsonValue;
            } finally {
                decoded.fill(0);
            }
        },
        setFromFile: async (request, context) => {
            requireAuthorizedSecretPeer(context);
            const value = readRecord(request.payload, "secret.setFromFile");
            const ssh = readOptionalSsh(value.ssh);
            const path = readOptionalString(value.path);
            const workspace = readOptionalString(value.workspace);
            const ttlSec = readOptionalNumber(value.ttlSec);
            const maxBytes = readOptionalNumber(value.maxBytes);
            const scopeInstance = readOptionalString(value.scopeInstance);
            const transport = readOptionalTransport(value.transport);
            return (await service.setFromFile(
                {
                    ctxId: readString(value.ctxId, "ctxId"),
                    instance: readString(value.instance, "instance"),
                    key: readString(value.key, "key"),
                    ...(maxBytes === undefined ? {} : { maxBytes }),
                    ...(value.once === true ? { once: true } : {}),
                    ...(path === undefined ? {} : { path }),
                    ...(scopeInstance === undefined ? {} : { scopeInstance }),
                    ...(ssh === undefined ? {} : { ssh }),
                    ...(transport === undefined ? {} : { transport }),
                    ...(ttlSec === undefined ? {} : { ttlSec }),
                    ...(workspace === undefined ? {} : { workspace }),
                },
                context.signal,
            )) as unknown as JsonValue;
        },
    });
}

function requireAuthorizedSecretPeer(context: ControlPortContext): void {
    if (
        (context.peer === "cli" && context.subject?.kind === "local-owner") ||
        context.peer === "web" ||
        context.peer === "tui"
    ) {
        return;
    }
    throw createRemoteError({
        code: controlErrorCodes.debugAccessDenied,
        message: "Secret store operations require local owner CLI, WebUI, or TUI access.",
        retryable: false,
    });
}

function readSource(
    raw: JsonValue | undefined,
    context: ControlPortContext,
): ContextSecretSource {
    if (
        raw === "cli" ||
        raw === "webui" ||
        raw === "tui" ||
        raw === "stdin" ||
        raw === "worker-file" ||
        raw === "ssh-file"
    ) {
        return raw;
    }
    if (context.peer === "web") return "webui";
    if (context.peer === "tui") return "tui";
    return "cli";
}

function readRecord(
    payload: JsonValue | undefined,
    operation: string,
): Record<string, JsonValue> {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
        throw createRemoteError({
            code: "secret.invalidParams",
            message: `${operation} requires an object payload.`,
            retryable: false,
        });
    }
    return payload;
}

function readString(value: JsonValue | undefined, field: string): string {
    if (typeof value !== "string" || value.length === 0) {
        throw createRemoteError({
            code: "secret.invalidParams",
            message: `${field} must be a non-empty string.`,
            retryable: false,
        });
    }
    return value;
}

function readOptionalString(value: JsonValue | undefined): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readOptionalNumber(value: JsonValue | undefined): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readOptionalTransport(
    value: JsonValue | undefined,
): SecretSshTransport | undefined {
    if (value === undefined) return undefined;
    if (value === "auto" || value === "sftp" || value === "ssh-pipe") {
        return value;
    }
    throw createRemoteError({
        code: "secret.invalidTransport",
        message: "transport must be one of auto, sftp, or ssh-pipe.",
        retryable: false,
    });
}

function readOptionalSsh(
    value: JsonValue | undefined,
): SecretSshLocation | undefined {
    if (value === undefined) return undefined;
    const record = readRecord(value, "ssh");
    return {
        host: readString(record.host, "ssh.host"),
        remotePath: readString(record.remotePath, "ssh.remotePath"),
    };
}
