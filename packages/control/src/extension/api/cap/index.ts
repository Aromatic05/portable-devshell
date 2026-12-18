import type {
    ExtensionConfigDeclaration,
    ExtensionContext,
    ExtensionManifest,
} from "@portable-devshell/extension";
import type { ExtensionArtifactCapability } from "@portable-devshell/extension/artifact";
import type { ExtensionAssetCapability } from "@portable-devshell/extension/asset";
import type { ExtensionContextObserveCapability } from "@portable-devshell/extension/context";
import type { ExtensionDatabaseCapability } from "@portable-devshell/extension/database";
import type {
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
} from "@portable-devshell/extension/instance";
import type { ExtensionObjectCapability } from "@portable-devshell/extension/object";
import type { ExtensionProcessCapability } from "@portable-devshell/extension/process";
import type { ExtensionSecretCapability } from "@portable-devshell/extension/secret";
import type { ToolCallHistoryCapability } from "@portable-devshell/extension/toolcall";
import type { ExtensionWorkerCapability } from "@portable-devshell/extension/worker";
import type {
    InstanceRuntimeTransport,
    ToolCallQuery,
    ToolCallRecord,
} from "@portable-devshell/shared";
import type { InstanceRegistry } from "../../../instance/Api.js";

import { ExtensionAssetCapabilityControl } from "./asset/index.js";
import type { ExtensionConfigRuntime } from "./config/index.js";
import { ExtensionDatabaseCapabilityControl } from "./database/index.js";
import { ExtensionInstanceEventPublishCapabilityControl } from "./instance/index.js";
import { ExtensionProcessCapabilityControl } from "./process/index.js";
import { projectExtensionCapabilities } from "./Projection.js";
import {
    ExtensionToolCallHistoryCapabilityControl,
    type ExtensionToolCallDecorator,
} from "./toolcall/index.js";
import { ExtensionWorkerProcessControl } from "./worker/Process.js";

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

type ScopedCapInput = { allowed: boolean; extensionId: string; generation: string };

export interface ExtensionCapabilityAssemblerOptions {
    artifactFactory?: (input: ScopedCapInput) => ExtensionArtifactCapability;
    assetsFactory?: (
        input: ScopedCapInput & { dataDirectory: string; runtimeAssets: boolean },
    ) => ExtensionAssetCapability;
    configFactory?: (input: {
        declaration: ExtensionConfigDeclaration;
        extensionId: string;
        generation: string;
        stateDirectory: string;
    }) => ExtensionConfigRuntime;
    contextObserveFactory?: (input: ScopedCapInput) => ExtensionContextObserveCapability;
    instanceFactory?: (input: {
        extensionId: string;
        generation: string;
        manageAllowed: boolean;
        observeAllowed: boolean;
    }) => {
        manage: ExtensionInstanceManageCapability;
        observe: ExtensionInstanceObserveCapability;
    };
    instanceRuntime(instance: string): InstanceRuntimeTransport;
    instances: InstanceRegistry;
    objectsFactory?: (
        input: ScopedCapInput & { manifest: ExtensionManifest },
    ) => ExtensionObjectCapability;
    readToolCalls(instance: string, query?: ToolCallQuery): Promise<ToolCallRecord[]>;
    secretsFactory?: (input: ScopedCapInput) => ExtensionSecretCapability;
    toolCallDecorator?: ExtensionToolCallDecorator;
    workerDelegateFactory?: (input: ScopedCapInput) => ExtensionWorkerRuntime;
    workerExecuteFactory?: (input: ScopedCapInput) => ExtensionWorkerRuntime;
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
    objects: ExtensionObjectCapability;
    processes: ExtensionProcessRuntime;
    secrets: ExtensionSecretCapability;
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
        const { dataDirectory, extensionId, generation, manifest, stateDirectory } = input;
        const opt = this.#options;
        const has = (cap: ExtensionManifest["capabilities"][number]) =>
            manifest.capabilities.includes(cap);

        const config =
            manifest.config === undefined
                ? undefined
                : opt.configFactory?.({
                      declaration: manifest.config,
                      extensionId,
                      generation,
                      stateDirectory,
                  });
        if (manifest.config !== undefined && config === undefined) {
            throw new Error(
                `Extension ${extensionId} declares Config but the host does not provide Config support.`,
            );
        }
        if (config !== undefined) cleanups.push(() => config.close());
        await config?.validate();

        const database = new ExtensionDatabaseCapabilityControl({
            allowed: has("database"),
            dataDirectory,
            extensionId,
        });
        cleanups.push(() => database.closeAll());

