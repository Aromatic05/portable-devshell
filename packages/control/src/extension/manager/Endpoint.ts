import {
    isLocalHostControlSubject,
    isOwnerControlSubject,
    requirePort,
    routeModule,
    createRemoteError,
    controlErrorCodes,
    type JsonValue,
    type ControlPortContext,
    type ControlPortDefinition,
    type ExtensionSnapshot,
    type ExtensionChangeEvent,
    type MessageStream,
} from "@portable-devshell/shared";

import { requireRecord } from "./Record.js";
import { ExtensionChangeHub } from "./Change.js";
import { installOfficialExtensionInControl } from "./CatalogInstall.js";
import type { CliCommandPort, ExtensionControlPort } from "../Api.js";
import type { InstanceRegistry } from "../../instance/Api.js";
import {
    assertOnlyKeys as checkOnlyKeys,
    readRecord as readInputRecord,
    readString,
} from "../../util/Input.js";

export interface ExtensionRouteControlOptions {
    changes?: ExtensionChangeHub;
    cliCommands?: CliCommandPort;
    configuredDefault?: () => string | undefined;
    fetchImpl?: typeof fetch;
    hostVersion?: string;
    instances?: InstanceRegistry;
    snapshot?: (context: ControlPortContext) => Promise<ExtensionSnapshot>;
}

export function createExtensionRouteModule(
    port: ExtensionControlPort,
    control?: ExtensionRouteControlOptions,
): ControlPortDefinition {
    const revisioned = () => {
        const changes = requirePort(
            control?.changes,
            "Extension change stream is not configured.",
        );
        const snapshot = requirePort(
            control?.snapshot,
            "Extension change stream is not configured.",
        );
        return { changes, snapshot };
    };
    return routeModule("extension", {
        snapshot: async (_request, context) =>
            await revisioned().snapshot(context) as unknown as JsonValue,
        list: async () => (await port.list()) as unknown as JsonValue,
        get: async (request) =>
            (await requireRecord(
                port,
                readExtensionId(request.payload),
            )) as unknown as JsonValue,
        reload: async (request, context) => {
            requireLifecycleManagement(context);
            const id = readExtensionId(request.payload);
            await port.reload(id);
            return (await requireRecord(port, id)) as unknown as JsonValue;
        },
        enable: async (request, context) => {
            requireLifecycleManagement(context);
            const id = readExtensionId(request.payload);
            await port.enable(id);
            return (await requireRecord(port, id)) as unknown as JsonValue;
        },
        disable: async (request, context) => {
            requireLifecycleManagement(context);
            const input = readDisable(request.payload);
            await port.disable(
                input.extensionId,
                input.cascade ? { cascade: true } : undefined,
            );
            return (await requireRecord(
                port,
                input.extensionId,
            )) as unknown as JsonValue;
        },
        install: async (request, context) => {
            requireLocalInstallManagement(context);
            const input = readInstallSource(request.payload);
            return (await port.install(
                input.sourcePath,
                input.expectedExtensionId === undefined
                    ? undefined
                    : { expectedExtensionId: input.expectedExtensionId },
            )) as unknown as JsonValue;
        },
        installFromCatalog: async (request, context) => {
            requireLifecycleManagement(context);
            const input = readInstallFromCatalog(request.payload);
            const configuredDefault = control?.configuredDefault?.();
            return (await installOfficialExtensionInControl({
                cliCommands: control?.cliCommands,
                ...(configuredDefault === undefined
                    ? {}
                    : { configuredDefault }),
                extensionId: input.extensionId,
                fetchImpl: control?.fetchImpl,
                hostVersion: control?.hostVersion,
                ...(input.instance === undefined ? {} : { instance: input.instance }),
                instances: control?.instances,
                ...(input.noRuntime === true ? { noRuntime: true } : {}),
                port,
                requestId: context.requestId,
                signal: context.signal,
                ...(input.version === undefined ? {} : { version: input.version }),
            })) as unknown as JsonValue;
        },
        remove: async (request, context) => {
            requireLifecycleManagement(context);
            const input = readRemove(request.payload);
            return (await port.remove(
                input.extensionId,
                input.purge,
            )) as unknown as JsonValue;
        },
    }, {
        subscribe: (stream, request) => {
            new ExtensionChangeStream(stream, revisioned().changes,
                readExtensionSubscriptionFromRevision(request.payload));
        },
    });
}

export function readExtensionSubscriptionFromRevision(payload?: JsonValue): number {
    const value = readRecord(payload, "extension.subscribe");
    assertOnlyKeys(value, ["fromRevision"], "extension.subscribe");
    if (typeof value.fromRevision !== "number" ||
        !Number.isSafeInteger(value.fromRevision) || value.fromRevision < 0)
        throw invalid("extension.subscribe requires a non-negative integer fromRevision.");
    return value.fromRevision;
}

class ExtensionChangeStream {
    #closed = false;
    readonly #stream: MessageStream;
    #tail: Promise<void> = Promise.resolve();
    readonly #unsubscribe: () => void;

    constructor(stream: MessageStream, hub: ExtensionChangeHub, fromRevision: number) {
        this.#stream = stream;
        const slice = hub.readSince(fromRevision);
        this.#unsubscribe = hub.onChange((change) =>
            this.#enqueue(() => this.#sendChange(change)),
        );
        stream.onClose(() => this.#close());
        stream.onCancel(() => this.#close());
        if (slice.kind === "gap") {
            this.#enqueue(async () => {
                if (this.#closed) return;
                await this.#stream.send({ name: "gap", payload: {
                    latestSeq: slice.latestRevision,
                    oldestAvailableSeq: slice.oldestAvailableRevision,
                    requestedFromSeq: fromRevision,
                } });
            });
        } else {
            for (const change of slice.changes)
                this.#enqueue(() => this.#sendChange(change));
        }
    }

    #enqueue(send: () => Promise<void>): void {
        this.#tail = this.#tail.then(send).catch(() => this.#close());
    }

    async #sendChange(change: ExtensionChangeEvent): Promise<void> {
        if (this.#closed) return;
        await this.#stream.send({ name: "event", payload: {
            extensionIds: [...change.extensionIds], revision: change.revision,
        }, seq: change.revision });
    }

    #close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#unsubscribe();
        void this.#stream.close().catch((error: unknown) => console.warn(error));
    }
}

function requireLifecycleManagement(context: ControlPortContext): void {
    if (isOwnerControlSubject(context.subject)) return;
    throw createRemoteError({
        code: controlErrorCodes.extensionAccessDenied,
        message:
            "Extension lifecycle mutations require Owner authority under /control.",
        retryable: false,
    });
}

function requireLocalInstallManagement(context: ControlPortContext): void {
    if (
        (context.peer === "cli" || context.peer === "tui") &&
        isLocalHostControlSubject(context.subject)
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
