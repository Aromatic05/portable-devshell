import type {
    ExtensionConfigDeclaration,
    ExtensionContext,
    ExtensionManifest,
} from "@portable-devshell/extension";
import type { ExtensionArtifactCapability } from "@portable-devshell/extension/artifact";
import type { ExtensionAssetCapability } from "@portable-devshell/extension/asset";
import type { ExtensionDatabaseCapability } from "@portable-devshell/extension/database";
import type { ExtensionContextObserveCapability } from "@portable-devshell/extension/context";
import type {
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
} from "@portable-devshell/extension/instance";
import type { ExtensionProcessCapability } from "@portable-devshell/extension/process";
import type { ExtensionObjectCapability } from "@portable-devshell/extension/object";
import type { ExtensionSecretCapability } from "@portable-devshell/extension/secret";
import type { ToolCallHistoryCapability } from "@portable-devshell/extension/toolcall";
import type { ExtensionWorkerCapability } from "@portable-devshell/extension/worker";
import type { InstanceRegistry } from "../../../instance/Api.js";
import type {
    InstanceRuntimeTransport,
    ToolCallQuery,
    ToolCallRecord,
} from "@portable-devshell/shared";

import type { ExtensionConfigRuntime } from "./config/index.js";
import { ExtensionAssetCapabilityControl } from "./asset/index.js";
import { ExtensionDatabaseCapabilityControl } from "./database/index.js";
import { ExtensionInstanceEventPublishCapabilityControl } from "./instance/index.js";
import { ExtensionProcessCapabilityControl } from "./process/index.js";
import { ExtensionWorkerProcessControl } from "./worker/Process.js";
import { projectExtensionCapabilities } from "./Projection.js";
import {
    ExtensionToolCallHistoryCapabilityControl,
    type ExtensionToolCallDecorator,
} from "./toolcall/index.js";

export interface ExtensionWorkerRuntime extends ExtensionWorkerCapability {
    closeAll(): Promise<void>;
    retireInstance(instance: string): Promise<void>;
}

export interface ExtensionProcessRuntime extends ExtensionProcessCapability {
    closeAll(): Promise<void>;
}

export interface ExtensionDatabaseRuntime extends ExtensionDatabaseCapability {
    closeAll(): void;
}

export interface ExtensionCapabilityAssemblerOptions {
    artifactFactory?: (input: {
        allowed: boolean;
        extensionId: string;
        generation: string;
    }) => ExtensionArtifactCapability;
    assetsFactory?: (input: {
        allowed: boolean;
        runtimeAssets: boolean;
        dataDirectory: string;
        extensionId: string;
        generation: string;
    }) => ExtensionAssetCapability;
    configFactory?: (input: {
        declaration: ExtensionConfigDeclaration;
        extensionId: string;
        generation: string;
        stateDirectory: string;
    }) => ExtensionConfigRuntime;
    contextObserveFactory?: (input: {
        allowed: boolean;
        extensionId: string;
        generation: string;
    }) => ExtensionContextObserveCapability;
    instanceFactory?: (input: {
        manageAllowed: boolean;
        observeAllowed: boolean;
        extensionId: string;
        generation: string;
    }) => {
        manage: ExtensionInstanceManageCapability;
        observe: ExtensionInstanceObserveCapability;
    };
    instanceRuntime(instance: string): InstanceRuntimeTransport;
    instances: InstanceRegistry;
    readToolCalls(
        instance: string,
        query?: ToolCallQuery,
    ): Promise<ToolCallRecord[]>;
    secretsFactory?: (input: {
        allowed: boolean;
        extensionId: string;
        generation: string;
    }) => ExtensionSecretCapability;
    objectsFactory?: (input: {
        allowed: boolean;
        extensionId: string;
        generation: string;
        manifest: ExtensionManifest;
    }) => ExtensionObjectCapability;
    toolCallDecorator?: ExtensionToolCallDecorator;
    workerDelegateFactory?: (input: {
        allowed: boolean;
        extensionId: string;
        generation: string;
    }) => ExtensionWorkerRuntime;
    workerExecuteFactory?: (input: {
        allowed: boolean;
        extensionId: string;
        generation: string;
    }) => ExtensionWorkerRuntime;
}

