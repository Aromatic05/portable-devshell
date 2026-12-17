import {
    createEnvironmentTransport,
    createProcessTransport,
    isInstanceExtensionEnabled,
    resolveEffectiveInstanceId,
    type ControlConfig,
    type Endpoint,
} from "@portable-devshell/shared";

import type { ArtifactRuntime } from "./artifact/Api.js";
import type { CodePort } from "./code/Api.js";
import { installCodeTools } from "./code/Public.js";
import type { ContextEnvironmentRetiredEvent, ContextRuntime } from "./context/Api.js";
import { installContextTools } from "./context/Public.js";
import { ModelCommandBroker } from "./extension/api/point/cli/command/Broker.js";
import { createDebugRuntime } from "./debug/index.js";
import type { DebugRuntime } from "./debug/Api.js";
import type { ExtensionRuntime } from "./extension/Api.js";
import { CliExtensionCommandService } from "./extension/api/point/cli/command/index.js";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import { acquireAndInvokeCapability, isCanonicalCapabilityRegistration } from "./extension/api/point/capability/Guard.js";
import { McpExtensionService } from "./extension/api/point/mcp/index.js";
import { resolveExecutionDrivers } from "./extension/api/point/execution/index.js";
import { syncExtensionBuiltinSkills } from "./extension/api/point/skill/Sync.js";
import { ToolCallExtensionBinding } from "./extension/api/point/toolcall/index.js";
import { ToolCallSecretRewrite } from "./extension/api/interface/secret/index.js";
import type { PersistentSecretStoreApi } from "./secret/Api.js";
import { ContextSecretStore } from "./secret/Public.js";
import type { BuiltinExtensionSource } from "./extension/install/BuiltinSource.js";
import type { InstanceRegistry, WorkspaceEnvStore } from "./instance/Api.js";
import { isEntryInstanceAllowedTarget } from "./instance/Public.js";
import type { ObjectCoreRuntime } from "./object/Api.js";
import type { ToolCallRegistry } from "./toolcall/Api.js";
import { installInstanceToolDefinitions } from "./toolcall/index.js";

export interface ControlStateOptions {
    artifact: ArtifactRuntime;
    builtinExtensionSources?: readonly BuiltinExtensionSource[];
    code?: CodePort;
    config?: () => ControlConfig;
    contexts: ContextRuntime;
    extensions: ExtensionRuntime;
    homeDirectory?: string;
    instanceEnvStore?: WorkspaceEnvStore;
    instances: InstanceRegistry;
    internalEndpoint: Endpoint;
    objectCore?: ObjectCoreRuntime;
    onClose?: () => void;
    persistentSecrets?: PersistentSecretStoreApi;
    toolRegistry: ToolCallRegistry;
}

export class ControlState {
    readonly artifact: ArtifactRuntime;
    readonly contexts: ContextRuntime;
    readonly debug: DebugRuntime;
    readonly extensions: ExtensionRuntime;
    readonly objectCore?: ObjectCoreRuntime;
    readonly secrets: ContextSecretStore;
    readonly secretService: SecretService;
    readonly #builtinExtensionSources: readonly BuiltinExtensionSource[];
    readonly #homeDirectory?: string;
    readonly #onClose?: () => void;
    readonly #toolCallHookUnregister: Array<() => void>;
    readonly #modelCommands: ModelCommandBroker;

    get modelCommands(): ModelCommandBroker {
        return this.#modelCommands;
    }
    #skillSyncChain: Promise<void> = Promise.resolve();
    #unsubscribeSkillSync?: () => void;
    #unsubscribeContextSecrets?: () => void;
    #closed = false;
    #extensionsReady = false;

