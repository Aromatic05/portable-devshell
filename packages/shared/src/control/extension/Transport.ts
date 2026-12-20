import { CONTROL_HOST } from "../../client/Control.js";
import { createObjectTransport, openObjectEventStream } from "../../client/Object.js";
import type { EventStreamPort } from "../../client/Stream.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import { createPortClient } from "../../transport/endpoint/PortClient.js";
import type { OfficialExtensionId } from "./Catalog.js";
import type {
    CliCommandDescriptor,
    CliCommandWireResult,
    ExtensionCatalogInstallResult,
    ExtensionChangeEvent,
    ExtensionRemoveResult,
    ExtensionRuntimeRecord,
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
    disable(extensionId: string, options?: { cascade?: boolean }): Promise<ExtensionRuntimeRecord>;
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
    remove(extensionId: string, purge?: boolean): Promise<ExtensionRemoveResult>;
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
    action(pageId: string, actionId: string, itemId?: string): Promise<TuiPageSnapshot>;
    page(pageId: string): Promise<TuiPageSnapshot>;
    pages(): Promise<TuiPageDescriptor[]>;
}

export interface WebPageTransport {
    action(pageId: string, actionId: string, rowId?: string): Promise<WebPageSnapshot>;
    applications(): Promise<WebApplicationDescriptor[]>;
    page(pageId: string): Promise<WebPageSnapshot>;
    pages(): Promise<WebPageDescriptor[]>;
}

export const createExtensionRuntimeTransport = (endpoint: Endpoint): ExtensionRuntimeTransport =>
    createObjectTransport<ExtensionRuntimeTransport>(
        endpoint,
        "/extensions",
        {
            enable: "extensionId",
            get: "extensionId",
            list: "none",
            reload: "extensionId",
            snapshot: "none",
        },
        (obj) => ({
            disable: (extensionId, options) =>
                obj.invoke("disable", {
                    extensionId,
                    ...(options?.cascade === true ? { cascade: true } : {}),
                }),
            install: (sourcePath, options) =>
                obj.invoke("install", {
                    ...(options?.expectedExtensionId === undefined
                        ? {}
                        : { expectedExtensionId: options.expectedExtensionId }),
                    sourcePath,
                }),
            installFromCatalog: (extensionId, options) =>
                obj.invoke(
                    "installFromCatalog",
                    {
                        extensionId,
                        ...(options?.instance === undefined ? {} : { instance: options.instance }),
                        ...(options?.noRuntime === true ? { noRuntime: true } : {}),
                        ...(options?.version === undefined ? {} : { version: options.version }),
                    },
                    { signal: options?.signal },
                ),
            remove: (extensionId, purge = false) => obj.invoke("remove", { extensionId, purge }),
            subscribe: (fromRevision) =>
                openObjectEventStream(obj, { fromRevision }, (payload) => {
                    if (
                        typeof payload !== "object" ||
                        payload === null ||
                        Array.isArray(payload) ||
                        !Number.isSafeInteger(payload.revision) ||
                        (payload.revision as number) < 1 ||
                        !Array.isArray(payload.extensionIds) ||
                        !payload.extensionIds.every((id) => typeof id === "string")
                    ) {
                        throw new TypeError("Invalid Extension change event.");
                    }
                    return {
                        extensionIds: payload.extensionIds as string[],
                        revision: payload.revision as number,
                    };
                }),
        }),
    );

export function createCliCommandTransport(endpoint: Endpoint): CliCommandTransport {
    const port = createPortClient(endpoint, CONTROL_HOST, "extension");
    return {
        command: (commandId, argv, options = {}) =>
            port.request(
                "cliCommand",
                {
                    argv: [...argv],
                    ...(options.asSpace === undefined ? {} : { asSpace: options.asSpace }),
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
        commands: () => port.request("cliCommands"),
    };
}

export function createTuiPageTransport(endpoint: Endpoint): TuiPageTransport {
    const port = createPortClient(endpoint, CONTROL_HOST, "extension");
    return {
        action: (pageId, actionId, itemId) =>
            port.request("tuiPage", {
                actionId,
                ...(itemId === undefined ? {} : { itemId }),
                kind: "action",
                pageId,
            }),
        page: (pageId) => port.request("tuiPage", { kind: "read", pageId }),
        pages: () => port.request("tuiPages"),
    };
}

export function createWebPageTransport(endpoint: Endpoint): WebPageTransport {
    const port = createPortClient(endpoint, CONTROL_HOST, "extension");
    return {
        action: (pageId, actionId, rowId) =>
            port.request("webPage", {
                actionId,
                kind: "action",
                pageId,
                ...(rowId === undefined ? {} : { rowId }),
            }),
        applications: () => port.request("webApplications"),
        page: (pageId) => port.request("webPage", { kind: "read", pageId }),
        pages: () => port.request("webPages"),
    };
}
