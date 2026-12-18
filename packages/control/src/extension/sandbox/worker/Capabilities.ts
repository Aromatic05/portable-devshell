import { Input } from "@portable-devshell/shared";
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
import type {
    ExtensionObjectCapability,
    ExtensionObjectInvokeInput,
} from "@portable-devshell/extension/object";
import type { ExtensionSecretCapability } from "@portable-devshell/extension/secret";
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
import type { SandboxCapabilityRequester, SandboxWorkerOpenInput } from "../bridge/Protocol.js";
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
    const configCoreListeners = new Set<(change: ExtensionConfigChange) => void>();
    const workerSessionClosures = new Map<string, () => void>();
    const request = options.requestCapability;

    const capabilities: ExtensionCapabilities = projectExtensionCapabilities(
        options.declaredCapabilities,
        {
            artifacts: () => createArtifactCapability(request),
            assets: () => createAssetCapability(request),
            configCore: () => createConfigClient("configCore", request, configCoreListeners),
            contextObserve: () =>
                Object.freeze({
                    list: async (query?: ExtensionContextQuery) =>
                        await request("contextObserve.list", query),
                }) as ExtensionContextObserveCapability,
            database: () => createSandboxDatabaseCapability(request),
            instanceEventPublish: () => createInstanceEventPublishCapability(request),
            instanceManage: () => createInstanceManageCapability(request),
            instanceObserve: () => createInstanceObserveCapability(request),
            objects: () => createObjectCapability(request),
            processes: () => options.processRuntime.createCapability(request),
            secrets: () => createSecretCapability(request),
            toolCallHistory: () => createToolCallHistoryCapability(request),
            workerDelegate: () =>
                createWorkerCapability("workerDelegate", request, workerSessionClosures),
            workerExecute: () =>
                createWorkerCapability("workerExecute", request, workerSessionClosures),
            workerProcesses: () => createWorkerProcessCapability(request),
        },
    );

    const config = options.hasConfig
        ? createConfigClient("config", request, configListeners)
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

