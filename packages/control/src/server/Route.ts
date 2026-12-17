import { statSync } from "node:fs";
import v8 from "node:v8";

import type { InstanceRegistry } from "../instance/Api.js";
import { controlErrorCodes, createRemoteError, routeModule, mergeControlPortsByName, type ControlHostDefinition, type ControlInstanceLoadFailure, type ControlPortDefinition, type ToolCallProvenanceApi, type JsonValue } from "@portable-devshell/shared";

import { negotiateControlProtocol } from "./Protocol.js";
import type { McpOAuthApprovalService } from "@portable-devshell/mcp";
import {
    createConnectionRouteModule,
    createInstanceConfigControlObject,
    InstanceChangeHub,
} from "../instance/Public.js";
import type { ArtifactRouteApi } from "../artifact/Api.js";
import { createArtifactRouteModule } from "../artifact/Public.js";
import type { CodePort } from "../code/Api.js";
import { createCodeRouteModule } from "../code/Public.js";
import {
    createCliRouteModule,
    createTuiPageRouteModule,
    createExtensionControlObject,
} from "../extension/Public.js";
import type { ContextAdminPort, ContextApi } from "../context/Api.js";
import { createContextControlObject } from "../context/Public.js";
import type {
    CliCommandPort,
    DowngradedCliCommandExecutor,
    TuiPagePort,
    ExtensionControlPort,
} from "../extension/Api.js";
import type { ConfigDomainSchemaProvider, ConfigEditorPort } from "../config/Api.js";
import { createConfigControlObject, ConfigChangeHub } from "../config/Public.js";
import { createDebugControlObject } from "../debug/Public.js";
import type { DebugApi } from "../debug/Api.js";
import { createSecretControlObject } from "../secret/Public.js";
import type { SecretServiceApi } from "../secret/Api.js";
import type {
    InstanceCreatePort,
    InstanceEditorPort,
    InstanceConfigRouteModuleOptions,
    WorkspaceEnvStore,
} from "../instance/Api.js";
import type { ControlObjectSpec, ObjectCoreRuntime } from "../object/Api.js";
import {
    createObjectCore,
    createObjectRouteModule,
    defineControlObject,
    ownerRead,
    ownerWrite,
    registerBuiltInObjectCoreDefinitions,
    registerControlObjects,
} from "../object/Public.js";
import { createAuthControlObject, resolveDowngradeSpace } from "./auth/Route.js";
import { createOperationalOverviewControlObject } from "../overview/Public.js";
import type { OperationalOverviewApi } from "../overview/Api.js";
import type { ReverseCredentials } from "../instance/Api.js";
import {
    createWebApplicationRouteModule,
    type WebApplicationCatalogPort,
    type WebPagePort,
} from "./web/extension/application/Route.js";
import { createPeerRouteModule, type PeerCoordinator } from "./peer/index.js";

export interface ServerRouteModuleOptions {
    activeExtensions?: () => readonly string[] | Promise<readonly string[]>;
    createMobilePair?: () => JsonValue | Promise<JsonValue>;
    degradedServices?: () => readonly string[] | Promise<readonly string[]>;
    instanceCount(): number;
    instanceLoadFailures?: () => readonly ControlInstanceLoadFailure[];
    isRuntimeStale?: () => boolean;
    ready(): boolean;
    restart?: () => Promise<void> | void;
    sandboxEnabled?: boolean;
    shutdown(): Promise<void> | void;
}

function createRuntimeStaleChecker(entryPath: string | undefined): () => boolean {
    if (entryPath === undefined || entryPath.length === 0) return () => false;
    let baseline: { ino: number; mtimeMs: number; size: number } | undefined;
    try {
        const info = statSync(entryPath);
        baseline = { ino: info.ino, mtimeMs: info.mtimeMs, size: info.size };
    } catch {
        return () => false;
    }
    return () => {
        if (baseline === undefined) return false;
        try {
            const current = statSync(entryPath);
            return (
                current.ino !== baseline.ino ||
                current.mtimeMs !== baseline.mtimeMs ||
                current.size !== baseline.size
            );
        } catch {
            return true;
        }
    };
}

const defaultIsRuntimeStale = createRuntimeStaleChecker(process.argv[1]);

export function createServerHandshakePort(): ControlPortDefinition {
    return routeModule("server", {
        hello: (request, context) =>
            negotiateControlProtocol(
                request.payload,
                context.peer,
            ) as unknown as JsonValue,
    });
}

