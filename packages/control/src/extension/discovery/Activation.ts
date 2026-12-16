import { pathToFileURL } from "node:url";
import type { ResourceLimits } from "node:worker_threads";

import type {
    ExtensionContext,
    ExtensionLogger,
    ExtensionManifest,
    ExtensionModule,
} from "@portable-devshell/extension";

import type { ExtensionCapabilitySet } from "../api/cap/index.js";
import { readExtensionModule } from "../Entry.js";
import { ExtensionGeneration } from "../registration/Generation.js";
import type { ExtensionPointRegistry } from "../registration/PointRegistry.js";
import {
    ExtensionRegistrationBuilder,
    type ExtensionRegistrationSet,
} from "../registration/Registration.js";
import type { SandboxInstanceControlPolicy } from "../sandbox/bridge/CapabilityDispatcher.js";
import {
    ExtensionSandboxHost,
    type ExtensionSandboxHostOptions,
} from "../sandbox/bridge/index.js";
import type { ExtensionSandboxReadyDescriptor } from "../sandbox/bridge/Protocol.js";
import {
    disposeInProcessGeneration,
    disposeSandboxGeneration,
    throwInProcessActivationFailure,
    throwSandboxActivationFailure,
} from "./Cleanup.js";
import {
    sharedExtensionHostModuleResolver,
    type ExtensionHostModuleResolver,
    type ExtensionHostModuleLease,
} from "./ModuleResolver.js";

export interface ExtensionGenerationActivatorOptions {
    hostModuleResolver?: ExtensionHostModuleResolver;
    importer?: (url: string) => Promise<unknown>;
    isInstanceMasked?: (ctxId: string, instance: string) => boolean;
    points: ExtensionPointRegistry;
    resolveInstancePolicy?: (
        entryInstance: string,
    ) => SandboxInstanceControlPolicy | undefined;
    sandboxEnabled?: boolean;
    sandboxFactory?: (
        options: ExtensionSandboxHostOptions,
    ) => ExtensionSandboxHost;
    sandboxResourceLimits?: ResourceLimits;
}

export interface ExtensionGenerationActivationInput {
    capabilities: ExtensionCapabilitySet;
    codeDirectory: string;
    context: ExtensionContext;
    entryPath: string;
    generation: string;
    id: string;
    logger: ExtensionLogger;
    manifest: ExtensionManifest;
    registrations: ExtensionRegistrationBuilder;
    runtimeDirectory: string;
}

