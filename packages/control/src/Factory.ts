import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
    ControlPathHome,
    CONTROL_PROTOCOL_RANGE,
    Endpoint,
    Errors,
    Rpc,
    connectControlChannel,
    controlErrorCodes,
    createEnvironmentTransport,
    createInstanceRuntimeTransport,
    createProcessTransport,
    createRemoteError,
    createToolTransport,
    isInstanceExtensionEnabled,
    listDisabledInstanceExtensions,
    resolveEffectiveInstanceId,
    resolveInstanceControlPermissions,
    resolveRemoteInstanceAcl,
    type JsonValue,
} from "@portable-devshell/shared";
import {
    objects as capabilityObjectPoint,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import { ReverseConnections } from "@portable-devshell/core";
import { createExtensionRuntime } from "./extension/index.js";
import { syncCapabilityObjectHandlers } from "./extension/Public.js";
import type { ExtensionRuntime } from "./extension/Api.js";
import { ExtensionArtifactCapabilityControl } from "./extension/api/cap/artifact/index.js";
import { ExtensionAssetCapabilityControl } from "./extension/api/cap/asset/index.js";
import { ExtensionWorkerCapabilityControl } from "./extension/api/cap/worker/index.js";
import {
    ExtensionInstanceManageCapabilityControl,
    ExtensionInstanceObserveCapabilityControl,
} from "./extension/api/cap/instance/index.js";
import { ExtensionContextObserveCapabilityControl } from "./extension/api/cap/context/index.js";
import { ExtensionSecretCapabilityControl } from "./extension/api/cap/secret/index.js";
import { PersistentSecretStore } from "./secret/Public.js";
import { migrateLegacyControlState } from "./migration/LegacyState.js";
import {
    readBuiltinExtensionSources,
    type BuiltinExtensionSource,
} from "./extension/install/BuiltinSource.js";
import type { ExtensionInstallLimits } from "./extension/install/Policy.js";
import { ExtensionConfigControl } from "./extension/api/cap/config/index.js";
import { McpRuntimeFactory } from "./server/mcp/Runtime.js";
import { createArtifactRuntime } from "./artifact/index.js";
import { ControlServer } from "./server/index.js";
import { ControlHttpServer } from "./server/http/index.js";
import { ControlState } from "./State.js";
import type { ControlConfig } from "./config/index.js";
import type { ControlInstances } from "./instance/index.js";
import {
    createInstanceAccessors,
    readInstanceRemoteAcl,
    resolveEntryInstanceControlPermissions,
} from "./instance/Public.js";
import {
    buildCapabilityObjectDefinition,
    createCodeRuntime,
    createObjectCore,
    extensionCapabilityObjectPath,
    parseWorkerMethod,
    registerEventStreams,
    resolveConfiguredInstanceObjectId,
} from "./object/Public.js";
import type { ObjectAuthAuditEvent, StreamNode } from "./object/Api.js";
import { createToolCallRegistry } from "./toolcall/index.js";
import { createContextRuntime } from "./context/index.js";
import { McpControlModule } from "./server/mcp/Module.js";
import { ControlWebRuntime } from "./server/web/Runtime.js";
import { ConfigEditorCoordinator } from "./config/editor/index.js";
import { ConfigEngine } from "./config/engine/index.js";
import { HttpEndpointPreflight } from "./config/engine/Http.js";
import { InstanceEditorCoordinator } from "./instance/editor/index.js";
import { InstanceCreateCoordinator } from "./instance/editor/create/index.js";
import { WorkspaceEnvStore } from "./instance/env/Store.js";
import { ReverseCredentials } from "./instance/reverse/Credentials.js";
import { ReverseCredentialStore } from "./instance/reverse/credential/Store.js";
import { ReverseIngress } from "./server/reverse/Ingress.js";
import { ReverseDirectHost } from "./server/reverse/DirectHost.js";

const QUIET_OWNER_ROOT_AUDIT_CALLS = new Set([
    "/contexts#snapshot",
    "/control/auth#listApprovals",
    "/control/auth#status",
    "/control/overview#get",
    "/control/server#status",
    "/instances#list",
    "/instances#snapshot",
    "/network/reverse#getMigrationStatus",
]);

export function shouldLogAuthAuditEvent(event: ObjectAuthAuditEvent): boolean {
    if (event.decision !== "allow") return true;
    if (event.actor.kind !== "owner" || event.effectiveSpace.kind !== "root") return true;
    return !QUIET_OWNER_ROOT_AUDIT_CALLS.has(`${event.path}#${event.method ?? ""}`);
}

export class ControlFactory {
    readonly #builtinExtensionSources: readonly BuiltinExtensionSource[];
    readonly #mcpFactory: McpRuntimeFactory;
    readonly #extensionSandbox: boolean;

    constructor(
        options: {
            builtinExtensionSources?: readonly BuiltinExtensionSource[];
            mcpFactory?: McpRuntimeFactory;
            extensionSandbox?: boolean;
        } = {},
    ) {
        this.#builtinExtensionSources = Object.freeze([
            ...(options.builtinExtensionSources ?? readBuiltinExtensionSources()),
        ]);
        this.#mcpFactory = options.mcpFactory ?? new McpRuntimeFactory();
        this.#extensionSandbox = options.extensionSandbox !== false;
    }

    async create(options: {
        restart: () => Promise<void>;
        shutdown: () => Promise<void>;
        config: ControlConfig;
        homeDirectory?: string;
        instances: ControlInstances;
        socketPath: string;
    }): Promise<{ state: ControlState; server: ControlServer }> {
        const controlPaths = new ControlPathHome(options.homeDirectory ?? homedir());
        const getConfig = () => options.config.require();
        const {
            findConfigured: findConfiguredInstance,
            isExtensionEnabled: isExtensionEnabledOpt,
            resolveInstanceId: resolveConfiguredInstanceId,
        } = createInstanceAccessors(options.instances.registry, getConfig);
        const isExtensionEnabledOnInstance = isExtensionEnabledOpt!;
        const toolRegistry = createToolCallRegistry({
            isExtensionEnabled: isExtensionEnabledOnInstance,
        });
        const http = new ControlHttpServer();
        let composedState: ControlState | undefined;
        let server: ControlServer | undefined;
        let mcpOwner: McpControlModule | undefined;
        let webOwner: ControlWebRuntime | undefined;
        let extensionsOwner: ExtensionRuntime | undefined;
        let closeInternalEndpoint: (() => void) | undefined;
        const auditRef: { stream?: StreamNode } = {};
        const objectCore = createObjectCore({
            database: join(controlPaths.controlHomeDir, "control.sqlite3"),
            onAuthAudit: (event) => {
                if (shouldLogAuthAuditEvent(event)) {
                    auditRef.stream?.append(
                        event.decision === "allow" ? "auth.allow" : "auth.deny",
                        event.decision === "allow" ? "info" : "warn",
                        event as unknown as import("@portable-devshell/shared").JsonValue,
                    );
                }
            },
        });
        await migrateLegacyControlState(controlPaths.controlHomeDir, objectCore.registry);
        const openStream = registerEventStreams(objectCore);
        auditRef.stream = openStream("/debug/audit");
        const eventsStream = openStream("/debug/events");
        const artifact = createArtifactRuntime({
            config: getConfig,
            controlPaths,
            homeDirectory: options.homeDirectory,
            instances: options.instances.registry,
            objectRegistry: objectCore.registry,
        });
        const objectCoreCleanups: Array<() => void> = [];
        let syncingInstances = false;
        const syncInstancesNow = () => {
            if (syncingInstances) return;
            syncingInstances = true;
            try {
                const configured = getConfig().instances;
                const resolved = configured.map((inst) => ({
                    id: resolveConfiguredInstanceObjectId(inst),
                    inst,
                }));
                const nextIds = new Set(resolved.map((entry) => entry.id));
                for (const existing of objectCore.registry.listInstances()) {
                    if (!nextIds.has(existing.id)) objectCore.registry.removeInstance(existing.id);
                }
                for (const { id, inst } of resolved) {
                    const controlInstances = resolveInstanceControlPermissions(inst.security);
                    const status = !inst.enabled
                        ? "disabled"
                        : options.instances.registry.get(inst.name) !== undefined
                          ? "active"
                          : "stopped";
                    objectCore.registry.upsertInstance({
                        ...(controlInstances.length > 0
                            ? { controlMounts: { instances: [...controlInstances] } }
                            : {}),
                        enabled: inst.enabled,
                        id,
                        name: inst.name,
                        provider: inst.provider,
                        remoteAcl: resolveRemoteInstanceAcl(inst.security.remote),
                        status,
                    });
                    objectCore.registry.ensureStatelessContext(id);
                    objectCore.registry.upsertCapability({
                        capabilityId: "logs",
                        definitionId: "instance.logs",
                        instanceId: id,
                        status,
                    });
                }
            } finally {
                syncingInstances = false;
            }
        };
        syncInstancesNow();
        let onRegistryChangeExtra:
            ((event: import("./object/Api.js").ObjectRegistryChangeEvent) => void) | undefined;
        objectCoreCleanups.push(
            objectCore.registry.onChange((event) => {
                if (event.kind === "config") {
                    syncInstancesNow();
                    const detail = event.detail;
                    if (
                        typeof detail === "object" &&
                        detail !== null &&
                        !Array.isArray(detail) &&
                        Array.isArray(detail.paths) &&
                        detail.paths.some(
                            (path) =>
                                path === "instances" ||
                                (typeof path === "string" && path.startsWith("instances.")),
                        )
                    ) {
                        options.instances.notifyChange("config");
                    }
                } else if (event.kind === "instance" && event.detail !== undefined) {
                    syncInstancesNow();
                }
                onRegistryChangeExtra?.(event);
            }),
        );
        try {
            const instanceEnvStore = new WorkspaceEnvStore(
                (name) =>
                    getConfig().instances.some(
                        ({ name: instance, provider }) => instance === name && provider === "local",
                    ),
                objectCore.registry,
            );
            const configMutationRunner = {
                runExclusive: <T>(operation: () => Promise<T>) =>
                    objectCore.registry.withResourceLock("config.toml", operation),
            };
            const internalEndpoint = new Endpoint({
                connectChannel: (signal) =>
                    connectControlChannel({ socketPath: options.socketPath }, signal),
                initializeConnection: async (connect) => {
                    const rpc = new Rpc(connect("@control", "server"));
                    try {
                        await rpc.request("hello", {
                            clientKind: "cli",
                            protocolRange: CONTROL_PROTOCOL_RANGE,
                        });
                    } finally {
                        rpc.close();
                    }
                },
            });
            closeInternalEndpoint = () => internalEndpoint.close();
            const envTransport = (name: string) =>
                createEnvironmentTransport(internalEndpoint, name);
            const procTransport = (name: string) => createProcessTransport(internalEndpoint, name);
            const runtimeTransport = (name: string) =>
                createInstanceRuntimeTransport(internalEndpoint, name);
            const contexts = createContextRuntime({
                environmentRetired: async (event) => {
                    if (composedState === undefined)
                        throw new Error(
                            "Control composition is unavailable for Context retirement.",
                        );
                    await composedState.retireContextEnvironment(event);
                },
                environment: envTransport,
                leaseInstance: (name) => {
                    const descriptor = options.instances.registry.get(name);
                    if (descriptor === undefined)
                        throw new Error(`Instance ${name} is unavailable.`);
                    return descriptor.lifecycle.acquireLease();
                },
                objectRegistry: objectCore.registry,
                process: procTransport,
                remoteAcl: (name) =>
                    findConfiguredInstance(name)?.security.remote ??
                    readInstanceRemoteAcl(options.instances.registry, name),
                runtime: runtimeTransport,
            });
            const mcp = new McpControlModule({
                http,
                config: getConfig(),
                objectRegistry: objectCore.registry,
                contextRecords: () => contexts.api.registry.list(),
                context: {
                    resolve: (input) => contexts.api.resolve(input),
                    validateForInstance: (ctxId, instance) =>
                        contexts.api.registry.validateForInstance(ctxId, instance),
                },
                controlPaths,
                endpoint: internalEndpoint,
                factory: this.#mcpFactory,
                instances: options.instances.registry,
                toolRegistry,
                requestLogger: (line) => {
                    eventsStream.append("mcp.request", "info", { line });
                },
            });
            mcpOwner = mcp;
            const configEngine = new ConfigEngine({
                configStore: options.config.store,
                getConfig,
                getRestartControlRequired: () => options.config.restartRequired,
                homeDirectory: options.homeDirectory,
                markRestartControlRequired: () => options.config.markRestartRequired(),
                onConfigChange: (paths) => {
                    objectCore.registry.notify("config", { paths: [...paths] }, "/config");
                },
                mutationRunner: configMutationRunner,
                registry: options.config.registry,
                runtimeApply: {
                    apply: async (previous, next, changes) =>
                        server === undefined
                            ? false
                            : await server.applyRuntimeConfig(previous, next, changes),
                },
                runtimePreflight: new HttpEndpointPreflight(),
                setConfig: (config) => options.config.set(config),
            });
            const instanceEditor = new InstanceEditorCoordinator({
                createRuntimeInstance: (config) => options.instances.createRuntimeInstance(config),
                finalizeRuntimeInstance: (descriptor) => descriptor.close(),
                engine: configEngine,
                detachContextInstance: async (instance) => {
                    await contexts.api.detachInstance(instance);
                },
                reconcileContextInstanceCleanup: async (instance, target) =>
                    await contexts.api.cleanup.reconcileInstance(instance, target),
                instanceRegistry: options.instances.registry,
                objectRegistry: objectCore.registry,
                isPreviousLifecycleRecoveryPending: (name) => options.instances.isRecovering(name),
                mcp: mcp.instancePort,
            });
            const instanceCreate = new InstanceCreateCoordinator({
                createRuntimeInstance: (config) => options.instances.createRuntimeInstance(config),
                engine: configEngine,
                finalizeRuntimeInstance: (descriptor) => descriptor.close(),
                assertCleanupSettled: async (instance, reconcile) =>
                    await instanceEditor.assertInstanceCleanupSettled(instance, reconcile),
                objectRegistry: objectCore.registry,
                instanceRegistry: options.instances.registry,
                mcp: mcp.instancePort,
            });
            const configEditor = new ConfigEditorCoordinator({
                engine: configEngine,
                instances: instanceEditor,
            });
            const mountedConfigInstances = new Set<string>();
            const syncConfigInstanceNodes = () => {
                const next = new Set<string>();
                for (const inst of getConfig().instances) {
                    const path = `/config/instances/${inst.name}`;
                    next.add(path);
                    objectCore.registry.upsertControlObject(
                        path,
                        "config.instance",
                        inst.enabled ? "active" : "disabled",
                        "state",
                    );
                }
                for (const failure of options.config.instanceLoadFailures) {
                    const path = `/config/instances/${failure.instance}`;
                    next.add(path);
                    objectCore.registry.upsertControlObject(
                        path,
                        "config.instance",
                        "error",
                        "state",
                    );
                }
                for (const path of mountedConfigInstances) {
                    if (!next.has(path)) objectCore.registry.removeControlObject(path);
                }
                mountedConfigInstances.clear();
                for (const path of next) mountedConfigInstances.add(path);
            };
            syncConfigInstanceNodes();
            const reloadConfig = async () =>
                await configMutationRunner.runExclusive(async () => {
                    const previous = getConfig();
                    const pending = options.config.restartRequired;
                    const next = await options.config.load(options.homeDirectory);
                    if (pending || !isDeepStrictEqual(previous, next))
                        options.config.markRestartRequired();
                    syncConfigInstanceNodes();
                    syncInstancesNow();
                    objectCore.registry.notify(
                        "config",
                        { paths: ["control", "mcp", "web", "network", "instances"] },
                        "/config",
                    );
                    return configEngine.getConfigView();
                });
            const validateWorkerContext = async (
                ctxId: string,
                instance: string,
                workspace: string,
            ): Promise<void> => {
                const record = await contexts.api.registry.validateForInstance(ctxId, instance);
                if (
                    !record.environments.some(
                        (env) => env.instance === instance && env.workspace === workspace,
                    )
                ) {
                    throw new Error(
                        "Worker Context is not bound to the selected Instance and Workspace.",
                    );
                }
            };
            const persistentSecrets = new PersistentSecretStore({
                directory: join(controlPaths.controlHomeDir, "secrets"),
            });
            const workerBase = {
                endpoint: internalEndpoint,
                instances: options.instances.registry,
                recording: "caller" as const,
                validateContext: validateWorkerContext,
            };
            const extensions = createExtensionRuntime({
                isExtensionEnabled: isExtensionEnabledOnInstance,
                objectDispatcher: objectCore.dispatcher,
                objectRegistry: objectCore.registry,
                onPurgeExtension: (id) => {
                    persistentSecrets.deleteScope(`extension:${id}`);
                    const configPath = `/config/extensions/${id}`;
                    if (
                        !objectCore.registry.removeControlObject(configPath) &&
                        objectCore.registry.hasStored(configPath)
                    ) {
                        objectCore.registry.ensureState(
                            configPath,
                            "config.extension",
                            null,
                            "sqlite",
                        );
                        objectCore.registry.removeControlObject(configPath);
                    }
                },
                secretsFactory: ({ allowed, extensionId }) =>
                    new ExtensionSecretCapabilityControl({
                        allowed,
                        extensionId,
                        vault: persistentSecrets,
                    }),
                sandboxEnabled: this.#extensionSandbox,
                configRegistry: options.config.registry,
                pathOptions: { homeDirectory: options.homeDirectory },
                artifactFactory: ({ allowed, extensionId }) =>
                    new ExtensionArtifactCapabilityControl({
                        allowed,
                        extensionId,
                        service: artifact.service,
                    }),
                assetsFactory: ({ allowed, dataDirectory, extensionId, runtimeAssets }) =>
                    new ExtensionAssetCapabilityControl({
                        allowed,
                        dataDirectory,
                        extensionId,
                        limits: resolveControlExtensionAssetLimits(extensionId, runtimeAssets),
                        project: async (input) => {
                            const prepared = await envTransport(
                                input.target.instance,
                            ).prepareExtensionResource({
                                collection: input.target.collection,
                                extensionId,
                            });
                            const completed = await artifact.transferHostPath(
                                input.sourcePath,
                                {
                                    instance: input.target.instance,
                                    path: `./${input.target.key}`,
                                    workspace: prepared.directory,
                                },
                                input.overwrite,
                                input.signal,
                            );
                            return {
                                directory: `${prepared.directory.replace(/[\\/]+$/u, "")}/${input.target.key}`,
                                transferredBytes: completed.transferredBytes,
                            };
                        },
                    }),
                configFactory: ({ declaration, extensionId, generation, stateDirectory }) =>
                    new ExtensionConfigControl({
                        declaration,
                        extensionId,
                        generation,
                        mutationRunner: configMutationRunner,
                        objectRegistry: objectCore.registry,
                        readCoreConfig: getConfig,
                        registry: options.config.registry,
                        stateDirectory,
                        updateCoreConfig: async (patch) =>
                            await configEditor.updateCorePaths(patch),
                    }),
                contextObserveFactory: ({ allowed, extensionId }) =>
                    new ExtensionContextObserveCapabilityControl({
                        allowed,
                        extensionId,
                        listContexts: async (query) => await contexts.api.registry.list(query),
                    }),
                instanceFactory: ({ extensionId, manageAllowed, observeAllowed }) => ({
                    manage: new ExtensionInstanceManageCapabilityControl({
                        allowed: manageAllowed,
                        create: instanceCreate,
                        editor: instanceEditor,
                        extensionId,
                        process: procTransport,
                    }),
                    observe: new ExtensionInstanceObserveCapabilityControl({
                        allowed: observeAllowed,
                        extensionId,
                        listConfigured: () =>
                            getConfig().instances.map((instance) => ({
                                ...(instance.description === undefined
                                    ? {}
                                    : { description: instance.description }),
                                enabled: instance.enabled,
                                mcpEnabled: instance.mcp.enabled,
                                name: instance.name,
                                provider: instance.provider,
                                ...(instance.tags === undefined || instance.tags.length === 0
                                    ? {}
                                    : { tags: [...instance.tags] }),
                            })),
                        listEnvs: async () => await instanceEnvStore.list(),
                        process: procTransport,
                        resolveEnv: async (instance, workspace) =>
                            await instanceEnvStore.resolve(instance, workspace),
                        runtime: runtimeTransport,
                    }),
                }),
                instanceRuntime: runtimeTransport,
                instances: options.instances.registry,
                isInstanceMasked: (ctxId, instance) =>
                    contexts.api.registry.isInstanceMasked?.(ctxId, instance) === true,
                resolveInstancePolicy: (entryInstance) => {
                    const runtime = options.instances.registry.get(entryInstance);
                    if (runtime === undefined) return undefined;
                    const configured = findConfiguredInstance(entryInstance);
                    const disabledExtensions =
                        configured !== undefined
                            ? listDisabledInstanceExtensions(configured.extensions)
                            : runtime.config.disabledExtensions;
                    const instanceId =
                        configured !== undefined
                            ? resolveEffectiveInstanceId(configured)
                            : runtime.config.id;
                    return {
                        controlInstances: resolveEntryInstanceControlPermissions({
                            configured,
                            runtime,
                        }),
                        ...(disabledExtensions === undefined || disabledExtensions.length === 0
                            ? {}
                            : { disabledExtensions }),
                        ...(instanceId === undefined ? {} : { instanceId }),
                        leases: objectCore.leases,
                        registry: objectCore.registry,
                        remoteAcl: configured?.security.remote ?? runtime.config.remoteAcl,
                    };
                },
                readToolCalls: async (name, query) => {
                    if (options.instances.registry.get(name) === undefined)
                        throw new Error(`Instance ${name} is unavailable.`);
                    return await createToolTransport(internalEndpoint, name).listCalls(query);
                },
                toolCallDecorator: mcp.toolProvenance,
                workerDelegateFactory: ({ allowed, extensionId }) =>
                    new ExtensionWorkerCapabilityControl({
                        ...workerBase,
                        allowed,
                        extensionId,
                        ensureAutoContext: async (instance, workspace) =>
                            (
                                await contexts.api.ensureAutoSession!({
                                    instance,
                                    principal: "local",
                                    workspace,
                                })
                            ).ctxId,
                        resolveAutoRemote: async (ctxId, entryInstance, targetInstance) => {
                            const resolved = await contexts.api.resolve({
                                autoAttachRemote: true,
                                ctxId,
                                entryInstance,
                                instance: targetInstance,
                                principal: "local",
                                touch: true,
                            });
                            const env = resolved.environments.find(
                                (item) => item.instance === targetInstance,
                            );
                            if (env?.workspace === undefined) {
                                throw createRemoteError({
                                    code: controlErrorCodes.invalidTarget,
                                    details: { instance: targetInstance },
                                    message: `No workspace is attached to ${targetInstance}.`,
                                    retryable: false,
                                });
                            }
                            return env.workspace;
                        },
                    }),
                workerExecuteFactory: ({ allowed, extensionId }) =>
                    new ExtensionWorkerCapabilityControl({ ...workerBase, allowed, extensionId }),
            });
            extensionsOwner = extensions;
            const web = new ControlWebRuntime({
                http,
                config: getConfig(),
                extensions,
                ...(options.homeDirectory === undefined
                    ? {}
                    : { homeDirectory: options.homeDirectory }),
                mcp,
                oauthDirectory: join(controlPaths.oauthDir, "web"),
            });
            webOwner = web;
            const reverseConfig = getConfig();
            const hasReverseInstance = reverseConfig.instances.some(
                (instance) => instance.provider === "reverse",
            );
            const reversePublicBaseUrl = reverseConfig.mcp.publicBaseUrl;
            let reverseConnections: ReverseConnections | undefined;
            let reverseCredentials: ReverseCredentials | undefined;
            let reverseIngress: ReverseIngress | undefined;
            let reverseDirectHost: ReverseDirectHost | undefined;
            if (!reverseConfig.mcp.enabled || reversePublicBaseUrl === undefined) {
                if (hasReverseInstance) {
                    throw createRemoteError({
                        code: controlErrorCodes.configValidationFailed,
                        message:
                            "Reverse instances require the public HTTP endpoint to be enabled and mcp.publicBaseUrl to be set.",
                        retryable: false,
                    });
                }
            } else {
                const connections = new ReverseConnections({
                    instances: options.instances.registry,
                });
                reverseConnections = connections;
                reverseCredentials = new ReverseCredentials({
                    credentialStore: new ReverseCredentialStore(objectCore.registry),
                    lookupInviteInstance: async (name) =>
                        await configEngine.runExclusive(async () => {
                            const instance = configEngine.current.instances.find(
                                (entry) => entry.name === name,
                            );
                            return instance === undefined
                                ? undefined
                                : {
                                      provider: instance.provider,
                                      ...(instance.provider === "reverse"
                                          ? { allocationId: instance.reverseInviteReservation }
                                          : {}),
                                  };
                        }),
                    createReverseInstance: async (name, allocationId) => {
                        await instanceCreate.createInstance(
                            { enabled: true, name, provider: "reverse" },
                            allocationId,
                        );
                    },
                    deleteReverseInstance: async (name, allocationId) => {
                        await instanceEditor.deleteInstance({ instanceName: name }, allocationId);
                    },
                    configuredReverseNames: () =>
                        configEngine.current.instances
                            .filter((entry) => entry.provider === "reverse")
                            .map((entry) => entry.name),
                    projectEnrollment: async (name, state, credentialId) => {
                        const instance = options.instances.registry.get(name);
                        if (instance?.config.provider === "reverse") {
                            await instance.supervision.connection.setReverseEnrollmentState(
                                state,
                                credentialId,
                            );
                        }
                    },
                    instanceRegistry: options.instances.registry,
                    inviteLandingUrl: () => web.inviteLandingUrl(),
                    objectRegistry: objectCore.registry,
                    publicBaseUrl: reversePublicBaseUrl,
                });
                await reverseCredentials.restoreEnrollmentStates();
                reverseCredentials.setDisconnectHandler((instance) =>
                    connections.disconnect(instance),
                );
                reverseIngress = new ReverseIngress({
                    connections,
                    credentials: reverseCredentials,
                    publicBaseUrl: reversePublicBaseUrl,
                });
                const ingress = reverseIngress;
                reverseCredentials.setMigrationBroadcaster((message, targets) => {
                    ingress.broadcastMigration(message, targets);
                });
                if (reverseConfig.network?.direct === true) {
                    reverseDirectHost = new ReverseDirectHost({
                        config: reverseConfig.network,
                        homeDirectory: options.homeDirectory,
                        onUpgrade: (request, socket, head) =>
                            ingress.handleDirectWebSocketUpgrade(request, socket, head),
                    });
                    ingress.setDirectEndpointsProvider((endpointOptions) =>
                        reverseDirectHost?.createEndpointsMessage(endpointOptions),
                    );
                }
            }
            const retireReverse = async (instance: {
                readonly name: string;
                readonly provider: string;
            }) => {
                if (instance.provider === "reverse")
                    await reverseCredentials?.retireInstance(instance.name);
            };
            instanceEditor.registerInstanceDeleteRetirement(retireReverse);
            instanceEditor.registerInstanceDisableRetirement(retireReverse);
            instanceEditor.registerInstanceGenerationRetirement(async (instance) => {
                await artifact.service.retireInstance(
                    instance.name,
                    resolveEffectiveInstanceId(instance),
                );
            });
            let disposeCapabilityHandlers: (() => void) | undefined;
            objectCoreCleanups.push(() => {
                disposeCapabilityHandlers?.();
                disposeCapabilityHandlers = undefined;
            });
            const { dispatcher } = objectCore;
            const mountedInstCaps = new Map<string, string>();
            const mountedCtrlCaps = new Map<string, string>();
            const workerHandlers: (() => void)[] = [];
            objectCoreCleanups.push(() => {
                for (const dispose of workerHandlers.splice(0)) dispose();
            });
            const syncCapabilitiesNow = () => {
                disposeCapabilityHandlers?.();
                for (const dispose of workerHandlers.splice(0)) dispose();
                disposeCapabilityHandlers = syncCapabilityObjectHandlers({
                    dispatcher,
                    extensions,
                    isExtensionEnabled: isExtensionEnabledOnInstance,
                    resolveInstanceId: resolveConfiguredInstanceId,
                    secretService: () => composedState?.secretService,
                });
                const nextInst = new Map<string, string>();
                const nextCtrl = new Map<string, string>();
                const configured = getConfig().instances;
                for (const registration of extensions.listDeclarations(capabilityObjectPoint.id)) {
                    const decl = registration.declaration as CanonicalCapabilityObjectDescriptor;
                    const def = buildCapabilityObjectDefinition(decl, registration.extensionId);
                    const curDef = objectCore.registry.getDefinition(def.id);
                    if (!curDef || JSON.stringify(curDef) !== JSON.stringify(def))
                        objectCore.registry.registerDefinition(def);
                    if (decl.scopeLevel === "instance") {
                        for (const inst of configured) {
                            const instanceId = resolveConfiguredInstanceObjectId(inst);
                            if (!objectCore.registry.getInstanceById(instanceId)) continue;
                            const status = isInstanceExtensionEnabled(
                                inst.extensions,
                                registration.extensionId,
                            )
                                ? "active"
                                : "disabled";
                            nextInst.set(`${instanceId}:${decl.id}`, def.id);
                            objectCore.registry.upsertCapability({
                                capabilityId: decl.id,
                                definitionId: def.id,
                                instanceId,
                                status,
                            });
                        }
                    } else if (decl.scopeLevel === "control") {
                        const objectId = extensionCapabilityObjectPath(
                            registration.extensionId,
                            decl.id,
                        );
                        if (
                            mountedCtrlCaps.has(objectId) ||
                            objectCore.registry.getControlObject(objectId) === undefined
                        ) {
                            nextCtrl.set(objectId, def.id);
                            objectCore.registry.upsertControlObject(
                                objectId,
                                def.id,
                                "active",
                                "capability",
                            );
                        }
                    }
                }
                for (const inst of configured) {
                    const instanceId = resolveConfiguredInstanceObjectId(inst);
                    if (!objectCore.registry.getInstanceById(instanceId)) continue;
                    const grouped = new Map<
                        string,
                        Array<{
                            method: string;
                            tool: ReturnType<typeof toolRegistry.list>[number]["definition"];
                        }>
                    >();
                    for (const { definition } of toolRegistry.list(inst.name, {
                        includeDisabledMcp: true,
                    })) {
                        const parsed = parseWorkerMethod(definition.name);
                        if (!parsed) continue;
                        const { namespace: ns, method } = parsed;
                        const list = grouped.get(ns) ?? [];
                        list.push({ method, tool: definition });
                        grouped.set(ns, list);
                    }
                    const tools = createToolTransport(internalEndpoint, inst.name);
                    for (const [ns, items] of grouped) {
                        const capabilityId = ns;
                        const defId = `worker.${ns}.${instanceId}`;
                        const def = {
                            id: defId,
                            kind: "capability" as const,
                            methods: items.map(({ method, tool }) => ({
                                inputSchema: tool.inputSchema as JsonValue,
                                mutating: tool.requiredCapabilities?.some(
                                    (c) => c === "write" || c === "execute" || c === "manage",
                                ),
                                name: method,
                                requiresWorkspace: true,
                                summary: tool.description,
                                visibility: "context" as const,
                            })),
                            scope: "instance" as const,
                        };
                        const curDef = objectCore.registry.getDefinition(defId);
                        if (!curDef || JSON.stringify(curDef) !== JSON.stringify(def))
                            objectCore.registry.registerDefinition(def);
                        workerHandlers.push(
                            dispatcher.registerHandler(defId, async (node, method, input, ctx) => {
                                const space = ctx.principal.effectiveSpace;
                                const ctxId =
                                    space.kind === "context" && !space.stateless
                                        ? space.ctxId
                                        : undefined;
                                const env = contexts.api.registry;
                                const workspace = ctxId
                                    ? (await env.resolveEnvironment(ctxId, inst.name))?.workspace
                                    : node.workspace;
                                const name = `${ns}_${method}`;
                                if (!workspace)
                                    throw Errors.invalidTarget(
                                        `Worker tool ${name} requires a workspace.`,
                                    );
                                return tools.callStreaming(name, input ?? {}, workspace, {
                                    ctxId,
                                    signal: ctx.signal,
                                });
                            }),
                        );
                        nextInst.set(`${instanceId}:${capabilityId}`, defId);
                        objectCore.registry.upsertCapability({
                            capabilityId,
                            definitionId: defId,
                            instanceId,
                            status: "active",
                        });
                    }
                }
                for (const key of mountedInstCaps.keys()) {
                    if (!nextInst.has(key)) {
                        const i = key.indexOf(":");
                        objectCore.registry.removeCapability(key.slice(0, i), key.slice(i + 1));
                    }
                }
                for (const [id, defId] of mountedCtrlCaps) {
                    if (
                        !nextCtrl.has(id) &&
                        objectCore.registry.getControlObject(id)?.definitionId === defId
                    ) {
                        objectCore.registry.removeControlObject(id);
                    }
                }
                const activeDefs = new Set([...nextInst.values(), ...nextCtrl.values()]);
                for (const defId of new Set([
                    ...mountedInstCaps.values(),
                    ...mountedCtrlCaps.values(),
                ])) {
                    if (!activeDefs.has(defId)) objectCore.registry.unregisterDefinition(defId);
                }
                mountedInstCaps.clear();
                for (const [k, v] of nextInst) mountedInstCaps.set(k, v);
                mountedCtrlCaps.clear();
                for (const [k, v] of nextCtrl) mountedCtrlCaps.set(k, v);
            };
            contexts.api.registry.syncObjectRegistry?.();
            syncCapabilitiesNow();
            onRegistryChangeExtra = (event) => {
                if (event.kind === "config") {
                    syncConfigInstanceNodes();
                    contexts.api.registry.syncObjectRegistry?.();
                    toolRegistry.refreshCatalog?.();
                    syncCapabilitiesNow();
                } else if (event.kind === "instance" && event.detail !== undefined) {
                    contexts.api.registry.syncObjectRegistry?.();
                    syncCapabilitiesNow();
                }
            };
            objectCoreCleanups.push(extensions.onChange(syncCapabilitiesNow));
            objectCoreCleanups.push(toolRegistry.onCatalogChange(syncCapabilitiesNow));
            const code = createCodeRuntime({
                config: getConfig,
                contexts: contexts.api,
                endpoint: internalEndpoint,
                extensionControl: extensions.control,
                instanceCreate,
                instanceEditor,
                instances: options.instances.registry,
                objectCore,
                toolRegistry,
            });
            const state = new ControlState({
                artifact,
                builtinExtensionSources: this.#builtinExtensionSources,
                code,
                config: getConfig,
                contexts,
                extensions,
                ...(options.homeDirectory === undefined
                    ? {}
                    : { homeDirectory: options.homeDirectory }),
                instanceEnvStore,
                instances: options.instances.registry,
                internalEndpoint,
                objectCore,
                onClose: () => {
                    for (const cleanup of objectCoreCleanups.splice(0)) cleanup();
                },
                persistentSecrets,
                toolRegistry,
            });
            composedState = state;
            instanceEditor.registerInstanceGenerationRetirement(async (instance) => {
                await state.extensions.retireInstanceGeneration(instance.name);
            });
            const composedServer = new ControlServer({
                http,
                config: getConfig,
                configEditor: {
                    mutationRunner: configMutationRunner,
                    getConfigView: () => configEditor.getConfigView(),
                    reload: reloadConfig,
                    updateConfig: (params) => configEditor.updateConfig(params),
                    updateCorePaths: (patch) => configEditor.updateCorePaths(patch),
                    validateConfigDraft: (params) => configEditor.validateConfigDraft(params),
                },
                configRegistry: options.config.registry,
                extensionSandbox: this.#extensionSandbox,
                instanceCreate,
                instanceEditor,
                instanceLoadFailures: () => options.config.instanceLoadFailures,
                instances: options.instances.registry,
                mcp,
                onConnectionDetached: (connectionId) =>
                    options.instances.connectionClosed(connectionId),
                restart: options.restart,
                reverse: {
                    credentials: reverseCredentials,
                    directHost: reverseDirectHost,
                    ingress: reverseIngress,
                },
                shutdown: options.shutdown,
                socketPath: options.socketPath,
                state,
                web,
            });
            server = composedServer;
            options.instances.attachRuntime({
                editor: instanceEditor,
                objectRegistry: objectCore.registry,
                toolCallEndpoint: internalEndpoint,
                ...(reverseConnections === undefined ? {} : { reverseConnections }),
            });
            return { server: composedServer, state };
        } catch (error) {
            const cleanupFailures: unknown[] = [];
            if (server !== undefined) {
                await server.stop().catch((failure) => cleanupFailures.push(failure));
            } else {
                try {
                    webOwner?.stop();
                } catch (failure) {
                    cleanupFailures.push(failure);
                }
                await webOwner?.stopHost().catch((failure) => cleanupFailures.push(failure));
                await mcpOwner?.stop().catch((failure) => cleanupFailures.push(failure));
                await http.close().catch((failure) => cleanupFailures.push(failure));
                try {
                    closeInternalEndpoint?.();
                } catch (failure) {
                    cleanupFailures.push(failure);
                }
            }
            if (composedState === undefined) {
                for (const cleanup of objectCoreCleanups.splice(0)) cleanup();
                await extensionsOwner?.stop().catch((failure) => cleanupFailures.push(failure));
                await artifact.stop().catch((failure) => cleanupFailures.push(failure));
                objectCore.dispose();
            } else {
                await composedState.close().catch((failure) => cleanupFailures.push(failure));
            }
            if (cleanupFailures.length > 0) {
                throw new AggregateError(
                    [error, ...cleanupFailures],
                    "Control composition failed and cleanup was incomplete.",
                );
            }
            throw error;
        }
    }
}

export function resolveControlExtensionAssetLimits(
    extensionId: string,
    runtimeAssets = false,
): Partial<ExtensionInstallLimits> | undefined {
    if (runtimeAssets) {
        return {
            maxCompressedBytes: 256 * 1024 * 1024,
            maxFileBytes: 384 * 1024 * 1024,
            maxLogicalBytes: 1024 * 1024 * 1024,
        };
    }
    if (extensionId !== "agent") return undefined;
    return {
        maxCompressedBytes: 128 * 1024 * 1024,
        maxFileBytes: 256 * 1024 * 1024,
        maxLogicalBytes: 512 * 1024 * 1024,
    };
}