    constructor(options: ControlStateOptions) {
        this.artifact = options.artifact;
        this.contexts = options.contexts;
        this.debug = createDebugRuntime();
        this.extensions = options.extensions;
        if (options.objectCore !== undefined) {
            this.objectCore = options.objectCore;
        }
        this.#onClose = options.onClose;
        this.secrets = new ContextSecretStore();
        this.secretService = new SecretService({
            declaredSlots: () => this.extensions.listSecretSlots?.() ?? [],
            endpoint: options.internalEndpoint,
            instances: options.instances,
            ...(options.persistentSecrets === undefined
                ? {}
                : { persistent: options.persistentSecrets }),
            store: this.secrets,
        });
        this.#builtinExtensionSources = Object.freeze([
            ...(options.builtinExtensionSources ?? []),
        ]);
        this.#homeDirectory = options.homeDirectory;

        const extensionToolCalls = new ToolCallExtensionBinding(
            this.extensions,
            new ToolCallSecretRewrite(
                options.config,
                this.secrets,
                options.persistentSecrets,
            ),
        );
        this.#unsubscribeContextSecrets =
            this.contexts.api.registry.objectRegistry.onChange((event) => {
                if (event.kind !== "context" || typeof event.detail !== "object" || event.detail === null || Array.isArray(event.detail)) return;
                const terminal = event.detail.terminalCtxIds;
                if (!Array.isArray(terminal)) return;
                for (const ctxId of terminal) {
                    if (typeof ctxId === "string") this.secrets.clearContext(ctxId);
                }
            });
        const isExtensionEnabled =
            options.config === undefined
                ? undefined
                : (instanceName: string, extensionId: string): boolean => {
                      const found = options
                          .config!()
                          .instances.find((item) => item.name === instanceName);
                      return found === undefined
                          ? true
                          : isInstanceExtensionEnabled(
                                found.extensions,
                                extensionId,
                            );
                  };
        const resolveInstanceId = (instanceName: string): string | undefined => {
            const runtime = options.instances.get(instanceName);
            if (runtime?.config?.id !== undefined) return runtime.config.id;
            const found = options
                .config?.()
                .instances.find((item) => item.name === instanceName);
            return found === undefined
                ? undefined
                : resolveEffectiveInstanceId(found);
        };
        const extensionMcpTools = new McpExtensionService(this.extensions, {
            ...(isExtensionEnabled === undefined
                ? {}
                : { isExtensionEnabled }),
            resolveInstanceId,
        });
        const modelCliCommands = new CliExtensionCommandService(this.extensions, {
            ...(isExtensionEnabled === undefined
                ? {}
                : { isExtensionEnabled }),
            resolveInstanceId,
            surface: "model",
            secretService: this.secretService,
        });
        const memoryLookup = async (ctxId: string, instance: string, workspace: string, signal?: AbortSignal) => {
            const reg = this.extensions.listDeclarations(capabilityObjects.id).find(
                (entry) => isCanonicalCapabilityRegistration(entry) && entry.declaration.id === "memory",
            );
            if (reg === undefined || !isCanonicalCapabilityRegistration(reg)) return undefined;
            if (options.instances.get(instance) === undefined) return undefined;
            const value = await acquireAndInvokeCapability({
                context: Object.freeze({
                    audience: "model",
                    ctxId,
                    instance,
                    instanceReference: (target: string) => this.contexts.api.registry.referenceInstance(ctxId, target),
                    localOwner: false,
                    parentCallId: "environ_info",
                    requestId: "environ_info",
                    signal: signal ?? new AbortController().signal,
                    workspace,
                }),
                decl: reg.declaration,
                extensionId: reg.extensionId,
                extensions: this.extensions,
                input: {},
                isExtensionEnabled,
                method: "status",
                objectId: "memory",
                resolveInstanceId,
                surfaceLabel: "Command",
            });
            if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
            const { name, directory, mailbox } = value as Record<string, unknown>;
            return typeof name === "string" && typeof directory === "string" && typeof mailbox === "string"
                ? { name, directory, mailbox }
                : undefined;
        };
        const modelCommands = (_instance: string): readonly string[] =>
            modelCliCommands.list().map((command) => command.id);

        const instanceChanges = {
            onChange: (listener: () => void) =>
                options.objectCore?.registry.onChange((event) => {
                    if (event.kind === "instance") listener();
                }) ?? (() => undefined),
        };
        this.#modelCommands = new ModelCommandBroker({
            changes: instanceChanges,
            commands: modelCliCommands,
            ...(options.config === undefined
                ? {}
                : { configuredInstances: () => options.config!().instances }),
            contexts: options.contexts.api,
            endpoint: options.internalEndpoint,
            instances: options.instances,
            ...(options.objectCore === undefined
                ? {}
                : { objectCore: options.objectCore }),
        });

        this.#toolCallHookUnregister = [
            extensionToolCalls.install(options.toolRegistry),
            extensionMcpTools.install(options.toolRegistry),
            installContextTools(this.contexts.api, options.toolRegistry, {
                environment: (name) =>
                    createEnvironmentTransport(options.internalEndpoint, name),
                leaseInstance: (name) => {
                    const descriptor = options.instances.get(name);
                    if (descriptor === undefined) throw new Error(name);
                    return descriptor.lifecycle.acquireLease();
                },
                memory: memoryLookup,
                modelCommands,
                process: (name) =>
                    createProcessTransport(options.internalEndpoint, name),
                ...(options.instanceEnvStore === undefined
                    ? {}
                    : {
                          workspaceEnv: {
                              isRemoteAllowed: (entryInstance, targetInstance) =>
                                  isEntryInstanceAllowedTarget(
                                      options.instances,
                                      entryInstance,
                                      targetInstance,
                                  ),
                              resolve: async (instance, workspace) =>
                                  await options.instanceEnvStore!.resolve(
                                      instance,
                                      workspace,
                                  ),
                          },
                      }),
            }),
            installInstanceToolDefinitions({
                changes: instanceChanges,
                hooks: options.toolRegistry,
                instances: options.instances,
            }),
            ...(options.code === undefined
                ? []
                : [
                      installCodeTools(
                          options.code,
                          options.instances,
                          instanceChanges,
                          options.toolRegistry,
                          this.contexts.api,
                          this.extensions,
                          options.objectCore,
                      ),
                  ]),
        ];
        const attachExecution = (instance: ReturnType<InstanceRegistry["get"]>): (() => void) => {
            instance?.setExecutionConfigResolver(async (selection) =>
                await resolveExecutionDrivers(this.extensions, selection));
            if (this.artifact.service.persistImage !== undefined) {
                const persistImage = this.artifact.service.persistImage.bind(
                    this.artifact.service,
                );
                instance?.setPresentationImagePersister(async (bytes, mediaType) => {
                    const stored = await persistImage(bytes, mediaType);
                    return { blake3: stored.blake3, imageRef: stored.imageRef };
                });
            }
            return () => undefined;
        };
        for (const instance of options.instances.list()) attachExecution(instance);
        this.#toolCallHookUnregister.push(options.instances.onAdding(attachExecution));
    }

    async initialize(): Promise<void> {
        await this.artifact.start();
        await this.contexts.initialize();
    }

    async start(): Promise<void> {
        try {
            await this.extensions.start();
        } catch (error) {
            console.warn("Extension runtime unavailable; Control will continue:", error);
            return;
        }
        for (const source of this.#builtinExtensionSources) {
            try {
                await this.extensions.installBuiltin(source.id, source.path);
            } catch (error) {
                console.warn(`Builtin Extension ${source.id} unavailable:`, error);
            }
        }
        this.#extensionsReady = true;
        await this.#syncBuiltinSkills();
        this.#unsubscribeSkillSync = this.extensions.onChange(() => {
            if (!this.#extensionsReady || this.#closed) return;
            void this.#syncBuiltinSkills();
        });
    }

    #syncBuiltinSkills(): Promise<void> {
        const next = this.#skillSyncChain.then(async () => {
            if (this.#closed) return;
            try {
                await syncExtensionBuiltinSkills(this.extensions, {
                    ...(this.#homeDirectory === undefined
                        ? {}
                        : { homeDirectory: this.#homeDirectory }),
                });
            } catch (error) {
                console.warn("Builtin Skill sync unavailable:", error);
            }
        });
        this.#skillSyncChain = next;
        return next;
    }

    async retireContextEnvironment(event: ContextEnvironmentRetiredEvent): Promise<void> {
        if (!this.#extensionsReady || this.#closed)
            throw new Error("Extension runtime is unavailable for Context retirement.");
        await this.extensions.contextEnvironmentRetired(event);
    }

    async reconcile(): Promise<void> {
        await this.contexts.reconcile();
    }

    async close(): Promise<void> {
        if (this.#closed) return;
        const failures: unknown[] = [];
        this.#unsubscribeContextSecrets?.();
        this.#unsubscribeContextSecrets = undefined;
        this.#onClose?.();
        this.secrets.clearAll();
        this.#modelCommands.close();
        for (const unregister of this.#toolCallHookUnregister.splice(0).reverse()) {
            try {
                unregister();
            } catch (error) {
                failures.push(error);
            }
        }
        this.#extensionsReady = false;
        this.#unsubscribeSkillSync?.();
        this.#unsubscribeSkillSync = undefined;
        await this.#skillSyncChain.catch(() => undefined);
        await this.extensions.stop().catch((error) => failures.push(error));
        await this.debug.close().catch((error) => failures.push(error));
        await this.artifact.stop().catch((error) => failures.push(error));
        this.contexts.close();
        this.objectCore?.dispose();
        if (failures.length > 0) {
            throw new AggregateError(
                failures,
                "Control domains failed to close cleanly.",
            );
        }
        this.#closed = true;
    }
}
import { SecretService } from "./secret/Public.js";