function createConfigClient(
    prefix: "config" | "configCore",
    request: SandboxCapabilityRequester,
    listeners: Set<(change: ExtensionConfigChange) => void>,
): ExtensionConfig & ExtensionCoreConfigCapability {
    return Object.freeze({
        get: async (path: string) => await request(`${prefix}.get`, { path }),
        onChange: (listener: (change: ExtensionConfigChange) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        update: async (patch: Readonly<Record<string, ExtensionJsonValue>>) => {
            await request(`${prefix}.update`, { ...patch });
        },
    });
}

function createArtifactCapability(
    request: SandboxCapabilityRequester,
): ExtensionArtifactCapability {
    return Object.freeze({
        commitDirectory: async (input: ExtensionArtifactDirectoryCommitInput) =>
            await request("artifacts.commitDirectory", {
                ...input,
                ...(input.entries === undefined
                    ? {}
                    : { entries: input.entries.map((entry) => ({ ...entry })) }),
            }),
        inspectDirectory: async (instance: string, artifactId: string) =>
            await request("artifacts.inspectDirectory", { artifactId, instance }),
        listDirectories: async (instance: string) =>
            await request("artifacts.listDirectories", { instance }),
        retainText: async (instance: string, text: string) =>
            await request("artifacts.retainText", { instance, text }),
        cancelTransfer: async (transferId: string) =>
            await request("artifacts.cancelTransfer", { transferId }),
        createShare: async (input: ExtensionArtifactShareInput) =>
            await request("artifacts.createShare", { ...input, source: { ...input.source } }),
        getTransfer: async (transferId: string) =>
            await request("artifacts.getTransfer", { transferId }),
        listShares: async () => await request("artifacts.listShares"),
        listTransfers: async () => await request("artifacts.listTransfers"),
        revokeShare: async (shareId: string) => await request("artifacts.revokeShare", { shareId }),
        startTransfer: async (input: ExtensionArtifactTransferInput) =>
            await request("artifacts.startTransfer", {
                ...input,
                source: { ...input.source },
                target: { ...input.target },
            }),
        waitForTransfer: async (transferId: string) =>
            await request("artifacts.waitForTransfer", { transferId }),
    });
}

function createSecretCapability(request: SandboxCapabilityRequester): ExtensionSecretCapability {
    return Object.freeze({
        get: async (key: string) => await request("secrets.get", { key }),
        has: async (key: string) => await request("secrets.has", { key }),
        list: async () => await request("secrets.list"),
    });
}

function createObjectCapability(request: SandboxCapabilityRequester): ExtensionObjectCapability {
    return Object.freeze({
        has: async (path: string, method?: string) =>
            await request("objects.has", { ...(method === undefined ? {} : { method }), path }),
        invoke: async (input: ExtensionObjectInvokeInput) => {
            const context =
                input.context === undefined
                    ? undefined
                    : {
                          ...(input.context.allowedExtensions === undefined
                              ? {}
                              : { allowedExtensions: [...input.context.allowedExtensions] }),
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
            return await request(
                "objects.invoke",
                {
                    ...(context === undefined ? {} : { context }),
                    ...(input.input === undefined ? {} : { input: input.input }),
                    method: input.method,
                    path: input.path,
                },
                input.context?.signal === undefined ? undefined : { signal: input.context.signal },
            );
        },
    });
}

function createInstanceManageCapability(
    request: SandboxCapabilityRequester,
): ExtensionInstanceManageCapability {
    return Object.freeze({
        create: async (draft: ExtensionJsonValue) =>
            await request("instanceManage.create", { draft }),
        createSchema: async () => await request("instanceManage.createSchema"),
        delete: async (name: string) => {
            await request("instanceManage.delete", { name });
        },
        disable: async (name: string) => {
            await request("instanceManage.disable", { name });
        },
        enable: async (name: string) => {
            await request("instanceManage.enable", { name });
        },
        start: async (name: string) => await request("instanceManage.start", { name }),
        stop: async (name: string) => await request("instanceManage.stop", { name }),
        validateCreate: async (draft: ExtensionJsonValue) =>
            await request("instanceManage.validateCreate", { draft }),
    });
}

function createInstanceObserveCapability(
    request: SandboxCapabilityRequester,
): ExtensionInstanceObserveCapability {
    return Object.freeze({
        list: async () => await request("instanceObserve.list"),
        listEnvs: async () => await request("instanceObserve.listEnvs"),
        resolveEnv: async (instance: string, workspace: string) =>
            (await request("instanceObserve.resolveEnv", { instance, workspace })) ?? undefined,
        readLogs: async (name: string, query?: ExtensionInstanceLogQuery) =>
            await request("instanceObserve.readLogs", {
                name,
                ...(query === undefined ? {} : { query: { ...query } }),
            }),
        refresh: async (name: string) => await request("instanceObserve.refresh", { name }),
        snapshot: async (name: string) => await request("instanceObserve.snapshot", { name }),
        watchEvents: async (name: string, watch: ExtensionInstanceEventWatch) => {
            const deliveryAbort = new AbortController();
            const signal = AbortSignal.any([watch.signal, deliveryAbort.signal]);
            let delivery = Promise.resolve();
            let deliveryFailure: Error | undefined;
            try {
                await request(
                    "instanceObserve.watchEvents",
                    {
                        ...(watch.eventTypes === undefined
                            ? {}
                            : { eventTypes: [...watch.eventTypes] }),
                        fromSeq: watch.fromSeq,
                        seed: watch.onSeed !== undefined,
                        name,
                    },
                    {
                        onProgress: (progress) => {
                            delivery = delivery
                                .then(async () => {
                                    await deliverInstanceWatchProgress(watch, progress);
                                })
                                .catch((error: unknown) => {
                                    deliveryFailure ??=
                                        error instanceof Error ? error : new Error(String(error));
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
    request: SandboxCapabilityRequester,
): ExtensionInstanceEventPublishCapability {
    return Object.freeze({
        appendEvent: async (name: string, type: string, data?: ExtensionJsonValue) => {
            await request("instanceEventPublish.appendEvent", {
                ...(data === undefined ? {} : { data }),
                name,
                type,
            });
        },
    });
}

function createToolCallHistoryCapability(
    request: SandboxCapabilityRequester,
): ToolCallHistoryCapability {
    return Object.freeze({
        listInstances: async () => await request("toolCallHistory.listInstances"),
        read: async (instance: string, query?: ToolCallHistoryQuery) =>
            await request("toolCallHistory.read", {
                instance,
                ...(query === undefined ? {} : { query }),
            }),
    });
}

function createAssetCapability(request: SandboxCapabilityRequester): ExtensionAssetCapability {
    return Object.freeze({
        installBundle: async (sourcePath: string) =>
            await request("assets.installBundle", { sourcePath }),
        installDirectory: async (sourcePath: string) =>
            await request("assets.installDirectory", { sourcePath }),
        listBundles: async () => await request("assets.listBundles"),
        projectBundle: async (input: ExtensionAssetProjectionInput) =>
            await request(
                "assets.projectBundle",
                {
                    generation: input.generation,
                    ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
                    target: { ...input.target },
                },
                { signal: input.signal },
            ),
        removeBundle: async (generation: string) => {
            await request("assets.removeBundle", { generation });
        },
        resolveBundle: async (generation: string) =>
            await request("assets.resolveBundle", { generation }),
    });
}

function createWorkerCapability(
    capability: "workerDelegate" | "workerExecute",
    request: SandboxCapabilityRequester,
    workerSessionClosures: Map<string, () => void>,
): ExtensionWorkerCapability {
    return Object.freeze({
        openSession: async (input: SandboxWorkerOpenInput): Promise<ExtensionWorkerSession> => {
            const opened = await request(`${capability}.openSession`, { ...input });
            const tools = opened.tools.map((tool) => Object.freeze({ ...tool }));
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
                    : { modelExtensions: Object.freeze([...opened.modelExtensions]) }),
                ...(opened.remoteAccess === undefined ? {} : { remoteAccess: opened.remoteAccess }),
                workspace: opened.workspace,
                callTool: async (toolName, toolInput, options = {}) =>
                    await request(
                        `${capability}.callTool`,
                        {
                            input: toolInput,
                            ...(options.operationId === undefined
                                ? {}
                                : { operationId: options.operationId }),
                            sessionId: opened.sessionId,
                            toolName,
                        },
                        { onProgress: options.onProgress, signal: options.signal },
                    ),
                close: async () => {
                    if (closed) return;
                    closed = true;
                    try {
                        await request(`${capability}.closeSession`, {
                            sessionId: opened.sessionId,
                        });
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
    request: SandboxCapabilityRequester,
): ExtensionWorkerProcessCapability {
    return {
        async start(input, signal) {
            const processId = await request("workerProcesses.start", input, { signal });
            return {
                async read() {
                    const result = await request("workerProcesses.read", { processId });
                    return typeof result === "string" ? Buffer.from(result, "base64") : undefined;
                },
                async write(bytes) {
                    await request("workerProcesses.write", {
                        data: Buffer.from(bytes).toString("base64"),
                        processId,
                    });
                },
                async finish() {
                    await request("workerProcesses.finish", { processId });
                },
                async close() {
                    await request("workerProcesses.close", { processId });
                },
            };
        },
    };
}

async function deliverInstanceWatchProgress(
    watch: ExtensionInstanceEventWatch,
    progress: ExtensionJsonValue,
): Promise<void> {
    if (!Input.isRecord(progress)) {
        throw new TypeError("Extension sandbox Instance watch progress must be an object.");
    }
    if (progress.kind === "seed") {
        const seed = progress.seed;
        if (
            !Input.isRecord(seed) ||
            !Array.isArray(seed.events) ||
            typeof seed.lastSeq !== "number" ||
            !Number.isSafeInteger(seed.lastSeq) ||
            seed.lastSeq < 0
        ) {
            throw new TypeError("Extension sandbox Instance watch seed is invalid.");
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
            !Input.isRecord(gap) ||
            !Number.isSafeInteger(gap.lastSeq) ||
            !Number.isSafeInteger(gap.nextSeq)
        ) {
            throw new TypeError("Extension sandbox Instance watch gap is invalid.");
        }
        await watch.onGap?.({ lastSeq: gap.lastSeq as number, nextSeq: gap.nextSeq as number });
        return;
    }
    throw new TypeError("Extension sandbox Instance watch progress kind is invalid.");
}

function readInstanceWatchEvent(value: ExtensionJsonValue | undefined): ExtensionInstanceEvent {
    if (
        !Input.isRecord(value) ||
        typeof value.at !== "string" ||
        typeof value.instanceName !== "string" ||
        typeof value.seq !== "number" ||
        !Number.isSafeInteger(value.seq) ||
        value.seq < 0 ||
        typeof value.type !== "string"
    ) {
        throw new TypeError("Extension sandbox Instance watch event is invalid.");
    }
    return {
        at: value.at,
        ...(value.data === undefined ? {} : { data: value.data }),
        instanceName: value.instanceName,
        seq: value.seq,
        type: value.type,
    };
}
