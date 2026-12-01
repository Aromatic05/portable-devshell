import { randomUUID } from "node:crypto";
import {
    MessageChannel,
    Worker,
    type MessagePort,
    type ResourceLimits,
    type WorkerOptions,
} from "node:worker_threads";

import type {
    ExtensionCapability,
    ExtensionConfig,
    ExtensionJsonValue,
    ExtensionLogger,
} from "@portable-devshell/extension";
import type { ExtensionAssetCapability } from "@portable-devshell/extension/asset";
import type { ExtensionSqlCommand } from "@portable-devshell/extension/database";
import type { ExtensionCoreConfigCapability } from "@portable-devshell/extension/config";
import type { ExtensionProcessCapability } from "@portable-devshell/extension/process";
import type { ExtensionWorkerCapability } from "@portable-devshell/extension/worker";
import type { ExtensionArtifactCapability } from "@portable-devshell/extension/artifact";
import type { ExtensionContextObserveCapability } from "@portable-devshell/extension/context";
import type {
    ExtensionInstanceEvent,
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
} from "@portable-devshell/extension/instance";
import type { ToolCallHistoryCapability } from "@portable-devshell/extension/toolcall";

import type {
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInterfacePort,
    ExtensionPointSandboxInvokeOptions,
} from "../../registration/PointRegistry.js";

import {
    assertExtensionSandboxMessage,
    deserializeSandboxError,
    serializeSandboxError,
    type ExtensionHostToSandboxMessage,
    type ExtensionSandboxReadyDescriptor,
    type ExtensionSandboxCapabilityOperation,
    type ExtensionSandboxContextData,
    type ExtensionSandboxInvokeOperation,
    type ExtensionSandboxToHostMessage,
    type ExtensionSandboxWorkerData,
    type SandboxArtifactShareInput,
    type SandboxArtifactTransferInput,
    type SandboxAssetProjectInput,
    type SandboxConfigGetInput,
    type SandboxConfigUpdateInput,
    type SandboxContextObserveListInput,
    type SandboxInstanceCreateInput,
    type SandboxInstanceEventPublishInput,
    type SandboxInstanceNameInput,
    type SandboxInstanceReadLogsInput,
    type SandboxInstanceWatchInput,
    type SandboxToolCallHistoryReadInput,
    type SandboxProcessSendInput,
    type SandboxProcessStartInput,
    type SandboxProcessTerminateInput,
    type SandboxWorkerCallInput,
    type SandboxWorkerCloseInput,
    type SandboxWorkerOpenInput,
} from "./Protocol.js";
import { ExtensionSandboxProcessBridge } from "./ProcessBridge.js";
import { ExtensionSandboxWorkerProcessBridge } from "./WorkerProcesses.js";
import type { ExtensionWorkerProcessCapability, ExtensionWorkerProcessStartInput } from "@portable-devshell/extension/worker";
import { ExtensionSandboxWorkerSessions } from "./WorkerSessions.js";
import { ExtensionDatabaseCapabilityControl } from "../../api/cap/database/index.js";
import {
    DEFAULT_EXTENSION_SANDBOX_EXTERNAL_MEMORY_LIMIT_MB,
    DEFAULT_EXTENSION_SANDBOX_RESOURCE_LIMITS,
    extensionSandboxExecArgv,
    sandboxWorkerModuleUrl,
} from "./WorkerBootstrap.js";

export {
    DEFAULT_EXTENSION_SANDBOX_EXTERNAL_MEMORY_LIMIT_MB,
    DEFAULT_EXTENSION_SANDBOX_RESOURCE_LIMITS,
} from "./WorkerBootstrap.js";

interface PendingInvocation {
    abort?: () => void;
    abortError?: Error;
    cleanup?: () => void;
    graceTimer?: NodeJS.Timeout;
    reject(error: Error): void;
    resolve(value: unknown): void;
}

export interface ExtensionSandboxHostOptions {
    artifacts: ExtensionArtifactCapability;
    assets: ExtensionAssetCapability;
    capabilities: readonly ExtensionCapability[];
    codeDirectory: string;
    config?: ExtensionConfig;
    configCore?: ExtensionCoreConfigCapability;
    database?: ExtensionDatabaseCapabilityControl;
    context: ExtensionSandboxContextData;
    contextObserve: ExtensionContextObserveCapability;
    entryUrl: string;
    externalMemoryLimitMb?: number;
    healthCheckIntervalMs?: number;
    healthCheckTimeoutMs?: number;
    hostDependencies?: Readonly<Record<string, string>>;
    hostCallbackTimeoutMs?: number;
    initializationTimeoutMs?: number;
    invocationAbortGraceMs?: number;
    instanceEventPublish: ExtensionInstanceEventPublishCapability;
    instanceManage: ExtensionInstanceManageCapability;
    instanceObserve: ExtensionInstanceObserveCapability;
    logger: ExtensionLogger;
    memoryWatchIntervalMs?: number;
    onFault?(error: Error): void;
    processes: ExtensionProcessCapability;
    resourceLimits?: ResourceLimits;
    toolCallHistory: ToolCallHistoryCapability;
    workerDelegate: ExtensionWorkerCapability;
    workerExecute: ExtensionWorkerCapability;
    workerProcesses: ExtensionWorkerProcessCapability;
    workerFactory?: ExtensionSandboxWorkerFactory;
}