export interface ExtensionCapabilitySet {
    artifacts: ExtensionArtifactCapability;
    assets: ExtensionAssetCapability;
    config?: ExtensionConfigRuntime;
    contextCapabilities: ExtensionContext["capabilities"];
    contextObserve: ExtensionContextObserveCapability;
    database: ExtensionDatabaseCapabilityControl;
    instanceEventPublish: ExtensionInstanceEventPublishCapability;
    instanceManage: ExtensionInstanceManageCapability;
    instanceObserve: ExtensionInstanceObserveCapability;
    processes: ExtensionProcessRuntime;
    secrets: ExtensionSecretCapability;
    objects: ExtensionObjectCapability;
    toolCallHistory: ToolCallHistoryCapability;
    workerDelegate: ExtensionWorkerRuntime;
    workerExecute: ExtensionWorkerRuntime;
    workerProcesses: ExtensionWorkerProcessControl;
}

export class ExtensionCapabilityAssembler {
    readonly #options: ExtensionCapabilityAssemblerOptions;

    constructor(options: ExtensionCapabilityAssemblerOptions) {
        this.#options = options;
    }

    async assemble(input: {
        dataDirectory: string;
        extensionId: string;
        generation: string;
        manifest: ExtensionManifest;
        stateDirectory: string;
    }): Promise<ExtensionCapabilitySet> {
        const cleanups: (() => void | Promise<void>)[] = [];
        try {
            return await this.#assemble(input, cleanups);
        } catch (error) {
            const failures: unknown[] = [error];
            for (const cleanup of cleanups.reverse()) {
                try {
                    await cleanup();
                } catch (failure) {
                    failures.push(failure);
                }
            }
            if (failures.length === 1) throw error;
            throw new AggregateError(failures, "Extension capability assembly cleanup failed.");
        }
    }

    async #assemble(
        input: {
            dataDirectory: string;
            extensionId: string;
            generation: string;
            manifest: ExtensionManifest;
            stateDirectory: string;
        },
        cleanups: (() => void | Promise<void>)[],
    ): Promise<ExtensionCapabilitySet> {
        const { extensionId, generation, manifest } = input;
        const config =
            manifest.config === undefined
                ? undefined
                : this.#options.configFactory?.({
                      declaration: manifest.config,
                      extensionId,
                      generation,
                      stateDirectory: input.stateDirectory,
                  });
        if (manifest.config !== undefined && config === undefined) {
            throw new Error(
                `Extension ${extensionId} declares Config but the host does not provide Config support.`,
            );
        }
        if (config !== undefined) cleanups.push(() => config.close());
        await config?.validate();
        const database = new ExtensionDatabaseCapabilityControl({
            allowed: manifest.capabilities.includes("database"),
            dataDirectory: input.dataDirectory,
            extensionId,
        });

        cleanups.push(() => database.closeAll());

        const assets =
            this.#options.assetsFactory?.({
                allowed: manifest.capabilities.includes("assets"),
                runtimeAssets: manifest.capabilities.includes("worker.process"),
                dataDirectory: input.dataDirectory,
                extensionId,
                generation,
            }) ??
            new ExtensionAssetCapabilityControl({
                allowed: manifest.capabilities.includes("assets"),
                dataDirectory: input.dataDirectory,
                extensionId,
            });
        const artifacts =
            this.#options.artifactFactory?.({
                allowed: manifest.capabilities.includes("artifacts"),
                extensionId,
                generation,
            }) ?? unavailableArtifacts(extensionId);
        const contextObserve =
            this.#options.contextObserveFactory?.({
                allowed: manifest.capabilities.includes("context.observe"),
                extensionId,
                generation,
            }) ?? unavailableContextObserve(extensionId);
        const instanceCapabilities = this.#options.instanceFactory?.({
            manageAllowed: manifest.capabilities.includes("instance.manage"),
            observeAllowed: manifest.capabilities.includes("instance.observe"),
            extensionId,
            generation,
        }) ?? {
            manage: unavailableInstanceManage(extensionId),
            observe: unavailableInstanceObserve(extensionId),
        };
        const instanceEventPublish: ExtensionInstanceEventPublishCapability =
            new ExtensionInstanceEventPublishCapabilityControl({
                allowed: manifest.capabilities.includes(
                    "instance.events.publish",
                ),
                extensionId,
                runtime: this.#options.instanceRuntime,
            });
        const toolCallHistory: ToolCallHistoryCapability =
            new ExtensionToolCallHistoryCapabilityControl({
                allowed: manifest.capabilities.includes("toolcall.history"),
                extensionId,
                instances: this.#options.instances,
                toolCallDecorator: this.#options.toolCallDecorator,
                readToolCalls: this.#options.readToolCalls,
            });
        const workerExecute = manifest.capabilities.includes("worker.execute")
            ? (this.#options.workerExecuteFactory?.({
                  allowed: true,
                  extensionId,
                  generation,
              }) ?? unavailableWorkerRuntime(extensionId, "worker.execute"))
            : unavailableWorkerRuntime(extensionId, "worker.execute");
        cleanups.push(() => workerExecute.closeAll());
        const workerDelegate = manifest.capabilities.includes("worker.delegate")
            ? (this.#options.workerDelegateFactory?.({
                  allowed: true,
                  extensionId,
                  generation,
              }) ?? unavailableWorkerRuntime(extensionId, "worker.delegate"))
            : unavailableWorkerRuntime(extensionId, "worker.delegate");
        cleanups.push(() => workerDelegate.closeAll());
        const processes = new ExtensionProcessCapabilityControl({
            allowed: manifest.capabilities.includes("processes"),
            extensionId,
            generation,
        });
        cleanups.push(() => processes.closeAll());
        const workerProcesses = new ExtensionWorkerProcessControl({
            allowed: manifest.capabilities.includes("worker.process"),
            extensionId,
            instances: this.#options.instances,
        });
        cleanups.push(() => workerProcesses.closeAll());
        const secrets =
            this.#options.secretsFactory?.({
                allowed: manifest.capabilities.includes("secrets"),
                extensionId,
                generation,
            }) ?? unavailableSecrets(extensionId);
        const objects =
            this.#options.objectsFactory?.({
                allowed: manifest.capabilities.includes("objects"),
                extensionId,
                generation,
                manifest,
            }) ?? unavailableObjects(extensionId);
        const contextCapabilities = projectExtensionCapabilities(
            manifest.capabilities,
            {
                artifacts: () => artifacts,
                assets: () => assets,
                configCore: () => requireCoreConfig(config, extensionId),
                contextObserve: () => contextObserve,
                database: () => database,
                instanceEventPublish: () => instanceEventPublish,
                instanceManage: () => instanceCapabilities.manage,
                instanceObserve: () => instanceCapabilities.observe,
                objects: () => objects,
                processes: () => processes,
                secrets: () => secrets,
                toolCallHistory: () => toolCallHistory,
                workerDelegate: () => workerDelegate,
                workerExecute: () => workerExecute,
                workerProcesses: () => workerProcesses,
            },
        );
        return {
            artifacts,
            assets,
            config,
            contextCapabilities,
            contextObserve,
            database,
            instanceEventPublish,
            instanceManage: instanceCapabilities.manage,
            instanceObserve: instanceCapabilities.observe,
            objects,
            processes,
            secrets,
            toolCallHistory,
            workerDelegate,
            workerExecute,
            workerProcesses,
        };
    }
}

