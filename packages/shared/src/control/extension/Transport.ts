import { CONTROL_HOST } from "../../client/Control.js";
import { createObjectClient } from "../../client/Object.js";
import { EventStreamReader, readStreamGapPayload, type EventStreamPort } from "../../client/Stream.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import { createPortClient } from "../../transport/endpoint/PortClient.js";
import type { OfficialExtensionId } from "./Catalog.js";
import type {
    CliCommandDescriptor,
    CliCommandWireResult,
    ExtensionCatalogInstallResult,
    ExtensionRemoveResult,
    ExtensionRuntimeRecord,
    ExtensionChangeEvent,
    ExtensionSnapshot,
    TuiPageDescriptor,
    TuiPageSnapshot,
    WebApplicationDescriptor,
    WebPageDescriptor,
    WebPageSnapshot,
} from "./Model.js";

export interface ExtensionRuntimeTransport {
    snapshot(): Promise<ExtensionSnapshot>;
    subscribe(fromRevision: number): Promise<EventStreamPort<ExtensionChangeEvent>>;
    disable(
        extensionId: string,
        options?: { cascade?: boolean },
    ): Promise<ExtensionRuntimeRecord>;
    enable(extensionId: string): Promise<ExtensionRuntimeRecord>;
    get(extensionId: string): Promise<ExtensionRuntimeRecord>;
    install(
        sourcePath: string,
        options?: { expectedExtensionId?: string },
    ): Promise<ExtensionRuntimeRecord>;
    installFromCatalog?(
        extensionId: OfficialExtensionId,
        options?: {
            instance?: string;
            noRuntime?: boolean;
            signal?: AbortSignal;
            version?: string;
        },
    ): Promise<ExtensionCatalogInstallResult>;
    list(): Promise<ExtensionRuntimeRecord[]>;
    reload(extensionId: string): Promise<ExtensionRuntimeRecord>;
    remove(
        extensionId: string,
        purge?: boolean,
    ): Promise<ExtensionRemoveResult>;
}

export interface CliCommandTransport {
    command(
        commandId: string,
        argv: readonly string[],
        options?: {
            asSpace?: string;
            defaultInstance?: string;
            signal?: AbortSignal;
            workingDirectory?: string;
        },
    ): Promise<CliCommandWireResult>;
    commands(): Promise<CliCommandDescriptor[]>;
}

export interface TuiPageTransport {
    action(
        pageId: string,
        actionId: string,
        itemId?: string,
    ): Promise<TuiPageSnapshot>;
    page(pageId: string): Promise<TuiPageSnapshot>;
    pages(): Promise<TuiPageDescriptor[]>;
}

export interface WebPageTransport {
    action(
        pageId: string,
        actionId: string,
        rowId?: string,
    ): Promise<WebPageSnapshot>;
    applications(): Promise<WebApplicationDescriptor[]>;
    page(pageId: string): Promise<WebPageSnapshot>;
    pages(): Promise<WebPageDescriptor[]>;
}