        const assets =
            opt.assetsFactory?.({
                allowed: has("assets"),
                dataDirectory,
                extensionId,
                generation,
                runtimeAssets: has("worker.process"),
            }) ??
            new ExtensionAssetCapabilityControl({
                allowed: has("assets"),
                dataDirectory,
                extensionId,
            });
        const artifacts =
            opt.artifactFactory?.({ allowed: has("artifacts"), extensionId, generation }) ??
            unavailableCapability<ExtensionArtifactCapability>(extensionId, "artifacts", [
                "commitDirectory",
                "inspectDirectory",
                "listDirectories",
                "retainText",
                "cancelTransfer",
                "createShare",
                "getTransfer",
                "listShares",
                "listTransfers",
                "revokeShare",
                "startTransfer",
                "waitForTransfer",
            ]);
        const contextObserve =
            opt.contextObserveFactory?.({
                allowed: has("context.observe"),
                extensionId,
                generation,
            }) ??
            unavailableCapability<ExtensionContextObserveCapability>(
                extensionId,
                "context.observe",
                ["list"],
            );
        const instanceCaps = opt.instanceFactory?.({
            extensionId,
            generation,
            manageAllowed: has("instance.manage"),
            observeAllowed: has("instance.observe"),
        }) ?? {
            manage: unavailableCapability<ExtensionInstanceManageCapability>(
                extensionId,
                "instance.manage",
                [
                    "create",
                    "createSchema",
                    "delete",
                    "disable",
                    "enable",
                    "start",
                    "stop",
                    "validateCreate",
                ],
            ),
            observe: unavailableCapability<ExtensionInstanceObserveCapability>(
                extensionId,
                "instance.observe",
                ["list", "readLogs", "refresh", "snapshot", "watchEvents"],
            ),
        };
        const instanceEventPublish = new ExtensionInstanceEventPublishCapabilityControl({
            allowed: has("instance.events.publish"),
            extensionId,
            runtime: opt.instanceRuntime,
        });
        const toolCallHistory = new ExtensionToolCallHistoryCapabilityControl({
            allowed: has("toolcall.history"),
            extensionId,
            instances: opt.instances,
            readToolCalls: opt.readToolCalls,
            toolCallDecorator: opt.toolCallDecorator,
        });
        const workerCap = (
            cap: "worker.delegate" | "worker.execute",
            factory?: (i: ScopedCapInput) => ExtensionWorkerRuntime,
        ) => {
            const rt =
                (has(cap) ? factory?.({ allowed: true, extensionId, generation }) : undefined) ??
                unavailableCapability<ExtensionWorkerRuntime>(
                    extensionId,
                    cap,
                    ["openSession"],
                    ["closeAll", "retireInstance"],
                );
            cleanups.push(() => rt.closeAll());
            return rt;
        };
        const workerExecute = workerCap("worker.execute", opt.workerExecuteFactory);
        const workerDelegate = workerCap("worker.delegate", opt.workerDelegateFactory);
        const processes = new ExtensionProcessCapabilityControl({
            allowed: has("processes"),
            extensionId,
            generation,
        });
        cleanups.push(() => processes.closeAll());
        const workerProcesses = new ExtensionWorkerProcessControl({
            allowed: has("worker.process"),
            extensionId,
            instances: opt.instances,
        });
        cleanups.push(() => workerProcesses.closeAll());
        const secrets =
            opt.secretsFactory?.({ allowed: has("secrets"), extensionId, generation }) ??
            unavailableCapability<ExtensionSecretCapability>(extensionId, "secrets", [
                "get",
                "has",
                "list",
            ]);
        const objects =
            opt.objectsFactory?.({ allowed: has("objects"), extensionId, generation, manifest }) ??
            unavailableCapability<ExtensionObjectCapability>(extensionId, "objects", [
                "has",
                "invoke",
            ]);

        const contextCapabilities = projectExtensionCapabilities(manifest.capabilities, {
            artifacts: () => artifacts,
            assets: () => assets,
            configCore: () => {
                if (config?.core !== undefined) return config.core;
                throw new Error(
                    `Extension ${extensionId} declares config.core but the host did not create its Core Config capability.`,
                );
            },
            contextObserve: () => contextObserve,
            database: () => database,
            instanceEventPublish: () => instanceEventPublish,
            instanceManage: () => instanceCaps.manage,
            instanceObserve: () => instanceCaps.observe,
            objects: () => objects,
            processes: () => processes,
            secrets: () => secrets,
            toolCallHistory: () => toolCallHistory,
            workerDelegate: () => workerDelegate,
            workerExecute: () => workerExecute,
            workerProcesses: () => workerProcesses,
        });
        return {
            artifacts,
            assets,
            config,
            contextCapabilities,
            contextObserve,
            database,
            instanceEventPublish,
            instanceManage: instanceCaps.manage,
            instanceObserve: instanceCaps.observe,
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

function unavailableCapability<T extends object>(
    extensionId: string,
    capability: string,
    methods: readonly (keyof T & string)[],
    noopMethods: readonly (keyof T & string)[] = [],
): T {
    const fail = async (): Promise<never> => {
        throw new Error(
            `Extension ${extensionId} requested ${capability} but the host did not configure that capability.`,
        );
    };
    const noop = async (): Promise<void> => {};
    const target: Record<string, unknown> = {};
    for (const m of methods) target[m] = fail;
    for (const m of noopMethods) target[m] = noop;
    return Object.freeze(target) as T;
}
