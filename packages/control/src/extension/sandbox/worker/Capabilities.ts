import { Input } from "@portable-devshell/shared";
import type {
    ExtensionCapabilities,
    ExtensionCapability,
    ExtensionConfig,
    ExtensionConfigChange,
    ExtensionJsonValue,
} from "@portable-devshell/extension";
import type { ExtensionArtifactCapability } from "@portable-devshell/extension/artifact";
import type { ExtensionAssetCapability } from "@portable-devshell/extension/asset";
import type { ExtensionCoreConfigCapability } from "@portable-devshell/extension/config";
import type { ExtensionContextObserveCapability } from "@portable-devshell/extension/context";
import type {
    ExtensionInstanceEvent,
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceEventWatch,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
} from "@portable-devshell/extension/instance";
import type { ExtensionObjectCapability } from "@portable-devshell/extension/object";
import type { ExtensionSecretCapability } from "@portable-devshell/extension/secret";
import type { ToolCallHistoryCapability } from "@portable-devshell/extension/toolcall";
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
            artifacts: () =>
                Object.freeze<ExtensionArtifactCapability>({
                    cancelTransfer: (transferId) =>
                        request("artifacts.cancelTransfer", { transferId }),
                    commitDirectory: (input) =>
                        request("artifacts.commitDirectory", {
                            ...input,
                            ...Input.compact({
                                entries: input.entries?.map((entry) => ({ ...entry })),
                            }),
                        }),
                    createShare: (input) =>
                        request("artifacts.createShare", { ...input, source: { ...input.source } }),
                    getTransfer: (transferId) => request("artifacts.getTransfer", { transferId }),
                    inspectDirectory: (instance, artifactId) =>
                        request("artifacts.inspectDirectory", { artifactId, instance }),
                    listDirectories: (instance) =>
                        request("artifacts.listDirectories", { instance }),
                    listShares: () => request("artifacts.listShares"),
                    listTransfers: () => request("artifacts.listTransfers"),
                    retainText: (instance, text) =>
                        request("artifacts.retainText", { instance, text }),
                    revokeShare: (shareId) => request("artifacts.revokeShare", { shareId }),
                    startTransfer: (input) =>
                        request("artifacts.startTransfer", {
                            ...input,
                            source: { ...input.source },
                            target: { ...input.target },
                        }),
                    waitForTransfer: (transferId) =>
                        request("artifacts.waitForTransfer", { transferId }),
                }),
            assets: () =>
                Object.freeze<ExtensionAssetCapability>({
                    installBundle: (sourcePath) => request("assets.installBundle", { sourcePath }),
                    installDirectory: (sourcePath) =>
                        request("assets.installDirectory", { sourcePath }),
                    listBundles: () => request("assets.listBundles"),
                    projectBundle: (input) =>
                        request(
                            "assets.projectBundle",
                            {
                                generation: input.generation,
                                ...Input.compact({ overwrite: input.overwrite }),
                                target: { ...input.target },
                            },
                            { signal: input.signal },
                        ),
                    removeBundle: (generation) => request("assets.removeBundle", { generation }),
                    resolveBundle: (generation) => request("assets.resolveBundle", { generation }),
                }),
            configCore: () => createConfigClient("configCore", request, configCoreListeners),
            contextObserve: () =>
                Object.freeze<ExtensionContextObserveCapability>({
                    list: (query) => request("contextObserve.list", query),
                }),
            database: () => createSandboxDatabaseCapability(request),
            instanceEventPublish: () =>
                Object.freeze<ExtensionInstanceEventPublishCapability>({
                    appendEvent: (name, type, data) =>
                        request("instanceEventPublish.appendEvent", {
                            ...Input.compact({ data }),
                            name,
                            type,
                        }),
                }),
            instanceManage: () =>
                Object.freeze<ExtensionInstanceManageCapability>({
                    create: (draft) => request("instanceManage.create", { draft }),
                    createSchema: () => request("instanceManage.createSchema"),
                    delete: (name) => request("instanceManage.delete", { name }),
                    disable: (name) => request("instanceManage.disable", { name }),
                    enable: (name) => request("instanceManage.enable", { name }),
                    start: (name) => request("instanceManage.start", { name }),
                    stop: (name) => request("instanceManage.stop", { name }),
                    validateCreate: (draft) => request("instanceManage.validateCreate", { draft }),
                }),
            instanceObserve: () => createInstanceObserveCapability(request),
            objects: () =>
                Object.freeze<ExtensionObjectCapability>({
                    has: (path, method) =>
                        request("objects.has", { ...Input.compact({ method }), path }),
                    invoke: (input) =>
                        request(
                            "objects.invoke",
                            {
                                ...Input.compact({
                                    context:
                                        input.context === undefined
                                            ? undefined
                                            : Input.compact({
                                                  allowedExtensions:
                                                      input.context.allowedExtensions === undefined
                                                          ? undefined
                                                          : [...input.context.allowedExtensions],
                                                  ctxId: input.context.ctxId,
                                                  instance: input.context.instance,
                                                  requestId: input.context.requestId,
                                                  workspace: input.context.workspace,
                                              }),
                                    input: input.input,
                                }),
                                method: input.method,
                                path: input.path,
                            },
                            input.context?.signal === undefined
                                ? undefined
                                : { signal: input.context.signal },
                        ),
                }),
            processes: () => options.processRuntime.createCapability(request),
            secrets: () =>
                Object.freeze<ExtensionSecretCapability>({
                    get: (key) => request("secrets.get", { key }),
                    has: (key) => request("secrets.has", { key }),
                    list: () => request("secrets.list"),
                }),
            toolCallHistory: () =>
                Object.freeze<ToolCallHistoryCapability>({
                    listInstances: () => request("toolCallHistory.listInstances"),
                    read: (instance, query) =>
                        request("toolCallHistory.read", { instance, ...Input.compact({ query }) }),
                }),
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
        ...Input.compact({ config }),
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
        get: (path: string) => request(`${prefix}.get`, { path }),
        onChange: (listener: (change: ExtensionConfigChange) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        update: (patch: Readonly<Record<string, ExtensionJsonValue>>) =>
            request(`${prefix}.update`, { ...patch }),
    });
}

