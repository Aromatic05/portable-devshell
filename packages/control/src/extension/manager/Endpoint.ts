import {
    isLocalHostControlSubject,
    isOwnerControlSubject,
    requirePort,
    createRemoteError,
    controlErrorCodes,
    type JsonValue,
    type ControlPortContext,
    type ExtensionSnapshot,
} from "@portable-devshell/shared";
import {
    defineControlObject,
    ownerRead,
    ownerWrite,
    type ControlObjectInvocationContext,
    type ControlObjectSpec,
} from "../../util/ControlObject.js";

import { requireRecord } from "./Record.js";
import { installOfficialExtensionInControl } from "./CatalogInstall.js";
import type { CliCommandPort, ExtensionControlPort } from "../Api.js";
import type { InstanceRegistry } from "../../instance/Api.js";
import type { ObjectRegistry } from "../../object/Api.js";
import { attachObjectChangeStream } from "../../object/Public.js";
import {
    assertOnlyKeys as checkOnlyKeys,
    isRecord,
    readRecord as readInputRecord,
    readString,
} from "../../util/Input.js";

export interface ExtensionControlObjectOptions {
    cliCommands?: CliCommandPort;
    configuredDefault?: () => string | undefined;
    fetchImpl?: typeof fetch;
    hostVersion?: string;
    instances?: InstanceRegistry;
    objectRegistry?: ObjectRegistry;
    snapshot?: (context: ControlPortContext) => Promise<ExtensionSnapshot>;
}

export function createExtensionControlObject(
    port: ExtensionControlPort,
    control?: ExtensionControlObjectOptions,
): ControlObjectSpec {
    const revisioned = () => {
        const objectRegistry = requirePort(
            control?.objectRegistry,
            "Extension change stream is not configured.",
        );
        const snapshot = requirePort(
            control?.snapshot,
            "Extension change stream is not configured.",
        );
        return { objectRegistry, snapshot };
    };
    return defineControlObject({
        objectId: "extensions",
        methods: {
            disable: ownerWrite(async (input, context) => {
                requireLifecycleManagement(context);
                const parsed = readDisable(input);
                await port.disable(
                    parsed.extensionId,
                    parsed.cascade ? { cascade: true } : undefined,
                );
                return (await requireRecord(port, parsed.extensionId)) as unknown as JsonValue;
            }),
            enable: ownerWrite(async (input, context) => {
                requireLifecycleManagement(context);
                const id = readExtensionId(input);
                await port.enable(id);
                return (await requireRecord(port, id)) as unknown as JsonValue;
            }),
            get: ownerRead(async (input) =>
                (await requireRecord(port, readExtensionId(input))) as unknown as JsonValue),
            install: ownerWrite(async (input, context) => {
                requireLocalInstallManagement(context);
                const parsed = readInstallSource(input);
                return (await port.install(
                    parsed.sourcePath,
                    parsed.expectedExtensionId === undefined
                        ? undefined
                        : { expectedExtensionId: parsed.expectedExtensionId },
                )) as unknown as JsonValue;
            }),
            installFromCatalog: ownerWrite(async (input, context) => {
                requireLifecycleManagement(context);
                const parsed = readInstallFromCatalog(input);
                const configuredDefault = control?.configuredDefault?.();
                return (await installOfficialExtensionInControl({
                    cliCommands: control?.cliCommands,
                    ...(configuredDefault === undefined
                        ? {}
                        : { configuredDefault }),
                    extensionId: parsed.extensionId,
                    fetchImpl: control?.fetchImpl,
                    hostVersion: control?.hostVersion,
                    ...(parsed.instance === undefined ? {} : { instance: parsed.instance }),
                    instances: control?.instances,
                    ...(parsed.noRuntime === true ? { noRuntime: true } : {}),
                    port,
                    requestId: context.portContext?.requestId ?? "object-internal",
                    signal: context.signal,
                    ...(parsed.version === undefined ? {} : { version: parsed.version }),
                })) as unknown as JsonValue;
            }),
            list: ownerRead(async () => (await port.list()) as unknown as JsonValue),
            reload: ownerWrite(async (input, context) => {
                requireLifecycleManagement(context);
                const id = readExtensionId(input);
                await port.reload(id);
                return (await requireRecord(port, id)) as unknown as JsonValue;
            }),
            remove: ownerWrite(async (input, context) => {
                requireLifecycleManagement(context);
                const parsed = readRemove(input);
                return (await port.remove(parsed.extensionId, parsed.purge)) as unknown as JsonValue;
            }),
            snapshot: ownerRead(async (_input, context) =>
                await revisioned().snapshot(context.portContext ?? ({ signal: context.signal } as ControlPortContext)) as unknown as JsonValue),
        },
        subscribe: (stream, request) => {
            const value = readRecord(request.payload, "extension.subscribe");
            assertOnlyKeys(value, ["fromRevision"], "extension.subscribe");
            if (typeof value.fromRevision !== "number" || !Number.isSafeInteger(value.fromRevision) || value.fromRevision < 0)
                throw invalid("extension.subscribe requires a non-negative integer fromRevision.");
            attachObjectChangeStream(
                stream,
                revisioned().objectRegistry,
                value.fromRevision,
                (change) => change.kind === "extension" && isRecord(change.detail) && Array.isArray(change.detail.extensionIds),
                (change) => ({ extensionIds: (change.detail as { extensionIds: JsonValue[] }).extensionIds, revision: change.revision }),
            );
        },
        extraDefinitions: [{
            definition: {
                id: "extension.node",
                kind: "control",
                methods: [
                    { name: "get", visibility: "owner" },
                    { name: "enable", visibility: "owner" },
                    { name: "disable", visibility: "owner" },
                    { name: "reload", visibility: "owner" },
                    { name: "remove", visibility: "owner" },
                ],
                scope: "control",
            },
            handler: async (handle, method, input, context) => {
                const id = handle.path.slice("/extensions/".length);
                if (method === "get") return (await requireRecord(port, id)) as unknown as JsonValue;
                requireLifecycleManagement(context);
                if (method === "enable") { await port.enable(id); return (await requireRecord(port, id)) as unknown as JsonValue; }
                if (method === "disable") {
                    const cascade = isRecord(input) && input.cascade === true;
                    await port.disable(id, cascade ? { cascade: true } : undefined);
                    return (await requireRecord(port, id)) as unknown as JsonValue;
                }
                if (method === "reload") { await port.reload(id); return (await requireRecord(port, id)) as unknown as JsonValue; }
                if (method === "remove") {
                    const purge = isRecord(input) && input.purge === true;
                    return (await port.remove(id, purge)) as unknown as JsonValue;
                }
                throw invalid(`Unsupported extension node method: ${method}`);
            },
        }],
    });
}

