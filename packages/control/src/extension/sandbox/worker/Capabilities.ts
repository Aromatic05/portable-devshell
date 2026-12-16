import type {
    ExtensionCapabilities,
    ExtensionCapability,
    ExtensionConfig,
    ExtensionConfigChange,
    ExtensionJsonValue,
} from "@portable-devshell/extension";
import type {
    ExtensionArtifactCapability,
    ExtensionArtifactDirectoryCommitInput,
    ExtensionArtifactShareInput,
    ExtensionArtifactTransferInput,
} from "@portable-devshell/extension/artifact";
import type {
    ExtensionAssetCapability,
    ExtensionAssetProjectionInput,
} from "@portable-devshell/extension/asset";
import type { ExtensionCoreConfigCapability } from "@portable-devshell/extension/config";
import type {
    ExtensionContextObserveCapability,
    ExtensionContextQuery,
} from "@portable-devshell/extension/context";
import type {
    ExtensionInstanceEvent,
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceEventWatch,
    ExtensionInstanceLogQuery,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
} from "@portable-devshell/extension/instance";
import type { ExtensionSecretCapability } from "@portable-devshell/extension/secret";
import type {
    ExtensionServiceCallInput,
    ExtensionServiceCapability,
} from "@portable-devshell/extension/service";
import type {
    ToolCallHistoryCapability,
    ToolCallHistoryQuery,
} from "@portable-devshell/extension/toolcall";
import type {
    ExtensionWorkerCapability,
    ExtensionWorkerProcessCapability,
    ExtensionWorkerSession,
} from "@portable-devshell/extension/worker";

import { projectExtensionCapabilities } from "../../api/cap/Projection.js";
import type {
    SandboxArtifactShareInput,
    SandboxArtifactTransferInput,
    SandboxAssetProjectInput,
    SandboxCapabilityRequester,
    SandboxConfigGetInput,
    SandboxConfigUpdateInput,
    SandboxInstanceCreateInput,
    SandboxInstanceEventPublishInput,
    SandboxInstanceNameInput,
    SandboxInstanceReadLogsInput,
    SandboxInstanceWatchInput,
    SandboxToolCallHistoryReadInput,
    SandboxWorkerCallInput,
    SandboxWorkerCloseInput,
    SandboxWorkerOpenInput,
} from "../bridge/Protocol.js";
import { createSandboxDatabaseCapability } from "../Database.js";
import type { SandboxProcessRuntimeManager } from "./ProcessRuntime.js";

export interface SandboxWorkerCapabilityClients {
    readonly capabilities: ExtensionCapabilities;
    readonly config?: ExtensionConfig;
    handleConfigChange(change: ExtensionConfigChange): void;
    handleConfigCoreChange(change: ExtensionConfigChange): void;
    handleWorkerSessionClosed(sessionId: string): void;
}

export function createSandboxWorkerCapabilityClients(options: {
    declaredCapabilities: readonly ExtensionCapability[];
    hasConfig: boolean;
    processRuntime: SandboxProcessRuntimeManager;
    requestCapability: SandboxCapabilityRequester;
}): SandboxWorkerCapabilityClients {
    const configListeners = new Set<(change: ExtensionConfigChange) => void>();
    const configCoreListeners = new Set<
        (change: ExtensionConfigChange) => void
    >();
    const workerSessionClosures = new Map<string, () => void>();
    const request = options.requestCapability;

    const capabilities: ExtensionCapabilities = projectExtensionCapabilities(
        options.declaredCapabilities,
        {
            artifacts: () => createArtifactCapability(request),
            assets: () => createAssetCapability(request),
            configCore: () =>
                createCoreConfigCapability(request, configCoreListeners),
            contextObserve: () => createContextObserveCapability(request),
            database: () => createSandboxDatabaseCapability(request),
            instanceEventPublish: () =>
                createInstanceEventPublishCapability(request),
            instanceManage: () => createInstanceManageCapability(request),
            instanceObserve: () => createInstanceObserveCapability(request),
            processes: () => options.processRuntime.createCapability(request),
            secrets: () => createSecretCapability(request),
            services: () => createServiceCapability(request),
            toolCallHistory: () => createToolCallHistoryCapability(request),
            workerDelegate: () =>
                createWorkerCapability(
                    "workerDelegate",
                    request,
                    workerSessionClosures,
                ),
            workerExecute: () =>
                createWorkerCapability(
                    "workerExecute",
                    request,
                    workerSessionClosures,
                ),
            workerProcesses: () => createWorkerProcessCapability(request),
        },
    );

    const config = options.hasConfig
        ? createConfig(request, configListeners)
        : undefined;

    return {
        capabilities,
        ...(config === undefined ? {} : { config }),
        handleConfigChange(change) {
            for (const listener of [...configListeners]) listener(change);
        },
        handleConfigCoreChange(change) {
            for (const listener of [...configCoreListeners]) listener(change);
        },
        handleWorkerSessionClosed(sessionId) {
            const close = workerSessionClosures.get(sessionId);
            if (close === undefined) return;
            workerSessionClosures.delete(sessionId);
            close();
        },
    };
}

