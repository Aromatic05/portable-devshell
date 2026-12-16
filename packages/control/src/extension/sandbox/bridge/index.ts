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
import type { ExtensionArtifactCapability } from "@portable-devshell/extension/artifact";
import type { ExtensionAssetCapability } from "@portable-devshell/extension/asset";
import type { ExtensionCoreConfigCapability } from "@portable-devshell/extension/config";
import type { ExtensionContextObserveCapability } from "@portable-devshell/extension/context";
import type {
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
} from "@portable-devshell/extension/instance";
import type { ExtensionProcessCapability } from "@portable-devshell/extension/process";
import type { ExtensionSecretCapability } from "@portable-devshell/extension/secret";
import type { ExtensionServiceCapability } from "@portable-devshell/extension/service";
import type { ToolCallHistoryCapability } from "@portable-devshell/extension/toolcall";
import type {
    ExtensionWorkerCapability,
    ExtensionWorkerProcessCapability,
} from "@portable-devshell/extension/worker";

import type { ExtensionDatabaseCapabilityControl } from "../../api/cap/database/index.js";
import type {
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInvokeOptions,
} from "../../registration/PointRegistry.js";
import {
    SandboxCapabilityDispatcher,
    type SandboxInstanceControlPolicy,
} from "./CapabilityDispatcher.js";
import { SandboxInvocationTracker } from "./InvocationTracker.js";
import { ExtensionSandboxProcessBridge } from "./ProcessBridge.js";
import {
    assertExtensionSandboxMessage,
    deserializeSandboxError,
    serializeSandboxError,
    type ExtensionHostToSandboxMessage,
    type ExtensionSandboxContextData,
    type ExtensionSandboxInvokeOperation,
    type ExtensionSandboxReadyDescriptor,
    type ExtensionSandboxToHostMessage,
    type ExtensionSandboxWorkerData,
    type SandboxCapabilityOp,
} from "./Protocol.js";
import { SandboxWatchdog } from "./Watchdog.js";
import {
    DEFAULT_EXTENSION_SANDBOX_EXTERNAL_MEMORY_LIMIT_MB,
    DEFAULT_EXTENSION_SANDBOX_RESOURCE_LIMITS,
    extensionSandboxExecArgv,
    sandboxWorkerModuleUrl,
} from "./WorkerBootstrap.js";
import { ExtensionSandboxWorkerProcessBridge } from "./WorkerProcesses.js";
import { ExtensionSandboxWorkerSessions } from "./WorkerSessions.js";

export {
    DEFAULT_EXTENSION_SANDBOX_EXTERNAL_MEMORY_LIMIT_MB,
    DEFAULT_EXTENSION_SANDBOX_RESOURCE_LIMITS,
} from "./WorkerBootstrap.js";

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
    isInstanceMasked?: (ctxId: string, instance: string) => boolean;
    logger: ExtensionLogger;
    memoryWatchIntervalMs?: number;
    onFault?(error: Error): void;
    processes: ExtensionProcessCapability;
    resolveInstancePolicy?: (
        entryInstance: string,
    ) => SandboxInstanceControlPolicy | undefined;
    resourceLimits?: ResourceLimits;
    secrets?: ExtensionSecretCapability;
    services?: ExtensionServiceCapability;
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
const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;
const WORKER_TERMINATE_WAIT_MS = 1_000;

export class ExtensionSandboxHost implements ExtensionPointSandboxBridge {
    readonly #capabilityControllers = new Map<string, AbortController>();
    readonly #config?: ExtensionConfig;
    readonly #configCore?: ExtensionCoreConfigCapability;
    readonly #dispatcher: SandboxCapabilityDispatcher;
    readonly #hostCallbackTimeoutMs: number;
    readonly #initializationTimeoutMs: number;
    readonly #invocations: SandboxInvocationTracker;
    readonly #logger: ExtensionLogger;
    readonly #onFault?: (error: Error) => void;
    readonly #port: MessagePort;
    readonly #processes: ExtensionSandboxProcessBridge;
    readonly #ready: Promise<ExtensionSandboxReadyDescriptor>;
    readonly #sessions: ExtensionSandboxWorkerSessions;
    readonly #watchdog: SandboxWatchdog;
    readonly #worker: Worker;
    readonly #workerProcesses: ExtensionSandboxWorkerProcessBridge;
    #closing = false;
    #configCoreUnsubscribe?: () => void;
    #configUnsubscribe?: () => void;
    #faulted?: Error;
    #readyReject?: (error: Error) => void;
    #readySettled = false;
    #readyTimer?: NodeJS.Timeout;