function requireLifecycleManagement(context: ControlObjectInvocationContext): void {
    if (context.portContext && isOwnerControlSubject(context.portContext.subject)) return;
    throw createRemoteError({
        code: controlErrorCodes.extensionAccessDenied,
        message:
            "Extension lifecycle mutations require Owner authority under /control.",
        retryable: false,
    });
}

function requireLocalInstallManagement(context: ControlObjectInvocationContext): void {
    const pc = context.portContext;
    if (
        pc &&
        (pc.peer === "cli" || pc.peer === "tui") &&
        isLocalHostControlSubject(pc.subject)
    ) {
        return;
    }
    throw createRemoteError({
        code: controlErrorCodes.extensionAccessDenied,
        message:
            "Installing extensions from local host paths is restricted to the local owner CLI or TUI.",
        retryable: false,
    });
}

function readExtensionId(payload: JsonValue | undefined): string {
    const value = readRecord(payload, "Extension request");
    assertOnlyKeys(value, ["extensionId"], "Extension request");
    return readExtensionIdValue(value.extensionId);
}

function readInstallSource(payload: JsonValue | undefined): {
    expectedExtensionId?: string;
    sourcePath: string;
} {
    const value = readRecord(payload, "extension.install");
    assertOnlyKeys(
        value,
        ["expectedExtensionId", "sourcePath"],
        "extension.install",
    );
    const sourcePath = readString(
        value.sourcePath,
        "extension.install sourcePath",
        undefined,
        invalid,
    );
    const expectedExtensionId =
        value.expectedExtensionId === undefined
            ? undefined
            : readExtensionIdValue(value.expectedExtensionId);
    return {
        ...(expectedExtensionId === undefined ? {} : { expectedExtensionId }),
        sourcePath,
    };
}

function readInstallFromCatalog(payload: JsonValue | undefined): {
    extensionId: string;
    instance?: string;
    noRuntime?: boolean;
    version?: string;
} {
    const value = readRecord(payload, "extension.installFromCatalog");
    assertOnlyKeys(
        value,
        ["extensionId", "instance", "noRuntime", "version"],
        "extension.installFromCatalog",
    );
    const extensionId = readExtensionIdValue(value.extensionId);
    const version =
        value.version === undefined
            ? undefined
            : readString(value.version, "extension.installFromCatalog version", { trim: true }, invalid);
    const instance =
        value.instance === undefined
            ? undefined
            : readString(value.instance, "extension.installFromCatalog instance", { trim: true }, invalid);
    if (
        value.noRuntime !== undefined &&
        typeof value.noRuntime !== "boolean"
    ) {
        throw invalid(
            "extension.installFromCatalog noRuntime must be boolean.",
        );
    }
    return {
        extensionId,
        ...(instance === undefined ? {} : { instance }),
        ...(value.noRuntime === true ? { noRuntime: true } : {}),
        ...(version === undefined ? {} : { version }),
    };
}

function readDisable(payload: JsonValue | undefined): {
    cascade: boolean;
    extensionId: string;
} {
    const value = readRecord(payload, "extension.disable");
    assertOnlyKeys(value, ["cascade", "extensionId"], "extension.disable");
    if (value.cascade !== undefined && typeof value.cascade !== "boolean") {
        throw invalid("extension.disable cascade must be boolean.");
    }
    return {
        cascade: value.cascade === true,
        extensionId: readExtensionIdValue(value.extensionId),
    };
}

function readRemove(payload: JsonValue | undefined): {
    extensionId: string;
    purge: boolean;
} {
    const value = readRecord(payload, "extension.remove");
    assertOnlyKeys(value, ["extensionId", "purge"], "extension.remove");
    if (value.purge !== undefined && typeof value.purge !== "boolean") {
        throw invalid("extension.remove purge must be boolean.");
    }
    return {
        extensionId: readExtensionIdValue(value.extensionId),
        purge: value.purge === true,
    };
}

function readExtensionIdValue(value: JsonValue | undefined): string {
    if (typeof value === "string" && /^[a-z][a-z0-9-]*$/u.test(value))
        return value;
    throw invalid("extensionId must match [a-z][a-z0-9-]*.");
}

const readRecord = (payload: JsonValue | undefined, operation: string) =>
    readInputRecord<Record<string, JsonValue>>(payload, operation, invalid);

const assertOnlyKeys = (
    value: Record<string, JsonValue>,
    keys: readonly string[],
    operation: string,
) => checkOnlyKeys(value, keys, operation, invalid);

function invalid(message: string): Error {
    return createRemoteError({
        code: controlErrorCodes.extensionInvalid,
        message,
        retryable: false,
    });
}
