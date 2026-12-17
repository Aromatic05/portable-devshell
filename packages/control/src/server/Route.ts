import { statSync } from "node:fs";
import v8 from "node:v8";

import type { InstanceRegistry } from "../instance/Api.js";
import { controlErrorCodes, createRemoteError, requirePort, routeModule, mergeControlPortsByName, type ControlHostDefinition, type ControlInstanceLoadFailure, type ControlPortDefinition, type ToolCallProvenanceApi, type JsonValue } from "@portable-devshell/shared";

import { negotiateControlProtocol } from "./Protocol.js";
import type { McpOAuthApprovalService } from "@portable-devshell/mcp";
import { createInstanceConfigControlObject } from "../instance/Public.js";
import type { ArtifactRouteApi } from "../artifact/Api.js";
import { createArtifactControlObject } from "../artifact/Public.js";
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
import { createConfigControlObject, createConfigSectionControlObjects, resolveControlConfigSchema } from "../config/Public.js";
import { createDebugControlObject } from "../debug/Public.js";
import type { DebugApi } from "../debug/Api.js";
import { createSecretControlObject } from "../secret/Public.js";
import type { SecretServiceApi } from "../secret/Api.js";
import type {
    InstanceCreatePort,
    InstanceEditorPort,
    InstanceConfigControlObjectOptions,
    WorkspaceEnvStore,
} from "../instance/Api.js";
import type { ObjectCoreRuntime } from "../object/Api.js";
import {
    attachObjectChangeStream,
    createObjectCore,
    createObjectRouteModule,
    downgradeOwnerPrincipal,
    ownerPrincipalFromControlSubject,
    registerBuiltInObjectCoreDefinitions,
    registerControlObjects,
} from "../object/Public.js";
import { defineControlObject, ownerRead, ownerWrite, type ControlObjectSpec } from "../util/ControlObject.js";
import { isRecord, readRevisionFromPayload, readString } from "../util/Input.js";
import { createAuthControlObject, resolveDowngradeSpace } from "./auth/Route.js";
import { createOperationalOverviewControlObject } from "../overview/Public.js";
import type { OperationalOverviewApi } from "../overview/Api.js";
import type { ReverseCredentials } from "../instance/Api.js";
import type { ReverseDirectHost } from "./reverse/DirectHost.js";
import type { ReverseIngress } from "./reverse/Ingress.js";
import {
    createWebApplicationRouteModule,
    type WebApplicationCatalogPort,
    type WebPagePort,
} from "./web/extension/application/Route.js";
import { createPeerControlObject, type PeerCoordinator } from "./peer/index.js";

export interface ServerControlObjectOptions {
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
    options: ServerControlObjectOptions,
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
                const includeMemory = isRecord(input) && input.includeMemory === true;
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
    configRegistry?: ConfigDomainSchemaProvider;
    contexts?: Pick<ContextApi, "registry">;
    contextAdmin?: ContextAdminPort;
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
    instanceEditor?: InstanceEditorPort;
    instanceEnvStore?: WorkspaceEnvStore;
    instanceLoadFailures?: () => readonly ControlInstanceLoadFailure[];
    configuredDefaultInstance?: () => string | undefined;
    configuredInstances?: InstanceConfigControlObjectOptions["configuredInstances"];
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
    reverseDirectHost?: ReverseDirectHost;
    reverseIngress?: ReverseIngress;
    sandboxEnabled?: boolean;
    shutdown(): Promise<void> | void;
    syncObjectCore?: () => void;
    tuiPages?: TuiPagePort;
    webApplications?: WebApplicationCatalogPort;
    webPages?: WebPagePort;
}