export function createExtensionRuntimeTransport(
    endpoint: Endpoint,
): ExtensionRuntimeTransport {
    const objects = createObjectClient(endpoint);
    return {
        snapshot: () =>
            objects.invoke<ExtensionSnapshot>("/control/extensions", "snapshot"),
        subscribe: async (fromRevision) => new EventStreamReader<ExtensionChangeEvent>(
            await objects.subscribe("/control/extensions", { fromRevision }),
            {
                decodeEvent: (payload) => {
                    if (typeof payload !== "object" || payload === null || Array.isArray(payload) ||
                        !Number.isSafeInteger(payload.revision) || (payload.revision as number) < 1 ||
                        !Array.isArray(payload.extensionIds) ||
                        !payload.extensionIds.every((id) => typeof id === "string"))
                        throw new TypeError("Invalid Extension change event.");
                    return { extensionIds: payload.extensionIds as string[], revision: payload.revision as number };
                },
                readGap: readStreamGapPayload,
            },
        ),
        disable: (extensionId, options) =>
            objects.invoke<ExtensionRuntimeRecord>("/control/extensions", "disable", {
                extensionId,
                ...(options?.cascade === true ? { cascade: true } : {}),
            }),
        enable: (extensionId) =>
            objects.invoke<ExtensionRuntimeRecord>("/control/extensions", "enable", {
                extensionId,
            }),
        get: (extensionId) =>
            objects.invoke<ExtensionRuntimeRecord>("/control/extensions", "get", {
                extensionId,
            }),
        install: (sourcePath, options) =>
            objects.invoke<ExtensionRuntimeRecord>("/control/extensions", "install", {
                ...(options?.expectedExtensionId === undefined
                    ? {}
                    : { expectedExtensionId: options.expectedExtensionId }),
                sourcePath,
            }),
        installFromCatalog: (extensionId, options) =>
            objects.invoke<ExtensionCatalogInstallResult>(
                "/control/extensions",
                "installFromCatalog",
                {
                    extensionId,
                    ...(options?.instance === undefined
                        ? {}
                        : { instance: options.instance }),
                    ...(options?.noRuntime === true ? { noRuntime: true } : {}),
                    ...(options?.version === undefined
                        ? {}
                        : { version: options.version }),
                },
                { signal: options?.signal },
            ),
        list: () =>
            objects.invoke<ExtensionRuntimeRecord[]>("/control/extensions", "list"),
        reload: (extensionId) =>
            objects.invoke<ExtensionRuntimeRecord>("/control/extensions", "reload", {
                extensionId,
            }),
        remove: (extensionId, purge = false) =>
            objects.invoke<ExtensionRemoveResult>("/control/extensions", "remove", {
                extensionId,
                purge,
            }),
    };
}

export function createCliCommandTransport(
    endpoint: Endpoint,
): CliCommandTransport {
    const port = createPortClient(endpoint, CONTROL_HOST, "extension");
    return {
        command: (commandId, argv, options = {}) =>
            port.request<CliCommandWireResult>(
                "cliCommand",
                {
                    argv: [...argv],
                    ...(options.asSpace === undefined
                        ? {}
                        : { asSpace: options.asSpace }),
                    commandId,
                    ...(options.defaultInstance === undefined
                        ? {}
                        : { defaultInstance: options.defaultInstance }),
                    ...(options.workingDirectory === undefined
                        ? {}
                        : { workingDirectory: options.workingDirectory }),
                },
                options.signal,
            ),
        commands: () => port.request<CliCommandDescriptor[]>("cliCommands"),
    };
}

export function createTuiPageTransport(endpoint: Endpoint): TuiPageTransport {
    const port = createPortClient(endpoint, CONTROL_HOST, "extension");
    return {
        action: (pageId, actionId, itemId) =>
            port.request<TuiPageSnapshot>("tuiPage", {
                actionId,
                ...(itemId === undefined ? {} : { itemId }),
                kind: "action",
                pageId,
            }),
        page: (pageId) =>
            port.request<TuiPageSnapshot>("tuiPage", { kind: "read", pageId }),
        pages: () => port.request<TuiPageDescriptor[]>("tuiPages"),
    };
}

export function createWebPageTransport(endpoint: Endpoint): WebPageTransport {
    const port = createPortClient(endpoint, CONTROL_HOST, "extension");
    return {
        action: (pageId, actionId, rowId) =>
            port.request<WebPageSnapshot>("webPage", {
                actionId,
                kind: "action",
                pageId,
                ...(rowId === undefined ? {} : { rowId }),
            }),
        applications: () =>
            port.request<WebApplicationDescriptor[]>("webApplications"),
        page: (pageId) =>
            port.request<WebPageSnapshot>("webPage", { kind: "read", pageId }),
        pages: () => port.request<WebPageDescriptor[]>("webPages"),
    };
}
