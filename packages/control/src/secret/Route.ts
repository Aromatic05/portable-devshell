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
import { requirePersistent, withDecodedBytes } from "./Service.js";

const VALID_SOURCES = new Set<string>(["cli", "webui", "tui", "stdin", "worker-file", "ssh-file"]);

export function createSecretControlObject(service: SecretServiceApi): ControlObjectSpec {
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
                const visibility =
                    v.visibility === undefined ? undefined : validateSecretVisibility(v.visibility);
                return withDecodedBytes(readString(v.bytesBase64, "bytesBase64"), (bytes) =>
                    setPersistent({
                        bytes,
                        key: readString(v.key, "key"),
                        scope: readString(v.scope, "scope"),
                        source: readSource(v.source, context),
                        ...Input.compact({ ttlSec: optNum(v.ttlSec), visibility }),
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
                return (await service.putToFile(
                    {
                        ctxId: readString(v.ctxId, "ctxId"),
                        instance: readString(v.instance, "instance"),
                        key: readString(v.key, "key"),
                        ...Input.compact({
                            mode: optNum(v.mode),
                            overwrite: v.overwrite === true ? true : undefined,
                            path: optStr(v.path),
                            ssh: optSsh(v.ssh),
                            transport: optTransport(v.transport),
                            workspace: optStr(v.workspace),
                        }),
                    },
                    context.signal,
                )) as unknown as JsonValue;
            }),
            set: ControlObject.ownerWrite((payload, context) => {
                const v = readRecord(payload, "secret.set");
                return withDecodedBytes(readString(v.bytesBase64, "bytesBase64"), (bytes) =>
                    service.set({
                        bytes,
                        ctxId: readString(v.ctxId, "ctxId"),
                        key: readString(v.key, "key"),
                        source: readSource(v.source, context),
                        ...Input.compact({
                            instance: optStr(v.instance),
                            once: v.once === true ? true : undefined,
                            ttlSec: optNum(v.ttlSec),
                        }),
                    }),
                ) as unknown as JsonValue;
            }),
            setFromFile: ControlObject.ownerWrite(async (payload, context) => {
                const v = readRecord(payload, "secret.setFromFile");
                return (await service.setFromFile(
                    {
                        ctxId: readString(v.ctxId, "ctxId"),
                        instance: readString(v.instance, "instance"),
                        key: readString(v.key, "key"),
                        ...Input.compact({
                            maxBytes: optNum(v.maxBytes),
                            once: v.once === true ? true : undefined,
                            path: optStr(v.path),
                            scopeInstance: optStr(v.scopeInstance),
                            ssh: optSsh(v.ssh),
                            transport: optTransport(v.transport),
                            ttlSec: optNum(v.ttlSec),
                            workspace: optStr(v.workspace),
                        }),
                    },
                    context.signal,
                )) as unknown as JsonValue;
            }),
        },
    });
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