export class ControlRouteRegistry {
    readonly #overview: OperationalOverviewApi;
    readonly #options: ControlRouteRegistryOptions;
    readonly #ownedObjectCore?: ObjectCoreRuntime;
    readonly #objectCore: ObjectCoreRuntime;
    readonly #objectPort: ControlPortDefinition;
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
        this.#overview = options.overview;
        const objectCore = this.#objectCore;
        const registered = registerControlObjects(objectCore, [
            createServerControlObject({
                activeExtensions: options.activeExtensions,
                createMobilePair: options.createMobilePair,
                degradedServices: options.controlDegradedServices,
                instanceCount: () => options.instances.list().length,
                ...(options.instanceLoadFailures === undefined
                    ? {}
                    : { instanceLoadFailures: options.instanceLoadFailures }),
                isRuntimeStale: options.isRuntimeStale,
                ready: options.controlReady ?? (() => true),
                restart: options.restart,
                sandboxEnabled: options.sandboxEnabled,
                shutdown: options.shutdown,
            }),
            createAuthControlObject({
                approvals: options.oauthApprovals ?? (() => undefined),
                ...(options.contexts === undefined ? {} : { contexts: options.contexts }),
                objectCore,
                ...(options.resolveContextEntryInstance === undefined
                    ? {}
                    : { resolveContextEntryInstance: options.resolveContextEntryInstance }),
                status: options.mcpStatus ?? (() => ({ running: false, reason: "MCP runtime is disabled." })),
                ...(options.syncObjectCore === undefined ? {} : { syncObjectCore: options.syncObjectCore }),
            }),
            createOperationalOverviewControlObject(this.#overview),
            createConfigControlObject(
                options.config,
                {
                    get revision() { return objectCore.registry.revision; },
                    subscribe: (stream, fromRevision) => attachObjectChangeStream(
                        stream,
                        objectCore.registry,
                        fromRevision,
                        (change) => change.kind === "config" && isRecord(change.detail) && Array.isArray(change.detail.paths),
                        (change) => ({ paths: (change.detail as { paths: JsonValue[] }).paths, revision: change.revision }),
                    ),
                },
                options.configRegistry,
            ),
            ...createConfigSectionControlObjects(options.config, options.configRegistry),
            options.config === undefined ? undefined : defineControlObject({
                objectId: "/config/instances",
                nodeKind: "collection",
                methods: {
                    list: ownerRead(() => {
                        const view = options.config!.getConfigView();
                        const instances = isRecord(view) && Array.isArray(view.instances) ? view.instances : [];
                        const failures = (options.instanceLoadFailures?.() ?? []).map((f) => ({
                            error: f.message, name: f.instance, status: "error",
                        }));
                        return { failures, instances } as unknown as JsonValue;
                    }),
                },
                extraDefinitions: [{
                    definition: {
                        id: "config.instance",
                        kind: "control",
                        methods: [
                            { name: "get", visibility: "owner" },
                            { name: "update", visibility: "owner" },
                            { name: "schema", visibility: "owner" },
                        ],
                        scope: "control",
                    },
                    handler: async (handle, method, input) => {
                        const name = handle.path.slice("/config/instances/".length);
                        if (method === "schema") return resolveControlConfigSchema({ domain: "instance" }, options.configRegistry);
                        if (method === "get") {
                            const failure = options.instanceLoadFailures?.().find((f) => f.instance === name);
                            if (failure) return { error: failure.message, name, status: "error" } as unknown as JsonValue;
                            const view = options.config!.getConfigView();
                            const list = isRecord(view) && Array.isArray(view.instances) ? view.instances : [];
                            const found = list.find((item) => isRecord(item) && item.name === name);
                            if (!found) throw createRemoteError({ code: controlErrorCodes.instanceNotFound, message: `Configured instance not found: ${name}`, retryable: false });
                            return found as JsonValue;
                        }
                        if (method === "update") {
                            const patch = isRecord(input) ? input : {};
                            return await options.config!.updateConfig({ instance: { name, patch } });
                        }
                        throw createRemoteError({ code: controlErrorCodes.invalidTarget, message: `Unsupported config.instance method: ${method}`, retryable: false });
                    },
                }],
            }),
            createInstanceConfigControlObject({
                configuredInstances: options.configuredInstances,
                create: options.instanceCreate,
                editor: options.instanceEditor,
                ...(options.instanceEnvStore === undefined ? {} : { envStore: options.instanceEnvStore }),
                objectRegistry: objectCore.registry,
                registry: options.instances,
            }),
            options.contextAdmin === undefined ? undefined : createContextControlObject(options.contextAdmin),
            options.debug === undefined ? undefined : createDebugControlObject(options.debug),
            defineControlObject({
                objectId: "/debug/leases",
                nodeKind: "collection",
                methods: {
                    list: ownerRead(() => objectCore.leases.list() as unknown as JsonValue),
                    revoke: ownerWrite(async (input) => {
                        const rec = isRecord(input) ? input : {};
                        const leaseId = readString(rec.leaseId ?? rec.id, "debug.leases.revoke leaseId");
                        const reason = typeof rec.reason === "string" ? rec.reason : undefined;
                        return { revoked: await objectCore.leases.revoke(leaseId, reason) };
                    }),
                },
                subscribe: (stream, request) => {
                    attachObjectChangeStream(
                        stream,
                        objectCore.registry,
                        readRevisionFromPayload(request.payload, "debug.leases.subscribe"),
                        (change) => change.path === "/debug/leases",
                        (change) => ({ leases: objectCore.leases.list(), revision: change.revision }) as unknown as JsonValue,
                    );
                },
            }),
            defineControlObject({
                objectId: "/debug/runtime",
                methods: {
                    get: ownerRead(async () => ({
                        memory: await collectServerMemory(options.activeExtensions),
                        pid: process.pid,
                        ready: (options.controlReady ?? (() => true))(),
                        runtimeStale: (options.isRuntimeStale ?? defaultIsRuntimeStale)(),
                        uptimeSeconds: Math.floor(process.uptime()),
                    })),
                },
            }),
            defineControlObject({
                objectId: "/debug/projection",
                methods: {
                    diff: ownerRead((input, ctx) => {
                        const owner = ownerPrincipalFromControlSubject(ctx.portContext?.subject);
                        if (!owner) throw createRemoteError({ code: controlErrorCodes.ownerAccessDenied, message: "Projection diff requires Owner authority.", retryable: false });
                        const rec = isRecord(input) ? input : {};
                        const resolveSpace = (selector: unknown) => {
                            if (selector === undefined || selector === null || selector === "" || selector === "root") return owner;
                            return downgradeOwnerPrincipal(owner, resolveDowngradeSpace(String(selector), {
                                ...(options.contexts === undefined ? {} : { contexts: options.contexts }),
                                objectCore,
                                ...(options.resolveContextEntryInstance === undefined ? {} : { resolveContextEntryInstance: options.resolveContextEntryInstance }),
                                sync: false,
                            }).space);
                        };
                        const left = new Map(objectCore.dispatcher.headers(resolveSpace(rec.left)).map((h) => [h.path, h]));
                        const right = new Map(objectCore.dispatcher.headers(resolveSpace(rec.right)).map((h) => [h.path, h]));
                        const onlyLeft = [...left.values()].filter((h) => !right.has(h.path));
                        const onlyRight = [...right.values()].filter((h) => !left.has(h.path));
                        const common = [...left.values()].filter((h) => right.has(h.path));
                        return {
                            common, definitionRevision: objectCore.registry.definitionRevision,
                            onlyLeft, onlyRight, policyEpoch: objectCore.registry.policyEpoch,
                            revision: objectCore.registry.revision,
                        } as unknown as JsonValue;
                    }),
                    get: ownerRead(() => ({
                        definitionRevision: objectCore.registry.definitionRevision,
                        policyEpoch: objectCore.registry.policyEpoch,
                        revision: objectCore.registry.revision,
                    })),
                },
            }),
            createReverseControlObject(options.reverse),
            defineControlObject({
                objectId: "/network/direct",
                nodeKind: "state",
                methods: {
                    get: ownerRead(() => ({
                        endpoints: options.reverseDirectHost?.createEndpointsMessage({ allowEmpty: true }) ?? null,
                        listeningPort: options.reverseDirectHost?.listeningPort ?? null,
                        spkiSha256: options.reverseDirectHost?.spkiSha256 ?? null,
                    }) as unknown as JsonValue),
                    reprobe: ownerWrite(() => ({ delivered: options.reverseIngress?.broadcastDirectEndpoints() ?? 0 })),
                },
            }),
            options.peer === undefined ? undefined : createPeerControlObject(options.peer),
            createArtifactControlObject(options.artifact),
            options.secret === undefined ? undefined : createSecretControlObject(options.secret),
            options.extension === undefined
                ? undefined
                : createExtensionControlObject(options.extension, {
                      ...options.extensionState,
                      cliCommands: options.cliCommands,
                      ...(options.configuredDefaultInstance === undefined
                          ? {}
                          : { configuredDefault: options.configuredDefaultInstance }),
                      instances: options.instances,
                  }),
        ]);
        this.#disposeObjectHandlers = registered.dispose;
        this.#objectPort = createObjectRouteModule({
            objectCore,
            resolveDowngradeSpace: (asSpace) => resolveDowngradeSpace(asSpace, {
                ...(options.contexts === undefined ? {} : { contexts: options.contexts }),
                objectCore,
                ...(options.resolveContextEntryInstance === undefined
                    ? {}
                    : { resolveContextEntryInstance: options.resolveContextEntryInstance }),
                sync: false,
            }),
            subscriptions: registered.subscriptions,
            ...(options.syncObjectCore === undefined ? {} : { syncObjectCore: options.syncObjectCore }),
        });
        this.#hosts = this.#build();
        this.#unsubscribeExtensions =
            options.extensionRoutes?.onChange(() => this.#rebuild()) ??
            (() => undefined);
        this.#unsubscribeInstances = objectCore.registry.onChange((event) => {
            if (event.kind === "instance") this.#rebuild();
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
        const descriptors = this.#options.instances.list();
        const definitions: ControlHostDefinition[] = [
            {
                host: "@control",
                ports: mergeControlPortsByName([
                    createServerHandshakePort(),
                    this.#objectPort,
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
                    ...(this.#options.extensionRoutes?.modules("control") ??
                        []),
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

function createReverseControlObject(service?: ReverseCredentials): ControlObjectSpec {
    const conn = () => requirePort(service, "Connection management is not available.");
    const invalid = (message: string) => createRemoteError({ code: controlErrorCodes.invalidTarget, message, retryable: false });
    const reqStr = (params: JsonValue | undefined, field: string, label: string) => {
        if (!isRecord(params) || typeof params[field] !== "string" || (params[field] as string).length === 0) throw invalid(label);
        return params[field] as string;
    };
    return defineControlObject({
        objectId: "/network/reverse",
        nodeKind: "state",
        methods: {
            cancelMigration: ownerWrite(async () => (await conn().cancelMigration()) as unknown as JsonValue),
            createCode: ownerWrite(async (input) => (await conn().createDeviceCode(reqStr(input, "instance", "Reverse connection operation requires instance."))) as unknown as JsonValue),
            createInvite: ownerWrite(async (input) => {
                if (input !== undefined && input !== null && !isRecord(input)) throw invalid("createInvite payload must be an object.");
                const p = isRecord(input) ? input : {};
                return (await conn().createInvite({
                    ...(typeof p.label === "string" ? { label: p.label } : {}),
                    ...(typeof p.maxUses === "number" ? { maxUses: p.maxUses } : {}),
                    ...(typeof p.ttlSeconds === "number" ? { ttlSeconds: p.ttlSeconds } : {}),
                })) as unknown as JsonValue;
            }),
            getMigrationStatus: ownerRead(async () => (await conn().getMigrationStatus()) as unknown as JsonValue),
            listInvites: ownerRead(async () => (await conn().listInvites()) as unknown as JsonValue),
            revokeInvite: ownerWrite(async (input) => (await conn().revokeInvite(reqStr(input, "inviteId", "revokeInvite requires inviteId."))) as unknown as JsonValue),
            revokeToken: ownerWrite(async (input) => (await conn().revokeDeviceToken(reqStr(input, "instance", "Reverse connection operation requires instance."))) as unknown as JsonValue),
            rotateToken: ownerWrite(async (input) => (await conn().rotateDeviceToken(reqStr(input, "instance", "Reverse connection operation requires instance."))) as unknown as JsonValue),
            startMigration: ownerWrite(async (input) => {
                const controllerUrl = reqStr(input, "controllerUrl", "startMigration requires controllerUrl.");
                const spkiSha256 = isRecord(input) && typeof input.spkiSha256 === "string" ? input.spkiSha256 : undefined;
                return (await conn().startMigration({ controllerUrl, ...(spkiSha256 === undefined ? {} : { spkiSha256 }) })) as unknown as JsonValue;
            }),
        },
    });
}