export function createServerControlObject(
    options: ServerRouteModuleOptions,
): ControlObjectSpec {
    return defineControlObject({
        objectId: "server",
        methods: {
            createMobilePair: ownerWrite(async () => {
                if (options.createMobilePair === undefined) {
                    throw createRemoteError({
                        code: controlErrorCodes.methodNotFound,
                        message: "Mobile pairing is unavailable on this Control server.",
                        retryable: false,
                    });
                }
                return await options.createMobilePair();
            }),
            ping: ownerRead(() => ({ pong: true })),
            restart: ownerWrite((_input, context) => {
                if (options.restart !== undefined)
                    context.portContext?.afterReply(options.restart);
                return { accepted: true };
            }),
            shutdown: ownerWrite((_input, context) => {
                context.portContext?.afterReply(options.shutdown);
                return { accepted: true };
            }),
            status: ownerRead(async (input) => {
                const degradedServices = [...(await options.degradedServices?.() ?? [])];
                const includeMemory =
                    typeof input === "object" &&
                    input !== null &&
                    !Array.isArray(input) &&
                    (input as Record<string, unknown>).includeMemory === true;
                const memory = includeMemory
                    ? await collectServerMemory(options.activeExtensions)
                    : undefined;
                const runtimeStale = (options.isRuntimeStale ?? defaultIsRuntimeStale)();
                const instanceLoadFailures = options.instanceLoadFailures?.() ?? [];
                return {
                    degraded: degradedServices.length > 0,
                    degradedServices,
                    instanceCount: options.instanceCount(),
                    ...(instanceLoadFailures.length === 0
                        ? {}
                        : {
                              instanceLoadFailures: instanceLoadFailures.map(
                                  ({ instance, message }) => ({
                                      instance,
                                      message,
                                  }),
                              ),
                          }),
                    ...(memory === undefined ? {} : { memory }),
                    ok: true,
                    pid: process.pid,
                    ready: options.ready(),
                    ...(runtimeStale ? { runtimeStale: true } : {}),
                    ...(options.sandboxEnabled === false
                        ? { sandboxEnabled: false }
                        : {}),
                };
            }),
        },
    });
}

export interface ControlRouteExtensionPort {
    modules(scope: "control" | "instance"): readonly ControlPortDefinition[];
    onChange(listener: () => void): () => void;
}

export interface ControlRouteRegistryOptions {
    artifact?: ArtifactRouteApi;
    code?: CodePort;
    toolCallProvenance?: ToolCallProvenanceApi;
    controlIngressHost?: string;
    cliCommands?: CliCommandPort;
    config?: ConfigEditorPort;
    configChanges?: ConfigChangeHub;
    configRegistry?: ConfigDomainSchemaProvider;
    contexts?: Pick<ContextApi, "registry">;
    contextAdmin?: ContextAdminPort;
    controlPorts?: readonly ControlPortDefinition[];
    /**
     * Reports whether Control finished `startHosts` + `state.reconcile`.
     * Defaults to `true` for bare route registries; the running server
     * supplies its own lifecycle flag.
     */
    controlReady?: () => boolean;
    createMobilePair?: () => JsonValue | Promise<JsonValue>;
    controlDegradedServices?: () => readonly string[] | Promise<readonly string[]>;
    activeExtensions?: () => readonly string[] | Promise<readonly string[]>;
    debug?: DebugApi;
    secret?: SecretServiceApi;
    extension?: ExtensionControlPort;
    extensionState?: Parameters<typeof createExtensionControlObject>[1];
    extensionRoutes?: ControlRouteExtensionPort;
    instanceCreate?: InstanceCreatePort;
    instanceChanges?: InstanceChangeHub;
    instanceEditor?: InstanceEditorPort;
    instanceEnvStore?: WorkspaceEnvStore;
    instanceLoadFailures?: () => readonly ControlInstanceLoadFailure[];
    configuredDefaultInstance?: () => string | undefined;
    configuredInstances?: InstanceConfigRouteModuleOptions["configuredInstances"];
    instances: InstanceRegistry;
    isRuntimeStale?: () => boolean;
    mcpStatus?: () => JsonValue;
    modelCommands?: DowngradedCliCommandExecutor;
    oauthApprovals?: () => McpOAuthApprovalService | undefined;
    objectCore?: ObjectCoreRuntime;
    overview: OperationalOverviewApi;
    peer?: PeerCoordinator;
    resolveContextEntryInstance?: (ctxId: string) => string | undefined;
    restart?: () => Promise<void> | void;
    reverse?: ReverseCredentials;
    sandboxEnabled?: boolean;
    shutdown(): Promise<void> | void;
    syncObjectCore?: () => void;
    tuiPages?: TuiPagePort;
    webApplications?: WebApplicationCatalogPort;
    webPages?: WebPagePort;
}