export type ExtensionSandboxWorkerFactory = (
    filename: URL,
    options: WorkerOptions,
) => Worker;

const DEFAULT_INITIALIZATION_TIMEOUT_MS = 30_000;
const DEFAULT_INVOCATION_ABORT_GRACE_MS = 1_000;
const DEFAULT_HOST_CALLBACK_TIMEOUT_MS = 30_000;
const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 1_000;
const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 3_000;
const DEFAULT_MEMORY_WATCH_INTERVAL_MS = 25;
const DEFAULT_IDLE_MEMORY_WATCH_INTERVAL_MS = 5_000;
const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;
const WORKER_TERMINATE_WAIT_MS = 1_000;

export class ExtensionSandboxHost implements ExtensionPointSandboxBridge {
    readonly #artifactCapability: ExtensionArtifactCapability;
    readonly #assets: ExtensionAssetCapability;
    readonly #config?: ExtensionConfig;
    readonly #configCore?: ExtensionCoreConfigCapability;
    readonly #contextObserveCapability: ExtensionContextObserveCapability;
    readonly #database?: ExtensionDatabaseCapabilityControl;
    readonly #externalMemoryLimitBytes: number;
    readonly #healthCheckIntervalMs: number;
    readonly #healthCheckTimeoutMs: number;
    readonly #hostCallbackTimeoutMs: number;
    readonly #initializationTimeoutMs: number;
    readonly #instanceEventPublishCapability: ExtensionInstanceEventPublishCapability;
    readonly #instanceManageCapability: ExtensionInstanceManageCapability;
    readonly #instanceObserveCapability: ExtensionInstanceObserveCapability;
    readonly #invocationAbortGraceMs: number;
    readonly #invocationInterfaces = new Map<
        string,
        ExtensionPointSandboxInterfacePort
    >();
    readonly #logger: ExtensionLogger;
    readonly #memoryWatchIntervalMs: number;
    readonly #onFault?: (error: Error) => void;
    readonly #pending = new Map<string, PendingInvocation>();
    readonly #port: MessagePort;
    readonly #processes: ExtensionSandboxProcessBridge;
    readonly #toolCallHistoryCapability: ToolCallHistoryCapability;
    readonly #capabilityControllers = new Map<string, AbortController>();
    readonly #ready: Promise<ExtensionSandboxReadyDescriptor>;
    readonly #sessions: ExtensionSandboxWorkerSessions;
    readonly #workerProcesses: ExtensionSandboxWorkerProcessBridge;
    readonly #worker: Worker;
    #closing = false;
    #configCoreUnsubscribe?: () => void;
    #configUnsubscribe?: () => void;
    #faulted?: Error;
    #healthDeadlineTimer?: NodeJS.Timeout;
    #healthGraceUsed = false;
    #healthProbeId?: string;
    #healthTimer?: NodeJS.Timeout;
    #memoryWatchInFlight = false;
    #memoryWatchIsIdle = false;
    #memoryWatchTimer?: NodeJS.Timeout;
    #readyReject?: (error: Error) => void;
    #readySettled = false;
    #readyTimer?: NodeJS.Timeout;
    #workerOnline = false;

    get faultError(): Error | undefined {
        return this.#faulted;
    }

