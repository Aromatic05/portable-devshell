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

import { requireRecord } from "./Record.js";
import { installOfficialExtensionInControl } from "./CatalogInstall.js";
import type {
    CliCommandPort,
    ExtensionControlPort,
    TuiPagePort,
    WebApplicationCatalogPort,
    WebPagePort,
} from "../Api.js";
import type { InstanceRegistry } from "../../instance/Api.js";
import type { ObjectRegistry } from "../../object/Api.js";
import { attachObjectChangeStream } from "../../object/Public.js";

export interface ExtensionControlObjectOptions {
    cliCommands?: CliCommandPort;
    configuredDefault?: () => string | undefined;
    fetchImpl?: typeof fetch;
    hostVersion?: string;
    instances?: InstanceRegistry;
    objectRegistry?: ObjectRegistry;
    snapshot?: (context: ControlPortContext) => Promise<ExtensionSnapshot>;
    tuiPages?: TuiPagePort;
    webApplications?: WebApplicationCatalogPort;
    webPages?: WebPagePort;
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
    const requirePeer = (context: ControlObjectInvocationContext, peer: "tui" | "web"): void => {
        if (context.portContext?.peer === peer) return;
        throw createRemoteError({
            code: controlErrorCodes.extensionAccessDenied,
            message: `${peer.toUpperCase()} page access is available only to ${peer.toUpperCase()} clients.`,
            retryable: false,
        });
    };
    const readPageCall = (
        payload: JsonValue | undefined,
        idKey: "itemId" | "rowId",
        label: string,
    ) => {
        const rec = readRecord(payload, label);
        const pageId = Input.string(rec.pageId, `${label} pageId`, undefined, invalid);
        if (rec.kind === "read") return { pageId, request: { kind: "read" as const } };
        if (rec.kind === "action") {
            const actionId = Input.string(rec.actionId, `${label} actionId`, undefined, invalid);
            const targetId =
                rec[idKey] === undefined
                    ? undefined
                    : Input.string(rec[idKey], `${label} ${idKey}`, undefined, invalid);
            return {
                pageId,
                request: {
                    actionId,
                    kind: "action" as const,
                    ...(targetId === undefined ? {} : { [idKey]: targetId }),
                },
            };
        }
        throw invalid(`${label} kind must be read or action.`);
    };
    return ControlObject.define({
        objectId: "/extensions",
        methods: {
            disable: ControlObject.ownerWrite(async (input, context) => {
                requireLifecycleManagement(context);
                const parsed = readDisable(input);
                await port.disable(
                    parsed.extensionId,
                    parsed.cascade ? { cascade: true } : undefined,
                );
                return (await requireRecord(port, parsed.extensionId)) as unknown as JsonValue;
            }),
            enable: ControlObject.ownerWrite(async (input, context) => {
                requireLifecycleManagement(context);
                const id = readExtensionId(input);
                await port.enable(id);
                return (await requireRecord(port, id)) as unknown as JsonValue;
            }),
            get: ControlObject.ownerRead(
                async (input) =>
                    (await requireRecord(port, readExtensionId(input))) as unknown as JsonValue,
            ),
            install: ControlObject.ownerWrite(async (input, context) => {
                requireLocalInstallManagement(context);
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
                const parsed = readRemove(input);
                return (await port.remove(
                    parsed.extensionId,
                    parsed.purge,
                )) as unknown as JsonValue;
            }),
            snapshot: ControlObject.ownerRead(
                async (_input, context) =>
                    (await revisioned().snapshot(
                        context.portContext ?? ({ signal: context.signal } as ControlPortContext),
                    )) as unknown as JsonValue,
            ),
            tuiPage: ControlObject.ownerWrite(async (input, context) => {
                requirePeer(context, "tui");
                const tuiPages = requirePort(control?.tuiPages, "TUI pages are not available.");
                const call = readPageCall(input, "itemId", "tui.page");
                return (await tuiPages.invoke(
                    call.pageId,
                    call.request as Parameters<TuiPagePort["invoke"]>[1],
                    {
                        localOwner: isOwnerControlSubject(context.portContext?.subject),
                        requestId: context.portContext?.requestId ?? "object-internal",
                        signal: context.signal,
                    },
                )) as unknown as JsonValue;
            }),
            tuiPages: ControlObject.ownerRead((_input, context) => {
                requirePeer(context, "tui");
                return [
                    ...requirePort(control?.tuiPages, "TUI pages are not available.").list(),
                ] as unknown as JsonValue;
            }),
            webApplications: ControlObject.ownerRead((_input, context) => {
                requirePeer(context, "web");
                return [
                    ...requirePort(
                        control?.webApplications,
                        "Web applications are not available.",
                    ).list(),
                ] as unknown as JsonValue;
            }),
            webPage: ControlObject.ownerWrite(async (input, context) => {
                requirePeer(context, "web");
                const webPages = requirePort(control?.webPages, "Web pages are not available.");
                const call = readPageCall(input, "rowId", "web.page");
                return (await webPages.invoke(
                    call.pageId,
                    call.request as Parameters<WebPagePort["invoke"]>[1],
                    {
                        localOwner: isOwnerControlSubject(context.portContext?.subject),
                        requestId: context.portContext?.requestId ?? "object-internal",
                        signal: context.signal,
                    },
                )) as unknown as JsonValue;
            }),
            webPages: ControlObject.ownerRead((_input, context) => {
                requirePeer(context, "web");
                return [...(control?.webPages?.list() ?? [])] as unknown as JsonValue;
            }),
        },
        subscribe: (stream, request) => {
            const value = readRecord(request.payload, "extension.subscribe");
            assertOnlyKeys(value, ["fromRevision"], "extension.subscribe");
            if (
                typeof value.fromRevision !== "number" ||
                !Number.isSafeInteger(value.fromRevision) ||
                value.fromRevision < 0
            )
                throw invalid("extension.subscribe requires a non-negative integer fromRevision.");
            attachObjectChangeStream(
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
            );
        },
        extraDefinitions: [
            {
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
                    if (method === "get")
                        return (await requireRecord(port, id)) as unknown as JsonValue;
                    requireLifecycleManagement(context);
                    if (method === "enable") {
                        await port.enable(id);
                        return (await requireRecord(port, id)) as unknown as JsonValue;
                    }
                    if (method === "disable") {
                        const cascade = Input.isRecord(input) && input.cascade === true;
                        await port.disable(id, cascade ? { cascade: true } : undefined);
                        return (await requireRecord(port, id)) as unknown as JsonValue;
                    }
                    if (method === "reload") {
                        await port.reload(id);
                        return (await requireRecord(port, id)) as unknown as JsonValue;
                    }
                    if (method === "remove") {
                        const purge = Input.isRecord(input) && input.purge === true;
                        return (await port.remove(id, purge)) as unknown as JsonValue;
                    }
                    throw invalid(`Unsupported extension node method: ${method}`);
                },
            },
        ],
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

function requireLocalInstallManagement(context: ControlObjectInvocationContext): void {
    const pc = context.portContext;
    if (pc && (pc.peer === "cli" || pc.peer === "tui") && isLocalHostControlSubject(pc.subject)) {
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

function readDisable(payload: JsonValue | undefined): {
    cascade: boolean;
    extensionId: string;
} {
    const value = readRecord(payload, "extension.disable");
    assertOnlyKeys(value, ["cascade", "extensionId"], "extension.disable");
    return {
        cascade: readOptionalBool(value.cascade, "extension.disable cascade"),
        extensionId: readExtensionIdValue(value.extensionId),
    };
}

function readRemove(payload: JsonValue | undefined): {
    extensionId: string;
    purge: boolean;
} {
    const value = readRecord(payload, "extension.remove");
    assertOnlyKeys(value, ["extensionId", "purge"], "extension.remove");
    return {
        extensionId: readExtensionIdValue(value.extensionId),
        purge: readOptionalBool(value.purge, "extension.remove purge"),
    };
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