function createConfig(
    requestCapability: SandboxCapabilityRequester,
    listeners: Set<(change: ExtensionConfigChange) => void>,
): ExtensionConfig {
    return Object.freeze({
        get: async (path: string) =>
            await requestCapability("config.get", {
                path,
            } satisfies SandboxConfigGetInput),
        onChange: (listener: (change: ExtensionConfigChange) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        update: async (patch: Readonly<Record<string, ExtensionJsonValue>>) => {
            await requestCapability("config.update", {
                ...patch,
            } satisfies SandboxConfigUpdateInput);
        },
    });
}

function createCoreConfigCapability(
    requestCapability: SandboxCapabilityRequester,
    listeners: Set<(change: ExtensionConfigChange) => void>,
): ExtensionCoreConfigCapability {
    return Object.freeze({
        get: async (path: string) =>
            await requestCapability("configCore.get", {
                path,
            } satisfies SandboxConfigGetInput),
        onChange: (listener: (change: ExtensionConfigChange) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        update: async (patch: Readonly<Record<string, ExtensionJsonValue>>) => {
            await requestCapability("configCore.update", {
                ...patch,
            } satisfies SandboxConfigUpdateInput);
        },
    });
}

function createArtifactCapability(
    requestCapability: SandboxCapabilityRequester,
): ExtensionArtifactCapability {
    return Object.freeze({
        commitDirectory: async (input: ExtensionArtifactDirectoryCommitInput) =>
            await requestCapability("artifacts.commitDirectory", {
                ...input,
                ...(input.entries === undefined
                    ? {}
                    : { entries: input.entries.map((entry) => ({ ...entry })) }),
            }),
        inspectDirectory: async (instance: string, artifactId: string) =>
            await requestCapability("artifacts.inspectDirectory", {
                artifactId,
                instance,
            }),
        listDirectories: async (instance: string) =>
            await requestCapability("artifacts.listDirectories", { instance }),
        retainText: async (instance: string, text: string) =>
            await requestCapability("artifacts.retainText", { instance, text }),
        cancelTransfer: async (transferId: string) =>
            await requestCapability("artifacts.cancelTransfer", { transferId }),
        createShare: async (input: ExtensionArtifactShareInput) =>
            await requestCapability("artifacts.createShare", {
                ...input,
                source: { ...input.source },
            } satisfies SandboxArtifactShareInput),
        getTransfer: async (transferId: string) =>
            await requestCapability("artifacts.getTransfer", { transferId }),
        listShares: async () => await requestCapability("artifacts.listShares"),
        listTransfers: async () =>
            await requestCapability("artifacts.listTransfers"),
        revokeShare: async (shareId: string) =>
            await requestCapability("artifacts.revokeShare", { shareId }),
        startTransfer: async (input: ExtensionArtifactTransferInput) =>
            await requestCapability("artifacts.startTransfer", {
                ...input,
                source: { ...input.source },
                target: { ...input.target },
            } satisfies SandboxArtifactTransferInput),
        waitForTransfer: async (transferId: string) =>
            await requestCapability("artifacts.waitForTransfer", {
                transferId,
            }),
    });
}

function createSecretCapability(
    requestCapability: SandboxCapabilityRequester,
): ExtensionSecretCapability {
    return Object.freeze({
        get: async (key: string) =>
            await requestCapability("secrets.get", { key }),
        has: async (key: string) =>
            await requestCapability("secrets.has", { key }),
        list: async () => await requestCapability("secrets.list"),
    });
}

function createServiceCapability(
    requestCapability: SandboxCapabilityRequester,
): ExtensionServiceCapability {
    return Object.freeze({
        call: async (input: ExtensionServiceCallInput) => {
            // Privilege elevation fields (localOwner) are NEVER forwarded from the
            // sandbox isolate; allowedExtensions is sent only as a voluntary
            // attenuation hint that the Host intersects with invocationToken scope.
            const context =
                input.context === undefined
                    ? undefined
                    : {
                          ...(input.context.allowedExtensions === undefined
                              ? {}
                              : {
                                    allowedExtensions: [
                                        ...input.context.allowedExtensions,
                                    ],
                                }),
                          ...(input.context.ctxId === undefined
                              ? {}
                              : { ctxId: input.context.ctxId }),
                          ...(input.context.instance === undefined
                              ? {}
                              : { instance: input.context.instance }),
                          ...(input.context.requestId === undefined
                              ? {}
                              : { requestId: input.context.requestId }),
                          ...(input.context.workspace === undefined
                              ? {}
                              : { workspace: input.context.workspace }),
                      };
            return await requestCapability(
                "services.call",
                {
                    ...(context === undefined ? {} : { context }),
                    ...(input.input === undefined ? {} : { input: input.input }),
                    operation: input.operation,
                    serviceId: input.serviceId,
                },
                input.context?.signal === undefined
                    ? undefined
                    : { signal: input.context.signal },
            );
        },
        has: async (serviceId: string) =>
            await requestCapability("services.has", { serviceId }),
        list: async (extensionId?: string) =>
            await requestCapability(
                "services.list",
                extensionId === undefined ? undefined : { extensionId },
            ),
    });
}

function createInstanceManageCapability(
    requestCapability: SandboxCapabilityRequester,
): ExtensionInstanceManageCapability {
    const nameInput = (name: string): SandboxInstanceNameInput => ({ name });
    return Object.freeze({
        create: async (draft: ExtensionJsonValue) =>
            await requestCapability("instanceManage.create", {
                draft,
            } satisfies SandboxInstanceCreateInput),
        createSchema: async () =>
            await requestCapability("instanceManage.createSchema"),
        delete: async (name: string) => {
            await requestCapability("instanceManage.delete", nameInput(name));
        },
        disable: async (name: string) => {
            await requestCapability("instanceManage.disable", nameInput(name));
        },
        enable: async (name: string) => {
            await requestCapability("instanceManage.enable", nameInput(name));
        },
        start: async (name: string) =>
            await requestCapability("instanceManage.start", nameInput(name)),
        stop: async (name: string) =>
            await requestCapability("instanceManage.stop", nameInput(name)),
        validateCreate: async (draft: ExtensionJsonValue) =>
            await requestCapability("instanceManage.validateCreate", {
                draft,
            } satisfies SandboxInstanceCreateInput),
    });
}

function createInstanceObserveCapability(
    requestCapability: SandboxCapabilityRequester,
): ExtensionInstanceObserveCapability {
    const nameInput = (name: string): SandboxInstanceNameInput => ({ name });
    return Object.freeze({
        list: async () => await requestCapability("instanceObserve.list"),
        listEnvs: async () => await requestCapability("instanceObserve.listEnvs"),
        resolveEnv: async (instance: string, workspace: string) =>
            (await requestCapability("instanceObserve.resolveEnv", {
                instance,
                workspace,
            })) ?? undefined,
        readLogs: async (name: string, query?: ExtensionInstanceLogQuery) =>
            await requestCapability("instanceObserve.readLogs", {
                name,
                ...(query === undefined ? {} : { query: { ...query } }),
            } satisfies SandboxInstanceReadLogsInput),
        refresh: async (name: string) =>
            await requestCapability("instanceObserve.refresh", nameInput(name)),
        snapshot: async (name: string) =>
            await requestCapability(
                "instanceObserve.snapshot",
                nameInput(name),
            ),
        watchEvents: async (
            name: string,
            watch: ExtensionInstanceEventWatch,
        ) => {
            const deliveryAbort = new AbortController();
            const signal = AbortSignal.any([
                watch.signal,
                deliveryAbort.signal,
            ]);
            let delivery = Promise.resolve();
            let deliveryFailure: Error | undefined;
            try {
                await requestCapability(
                    "instanceObserve.watchEvents",
                    {
                        ...(watch.eventTypes === undefined
                            ? {}
                            : { eventTypes: [...watch.eventTypes] }),
                        fromSeq: watch.fromSeq,
                        seed: watch.onSeed !== undefined,
                        name,
                    } satisfies SandboxInstanceWatchInput,
                    {
                        onProgress: (progress) => {
                            delivery = delivery
                                .then(async () => {
                                    await deliverInstanceWatchProgress(
                                        watch,
                                        progress,
                                    );
                                })
                                .catch((error: unknown) => {
                                    deliveryFailure ??=
                                        error instanceof Error
                                            ? error
                                            : new Error(String(error));
                                    deliveryAbort.abort(deliveryFailure);
                                });
                        },
                        signal,
                    },
                );
            } catch (error) {
                await delivery;
                if (deliveryFailure !== undefined) throw deliveryFailure;
                throw error;
            }
            await delivery;
            if (deliveryFailure !== undefined) throw deliveryFailure;
        },
    });
}

function createInstanceEventPublishCapability(
    requestCapability: SandboxCapabilityRequester,
): ExtensionInstanceEventPublishCapability {
    return Object.freeze({
        appendEvent: async (
            name: string,
            type: string,
            data?: ExtensionJsonValue,
        ) => {
            await requestCapability("instanceEventPublish.appendEvent", {
                ...(data === undefined ? {} : { data }),
                name,
                type,
            } satisfies SandboxInstanceEventPublishInput);
        },
    });
}

function createContextObserveCapability(
    requestCapability: SandboxCapabilityRequester,
): ExtensionContextObserveCapability {
    return Object.freeze({
        list: async (query?: ExtensionContextQuery) =>
            await requestCapability("contextObserve.list", query),
    });
}

function createToolCallHistoryCapability(
    requestCapability: SandboxCapabilityRequester,
): ToolCallHistoryCapability {
    return Object.freeze({
        listInstances: async () =>
            await requestCapability("toolCallHistory.listInstances"),
        read: async (instance: string, query?: ToolCallHistoryQuery) =>
            await requestCapability("toolCallHistory.read", {
                instance,
                ...(query === undefined ? {} : { query }),
            } satisfies SandboxToolCallHistoryReadInput),
    });
}

function createAssetCapability(
    requestCapability: SandboxCapabilityRequester,
): ExtensionAssetCapability {
    return Object.freeze({
        installBundle: async (sourcePath: string) =>
            await requestCapability("assets.installBundle", { sourcePath }),
        installDirectory: async (sourcePath: string) =>
            await requestCapability("assets.installDirectory", { sourcePath }),
        listBundles: async () => await requestCapability("assets.listBundles"),
        projectBundle: async (input: ExtensionAssetProjectionInput) =>
            await requestCapability(
                "assets.projectBundle",
                {
                    generation: input.generation,
                    ...(input.overwrite === undefined
                        ? {}
                        : { overwrite: input.overwrite }),
                    target: { ...input.target },
                } satisfies SandboxAssetProjectInput,
                { signal: input.signal },
            ),
        removeBundle: async (generation: string) => {
            await requestCapability("assets.removeBundle", { generation });
        },
        resolveBundle: async (generation: string) =>
            await requestCapability("assets.resolveBundle", { generation }),
    });
}

function createWorkerCapability(
    capability: "workerDelegate" | "workerExecute",
    requestCapability: SandboxCapabilityRequester,
    workerSessionClosures: Map<string, () => void>,
): ExtensionWorkerCapability {
    return Object.freeze({
        openSession: async (
            input: SandboxWorkerOpenInput,
        ): Promise<ExtensionWorkerSession> => {
            const opened = await requestCapability(
                `${capability}.openSession`,
                { ...input },
            );
            const tools = opened.tools.map((tool) =>
                Object.freeze({ ...tool }),
            );
            let closed = false;
            let resolveClosed!: () => void;
            const closedPromise = new Promise<void>((resolve) => {
                resolveClosed = resolve;
            });
            workerSessionClosures.set(opened.sessionId, resolveClosed);
            const session: ExtensionWorkerSession = {
                closed: closedPromise,
                environment: Object.freeze({
                    ...opened.environment,
                    platform: Object.freeze({ ...opened.environment.platform }),
                }),
                instance: opened.instance,
                ...(opened.modelExtensions === undefined
                    ? {}
                    : {
                          modelExtensions: Object.freeze([
                              ...opened.modelExtensions,
                          ]),
                      }),
                ...(opened.remoteAccess === undefined
                    ? {}
                    : { remoteAccess: opened.remoteAccess }),
                workspace: opened.workspace,
                callTool: async (toolName, toolInput, options = {}) =>
                    await requestCapability(
                        `${capability}.callTool`,
                        {
                            input: toolInput,
                            ...(options.operationId === undefined
                                ? {}
                                : { operationId: options.operationId }),
                            sessionId: opened.sessionId,
                            toolName,
                        } satisfies SandboxWorkerCallInput,
                        {
                            onProgress: options.onProgress,
                            signal: options.signal,
                        },
                    ),
                close: async () => {
                    if (closed) return;
                    closed = true;
                    try {
                        await requestCapability(`${capability}.closeSession`, {
                            sessionId: opened.sessionId,
                        } satisfies SandboxWorkerCloseInput);
                    } finally {
                        workerSessionClosures.delete(opened.sessionId);
                        resolveClosed();
                    }
                },
                listTools: () => tools.map((tool) => ({ ...tool })),
            };
            return Object.freeze(session);
        },
    });
}

function createWorkerProcessCapability(
    requestCapability: SandboxCapabilityRequester,
): ExtensionWorkerProcessCapability {
    return {
        async start(input, signal) {
            const processId = await requestCapability(
                "workerProcesses.start",
                input,
                { signal },
            );
            return {
                async read() {
                    const result = await requestCapability(
                        "workerProcesses.read",
                        { processId },
                    );
                    return typeof result === "string"
                        ? Buffer.from(result, "base64")
                        : undefined;
                },
                async write(bytes) {
                    await requestCapability("workerProcesses.write", {
                        data: Buffer.from(bytes).toString("base64"),
                        processId,
                    });
                },
                async finish() {
                    await requestCapability("workerProcesses.finish", {
                        processId,
                    });
                },
                async close() {
                    await requestCapability("workerProcesses.close", {
                        processId,
                    });
                },
            };
        },
    };
}

async function deliverInstanceWatchProgress(
    watch: ExtensionInstanceEventWatch,
    progress: ExtensionJsonValue,
): Promise<void> {
    if (!isRecord(progress)) {
        throw new TypeError(
            "Extension sandbox Instance watch progress must be an object.",
        );
    }
    if (progress.kind === "seed") {
        const seed = progress.seed;
        if (
            !isRecord(seed) ||
            !Array.isArray(seed.events) ||
            typeof seed.lastSeq !== "number" ||
            !Number.isSafeInteger(seed.lastSeq) ||
            seed.lastSeq < 0
        ) {
            throw new TypeError(
                "Extension sandbox Instance watch seed is invalid.",
            );
        }
        await watch.onSeed?.({
            events: seed.events.map(readInstanceWatchEvent),
            lastSeq: seed.lastSeq,
        });
        return;
    }
    if (progress.kind === "event") {
        await watch.onEvent(readInstanceWatchEvent(progress.event));
        return;
    }
    if (progress.kind === "gap") {
        const gap = progress.gap;
        if (
            !isRecord(gap) ||
            !Number.isSafeInteger(gap.lastSeq) ||
            !Number.isSafeInteger(gap.nextSeq)
        ) {
            throw new TypeError(
                "Extension sandbox Instance watch gap is invalid.",
            );
        }
        await watch.onGap?.({
            lastSeq: gap.lastSeq as number,
            nextSeq: gap.nextSeq as number,
        });
        return;
    }
    throw new TypeError(
        "Extension sandbox Instance watch progress kind is invalid.",
    );
}

function readInstanceWatchEvent(
    value: ExtensionJsonValue | undefined,
): ExtensionInstanceEvent {
    if (
        !isRecord(value) ||
        typeof value.at !== "string" ||
        typeof value.instanceName !== "string" ||
        typeof value.seq !== "number" ||
        !Number.isSafeInteger(value.seq) ||
        value.seq < 0 ||
        typeof value.type !== "string"
    ) {
        throw new TypeError(
            "Extension sandbox Instance watch event is invalid.",
        );
    }
    return {
        at: value.at,
        ...(value.data === undefined ? {} : { data: value.data }),
        instanceName: value.instanceName,
        seq: value.seq,
        type: value.type,
    };
}

function isRecord(
    value: ExtensionJsonValue | undefined,
): value is Record<string, ExtensionJsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