function requireCoreConfig(
    config: ExtensionConfigRuntime | undefined,
    extensionId: string,
) {
    if (config?.core !== undefined) return config.core;
    throw new Error(
        "Extension " +
            extensionId +
            " declares config.core but the host did not create its Core Config capability.",
    );
}

function unavailableCapability<T extends object>(
    extensionId: string,
    capability: string,
    methods: readonly (keyof T & string)[],
    noopMethods: readonly (keyof T & string)[] = [],
): T {
    const fail = async (): Promise<never> => {
        throw new Error(`Extension ${extensionId} requested ${capability} but the host did not configure that capability.`);
    };
    const noop = async (): Promise<void> => {};
    const target: Record<string, unknown> = {};
    for (const m of methods) target[m] = fail;
    for (const m of noopMethods) target[m] = noop;
    return Object.freeze(target) as T;
}

const unavailableArtifacts = (id: string) => unavailableCapability<ExtensionArtifactCapability>(id, "artifacts", [
    "commitDirectory", "inspectDirectory", "listDirectories", "retainText",
    "cancelTransfer", "createShare", "getTransfer", "listShares", "listTransfers", "revokeShare", "startTransfer", "waitForTransfer",
]);
const unavailableSecrets = (id: string) => unavailableCapability<ExtensionSecretCapability>(id, "secrets", ["get", "has", "list"]);
const unavailableObjects = (id: string) => unavailableCapability<ExtensionObjectCapability>(id, "objects", ["has", "invoke"]);
const unavailableInstanceObserve = (id: string) => unavailableCapability<ExtensionInstanceObserveCapability>(id, "instance.observe", ["list", "readLogs", "refresh", "snapshot", "watchEvents"]);
const unavailableInstanceManage = (id: string) => unavailableCapability<ExtensionInstanceManageCapability>(id, "instance.manage", ["create", "createSchema", "delete", "disable", "enable", "start", "stop", "validateCreate"]);
const unavailableContextObserve = (id: string) => unavailableCapability<ExtensionContextObserveCapability>(id, "context.observe", ["list"]);
const unavailableWorkerRuntime = (id: string, cap: "worker.delegate" | "worker.execute") =>
    unavailableCapability<ExtensionWorkerRuntime>(id, cap, ["openSession"], ["closeAll", "retireInstance"]);