    get faultError(): Error | undefined {
        return this.#faulted;
    }

    constructor(options: ExtensionSandboxHostOptions) {
        this.#config = options.config;
        this.#configCore = options.configCore;
        this.#hostCallbackTimeoutMs =
            options.hostCallbackTimeoutMs ?? DEFAULT_HOST_CALLBACK_TIMEOUT_MS;
        this.#initializationTimeoutMs =
            options.initializationTimeoutMs ??
            DEFAULT_INITIALIZATION_TIMEOUT_MS;
        this.#logger = options.logger;
        this.#onFault = options.onFault;

        const externalMemoryLimitBytes =
            positiveMegabytes(
                options.externalMemoryLimitMb ??
                    DEFAULT_EXTENSION_SANDBOX_EXTERNAL_MEMORY_LIMIT_MB,
                "Extension sandbox external memory limit",
            ) *
            1024 *
            1024;
        const healthCheckIntervalMs = positiveMilliseconds(
            options.healthCheckIntervalMs ?? DEFAULT_HEALTH_CHECK_INTERVAL_MS,
            "Extension sandbox health check interval",
        );
        const healthCheckTimeoutMs = positiveMilliseconds(
            options.healthCheckTimeoutMs ?? DEFAULT_HEALTH_CHECK_TIMEOUT_MS,
            "Extension sandbox health check timeout",
        );
        const memoryWatchIntervalMs = positiveMilliseconds(
            options.memoryWatchIntervalMs ?? DEFAULT_MEMORY_WATCH_INTERVAL_MS,
            "Extension sandbox memory watch interval",
        );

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
        this.#dispatcher = new SandboxCapabilityDispatcher({
            artifacts: options.artifacts,
            assets: options.assets,
            ...(options.config === undefined ? {} : { config: options.config }),
            ...(options.configCore === undefined
                ? {}
                : { configCore: options.configCore }),
            contextObserve: options.contextObserve,
            ...(options.database === undefined
                ? {}
                : { database: options.database }),
            instanceEventPublish: options.instanceEventPublish,
            instanceManage: options.instanceManage,
            instanceObserve: options.instanceObserve,
            ...(options.isInstanceMasked === undefined
                ? {}
                : { isInstanceMasked: options.isInstanceMasked }),
            processes: this.#processes,
            ...(options.resolveInstancePolicy === undefined
                ? {}
                : { resolveInstancePolicy: options.resolveInstancePolicy }),
            resolveInvocationToken: (token) =>
                this.#invocations.resolveToken(token),
            ...(options.secrets === undefined
                ? {}
                : { secrets: options.secrets }),
            send: (message) => this.#send(message),
            ...(options.services === undefined
                ? {}
                : { services: options.services }),
            sessions: this.#sessions,
            toolCallHistory: options.toolCallHistory,
            workerProcesses: this.#workerProcesses,
        });
        this.#invocations = new SandboxInvocationTracker({
            invocationAbortGraceMs:
                options.invocationAbortGraceMs ??
                DEFAULT_INVOCATION_ABORT_GRACE_MS,
            onActivity: () => this.#watchdog.wakeMemoryWatch(),
            onFault: (error) => this.#fault(error),
            send: (message) => this.#send(message),
        });
        this.#watchdog = new SandboxWatchdog({
            externalMemoryLimitBytes,
            getHeapStatistics: () => this.#worker.getHeapStatistics(),
            hasPendingInvocations: () => this.#invocations.size > 0,
            healthCheckIntervalMs,
            healthCheckTimeoutMs,
            isActive: () =>
                !this.#readySettled ||
                this.#invocations.size > 0 ||
                this.#capabilityControllers.size > 0,
            isReady: () => this.#readySettled,
            isStopped: () => this.#closing || this.#faulted !== undefined,
            memoryWatchIntervalMs,
            onFault: (error) => this.#fault(error),
            sendHealthPing: (id) => this.#send({ id, type: "healthPing" }),
        });

        const { port, ready, worker } = this.#initialize(options);
        this.#port = port;
        this.#worker = worker;
        this.#ready = ready;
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
                options,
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

    #initialize(options: ExtensionSandboxHostOptions): {
        port: MessagePort;
        ready: Promise<ExtensionSandboxReadyDescriptor>;
        worker: Worker;
    } {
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
        const port = channel.port1;
        let worker: Worker | undefined;
        let ready: Promise<ExtensionSandboxReadyDescriptor> | undefined;
        try {
            this.#configUnsubscribe = this.#config?.onChange((change) =>
                this.#send({ change, type: "configChange" }),
            );
            this.#configCoreUnsubscribe = this.#configCore?.onChange((change) =>
                this.#send({ change, type: "configCoreChange" }),
            );
            worker = factory(sandboxWorkerModuleUrl(), {
                env: { ...process.env, ESBUILD_WORKER_THREADS: "0" },
                execArgv: extensionSandboxExecArgv(),
                resourceLimits:
                    options.resourceLimits ??
                    DEFAULT_EXTENSION_SANDBOX_RESOURCE_LIMITS,
                workerData,
            });
            ready = new Promise<ExtensionSandboxReadyDescriptor>(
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
                    const onReady = (
                        message: ExtensionSandboxToHostMessage,
                    ) => {
                        if (message.type === "ready") {
                            if (this.#readyTimer !== undefined) {
                                clearTimeout(this.#readyTimer);
                            }
                            this.#readyTimer = undefined;
                            port.off("message", onReady);
                            this.#readySettled = true;
                            this.#readyReject = undefined;
                            this.#watchdog.scheduleHealthCheck();
                            resolve(message.descriptor);
                            return;
                        }
                        if (message.type === "initError") {
                            if (this.#readyTimer !== undefined) {
                                clearTimeout(this.#readyTimer);
                            }
                            this.#readyTimer = undefined;
                            port.off("message", onReady);
                            this.#readySettled = true;
                            const error = deserializeSandboxError(
                                message.error,
                            );
                            this.#readyReject = undefined;
                            reject(error);
                            this.#fault(error);
                        }
                    };
                    port.on("message", onReady);
                },
            );
            port.on("message", (message: ExtensionSandboxToHostMessage) => {
                void this.#accept(message).catch((error: unknown) =>
                    this.#fault(toError(error)),
                );
            });
            port.start();
            worker.on("error", (error) => this.#fault(error));
            worker.once("online", () => {
                this.#watchdog.markWorkerOnline();
            });
            worker.on("exit", (code) => {
                if (!this.#closing && this.#faulted === undefined) {
                    this.#fault(
                        new Error(
                            `Extension sandbox worker exited unexpectedly with code ${code}.`,
                        ),
                    );
                }
            });
            worker.postMessage(
                { port: channel.port2, type: "extensionSandboxBootstrap" },
                [channel.port2],
            );
            return { port, ready, worker };
        } catch (error) {
            const failures: unknown[] = [error];
            this.#closing = true;
            if (this.#readyTimer !== undefined) clearTimeout(this.#readyTimer);
            this.#watchdog.stop();
            this.#readyReject?.(toError(error));
            void ready?.catch(() => undefined);
            for (const unsubscribe of [
                this.#configUnsubscribe,
                this.#configCoreUnsubscribe,
            ]) {
                try {
                    unsubscribe?.();
                } catch (cleanupError) {
                    failures.push(cleanupError);
                }
            }
            port.close();
            channel.port2.close();
            void worker?.terminate().catch((cleanupError) => {
                this.#logger.error(
                    "Extension sandbox construction cleanup failed.",
                    {
                        message: toError(cleanupError).message,
                    },
                );
            });
            if (failures.length > 1) {
                throw new AggregateError(
                    failures,
                    "Extension sandbox construction failed and cleanup was incomplete.",
                );
            }
            throw error;
        }
    }

    async #accept(message: ExtensionSandboxToHostMessage): Promise<void> {
        switch (message.type) {
            case "ready":
            case "initError":
                return;
            case "runtimeFault":
                this.#fault(deserializeSandboxError(message.error));
                return;
            case "invokeResult":
                this.#invocations.resolve(message.id, message.value);
                return;
            case "invokeError":
                this.#invocations.reject(
                    message.id,
                    deserializeSandboxError(message.error),
                );
                return;
            case "healthPong":
                this.#watchdog.handleHealthPong(message.id);
                return;
            case "capabilityRequest":
                if (
                    this.#faulted !== undefined ||
                    this.#closing ||
                    this.#sessions.closing ||
                    this.#workerProcesses.closing
                ) {
                    return;
                }
                await this.#executeCapability(
                    message.id,
                    message.operation,
                    message.input,
                    message.invocationToken,
                );
                return;
            case "capabilityCancel":
                this.#capabilityControllers
                    .get(message.id)
                    ?.abort(deserializeSandboxError(message.error));
                return;
            case "interfaceRequest": {
                const interfacePort = this.#invocations.interfacePort(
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
        operation: SandboxCapabilityOp,
        input: unknown,
        invocationToken?: string,
    ): Promise<void> {
        const controller = new AbortController();
        this.#capabilityControllers.set(id, controller);
        this.#watchdog.wakeMemoryWatch();
        try {
            const value = await this.#dispatcher.dispatch(
                id,
                operation,
                input,
                controller.signal,
                invocationToken,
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

    async #invoke(
        operation: ExtensionSandboxInvokeOperation,
        options: ExtensionPointSandboxInvokeOptions = {},
    ): Promise<unknown> {
        await this.#ready;
        if (this.#faulted !== undefined) throw this.#faulted;
        if (this.#closing) throw new Error("Extension sandbox is closing.");
        return await this.#invocations.invoke(operation, options);
    }

    async #invokeHostCallback(
        operation: ExtensionSandboxInvokeOperation,
        label: string,
        options: ExtensionPointSandboxInvokeOptions,
    ): Promise<unknown> {
        let timer: NodeJS.Timeout | undefined;
        try {
            return await Promise.race([
                this.#invoke(operation, options),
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
        this.#watchdog.stop();
        if (!this.#readySettled) {
            this.#readySettled = true;
            if (this.#readyTimer !== undefined) clearTimeout(this.#readyTimer);
            this.#readyTimer = undefined;
            this.#readyReject?.(error);
            this.#readyReject = undefined;
        }
        this.#invocations.failAll(error);
        for (const controller of this.#capabilityControllers.values()) {
            controller.abort(error);
        }
        this.#capabilityControllers.clear();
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
        void this.#workerProcesses
            .closeAll()
            .catch((cleanupError: unknown) => {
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
        this.#watchdog.stop();
        this.#port.close();
        this.#worker.unref();
        const termination = this.#worker.terminate().then(
            () => undefined,
            () => undefined,
        );
        await Promise.race([termination, delay(WORKER_TERMINATE_WAIT_MS)]);
    }
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

function positiveMegabytes(value: number, label: string): number {
    if (!Number.isFinite(value) || value <= 0) {
        throw new RangeError(`${label} must be greater than zero.`);
    }
    return value;
}

function positiveMilliseconds(value: number, label: string): number {
    if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
        throw new RangeError(`${label} must be a positive integer.`);
    }
    return value;
}

async function delay(ms: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
}