export class ControlRouteRegistry {
    readonly #configChanges: ConfigChangeHub;
    readonly #overview: OperationalOverviewApi;
    readonly #instanceChanges: InstanceChangeHub;
    readonly #options: ControlRouteRegistryOptions;
    readonly #ownedObjectCore?: ObjectCoreRuntime;
    readonly #objectCore: ObjectCoreRuntime;
    readonly #unsubscribeExtensions: () => void;
    readonly #unsubscribeInstances: () => void;
    readonly #listeners = new Set<() => void>();
    #disposeObjectHandlers?: () => void;
    #hosts: readonly ControlHostDefinition[];

    constructor(options: ControlRouteRegistryOptions) {
        this.#options = options;
        if (options.objectCore !== undefined) {
            this.#objectCore = options.objectCore;
        } else {
            const owned = createObjectCore();
            registerBuiltInObjectCoreDefinitions(owned);
            this.#ownedObjectCore = owned;
            this.#objectCore = owned;
        }
        this.#configChanges = options.configChanges ?? new ConfigChangeHub();
        this.#instanceChanges =
            options.instanceChanges ?? new InstanceChangeHub();
        this.#overview = options.overview;
        this.#hosts = this.#build();
        this.#unsubscribeExtensions =
            options.extensionRoutes?.onChange(() => this.#rebuild()) ??
            (() => undefined);
        this.#unsubscribeInstances = this.#instanceChanges.onChange(() => {
            this.#rebuild();
        });
    }

    hosts(): readonly ControlHostDefinition[] {
        return this.#hosts;
    }

    onChange(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    dispose(): void {
        this.#disposeObjectHandlers?.();
        this.#disposeObjectHandlers = undefined;
        this.#ownedObjectCore?.dispose();
        this.#unsubscribeExtensions();
        this.#unsubscribeInstances();
    }

    #rebuild(): void {
        this.#hosts = this.#build();
        for (const listener of this.#listeners) listener();
    }

    #build(): readonly ControlHostDefinition[] {
        this.#disposeObjectHandlers?.();
        this.#disposeObjectHandlers = undefined;
        const descriptors = this.#options.instances.list();
        const objectCore = this.#objectCore;
        const registered = registerControlObjects(objectCore, [
            createServerControlObject({
                activeExtensions: this.#options.activeExtensions,
                createMobilePair: this.#options.createMobilePair,
                degradedServices: this.#options.controlDegradedServices,
                instanceCount: () => this.#options.instances.list().length,
                ...(this.#options.instanceLoadFailures === undefined
                    ? {}
                    : { instanceLoadFailures: this.#options.instanceLoadFailures }),
                isRuntimeStale: this.#options.isRuntimeStale,
                ready: this.#options.controlReady ?? (() => true),
                restart: this.#options.restart,
                sandboxEnabled: this.#options.sandboxEnabled,
                shutdown: this.#options.shutdown,
            }),
            createAuthControlObject({
                approvals: this.#options.oauthApprovals ?? (() => undefined),
                ...(this.#options.contexts === undefined ? {} : { contexts: this.#options.contexts }),
                ...(this.#options.objectCore === undefined ? {} : { objectCore: this.#options.objectCore }),
                ...(this.#options.resolveContextEntryInstance === undefined
                    ? {}
                    : { resolveContextEntryInstance: this.#options.resolveContextEntryInstance }),
                status: this.#options.mcpStatus ?? (() => ({ running: false, reason: "MCP runtime is disabled." })),
                ...(this.#options.syncObjectCore === undefined ? {} : { syncObjectCore: this.#options.syncObjectCore }),
            }),
            createOperationalOverviewControlObject(this.#overview),
            createConfigControlObject(this.#options.config, this.#configChanges, this.#options.configRegistry),
            createInstanceConfigControlObject({
                changes: this.#instanceChanges,
                configuredInstances: this.#options.configuredInstances,
                create: this.#options.instanceCreate,
                editor: this.#options.instanceEditor,
                ...(this.#options.instanceEnvStore === undefined ? {} : { envStore: this.#options.instanceEnvStore }),
                registry: this.#options.instances,
            }),
            this.#options.contextAdmin === undefined ? undefined : createContextControlObject(this.#options.contextAdmin),
            this.#options.debug === undefined ? undefined : createDebugControlObject(this.#options.debug),
            this.#options.secret === undefined ? undefined : createSecretControlObject(this.#options.secret),
            this.#options.extension === undefined
                ? undefined
                : createExtensionControlObject(this.#options.extension, {
                      ...this.#options.extensionState,
                      cliCommands: this.#options.cliCommands,
                      ...(this.#options.configuredDefaultInstance === undefined
                          ? {}
                          : { configuredDefault: this.#options.configuredDefaultInstance }),
                      instances: this.#options.instances,
                  }),
        ]);
        this.#disposeObjectHandlers = registered.dispose;
        const objectPort = createObjectRouteModule({
            objectCore,
            resolveDowngradeSpace: (asSpace) => resolveDowngradeSpace(asSpace, {
                ...(this.#options.contexts === undefined ? {} : { contexts: this.#options.contexts }),
                objectCore,
                ...(this.#options.resolveContextEntryInstance === undefined
                    ? {}
                    : { resolveContextEntryInstance: this.#options.resolveContextEntryInstance }),
                sync: false,
            }),
            subscriptions: registered.subscriptions,
            ...(this.#options.syncObjectCore === undefined ? {} : { syncObjectCore: this.#options.syncObjectCore }),
        });
        const definitions: ControlHostDefinition[] = [
            {
                host: "@control",
                ports: mergeControlPortsByName([
                    createServerHandshakePort(),
                    objectPort,
                    ...(this.#options.code === undefined
                        ? []
                        : [
                              createCodeRouteModule(this.#options.code, {
                                  ...(this.#options.contexts === undefined
                                      ? {}
                                      : { contexts: this.#options.contexts }),
                                  instances: this.#options.instances,
                                  ...(this.#options.objectCore === undefined
                                      ? {}
                                      : { objectCore: this.#options.objectCore }),
                                  ...(this.#options.resolveContextEntryInstance === undefined
                                      ? {}
                                      : {
                                            resolveContextEntryInstance:
                                                this.#options.resolveContextEntryInstance,
                                        }),
                                  ...(this.#options.syncObjectCore === undefined
                                      ? {}
                                      : { syncObjectCore: this.#options.syncObjectCore }),
                              }),
                          ]),
                    ...(this.#options.cliCommands === undefined
                        ? []
                        : [
                              createCliRouteModule(this.#options.cliCommands, {
                                  ...(this.#options.configuredDefaultInstance === undefined
                                      ? {}
                                      : {
                                            configuredDefault:
                                                this.#options
                                                    .configuredDefaultInstance,
                                        }),
                                  ...(this.#options.contexts === undefined
                                      ? {}
                                      : { contexts: this.#options.contexts }),
                                  instances: this.#options.instances,
                                  ...(this.#options.modelCommands === undefined
                                      ? {}
                                      : { modelCommands: this.#options.modelCommands }),
                                  ...(this.#options.objectCore === undefined
                                      ? {}
                                      : { objectCore: this.#options.objectCore }),
                                  ...(this.#options.resolveContextEntryInstance === undefined
                                      ? {}
                                      : {
                                            resolveContextEntryInstance:
                                                this.#options.resolveContextEntryInstance,
                                        }),
                                  ...(this.#options.syncObjectCore === undefined
                                      ? {}
                                      : { syncObjectCore: this.#options.syncObjectCore }),
                              }),
                          ]),
                    ...(this.#options.tuiPages === undefined
                        ? []
                        : [createTuiPageRouteModule(this.#options.tuiPages)]),
                    ...(this.#options.webApplications === undefined
                        ? []
                        : [
                              createWebApplicationRouteModule(
                                  this.#options.webApplications,
                                  this.#options.webPages,
                              ),
                          ]),
                    routeModule("mcp", {
                        status: () =>
                            this.#options.mcpStatus?.() ?? {
                                running: false,
                                reason: "MCP runtime is disabled.",
                            },
                    }),
                    ...(this.#options.controlPorts ?? []),
                    ...(this.#options.extensionRoutes?.modules("control") ??
                        []),
                    createConnectionRouteModule(this.#options.reverse),
                    createArtifactRouteModule(this.#options.artifact),
                    ...(this.#options.peer === undefined
                        ? []
                        : [createPeerRouteModule(this.#options.peer)]),
                ]),
            },
        ];

        for (const descriptor of descriptors) {
            definitions.push(
                descriptor.host(
                    this.#options.extensionRoutes?.modules("instance") ?? [],
                    this.#options.toolCallProvenance,
                    this.#options.controlIngressHost,
                ),
            );
        }

        return definitions;
    }
}

async function collectServerMemory(
    activeExtensions?: () => readonly string[] | Promise<readonly string[]>,
): Promise<JsonValue> {
    const usage = process.memoryUsage();
    const heap = v8.getHeapStatistics();
    const active =
        activeExtensions === undefined
            ? undefined
            : [...(await activeExtensions())].sort();
    return {
        ...(active === undefined ? {} : { activeExtensions: active }),
        arrayBuffersBytes: usage.arrayBuffers,
        externalBytes: usage.external,
        heapSizeLimitBytes: heap.heap_size_limit,
        heapTotalBytes: usage.heapTotal,
        heapUsedBytes: usage.heapUsed,
        mallocedMemoryBytes: heap.malloced_memory,
        rssBytes: usage.rss,
    };
}
