import {
    isLocalHostControlSubject,
    isOwnerControlSubject,
    requirePort,
    createRemoteError,
    controlErrorCodes,
    type JsonValue,
    type ControlPortContext,
    type ExtensionSnapshot,
    ControlObject,
    Input,
    type ControlObjectInvocationContext,
    type ControlObjectSpec,
} from "@portable-devshell/shared";

import { installOfficialExtensionInControl, requireRecord } from "./CatalogInstall.js";
import type { CliCommandPort, ExtensionControlPort, ExtensionMetadataView } from "../Api.js";
import type { InstanceRegistry } from "../../instance/Api.js";
import type { ObjectRegistry } from "../../object/Api.js";
import { attachObjectChangeStream } from "../../object/Public.js";

export function createExtensionControlObject(
    port: ExtensionControlPort,
    control?: {
        cliCommands?: CliCommandPort;
        configuredDefault?: () => string | undefined;
        fetchImpl?: typeof fetch;
        hostVersion?: string;
        inspectExtension?: (id: string) => Promise<ExtensionMetadataView | undefined>;
        instances?: InstanceRegistry;
        objectRegistry?: ObjectRegistry;
        snapshot?: (context: ControlPortContext) => Promise<ExtensionSnapshot>;
    },
): ControlObjectSpec {
    const readDetailedRecord = async (id: string): Promise<JsonValue> => {
        const record = await requireRecord(port, id);
        const metadata = await control?.inspectExtension?.(id);
        return (metadata === undefined
            ? record
            : { ...record, ...metadata }) as unknown as JsonValue;
    };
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
    return ControlObject.define({
        objectId: "/extensions",
        methods: {
            disable: ControlObject.ownerWrite(async (input, context) => {
                requireLifecycleManagement(context);
                const parsed = readExtensionFlag(input, "extension.disable", "cascade");
                await port.disable(parsed.extensionId, parsed.flag ? { cascade: true } : undefined);
                return (await requireRecord(port, parsed.extensionId)) as unknown as JsonValue;
            }),
            enable: ControlObject.ownerWrite(async (input, context) => {
                requireLifecycleManagement(context);
                const id = readExtensionId(input);
                await port.enable(id);
                return (await requireRecord(port, id)) as unknown as JsonValue;
            }),
            get: ControlObject.ownerRead(
                async (input) => await readDetailedRecord(readExtensionId(input)),
            ),
            install: ControlObject.ownerWrite(async (input, context) => {
                const pc = context.portContext;
                if (
                    !pc ||
                    (pc.peer !== "cli" && pc.peer !== "tui") ||
                    !isLocalHostControlSubject(pc.subject)
                ) {
                    throw createRemoteError({
                        code: controlErrorCodes.extensionAccessDenied,
                        message:
                            "Installing extensions from local host paths is restricted to the local owner CLI or TUI.",
                        retryable: false,
                    });
                }
                const parsed = readInstallSource(input);
                return (await port.install(
                    parsed.sourcePath,
                    parsed.expectedExtensionId === undefined
                        ? undefined
                        : { expectedExtensionId: parsed.expectedExtensionId },
                )) as unknown as JsonValue;
            }),
            installFromCatalog: ControlObject.ownerWrite(async (input, context) => {
                requireLifecycleManagement(context);
                const parsed = readInstallFromCatalog(input);
                const configuredDefault = control?.configuredDefault?.();
                return (await installOfficialExtensionInControl({
                    cliCommands: control?.cliCommands,
                    ...(configuredDefault === undefined ? {} : { configuredDefault }),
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
            list: ControlObject.ownerRead(async () => (await port.list()) as unknown as JsonValue),
            reload: ControlObject.ownerWrite(async (input, context) => {
                requireLifecycleManagement(context);
                const id = readExtensionId(input);
                await port.reload(id);
                return (await requireRecord(port, id)) as unknown as JsonValue;
            }),
            remove: ControlObject.ownerWrite(async (input, context) => {
                requireLifecycleManagement(context);
                const parsed = readExtensionFlag(input, "extension.remove", "purge");
                return (await port.remove(parsed.extensionId, parsed.flag)) as unknown as JsonValue;
            }),
            snapshot: ControlObject.ownerRead(
                async (_input, context) =>
                    (await revisioned().snapshot(
                        context.portContext ?? ({ signal: context.signal } as ControlPortContext),
                    )) as unknown as JsonValue,
            ),
        },
        extraDefinitions: [
            {
                definition: {
                    id: "extension.item",
                    kind: "control",
                    methods: [
                        { maintenanceWhenDisabled: true, name: "get", visibility: "owner" },
                        {
                            maintenanceWhenDisabled: true,
                            mutating: true,
                            name: "enable",
                            visibility: "owner",
                        },
                        {
                            maintenanceWhenDisabled: true,
                            mutating: true,
                            name: "disable",
                            visibility: "owner",
                        },
                        {
                            maintenanceWhenDisabled: true,
                            mutating: true,
                            name: "reload",
                            visibility: "owner",
                        },
                        {
                            maintenanceWhenDisabled: true,
                            mutating: true,
                            name: "remove",
                            visibility: "owner",
                        },
                    ],
                    scope: "control",
                },
                handler: async (handle, method, input, context) => {
                    const id = readExtensionIdValue(handle.path.slice("/extensions/".length));
                    if (method === "get") return await readDetailedRecord(id);
                    requireLifecycleManagement(context);
                    if (method === "enable") {
                        await port.enable(id);
                        return await readDetailedRecord(id);
                    }
                    if (method === "disable") {
                        const rec =
                            input === undefined || input === null
                                ? {}
                                : readRecord(input, "extension.disable");
                        assertOnlyKeys(rec, ["cascade"], "extension.disable");
                        const cascade = readOptionalBool(rec.cascade, "extension.disable cascade");
                        await port.disable(id, cascade ? { cascade: true } : undefined);
                        return await readDetailedRecord(id);
                    }
                    if (method === "reload") {
                        await port.reload(id);
                        return await readDetailedRecord(id);
                    }
                    if (method === "remove") {
                        const rec =
                            input === undefined || input === null
                                ? {}
                                : readRecord(input, "extension.remove");
                        assertOnlyKeys(rec, ["purge"], "extension.remove");
                        const purge = readOptionalBool(rec.purge, "extension.remove purge");
                        return (await port.remove(id, purge)) as unknown as JsonValue;
                    }
                    throw invalid(`Unsupported extension.item method: ${method}`);
                },
            },
        ],
        subscribe: (stream, request, context) => {
            const value = readRecord(request.payload, "extension.subscribe");
            assertOnlyKeys(value, ["fromRevision"], "extension.subscribe");
            if (
                typeof value.fromRevision !== "number" ||
                !Number.isSafeInteger(value.fromRevision) ||
                value.fromRevision < 0
            )
                throw invalid("extension.subscribe requires a non-negative integer fromRevision.");
            return attachObjectChangeStream(
                stream,
                revisioned().objectRegistry,
                value.fromRevision,
                (change) =>
                    change.kind === "extension" &&
                    Input.isRecord(change.detail) &&
                    Array.isArray(change.detail.extensionIds),
                (change) => ({
                    extensionIds: (change.detail as { extensionIds: JsonValue[] }).extensionIds,
                    revision: change.revision,
                }),
                context.signal,
            );
        },
    });
}

function requireLifecycleManagement(context: ControlObjectInvocationContext): void {
    if (context.portContext && isOwnerControlSubject(context.portContext.subject)) return;
    throw createRemoteError({
        code: controlErrorCodes.extensionAccessDenied,
        message: "Extension lifecycle mutations require Owner authority under /control.",
        retryable: false,
    });
}

function readExtensionId(payload: JsonValue | undefined): string {
    const value = readRecord(payload, "Extension request");
    assertOnlyKeys(value, ["extensionId", "id"], "Extension request");
    return pickExtensionId(value);
}

function readOptionalBool(value: JsonValue | undefined, label: string): boolean {
    if (value !== undefined && typeof value !== "boolean")
        throw invalid(`${label} must be boolean.`);
    return value === true;
}

function readOptionalTrimmed(value: JsonValue | undefined, label: string): string | undefined {
    return value === undefined ? undefined : Input.string(value, label, { trim: true }, invalid);
}

function readInstallSource(payload: JsonValue | undefined): {
    expectedExtensionId?: string;
    sourcePath: string;
} {
    const value = readRecord(payload, "extension.install");
    assertOnlyKeys(value, ["expectedExtensionId", "sourcePath"], "extension.install");
    return {
        ...Input.compact({
            expectedExtensionId:
                value.expectedExtensionId === undefined
                    ? undefined
                    : readExtensionIdValue(value.expectedExtensionId),
        }),
        sourcePath: Input.string(
            value.sourcePath,
            "extension.install sourcePath",
            undefined,
            invalid,
        ),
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
    const noRuntime = readOptionalBool(value.noRuntime, "extension.installFromCatalog noRuntime");
    return {
        extensionId: readExtensionIdValue(value.extensionId),
        ...Input.compact({
            instance: readOptionalTrimmed(value.instance, "extension.installFromCatalog instance"),
            noRuntime: noRuntime ? true : undefined,
            version: readOptionalTrimmed(value.version, "extension.installFromCatalog version"),
        }),
    };
}

function readExtensionFlag(
    payload: JsonValue | undefined,
    label: string,
    flagKey: string,
): {
    extensionId: string;
    flag: boolean;
} {
    const value = readRecord(payload, label);
    assertOnlyKeys(value, ["extensionId", "id", flagKey], label);
    return {
        extensionId: pickExtensionId(value),
        flag: readOptionalBool(value[flagKey], `${label} ${flagKey}`),
    };
}

function pickExtensionId(value: Record<string, JsonValue>): string {
    if (
        value.extensionId !== undefined &&
        value.id !== undefined &&
        value.extensionId !== value.id
    ) {
        throw invalid("Specify either extensionId or id, not conflicting values.");
    }
    return readExtensionIdValue(value.extensionId ?? value.id);
}

function readExtensionIdValue(value: JsonValue | undefined): string {
    if (typeof value === "string" && /^[a-z][a-z0-9-]*$/u.test(value)) return value;
    throw invalid("extensionId must match [a-z][a-z0-9-]*.");
}

const {
    fail: invalid,
    onlyKeys: assertOnlyKeys,
    record: readRecord,
} = Input.parser(controlErrorCodes.extensionInvalid);