export class ExtensionGenerationActivator {
    readonly #hostModuleResolver: ExtensionHostModuleResolver;
    readonly #importer?: (url: string) => Promise<unknown>;
    readonly #isInstanceMasked?: (ctxId: string, instance: string) => boolean;
    readonly #points: ExtensionPointRegistry;
    readonly #resolveInstancePolicy?: (
        entryInstance: string,
    ) => SandboxInstanceControlPolicy | undefined;
    readonly #sandboxFactory: (
        options: ExtensionSandboxHostOptions,
    ) => ExtensionSandboxHost;
    readonly #sandboxResourceLimits?: ResourceLimits;

    constructor(options: ExtensionGenerationActivatorOptions) {
        this.#hostModuleResolver =
            options.hostModuleResolver ?? sharedExtensionHostModuleResolver();
        this.#importer = options.importer ?? (options.sandboxEnabled === false
            ? (url) => import(url)
            : undefined);
        this.#isInstanceMasked = options.isInstanceMasked;
        this.#points = options.points;
        this.#resolveInstancePolicy = options.resolveInstancePolicy;
        this.#sandboxFactory =
            options.sandboxFactory ??
            ((sandboxOptions) => new ExtensionSandboxHost(sandboxOptions));
        this.#sandboxResourceLimits = options.sandboxResourceLimits;
    }

    async activate(
        input: ExtensionGenerationActivationInput,
    ): Promise<ExtensionGeneration> {
        return this.#importer === undefined
            ? await this.#activateSandbox(input)
            : await this.#activateInProcess(input);
    }

    async #activateInProcess(
        input: ExtensionGenerationActivationInput,
    ): Promise<ExtensionGeneration> {
        let hostModules: ExtensionHostModuleLease | undefined;
        let module: ExtensionModule | undefined;
        try {
            hostModules = this.#hostModuleResolver.register(
                input.codeDirectory,
                input.manifest.hostDependencies,
            );
            module = readExtensionModule(
                await this.#importer!(pathToFileURL(input.entryPath).href),
                input.id,
            );
            await module.activate(input.context);
            const bindings = await input.registrations.finalize();
            const releaseHostModules = hostModules.release;
            return new ExtensionGeneration({
                dispose: async () =>
                    await disposeInProcessGeneration({
                        config: input.capabilities.config,
                        database: input.capabilities.database,
                        module: module!,
                        processes: input.capabilities.processes,
                        releaseHostModules,
                        runtimeDirectory: input.runtimeDirectory,
                        workerDelegate: input.capabilities.workerDelegate,
                        workerExecute: input.capabilities.workerExecute,
                        workerProcesses: input.capabilities.workerProcesses,
                    }),
                generation: input.generation,
                manifest: input.manifest,
                registrations: bindings,
                contextEnvironmentRetired: async (event) => {
                    await module!.contextEnvironmentRetired?.(event);
                },
                instanceGenerationRetired: async (event) => {
                    await module!.instanceGenerationRetired?.(event);
                },
                retireInstanceHostResources: async (instance) => {
                    await Promise.all([
                        input.capabilities.workerDelegate.retireInstance(
                            instance,
                        ),
                        input.capabilities.workerExecute.retireInstance(
                            instance,
                        ),
                        input.capabilities.workerProcesses.retireInstance(instance),
                    ]);
                },
            });
        } catch (error) {
            return await throwInProcessActivationFailure(error, {
                config: input.capabilities.config,
                database: input.capabilities.database,
                extensionId: input.id,
                module,
                processes: input.capabilities.processes,
                releaseHostModules: hostModules?.release,
                runtimeDirectory: input.runtimeDirectory,
                workerDelegate: input.capabilities.workerDelegate,
                workerExecute: input.capabilities.workerExecute,
                workerProcesses: input.capabilities.workerProcesses,
            });
        }
    }

    async #activateSandbox(
        input: ExtensionGenerationActivationInput,
    ): Promise<ExtensionGeneration> {
        let candidate: ExtensionGeneration | undefined;
        let sandbox: ExtensionSandboxHost | undefined;
        try {
            sandbox = this.#sandboxFactory({
                artifacts: input.capabilities.artifacts,
                assets: input.capabilities.assets,
                capabilities: input.manifest.capabilities,
                codeDirectory: input.codeDirectory,
                config: input.capabilities.config?.owned,
                configCore: input.capabilities.config?.core,
                database: input.capabilities.database,
                context: {
                    config: input.capabilities.config?.owned !== undefined,
                    generation: input.generation,
                    id: input.id,
                    paths: input.context.paths,
                    version: input.manifest.version,
                },
                contextObserve: input.capabilities.contextObserve,
                entryUrl: pathToFileURL(input.entryPath).href,
                hostDependencies: input.manifest.hostDependencies,
                instanceEventPublish: input.capabilities.instanceEventPublish,
                instanceManage: input.capabilities.instanceManage,
                instanceObserve: input.capabilities.instanceObserve,
                ...(this.#isInstanceMasked === undefined
                    ? {}
                    : { isInstanceMasked: this.#isInstanceMasked }),
                logger: input.logger,
                onFault: (error) => {
                    candidate?.fault(error);
                    input.capabilities.config?.close();
                    try {
                        input.capabilities.database.closeAll();
                    } catch (cleanupError) {
                        input.logger.error(
                            "Extension database cleanup failed after sandbox fault.",
                            {
                                message:
                                    cleanupError instanceof Error
                                        ? cleanupError.message
                                        : String(cleanupError),
                            },
                        );
                    }
                    void input.capabilities.processes
                        .closeAll()
                        .catch(() => undefined);
                    void input.capabilities.workerDelegate
                        .closeAll()
                        .catch(() => undefined);
                    void input.capabilities.workerExecute
                        .closeAll()
                        .catch(() => undefined);
                    void input.capabilities.workerProcesses.closeAll().catch(() => undefined);
                },
                processes: input.capabilities.processes,
                ...(this.#resolveInstancePolicy === undefined
                    ? {}
                    : { resolveInstancePolicy: this.#resolveInstancePolicy }),
                ...(this.#sandboxResourceLimits === undefined
                    ? {}
                    : { resourceLimits: this.#sandboxResourceLimits }),
                secrets: input.capabilities.secrets,
                services: input.capabilities.services,
                toolCallHistory: input.capabilities.toolCallHistory,
                workerDelegate: input.capabilities.workerDelegate,
                workerExecute: input.capabilities.workerExecute,
                workerProcesses: input.capabilities.workerProcesses,
            });
            const runningSandbox = sandbox;
            const descriptor = await sandbox.start();
            const bindings = await registrationsFromSandbox(
                descriptor,
                input.manifest,
                input.codeDirectory,
                this.#points,
                runningSandbox,
            );
            candidate = new ExtensionGeneration({
                dispose: async () =>
                    await disposeSandboxGeneration({
                        config: input.capabilities.config,
                        database: input.capabilities.database,
                        processes: input.capabilities.processes,
                        runtimeDirectory: input.runtimeDirectory,
                        sandbox: runningSandbox,
                        workerDelegate: input.capabilities.workerDelegate,
                        workerExecute: input.capabilities.workerExecute,
                        workerProcesses: input.capabilities.workerProcesses,
                    }),
                generation: input.generation,
                manifest: input.manifest,
                registrations: bindings,
                contextEnvironmentRetired: async (event) => {
                    await runningSandbox.contextEnvironmentRetired(event);
                },
                instanceGenerationRetired: async (event) => {
                    await runningSandbox.instanceGenerationRetired(event);
                },
                retireInstanceHostResources: async (instance) => {
                    await Promise.all([
                        input.capabilities.workerDelegate.retireInstance(
                            instance,
                        ),
                        input.capabilities.workerExecute.retireInstance(
                            instance,
                        ),
                        input.capabilities.workerProcesses.retireInstance(instance),
                    ]);
                },
            });
            if (sandbox.faultError !== undefined) throw sandbox.faultError;
            return candidate;
        } catch (error) {
            return await throwSandboxActivationFailure(error, {
                config: input.capabilities.config,
                database: input.capabilities.database,
                extensionId: input.id,
                processes: input.capabilities.processes,
                runtimeDirectory: input.runtimeDirectory,
                sandbox,
                workerDelegate: input.capabilities.workerDelegate,
                workerExecute: input.capabilities.workerExecute,
                workerProcesses: input.capabilities.workerProcesses,
            });
        }
    }
}

async function registrationsFromSandbox(
    descriptor: ExtensionSandboxReadyDescriptor,
    manifest: ExtensionManifest,
    codeDirectory: string,
    points: ExtensionPointRegistry,
    sandbox: ExtensionSandboxHost,
): Promise<ExtensionRegistrationSet> {
    const registrations = new ExtensionRegistrationBuilder(
        manifest,
        codeDirectory,
        points,
    );
    for (const registration of descriptor.registrations) {
        const binding = points.createSandboxBinding(
            registration.pointId,
            registration.descriptor,
            Object.freeze({
                codeDirectory,
                extensionId: manifest.id,
                id: registration.id,
            }),
            sandbox,
        );
        registrations.registerById(
            registration.pointId,
            registration.id,
            binding,
        );
    }
    return await registrations.finalize();
}
