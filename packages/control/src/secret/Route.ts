import {
    createRemoteError,
    type JsonValue,
    ControlObject,
    Input,
    type ControlObjectInvocationContext,
    type ControlObjectSpec,
} from "@portable-devshell/shared";

import type {
    ContextSecretSource,
    SecretServiceApi,
    SecretSshLocation,
    SecretSshTransport,
} from "./Api.js";
import { validateSecretVisibility } from "./PersistentSecretStore.js";

const VALID_SOURCES = new Set<string>(["cli", "webui", "tui", "stdin", "worker-file", "ssh-file"]);

export function createSecretControlObject(service: SecretServiceApi): ControlObjectSpec {
    const requirePersistent = <T>(fn: T | undefined): T => {
        if (fn !== undefined) return fn;
        throw createRemoteError({
            code: "secret.persistentUnavailable",
            message: "Control persistent secret vault is unavailable.",
            retryable: false,
        });
    };

    return ControlObject.define({
        objectId: "/control/secret",
        methods: {
            delete: ControlObject.ownerWrite((payload) => {
                const v = readRecord(payload, "secret.delete");
                return service.delete(
                    readString(v.ctxId, "ctxId"),
                    readString(v.key, "key"),
                ) as unknown as JsonValue;
            }),
            list: ControlObject.ownerRead((payload) => {
                const v = readRecord(payload, "secret.list");
                return {
                    secrets: service.list(readString(v.ctxId, "ctxId")),
                } as unknown as JsonValue;
            }),
            persistentDelete: ControlObject.ownerWrite((payload) => {
                const del = requirePersistent(service.deletePersistent);
                const v = readRecord(payload, "secret.persistentDelete");
                return del(
                    readString(v.scope, "scope"),
                    readString(v.key, "key"),
                ) as unknown as JsonValue;
            }),
            persistentList: ControlObject.ownerRead((payload) => {
                const v = payload === undefined ? {} : readRecord(payload, "secret.persistentList");
                const scope = optStr(v.scope);
                return {
                    secrets: service.listPersistent?.(scope === undefined ? {} : { scope }) ?? [],
                } as unknown as JsonValue;
            }),
            persistentSet: ControlObject.ownerWrite((payload, context) => {
                const setPersistent = requirePersistent(service.setPersistent);
                const v = readRecord(payload, "secret.persistentSet");
                const ttlSec = optNum(v.ttlSec);
                const visibility =
                    v.visibility === undefined ? undefined : validateSecretVisibility(v.visibility);
                return withDecodedBytes(readString(v.bytesBase64, "bytesBase64"), (bytes) =>
                    setPersistent({
                        bytes,
                        key: readString(v.key, "key"),
                        scope: readString(v.scope, "scope"),
                        source: readSource(v.source, context),
                        ...(ttlSec === undefined ? {} : { ttlSec }),
                        ...(visibility === undefined ? {} : { visibility }),
                    }),
                ) as unknown as JsonValue;
            }),
            slots: ControlObject.ownerRead((payload) => {
                const v = payload === undefined ? {} : readRecord(payload, "secret.slots");
                return {
                    slots: service.listDeclaredSlots?.(optStr(v.extensionId)) ?? [],
                } as unknown as JsonValue;
            }),
            putToFile: ControlObject.ownerWrite(async (payload, context) => {
                const v = readRecord(payload, "secret.putToFile");
                const mode = optNum(v.mode);
                const path = optStr(v.path);
                const ssh = optSsh(v.ssh);
                const transport = optTransport(v.transport);
                const workspace = optStr(v.workspace);
                return (await service.putToFile(
                    {
                        ctxId: readString(v.ctxId, "ctxId"),
                        instance: readString(v.instance, "instance"),
                        key: readString(v.key, "key"),
                        ...(mode === undefined ? {} : { mode }),
                        ...(v.overwrite === true ? { overwrite: true } : {}),
                        ...(path === undefined ? {} : { path }),
                        ...(ssh === undefined ? {} : { ssh }),
                        ...(transport === undefined ? {} : { transport }),
                        ...(workspace === undefined ? {} : { workspace }),
                    },
                    context.signal,
                )) as unknown as JsonValue;
            }),
            set: ControlObject.ownerWrite((payload, context) => {
                const v = readRecord(payload, "secret.set");
                const ttlSec = optNum(v.ttlSec);
                const instance = optStr(v.instance);
                return withDecodedBytes(readString(v.bytesBase64, "bytesBase64"), (bytes) =>
                    service.set({
                        bytes,
                        ctxId: readString(v.ctxId, "ctxId"),
                        ...(instance === undefined ? {} : { instance }),
                        key: readString(v.key, "key"),
                        ...(v.once === true ? { once: true } : {}),
                        source: readSource(v.source, context),
                        ...(ttlSec === undefined ? {} : { ttlSec }),
                    }),
                ) as unknown as JsonValue;
            }),
            setFromFile: ControlObject.ownerWrite(async (payload, context) => {
                const v = readRecord(payload, "secret.setFromFile");
                const maxBytes = optNum(v.maxBytes);
                const path = optStr(v.path);
                const scopeInstance = optStr(v.scopeInstance);
                const ssh = optSsh(v.ssh);
                const transport = optTransport(v.transport);
                const ttlSec = optNum(v.ttlSec);
                const workspace = optStr(v.workspace);
                return (await service.setFromFile(
                    {
                        ctxId: readString(v.ctxId, "ctxId"),
                        instance: readString(v.instance, "instance"),
                        key: readString(v.key, "key"),
                        ...(maxBytes === undefined ? {} : { maxBytes }),
                        ...(v.once === true ? { once: true } : {}),
                        ...(path === undefined ? {} : { path }),
                        ...(scopeInstance === undefined ? {} : { scopeInstance }),
                        ...(ssh === undefined ? {} : { ssh }),
                        ...(transport === undefined ? {} : { transport }),
                        ...(ttlSec === undefined ? {} : { ttlSec }),
                        ...(workspace === undefined ? {} : { workspace }),
                    },
                    context.signal,
                )) as unknown as JsonValue;
            }),
        },
    });
}

function withDecodedBytes<T>(bytesBase64: string, fn: (bytes: Uint8Array) => T): T {
    const decoded = Buffer.from(bytesBase64, "base64");
    try {
        return fn(new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength));
    } finally {
        decoded.fill(0);
    }
}

function readSource(
    raw: JsonValue | undefined,
    context: ControlObjectInvocationContext,
): ContextSecretSource {
    if (typeof raw === "string" && VALID_SOURCES.has(raw)) return raw as ContextSecretSource;
    const peer = context.portContext?.peer;
    return peer === "web" ? "webui" : peer === "tui" ? "tui" : "cli";
}

const { record: readRecord, string: readString } = Input.parser("secret.invalidParams");
const optStr = (v: JsonValue | undefined): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;
const optNum = (v: JsonValue | undefined): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;

function optTransport(value: JsonValue | undefined): SecretSshTransport | undefined {
    if (value === undefined) return undefined;
    if (value === "auto" || value === "sftp" || value === "ssh-pipe") return value;
    throw createRemoteError({
        code: "secret.invalidTransport",
        message: "transport must be one of auto, sftp, or ssh-pipe.",
        retryable: false,
    });
}

function optSsh(value: JsonValue | undefined): SecretSshLocation | undefined {
    if (value === undefined) return undefined;
    const r = readRecord(value, "ssh");
    return {
        host: readString(r.host, "ssh.host"),
        remotePath: readString(r.remotePath, "ssh.remotePath"),
    };
}