    constructor(options: ExtensionSandboxHostOptions) {
        this.#artifactCapability = options.artifacts;
        this.#assets = options.assets;
        this.#config = options.config;
        this.#configCore = options.configCore;
        this.#database = options.database;
        this.#contextObserveCapability = options.contextObserve;
        this.#externalMemoryLimitBytes =
            positiveMegabytes(
                options.externalMemoryLimitMb ??
                    DEFAULT_EXTENSION_SANDBOX_EXTERNAL_MEMORY_LIMIT_MB,
                "Extension sandbox external memory limit",
            ) *
            1024 *
            1024;
        this.#healthCheckIntervalMs = positiveMilliseconds(
            options.healthCheckIntervalMs ?? DEFAULT_HEALTH_CHECK_INTERVAL_MS,
            "Extension sandbox health check interval",
        );
        this.#healthCheckTimeoutMs = positiveMilliseconds(
            options.healthCheckTimeoutMs ?? DEFAULT_HEALTH_CHECK_TIMEOUT_MS,
            "Extension sandbox health check timeout",
        );
        this.#hostCallbackTimeoutMs =
            options.hostCallbackTimeoutMs ?? DEFAULT_HOST_CALLBACK_TIMEOUT_MS;
        this.#initializationTimeoutMs =
            options.initializationTimeoutMs ??
            DEFAULT_INITIALIZATION_TIMEOUT_MS;
        this.#instanceEventPublishCapability = options.instanceEventPublish;
        this.#instanceManageCapability = options.instanceManage;
        this.#instanceObserveCapability = options.instanceObserve;
        this.#invocationAbortGraceMs =
            options.invocationAbortGraceMs ?? DEFAULT_INVOCATION_ABORT_GRACE_MS;
        this.#logger = options.logger;
        this.#memoryWatchIntervalMs = positiveMilliseconds(
            options.memoryWatchIntervalMs ?? DEFAULT_MEMORY_WATCH_INTERVAL_MS,
            "Extension sandbox memory watch interval",
        );
        this.#onFault = options.onFault;
        this.#processes = new ExtensionSandboxProcessBridge({
            acceptanceError: () =>
                this.#faulted ??
                (this.#closing
                    ? new Error(
                          "Extension sandbox stopped accepting processes.",
                      )
                    : undefined),
            capability: options.processes,
            send: (message) => this.#send(message),
        });
        this.#toolCallHistoryCapability = options.toolCallHistory;
        this.#workerProcesses = new ExtensionSandboxWorkerProcessBridge({
            acceptanceError: () =>
                this.#faulted ??
                (this.#closing
                    ? new Error(
                          "Extension sandbox stopped accepting Worker processes.",
                      )
                    : undefined),
            capability: options.workerProcesses,
        });
        this.#sessions = new ExtensionSandboxWorkerSessions({
            acceptanceError: () =>
                this.#faulted ??
                (this.#closing
                    ? new Error(
                          "Extension sandbox stopped accepting Worker sessions.",
                      )
                    : undefined),
            delegate: options.workerDelegate,
            execute: options.workerExecute,
            send: (message) => this.#send(message),
        });
        const workerData: ExtensionSandboxWorkerData = {
            capabilities: [...options.capabilities],
            codeDirectory: options.codeDirectory,
            context: options.context,
            entryUrl: options.entryUrl,
            hostDependencies: { ...(options.hostDependencies ?? {}) },
        };
        const factory =
            options.workerFactory ??
            ((filename, workerOptions) => new Worker(filename, workerOptions));
        const channel = new MessageChannel();
        this.#port = channel.port1;
        let worker: Worker | undefined;
        let ready: Promise<ExtensionSandboxReadyDescriptor> | undefined;
        try {
            this.#configUnsubscribe = this.#config?.onChange((change) =>
                this.#send({ change, type: "configChange" }),
            );
            this.#configCoreUnsubscribe = this.#configCore?.onChange((change) =>
                this.#send({ change, type: "configCoreChange" }),
            );
            this.#worker = worker = factory(sandboxWorkerModuleUrl(), {
                env: { ...process.env, ESBUILD_WORKER_THREADS: "0" },
                execArgv: extensionSandboxExecArgv(),
                resourceLimits:
                    options.resourceLimits ??
                    DEFAULT_EXTENSION_SANDBOX_RESOURCE_LIMITS,
                workerData,
            });
            this.#ready = ready = new Promise<ExtensionSandboxReadyDescriptor>(
                (resolve, reject) => {
                    this.#readyReject = reject;
                    this.#readyTimer = setTimeout(() => {
                        if (this.#readySettled) return;
                        const error = new Error(
                            `Extension sandbox initialization timed out after ${this.#initializationTimeoutMs}ms.`,
                        );
                        this.#readySettled = true;
                        this.#readyReject = undefined;
                        reject(error);
                        this.#fault(error);
                    }, this.#initializationTimeoutMs);
                    const ready = (message: ExtensionSandboxToHostMessage) => {
                        if (message.type === "ready") {
                            if (this.#readyTimer !== undefined)
                                clearTimeout(this.#readyTimer);
                            this.#readyTimer = undefined;
                            this.#port.off("message", ready);
                            this.#readySettled = true;
                            this.#readyReject = undefined;
                            this.#scheduleHealthCheck();
                            resolve(message.descriptor);
                            return;
                        }
                        if (message.type === "initError") {
                            if (this.#readyTimer !== undefined)
                                clearTimeout(this.#readyTimer);
                            this.#readyTimer = undefined;
                            this.#port.off("message", ready);
                            this.#readySettled = true;
                            const error = deserializeSandboxError(message.error);
                            this.#readyReject = undefined;
                            reject(error);
                            this.#fault(error);
                        }
                    };
                    this.#port.on("message", ready);
                },
            );
            this.#port.on("message", (message: ExtensionSandboxToHostMessage) => {
                void this.#accept(message).catch((error: unknown) =>
                    this.#fault(toError(error)),
                );
            });
            this.#port.start();
            this.#worker.on("error", (error) => this.#fault(error));
            this.#worker.once("online", () => {
                this.#workerOnline = true;
                this.#scheduleMemoryWatch();
            });
            this.#worker.on("exit", (code) => {
                if (!this.#closing && this.#faulted === undefined) {
                    this.#fault(
                        new Error(
                            `Extension sandbox worker exited unexpectedly with code ${code}.`,
                        ),
                    );
                }
            });
            this.#worker.postMessage(
                { port: channel.port2, type: "extensionSandboxBootstrap" },
                [channel.port2],
            );
        } catch (error) {
            const failures: unknown[] = [error];
            this.#closing = true;
            if (this.#readyTimer !== undefined) clearTimeout(this.#readyTimer);
            this.#clearHealthCheck();
            if (this.#memoryWatchTimer !== undefined) clearTimeout(this.#memoryWatchTimer);
            this.#readyReject?.(toError(error));
            void ready?.catch(() => undefined);
            for (const unsubscribe of [this.#configUnsubscribe, this.#configCoreUnsubscribe]) {
                try { unsubscribe?.(); } catch (cleanupError) { failures.push(cleanupError); }
            }
            this.#port.close();
            channel.port2.close();
            void worker?.terminate().catch((cleanupError) => {
                this.#logger.error("Extension sandbox construction cleanup failed.", {
                    message: toError(cleanupError).message,
                });
            });
            if (failures.length > 1) throw new AggregateError(failures, "Extension sandbox construction failed and cleanup was incomplete.");
            throw error;
        }
    }

    async start(): Promise<ExtensionSandboxReadyDescriptor> {
        return await this.#ready;
    }

    async instanceGenerationRetired(event: {
        instance: string;
    }): Promise<void> {
        await this.#invoke({
            instance: event.instance,
            kind: "instanceGenerationRetired",
        });
    }

    async contextEnvironmentRetired(input: {
        ctxId: string;
        instance: string;
        reason: "disabled" | "expired";
    }): Promise<void> {
        await this.#invoke({ ...input, kind: "contextEnvironmentRetired" });
    }

    async invokeBinding(
        pointId: string,
        id: string,
        input?: ExtensionJsonValue,
        options: ExtensionPointSandboxInvokeOptions = {},
    ): Promise<unknown> {
        const operation: ExtensionSandboxInvokeOperation = {
            id,
            ...(input === undefined ? {} : { input }),
            kind: "binding",
            pointId,
        };
        if (options.timeoutLabel !== undefined) {
            return await this.#invokeHostCallback(
                operation,
                options.timeoutLabel,
            );
        }
        return await this.#invoke(operation, options);
    }

    async dispose(): Promise<void> {
        if (this.#closing) return;
        if (this.#faulted !== undefined) {
            const cleanupFailure = await this.#closeManagedResources();
            this.#processes.releaseSubscriptions();
            this.#releaseConfigSubscription();
            this.#closing = true;
            await this.#terminate();
            if (cleanupFailure !== undefined) throw cleanupFailure;
            return;
        }
        let timer: NodeJS.Timeout | undefined;
        let failure: Error | undefined;
        try {
            await Promise.race([
                this.#invoke({ kind: "deactivate" }),
                new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(() => {
                        reject(
                            new Error(
                                `Extension sandbox disposal timed out after ${DEFAULT_DISPOSE_TIMEOUT_MS}ms.`,
                            ),
                        );
                    }, DEFAULT_DISPOSE_TIMEOUT_MS);
                }),
            ]);
        } catch (error) {
            failure = toError(error);
            this.#fault(failure);
        }
        if (timer !== undefined) clearTimeout(timer);
        const cleanupFailure = await this.#closeManagedResources();
        this.#processes.releaseSubscriptions();
        this.#releaseConfigSubscription();
        this.#closing = true;
        await this.#terminate();
        if (failure !== undefined && cleanupFailure !== undefined) {
            throw new AggregateError(
                [failure, cleanupFailure],
                "Extension sandbox disposal and Worker session cleanup both failed.",
            );
        }
        if (failure !== undefined) throw failure;
        if (cleanupFailure !== undefined) throw cleanupFailure;
    }

    async #accept(message: ExtensionSandboxToHostMessage): Promise<void> {
        switch (message.type) {
            case "ready":
            case "initError":
                return;
            case "runtimeFault":
                this.#fault(deserializeSandboxError(message.error));
                return;
            case "invokeResult": {
                const pending = this.#takePending(message.id);
                if (pending?.abortError !== undefined)
                    pending.reject(pending.abortError);
                else pending?.resolve(message.value);
                return;
            }
            case "invokeError": {
                const pending = this.#takePending(message.id);
                if (pending?.abortError !== undefined)
                    pending.reject(pending.abortError);
                else pending?.reject(deserializeSandboxError(message.error));
                return;
            }
            case "healthPong":
                if (message.id !== this.#healthProbeId) return;
                this.#clearHealthProbe();
                this.#scheduleHealthCheck();
                return;
            case "capabilityRequest":
                if (
                    this.#faulted !== undefined ||
                    this.#closing ||
                    this.#sessions.closing ||
                    this.#workerProcesses.closing
                )
                    return;
                await this.#executeCapability(
                    message.id,
                    message.operation,
                    message.input,
                );
                return;
            case "capabilityCancel":
                this.#capabilityControllers
                    .get(message.id)
                    ?.abort(deserializeSandboxError(message.error));
                return;
            case "interfaceRequest": {
                const interfacePort = this.#invocationInterfaces.get(
                    message.invocationId,
                );
                if (interfacePort === undefined) {
                    this.#send({
                        error: serializeSandboxError(
                            new Error(
                                "Extension sandbox interface invocation is unavailable.",
                            ),
                        ),
                        id: message.id,
                        type: "interfaceError",
                    });
                    return;
                }
                try {
                    const value = await interfacePort.request(
                        message.operation,
                        message.input,
                    );
                    this.#send({
                        id: message.id,
                        type: "interfaceResult",
                        ...(value === undefined ? {} : { value }),
                    });
                } catch (error) {
                    this.#send({
                        error: serializeSandboxError(error),
                        id: message.id,
                        type: "interfaceError",
                    });
                }
                return;
            }
            case "log":
                this.#logger[message.level](message.message, message.details);
                return;
        }
    }

    async #executeCapability(
        id: string,
        operation: ExtensionSandboxCapabilityOperation,
        input: unknown,
    ): Promise<void> {
        const controller = new AbortController();
        this.#capabilityControllers.set(id, controller);
        this.#wakeMemoryWatch();
        try {
            const value = await this.#dispatchCapability(
                id,
                operation,
                input,
                controller.signal,
            );
            this.#send({
                id,
                type: "capabilityResult",
                ...(value === undefined ? {} : { value }),
            });
        } catch (error) {
            this.#send({
                error: serializeSandboxError(error),
                id,
                type: "capabilityError",
            });
        } finally {
            this.#capabilityControllers.delete(id);
        }
    }

    async #dispatchCapability(
        id: string,
        operation: ExtensionSandboxCapabilityOperation,
        input: unknown,
        signal: AbortSignal,
    ): Promise<unknown> {
        switch (operation) {
            case "artifacts.cancelTransfer":
                return await this.#artifactCapability.cancelTransfer(
                    readStringField(input, "transferId"),
                );
            case "artifacts.createShare":
                return await this.#artifactCapability.createShare(
                    input as SandboxArtifactShareInput,
                );
            case "artifacts.retainText":
                return await this.#artifactCapability.retainText(
                    readStringField(input, "instance"),
                    readStringField(input, "text"),
                );
            case "artifacts.getTransfer":
                return await this.#artifactCapability.getTransfer(
                    readStringField(input, "transferId"),
                );
            case "artifacts.listShares":
                return await this.#artifactCapability.listShares();
            case "artifacts.listTransfers":
                return await this.#artifactCapability.listTransfers();
            case "artifacts.revokeShare":
                return await this.#artifactCapability.revokeShare(
                    readStringField(input, "shareId"),
                );
            case "artifacts.startTransfer":
                return await this.#artifactCapability.startTransfer(
                    input as SandboxArtifactTransferInput,
                );
            case "artifacts.waitForTransfer":
                return await this.#artifactCapability.waitForTransfer(
                    readStringField(input, "transferId"),
                );
            case "assets.installBundle":
                return await this.#assets.installBundle(
                    readStringField(input, "sourcePath"),
                );
            case "assets.installDirectory":
                return await this.#assets.installDirectory(
                    readStringField(input, "sourcePath"),
                );
            case "assets.listBundles":
                return await this.#assets.listBundles();
            case "assets.resolveBundle":
                return await this.#assets.resolveBundle(
                    readStringField(input, "generation"),
                );
            case "assets.removeBundle":
                await this.#assets.removeBundle(
                    readStringField(input, "generation"),
                );
                return undefined;
            case "assets.projectBundle": {
                const value = input as SandboxAssetProjectInput;
                return await this.#assets.projectBundle({
                    generation: value.generation,
                    ...(value.overwrite === undefined
                        ? {}
                        : { overwrite: value.overwrite }),
                    signal,
                    target: { ...value.target },
                });
            }
            case "config.get":
                return await this.#requireConfig().get(
                    (input as SandboxConfigGetInput).path,
                );
            case "config.update":
                await this.#requireConfig().update(
                    input as SandboxConfigUpdateInput,
                );
                return undefined;
            case "configCore.get":
                return await this.#requireCoreConfig().get(
                    (input as SandboxConfigGetInput).path,
                );
            case "configCore.update":
                await this.#requireCoreConfig().update(
                    input as SandboxConfigUpdateInput,
                );
                return undefined;
            case "contextObserve.list":
                return await this.#contextObserveCapability.list(
                    input as SandboxContextObserveListInput | undefined,
                );
            case "database.open":
                return await this.#requireDatabase().openHandle(
                    readStringField(input, "name"),
                );
            case "database.execute": {
                const value = input as ExtensionSqlCommand & {
                    id: string;
                    transaction?: string;
                };
                return this.#requireDatabase().execute(
                    readStringField(value, "id"),
                    value,
                    value.transaction,
                );
            }
            case "database.begin":
                return this.#requireDatabase().begin(
                    readStringField(input, "id"),
                );
            case "database.end": {
                const value = input as {
                    id: string;
                    transaction: string;
                    commit: boolean;
                };
                if (typeof value.commit !== "boolean")
                    throw new TypeError(
                        "Database commit flag must be boolean.",
                    );
                this.#requireDatabase().end(
                    readStringField(value, "id"),
                    readStringField(value, "transaction"),
                    value.commit,
                );
                return undefined;
            }
            case "database.close":
                this.#requireDatabase().closeHandle(
                    readStringField(input, "id"),
                );
                return undefined;
            case "instanceManage.create":
                return await this.#instanceManageCapability.create(
                    (input as SandboxInstanceCreateInput).draft,
                );
            case "instanceManage.createSchema":
                return await this.#instanceManageCapability.createSchema();
            case "instanceManage.delete":
                return await this.#instanceManageCapability.delete(
                    (input as SandboxInstanceNameInput).name,
                );
            case "instanceManage.disable":
                return await this.#instanceManageCapability.disable(
                    (input as SandboxInstanceNameInput).name,
                );
            case "instanceManage.enable":
                return await this.#instanceManageCapability.enable(
                    (input as SandboxInstanceNameInput).name,
                );
            case "instanceManage.start":
                return await this.#instanceManageCapability.start(
                    (input as SandboxInstanceNameInput).name,
                );
            case "instanceManage.stop":
                return await this.#instanceManageCapability.stop(
                    (input as SandboxInstanceNameInput).name,
                );
            case "instanceManage.validateCreate":
                return await this.#instanceManageCapability.validateCreate(
                    (input as SandboxInstanceCreateInput).draft,
                );
            case "instanceObserve.list":
                return await this.#instanceObserveCapability.list();
            case "instanceObserve.readLogs": {
                const value = input as SandboxInstanceReadLogsInput;
                return await this.#instanceObserveCapability.readLogs(
                    value.name,
                    value.query,
                );
            }
            case "instanceObserve.refresh":
                return await this.#instanceObserveCapability.refresh(
                    (input as SandboxInstanceNameInput).name,
                );
            case "instanceObserve.snapshot":
                return await this.#instanceObserveCapability.snapshot(
                    (input as SandboxInstanceNameInput).name,
                );
            case "instanceObserve.watchEvents": {
                const value = input as SandboxInstanceWatchInput;
                await this.#instanceObserveCapability.watchEvents(value.name, {
                    ...(value.eventTypes === undefined
                        ? {}
                        : { eventTypes: [...value.eventTypes] }),
                    fromSeq: value.fromSeq,
                    ...(value.seed === true
                        ? {
                              onSeed: async (seed: {
                                  events: readonly ExtensionInstanceEvent[];
                                  lastSeq: number;
                              }) =>
                                  this.#send({
                                      id,
                                      type: "capabilityProgress",
                                      value: {
                                          kind: "seed",
                                          seed: {
                                              events: seed.events.map(
                                                  (event) => ({ ...event }),
                                              ),
                                              lastSeq: seed.lastSeq,
                                          },
                                      } as ExtensionJsonValue,
                                  }),
                          }
                        : {}),
                    onEvent: async (event) =>
                        this.#send({
                            id,
                            type: "capabilityProgress",
                            value: {
                                event: { ...event },
                                kind: "event",
                            } as ExtensionJsonValue,
                        }),
                    onGap: async (gap) =>
                        this.#send({
                            id,
                            type: "capabilityProgress",
                            value: {
                                gap: { ...gap },
                                kind: "gap",
                            } as ExtensionJsonValue,
                        }),
                    signal,
                });
                return undefined;
            }
            case "instanceEventPublish.appendEvent": {
                const value = input as SandboxInstanceEventPublishInput;
                await this.#instanceEventPublishCapability.appendEvent(
                    value.name,
                    value.type,
                    value.data,
                );
                return undefined;
            }
            case "toolCallHistory.listInstances":
                return await this.#toolCallHistoryCapability.listInstances();
            case "toolCallHistory.read": {
                const value = input as SandboxToolCallHistoryReadInput;
                return await this.#toolCallHistoryCapability.read(
                    value.instance,
                    value.query,
                );
            }
            case "processes.start":
                return await this.#processes.start(
                    input as SandboxProcessStartInput,
                );
            case "processes.send":
                await this.#processes.send(input as SandboxProcessSendInput);
                return undefined;
            case "processes.terminate":
                await this.#processes.terminate(
                    input as SandboxProcessTerminateInput,
                );
                return undefined;
            case "workerProcesses.start":
                return await this.#workerProcesses.start(input as ExtensionWorkerProcessStartInput, signal);
            case "workerProcesses.read":
                return await this.#workerProcesses.read(readStringField(input, "processId"));
            case "workerProcesses.write":
                await this.#workerProcesses.write(readStringField(input, "processId"), readStringField(input, "data"));
                return undefined;
            case "workerProcesses.finish":
                await this.#workerProcesses.finish(readStringField(input, "processId"));
                return undefined;
            case "workerProcesses.close":
                await this.#workerProcesses.close(readStringField(input, "processId"));
                return undefined;
            case "workerExecute.openSession":
                return await this.#sessions.open(
                    "execute",
                    input as SandboxWorkerOpenInput,
                );
            case "workerDelegate.openSession":
                return await this.#sessions.open(
                    "delegate",
                    input as SandboxWorkerOpenInput,
                );
            case "workerDelegate.callTool":
            case "workerExecute.callTool":
                return await this.#sessions.callTool(
                    id,
                    input as SandboxWorkerCallInput,
                    signal,
                );
            case "workerDelegate.closeSession":
            case "workerExecute.closeSession":
                await this.#sessions.close(
                    (input as SandboxWorkerCloseInput).sessionId,
                );
                return undefined;
        }
    }

    async #invoke(
        operation: ExtensionSandboxInvokeOperation,
        options: ExtensionPointSandboxInvokeOptions = {},
    ): Promise<unknown> {
        const signal = options.signal;
        await this.#ready;
        if (this.#faulted !== undefined) throw this.#faulted;
        if (this.#closing) throw new Error("Extension sandbox is closing.");
        signal?.throwIfAborted();
        const id = randomUUID();
        return await new Promise<unknown>((resolve, reject) => {
            const pending: PendingInvocation = { reject, resolve };
            const abort = () => {
                if (!this.#pending.has(id)) return;
                pending.abortError = abortError(signal);
                this.#send({
                    error: serializeSandboxError(pending.abortError),
                    id,
                    type: "invokeCancel",
                });
                pending.graceTimer = setTimeout(() => {
                    if (!this.#pending.has(id)) return;
                    this.#fault(
                        new Error(
                            `Extension sandbox invocation ${id} did not stop after cancellation.`,
                        ),
                    );
                }, this.#invocationAbortGraceMs);
            };
            if (signal !== undefined) {
                pending.abort = abort;
                pending.cleanup = () =>
                    signal.removeEventListener("abort", abort);
                signal.addEventListener("abort", abort, { once: true });
            }
            this.#pending.set(id, pending);
            this.#wakeMemoryWatch();
            if (options.interfacePort !== undefined) {
                this.#invocationInterfaces.set(id, options.interfacePort);
            }
            try {
                this.#send({ id, operation, type: "invoke" });
            } catch (error) {
                this.#takePending(id);
                reject(toError(error));
            }
        });
    }

    async #invokeHostCallback(
        operation: ExtensionSandboxInvokeOperation,
        label: string,
    ): Promise<unknown> {
        let timer: NodeJS.Timeout | undefined;
        try {
            return await Promise.race([
                this.#invoke(operation),
                new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(() => {
                        const error = new Error(
                            `Extension sandbox ${label} timed out after ${this.#hostCallbackTimeoutMs}ms.`,
                        );
                        this.#fault(error);
                        reject(error);
                    }, this.#hostCallbackTimeoutMs);
                }),
            ]);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    }

    #takePending(id: string): PendingInvocation | undefined {
        const pending = this.#pending.get(id);
        if (pending === undefined) return undefined;
        this.#pending.delete(id);
        this.#invocationInterfaces.delete(id);
        if (pending.graceTimer !== undefined) clearTimeout(pending.graceTimer);
        pending.cleanup?.();
        return pending;
    }

    #requireConfig(): ExtensionConfig {
        if (this.#config !== undefined) return this.#config;
        throw new Error("Extension sandbox Config is unavailable.");
    }

    #requireDatabase(): ExtensionDatabaseCapabilityControl {
        if (this.#database === undefined)
            throw new Error(
                "Extension sandbox Database capability is unavailable.",
            );
        return this.#database;
    }

    #requireCoreConfig(): ExtensionCoreConfigCapability {
        if (this.#configCore !== undefined) return this.#configCore;
        throw new Error(
            "Extension sandbox config.core capability is unavailable.",
        );
    }

    #send(message: ExtensionHostToSandboxMessage): void {
        if (this.#closing || this.#faulted !== undefined) return;
        assertExtensionSandboxMessage(
            message,
            "Extension sandbox inbound message",
        );
        this.#port.postMessage(message);
    }

    #fault(error: Error): void {
        if (this.#faulted !== undefined || this.#closing) return;
        this.#faulted = error;
        this.#clearHealthCheck();
        this.#clearMemoryWatch();
        if (!this.#readySettled) {
            this.#readySettled = true;
            if (this.#readyTimer !== undefined) clearTimeout(this.#readyTimer);
            this.#readyTimer = undefined;
            this.#readyReject?.(error);
            this.#readyReject = undefined;
        }
        for (const [id, pending] of this.#pending) {
            this.#pending.delete(id);
            if (pending.graceTimer !== undefined)
                clearTimeout(pending.graceTimer);
            pending.cleanup?.();
            pending.reject(error);
        }
        for (const controller of this.#capabilityControllers.values())
            controller.abort(error);
        this.#capabilityControllers.clear();
        this.#invocationInterfaces.clear();
        this.#processes.releaseSubscriptions();
        this.#releaseConfigSubscription();
        void this.#sessions.closeAll().catch((cleanupError: unknown) => {
            this.#logger.warn(
                "Extension sandbox Worker sessions did not close cleanly after a fault.",
                {
                    error:
                        cleanupError instanceof Error
                            ? cleanupError.message
                            : String(cleanupError),
                },
            );
        });
        void this.#workerProcesses.closeAll().catch((cleanupError: unknown) => {
            this.#logger.warn(
                "Extension sandbox Worker processes did not close cleanly after a fault.",
                {
                    error:
                        cleanupError instanceof Error
                            ? cleanupError.message
                            : String(cleanupError),
                },
            );
        });
        this.#onFault?.(error);
        void this.#terminate();
    }

    async #closeManagedResources(): Promise<Error | undefined> {
        const results = await Promise.allSettled([
            this.#sessions.closeAll(),
            this.#workerProcesses.closeAll(),
        ]);
        const failures = results.flatMap((result) =>
            result.status === "rejected" ? [toError(result.reason)] : [],
        );
        if (failures.length === 0) return undefined;
        if (failures.length === 1) return failures[0];
        return new AggregateError(
            failures,
            "Extension sandbox Worker sessions and processes failed to close.",
        );
    }

    #releaseConfigSubscription(): void {
        this.#configUnsubscribe?.();
        this.#configUnsubscribe = undefined;
        this.#configCoreUnsubscribe?.();
        this.#configCoreUnsubscribe = undefined;
    }

    async #terminate(): Promise<void> {
        this.#clearHealthCheck();
        this.#clearMemoryWatch();
        this.#port.close();
        this.#worker.unref();
        const termination = this.#worker.terminate().then(
            () => undefined,
            () => undefined,
        );
        await Promise.race([termination, delay(WORKER_TERMINATE_WAIT_MS)]);
    }

    #isMemoryWatchActive(): boolean {
        return (
            !this.#readySettled ||
            this.#pending.size > 0 ||
            this.#capabilityControllers.size > 0
        );
    }

    #memoryWatchDelayMs(): number {
        return this.#isMemoryWatchActive()
            ? this.#memoryWatchIntervalMs
            : Math.max(
                  this.#memoryWatchIntervalMs,
                  DEFAULT_IDLE_MEMORY_WATCH_INTERVAL_MS,
              );
    }

    #scheduleMemoryWatch(): void {
        if (
            !this.#workerOnline ||
            this.#closing ||
            this.#faulted !== undefined ||
            this.#memoryWatchTimer !== undefined ||
            this.#memoryWatchInFlight
        )
            return;
        const delayMs = this.#memoryWatchDelayMs();
        this.#memoryWatchIsIdle = delayMs > this.#memoryWatchIntervalMs;
        this.#memoryWatchTimer = setTimeout(() => {
            this.#memoryWatchTimer = undefined;
            this.#memoryWatchIsIdle = false;
            void this.#checkExternalMemory();
        }, delayMs);
        this.#memoryWatchTimer.unref();
    }

    #wakeMemoryWatch(): void {
        if (
            !this.#workerOnline ||
            this.#closing ||
            this.#faulted !== undefined
        )
            return;
        if (this.#memoryWatchTimer !== undefined && this.#memoryWatchIsIdle) {
            clearTimeout(this.#memoryWatchTimer);
            this.#memoryWatchTimer = undefined;
            this.#memoryWatchIsIdle = false;
            this.#scheduleMemoryWatch();
        }
    }

    async #checkExternalMemory(): Promise<void> {
        if (this.#closing || this.#faulted !== undefined) return;
        this.#memoryWatchInFlight = true;
        try {
            const statistics = await this.#worker.getHeapStatistics();
            if (this.#closing || this.#faulted !== undefined) return;
            if (statistics.external_memory > this.#externalMemoryLimitBytes) {
                const observedMiB = Math.ceil(
                    statistics.external_memory / (1024 * 1024),
                );
                const limitMiB = Math.floor(
                    this.#externalMemoryLimitBytes / (1024 * 1024),
                );
                this.#fault(
                    new Error(
                        `Extension sandbox external memory exceeded ${limitMiB} MiB (observed ${observedMiB} MiB).`,
                    ),
                );
                return;
            }
        } catch (error) {
            if (!this.#closing && this.#faulted === undefined)
                this.#fault(toError(error));
            return;
        } finally {
            this.#memoryWatchInFlight = false;
        }
        this.#scheduleMemoryWatch();
    }

    #clearMemoryWatch(): void {
        this.#memoryWatchIsIdle = false;
        if (this.#memoryWatchTimer === undefined) return;
        clearTimeout(this.#memoryWatchTimer);
        this.#memoryWatchTimer = undefined;
    }

    #scheduleHealthCheck(): void {
        if (
            this.#closing ||
            this.#faulted !== undefined ||
            !this.#readySettled ||
            this.#healthTimer !== undefined ||
            this.#healthProbeId !== undefined
        )
            return;
        this.#healthTimer = setTimeout(() => {
            this.#healthTimer = undefined;
            this.#checkHealth();
        }, this.#healthCheckIntervalMs);
        this.#healthTimer.unref();
    }

    #checkHealth(): void {
        if (this.#closing || this.#faulted !== undefined) return;
        if (this.#pending.size > 0) {
            this.#scheduleHealthCheck();
            return;
        }
        const id = randomUUID();
        this.#healthProbeId = id;
        this.#send({ id, type: "healthPing" });
        this.#armHealthDeadline(id);
    }

    #armHealthDeadline(id: string): void {
        this.#healthDeadlineTimer = setTimeout(() => {
            if (
                this.#healthProbeId !== id ||
                this.#closing ||
                this.#faulted !== undefined
            )
                return;
            if (this.#pending.size > 0) {
                // A call started after the idle ping was sent. The sandbox
                // may legitimately be busy until its invocation deadline;
                // the idle watchdog must not terminate that invocation.
                this.#clearHealthProbe();
                this.#scheduleHealthCheck();
                return;
            }
            if (!this.#healthGraceUsed) {
                // A temporarily stalled host event loop can run the deadline
                // before delivering an already queued pong. Give that same
                // probe another window; never replace its ID or drop late pongs.
                this.#healthGraceUsed = true;
                this.#armHealthDeadline(id);
                return;
            }
            this.#fault(
                new Error(
                    `Extension sandbox did not respond to an idle health check within ${this.#healthCheckTimeoutMs * 2}ms.`,
                ),
            );
        }, this.#healthCheckTimeoutMs);
        this.#healthDeadlineTimer.unref();
    }

    #clearHealthProbe(): void {
        this.#healthProbeId = undefined;
        this.#healthGraceUsed = false;
        if (this.#healthDeadlineTimer !== undefined)
            clearTimeout(this.#healthDeadlineTimer);
        this.#healthDeadlineTimer = undefined;
    }

    #clearHealthCheck(): void {
        if (this.#healthTimer !== undefined) clearTimeout(this.#healthTimer);
        this.#healthTimer = undefined;
        this.#clearHealthProbe();
    }
}

function readStringField(input: unknown, field: string): string {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw new TypeError(
            `Extension sandbox capability ${field} input must be an object.`,
        );
    }
    const value = (input as Record<string, unknown>)[field];
    if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(
            `Extension sandbox capability ${field} must be a non-empty string.`,
        );
    }
    return value;
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

function positiveMegabytes(value: number, label: string): number {
    if (!Number.isFinite(value) || value <= 0)
        throw new RangeError(`${label} must be greater than zero.`);
    return value;
}

function positiveMilliseconds(value: number, label: string): number {
    if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
        throw new RangeError(`${label} must be a positive integer.`);
    }
    return value;
}

function abortError(signal: AbortSignal | undefined): Error {
    return signal?.reason instanceof Error
        ? signal.reason
        : new Error("Extension sandbox invocation was aborted.");
}

async function delay(ms: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
}