function createInstanceObserveCapability(
    request: SandboxCapabilityRequester,
): ExtensionInstanceObserveCapability {
    return Object.freeze<ExtensionInstanceObserveCapability>({
        list: () => request("instanceObserve.list"),
        listEnvs: () => request("instanceObserve.listEnvs"),
        resolveEnv: async (instance, workspace) =>
            (await request("instanceObserve.resolveEnv", { instance, workspace })) ?? undefined,
        readLogs: (name, query) =>
            request("instanceObserve.readLogs", {
                name,
                ...Input.compact({ query: query === undefined ? undefined : { ...query } }),
            }),
        refresh: (name) => request("instanceObserve.refresh", { name }),
        snapshot: (name) => request("instanceObserve.snapshot", { name }),
        watchEvents: async (name, watch) => {
            const deliveryAbort = new AbortController();
            const signal = AbortSignal.any([watch.signal, deliveryAbort.signal]);
            let delivery = Promise.resolve();
            let deliveryFailure: Error | undefined;
            try {
                await request(
                    "instanceObserve.watchEvents",
                    {
                        ...Input.compact({
                            eventTypes:
                                watch.eventTypes === undefined ? undefined : [...watch.eventTypes],
                        }),
                        fromSeq: watch.fromSeq,
                        name,
                        seed: watch.onSeed !== undefined,
                    },
                    {
                        onProgress: (progress) => {
                            delivery = delivery
                                .then(() => deliverInstanceWatchProgress(watch, progress))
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
                ...Input.compact({
                    modelExtensions:
                        opened.modelExtensions === undefined
                            ? undefined
                            : Object.freeze([...opened.modelExtensions]),
                    remoteAccess: opened.remoteAccess,
                }),
                workspace: opened.workspace,
                callTool: (toolName, toolInput, options = {}) =>
                    request(
                        `${capability}.callTool`,
                        {
                            input: toolInput,
                            ...Input.compact({ operationId: options.operationId }),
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
                write: (bytes) =>
                    request("workerProcesses.write", {
                        data: Buffer.from(bytes).toString("base64"),
                        processId,
                    }),
                finish: () => request("workerProcesses.finish", { processId }),
                close: () => request("workerProcesses.close", { processId }),
            };
        },
    };
}

async function deliverInstanceWatchProgress(
    watch: ExtensionInstanceEventWatch,
    progress: ExtensionJsonValue,
): Promise<void> {
    if (!Input.isRecord(progress))
        throw new TypeError("Extension sandbox Instance watch progress must be an object.");
    if (progress.kind === "seed") {
        const seed = progress.seed;
        if (
            !Input.isRecord(seed) ||
            !Array.isArray(seed.events) ||
            typeof seed.lastSeq !== "number" ||
            !Number.isSafeInteger(seed.lastSeq) ||
            seed.lastSeq < 0
        )
            throw new TypeError("Extension sandbox Instance watch seed is invalid.");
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
        )
            throw new TypeError("Extension sandbox Instance watch gap is invalid.");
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
    )
        throw new TypeError("Extension sandbox Instance watch event is invalid.");
    return {
        at: value.at,
        ...Input.compact({ data: value.data }),
        instanceName: value.instanceName,
        seq: value.seq,
        type: value.type,
    };
}
