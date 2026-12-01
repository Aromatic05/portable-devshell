import { randomUUID } from "node:crypto";
import { posix as posixPath, win32 as win32Path } from "node:path";

import {
    contextErrorCodes,
    controlErrorCodes,
    createProcessTransport,
    createRemoteError,
    hasRemoteInstanceAccess,
    isRemoteInstanceAllowed,
    type CodeDescribeRequest,
    type CodeDescribeResult,
    type CodeEvalRequest,
    type CodeEvalResult,
    type Endpoint,
} from "@portable-devshell/shared";

import type { ContextApi } from "../context/Api.js";
import type { InstanceRegistry } from "../instance/Api.js";
import type {
    CodeEvalOptions,
    CodeExecutionPrincipal,
    CodeInstanceTargetResolution,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectProvider,
    CodeRuntime,
    CodeServiceOptions,
} from "./Api.js";
import { buildBootstrapCatalog } from "./model/Bridge.js";
import {
    QuickJsEngine,
    type QuickJsHostBridge,
} from "./runtime/Engine.js";
import { emitMethodDts, emitObjectDts, emitOverviewDts } from "./schema/DtsEmitter.js";
import { validateMethodInput } from "./schema/Validate.js";

export class CodeService implements CodeRuntime {
    readonly #contexts?: ContextApi;
    readonly #endpoint?: Endpoint;
    readonly #engine: QuickJsEngine;
    readonly #instances?: InstanceRegistry;
    readonly #providers = new Set<CodeObjectProvider>();

    constructor(options: CodeServiceOptions = {}) {
        this.#contexts = options.contexts;
        this.#endpoint = options.endpoint;
        this.#instances = options.instances;
        this.#engine = new QuickJsEngine(options.limits);
        for (const provider of options.providers ?? []) {
            this.#providers.add(provider);
        }
    }

    registerProvider(provider: CodeObjectProvider): () => void {
        this.#providers.add(provider);
        return () => {
            this.#providers.delete(provider);
        };
    }

    describe(
        request: CodeDescribeRequest,
        principal: CodeExecutionPrincipal,
    ): CodeDescribeResult {
        const instance = request.instance ?? principal.instance;
        const objects = this.#collectDescriptors(principal, instance);
        const namespaces = objects.map((obj) => obj.id);
        const dts = this.#renderDts(objects, request.target, request.filter);
        return { dts, namespaces };
    }

    async eval(
        request: CodeEvalRequest,
        options: CodeEvalOptions,
    ): Promise<CodeEvalResult> {
        const callId = `code_${randomUUID()}`;
        const principal = options.principal;
        const activeInstance =
            principal.audience === "model"
                ? principal.instance
                : (request.instance ?? principal.instance);
        const activeWorkspace =
            principal.audience === "model"
                ? principal.workspace
                : (request.workspace ?? principal.workspace);

        const descriptors = this.#collectDescriptors(principal, activeInstance);
        const openedHandles: Array<{
            handleId: string;
            instance?: string;
            objectId: string;
            provider: CodeObjectProvider;
            workspace?: string;
        }> = [];

        const remoteAccess =
            principal.audience === "model" && activeInstance !== undefined
                ? hasRemoteInstanceAccess(
                      this.#instances?.get(activeInstance)?.config.remoteAcl,
                  )
                : undefined;

        const assertRemoteAcl = (targetInstance: string): void => {
            if (principal.audience !== "model" || activeInstance === undefined) return;
            const entryAcl = this.#instances?.get(activeInstance)?.config.remoteAcl;
            if (!isRemoteInstanceAllowed(activeInstance, targetInstance, entryAcl)) {
                throw createRemoteError({
                    code: controlErrorCodes.invalidTarget,
                    details: { entryInstance: activeInstance, instance: targetInstance },
                    message: `Instance ${targetInstance} is not accessible from ${activeInstance}.`,
                    retryable: false,
                });
            }
        };

        const resolveTargetInstance = async (
            requested: string | undefined,
        ): Promise<string | undefined> => {
            if (requested === undefined) return activeInstance;
            if (principal.audience === "native") return requested;
            if (
                (requested === "current" || requested === principal.instance) &&
                principal.instance !== undefined
            ) {
                if (principal.ctxId !== undefined && this.#contexts !== undefined) {
                    await this.#contexts.registry.assertInstanceAvailable(
                        principal.ctxId,
                        principal.instance,
                    );
                }
                return principal.instance;
            }
            if (principal.autoRemote === true) {
                if (this.#instances?.get(requested) !== undefined) {
                    assertRemoteAcl(requested);
                    if (principal.ctxId !== undefined && this.#contexts !== undefined) {
                        await this.#contexts.registry.assertInstanceAvailable(
                            principal.ctxId,
                            requested,
                        );
                    }
                    return requested;
                }
                if (principal.ctxId !== undefined && this.#contexts !== undefined) {
                    try {
                        const resolved =
                            await this.#contexts.registry.resolveRemoteInstanceHandle(
                                principal.ctxId,
                                requested,
                            );
                        assertRemoteAcl(resolved);
                        await this.#contexts.registry.assertInstanceAvailable(
                            principal.ctxId,
                            resolved,
                        );
                        return resolved;
                    } catch {
                        // Fall through to ACL / unknown target check below.
                    }
                }
                assertRemoteAcl(requested);
                throw createRemoteError({
                    code: controlErrorCodes.invalidTarget,
                    details: { instance: requested },
                    message: `Instance ${requested} is unavailable.`,
                    retryable: false,
                });
            }
            if (principal.ctxId === undefined || this.#contexts === undefined) {
                throw new Error(
                    "Model Code Mode cannot resolve remote instances without an active Context.",
                );
            }
            const resolved =
                await this.#contexts.registry.resolveRemoteInstanceHandle(
                    principal.ctxId,
                    requested,
                );
            assertRemoteAcl(resolved);
            await this.#contexts.registry.assertInstanceAvailable(
                principal.ctxId,
                resolved,
            );
            return resolved;
        };

        const resolveTargetWorkspace = async (
            resolvedInstance: string | undefined,
            requestedWorkspace: string | undefined,
            signal: AbortSignal,
        ): Promise<string | undefined> => {
            let attachedWorkspace: string | undefined;
            if (principal.audience === "model" && resolvedInstance !== undefined) {
                if (resolvedInstance === activeInstance) {
                    attachedWorkspace = activeWorkspace;
                } else if (
                    activeInstance !== undefined &&
                    principal.autoRemote === true &&
                    principal.ctxId !== undefined &&
                    this.#contexts?.environment.attachAutoRemote !== undefined
                ) {
                    const attached =
                        await this.#contexts.environment.attachAutoRemote(
                            principal.ctxId,
                            activeInstance,
                            resolvedInstance,
                            signal,
                        );
                    attachedWorkspace = attached.workspace;
                } else if (
                    activeInstance !== undefined &&
                    principal.autoRemote !== true &&
                    principal.ctxId !== undefined &&
                    this.#contexts?.registry.resolveEnvironment !== undefined
                ) {
                    const existing =
                        await this.#contexts.registry.resolveEnvironment(
                            principal.ctxId,
                            resolvedInstance,
                        );
                    if (existing?.workspace === undefined) {
                        throw createRemoteError({
                            code: contextErrorCodes.workspaceRequired,
                            details: {
                                ctxId: principal.ctxId,
                                instance: resolvedInstance,
                            },
                            message:
                                "No workspace is attached to this remote instance for the current Context. Attach it with environ_remote command='attach' and an absolute workspace first.",
                            retryable: false,
                        });
                    }
                    attachedWorkspace = existing.workspace;
                }
            }
            const selectedWorkspace =
                requestedWorkspace ??
                attachedWorkspace ??
                (resolvedInstance === activeInstance ||
                resolvedInstance === undefined
                    ? activeWorkspace
                    : undefined);
            if (
                principal.audience === "model" &&
                resolvedInstance !== undefined &&
                attachedWorkspace !== undefined &&
                selectedWorkspace !== undefined
            ) {
                const securityMode =
                    this.#instances?.get(resolvedInstance)?.config.securityMode;
                if (
                    securityMode === "workspace" &&
                    normalizeWorkspaceComparisonPath(selectedWorkspace) !==
                        normalizeWorkspaceComparisonPath(attachedWorkspace)
                ) {
                    throw createRemoteError({
                        code: controlErrorCodes.invalidTarget,
                        details: {
                            attachedWorkspace,
                            instance: resolvedInstance,
                            requestedWorkspace: selectedWorkspace,
                            securityMode: "workspace",
                        },
                        message: `Instance ${resolvedInstance} enforces security.mode="workspace"; Code Mode cannot switch workspace outside its attached root (${attachedWorkspace}). Use paths or cwd relative to the attached workspace instead.`,
                        retryable: false,
                    });
                }
            }
            return selectedWorkspace;
        };

        const resolveModelInstanceTarget = (
            signal: AbortSignal,
        ): NonNullable<CodeMethodInvocationContext["resolveInstanceTarget"]> =>
            async (
                target: string,
                resolveOptions?: { autoAttach?: boolean },
            ): Promise<CodeInstanceTargetResolution | undefined> => {
                if (target === "host" || activeInstance === undefined) {
                    return undefined;
                }
                const entryAcl =
                    this.#instances?.get(activeInstance)?.config.remoteAcl;
                const autoAttach = resolveOptions?.autoAttach === true;
                if (target === "current" || target === activeInstance) {
                    if (
                        principal.ctxId !== undefined &&
                        this.#contexts !== undefined
                    ) {
                        try {
                            await this.#contexts.registry.assertInstanceAvailable(
                                principal.ctxId,
                                activeInstance,
                            );
                        } catch {
                            return undefined;
                        }
                    }
                    return {
                        instance: activeInstance,
                        ...(activeWorkspace === undefined
                            ? {}
                            : { workspace: activeWorkspace }),
                    };
                }
                if (principal.autoRemote === true) {
                    let resolvedName: string | undefined;
                    if (this.#instances?.get(target) !== undefined) {
                        resolvedName = target;
                    } else if (
                        principal.ctxId !== undefined &&
                        this.#contexts !== undefined
                    ) {
                        try {
                            resolvedName =
                                await this.#contexts.registry.resolveRemoteInstanceHandle(
                                    principal.ctxId,
                                    target,
                                );
                        } catch {
                            return undefined;
                        }
                    }
                    if (resolvedName === undefined || resolvedName === "host") {
                        return undefined;
                    }
                    if (
                        !isRemoteInstanceAllowed(
                            activeInstance,
                            resolvedName,
                            entryAcl,
                        )
                    ) {
                        return undefined;
                    }
                    if (
                        principal.ctxId !== undefined &&
                        this.#contexts !== undefined
                    ) {
                        try {
                            await this.#contexts.registry.assertInstanceAvailable(
                                principal.ctxId,
                                resolvedName,
                            );
                        } catch {
                            return undefined;
                        }
                        const existing =
                            await this.#contexts.registry.resolveEnvironment(
                                principal.ctxId,
                                resolvedName,
                            );
                        if (existing?.workspace !== undefined) {
                            return {
                                instance: resolvedName,
                                workspace: existing.workspace,
                            };
                        }
                        if (
                            autoAttach &&
                            resolvedName !== activeInstance &&
                            this.#contexts.environment.attachAutoRemote !==
                                undefined
                        ) {
                            const attached =
                                await this.#contexts.environment.attachAutoRemote(
                                    principal.ctxId,
                                    activeInstance,
                                    resolvedName,
                                    signal,
                                );
                            return {
                                instance: resolvedName,
                                ...(attached.workspace === undefined
                                    ? {}
                                    : { workspace: attached.workspace }),
                            };
                        }
                    }
                    return { instance: resolvedName };
                }
                if (
                    principal.ctxId === undefined ||
                    this.#contexts === undefined
                ) {
                    return undefined;
                }
                let resolvedName: string | undefined;
                try {
                    resolvedName =
                        await this.#contexts.registry.resolveRemoteInstanceHandle(
                            principal.ctxId,
                            target,
                        );
                } catch {
                    if (this.#instances?.get(target) !== undefined) {
                        resolvedName = target;
                    }
                }
                if (resolvedName === undefined || resolvedName === "host") {
                    return undefined;
                }
                if (
                    !isRemoteInstanceAllowed(
                        activeInstance,
                        resolvedName,
                        entryAcl,
                    )
                ) {
                    return undefined;
                }
                try {
                    await this.#contexts.registry.assertInstanceAvailable(
                        principal.ctxId,
                        resolvedName,
                    );
                } catch {
                    return undefined;
                }
                const existing =
                    await this.#contexts.registry.resolveEnvironment(
                        principal.ctxId,
                        resolvedName,
                    );
                if (autoAttach && existing?.workspace === undefined) {
                    return undefined;
                }
                return {
                    instance: resolvedName,
                    ...(existing?.workspace === undefined
                        ? {}
                        : { workspace: existing.workspace }),
                };
            };

        const activeInstanceLabel =
            activeInstance === undefined
                ? undefined
                : principal.audience === "model" && principal.autoRemote !== true
                  ? "current"
                  : activeInstance;

        const bridge: QuickJsHostBridge = {
            catalog: buildBootstrapCatalog({
                ...(activeInstanceLabel === undefined
                    ? {}
                    : { activeInstance: activeInstanceLabel }),
                ...(activeWorkspace === undefined ? {} : { activeWorkspace }),
                audience: principal.audience,
                ...(principal.autoRemote === true ? { autoRemote: true } : {}),
                objects: descriptors,
            }),
            help: (target, filter) =>
                this.#renderDts(
                    this.#collectDescriptors(principal, activeInstance),
                    target,
                    filter,
                ),
            invoke: async (call) => {
                const resolvedInstance = await resolveTargetInstance(call.instance);
                const resolvedWorkspace = await resolveTargetWorkspace(
                    resolvedInstance,
                    call.workspace,
                    call.signal,
                );
                const resolvedObjects = this.#collectDescriptors(
                    principal,
                    resolvedInstance,
                );
                const descriptor = resolvedObjects.find((obj) => obj.id === call.objectId);
                if (descriptor === undefined) {
                    throw new TypeError(
                        `Namespace devshell.${call.objectId} is not available in this session.`,
                    );
                }
                const method = descriptor.methods.find((m) => m.name === call.method);
                if (method === undefined) {
                    throw new TypeError(
                        `Unknown method devshell.${call.objectId}.${call.method}.`,
                    );
                }
                const validatedInput = validateMethodInput(
                    call.objectId,
                    method,
                    call.input,
                );
                const provider = this.#findProvider(
                    call.objectId,
                    principal,
                    resolvedInstance,
                );
                const invocationContext = buildInvocationContext({
                    instance: resolvedInstance,
                    parentCallId: callId,
                    principal,
                    remoteAccess,
                    ...(principal.audience === "model"
                        ? {
                              resolveInstanceTarget: resolveModelInstanceTarget(
                                  call.signal,
                              ),
                          }
                        : {}),
                    signal: call.signal,
                    workingDirectory:
                        request.workingDirectory ?? principal.workingDirectory,
                    workspace: resolvedWorkspace,
                });
                return await provider.invoke(
                    call.objectId,
                    call.method,
                    validatedInput,
                    invocationContext,
                );
            },
            openHandle: async (call) => {
                const resolvedInstance = await resolveTargetInstance(call.instance);
                const resolvedWorkspace = await resolveTargetWorkspace(
                    resolvedInstance,
                    call.workspace,
                    call.signal,
                );
                const provider = this.#findProvider(
                    call.objectId,
                    principal,
                    resolvedInstance,
                );
                if (provider.openHandle === undefined) {
                    throw new TypeError(
                        `devshell.${call.objectId} does not support opening handles.`,
                    );
                }
                const invocationContext = buildInvocationContext({
                    instance: resolvedInstance,
                    parentCallId: callId,
                    principal,
                    remoteAccess,
                    ...(principal.audience === "model"
                        ? {
                              resolveInstanceTarget: resolveModelInstanceTarget(
                                  call.signal,
                              ),
                          }
                        : {}),
                    signal: call.signal,
                    workingDirectory:
                        request.workingDirectory ?? principal.workingDirectory,
                    workspace: resolvedWorkspace,
                });
                const handleId = await provider.openHandle(
                    call.objectId,
                    call.target,
                    invocationContext,
                );
                openedHandles.push({
                    handleId,
                    ...(resolvedInstance === undefined
                        ? {}
                        : { instance: resolvedInstance }),
                    objectId: call.objectId,
                    provider,
                    ...(resolvedWorkspace === undefined
                        ? {}
                        : { workspace: resolvedWorkspace }),
                });
                return handleId;
            },
            invokeHandle: async (call) => {
                const entry = openedHandles.find(
                    (candidate) =>
                        candidate.objectId === call.objectId &&
                        candidate.handleId === call.handleId,
                );
                if (entry === undefined || entry.provider.invokeHandle === undefined) {
                    throw new Error(
                        `Handle ${call.handleId} on devshell.${call.objectId} is not active.`,
                    );
                }
                const invocationContext = buildInvocationContext({
                    instance: entry.instance ?? activeInstance,
                    parentCallId: callId,
                    principal,
                    remoteAccess,
                    ...(principal.audience === "model"
                        ? {
                              resolveInstanceTarget: resolveModelInstanceTarget(
                                  call.signal,
                              ),
                          }
                        : {}),
                    signal: call.signal,
                    workingDirectory:
                        request.workingDirectory ?? principal.workingDirectory,
                    workspace: entry.workspace ?? activeWorkspace,
                });
                return await entry.provider.invokeHandle(
                    call.objectId,
                    call.handleId,
                    call.method,
                    call.input,
                    invocationContext,
                );
            },
            ready: async (call) => {
                const resolvedInstance = await resolveTargetInstance(call.instance);
                const workspace = await resolveTargetWorkspace(
                    resolvedInstance,
                    call.workspace,
                    call.signal,
                );
                if (resolvedInstance === undefined || workspace === undefined) {
                    throw new Error(
                        "ready() requires a bound instance and workspace.",
                    );
                }
                if (this.#instances !== undefined) {
                    const found = this.#instances.get(resolvedInstance);
                    if (found === undefined) {
                        throw new Error(`Instance ${resolvedInstance} is unavailable.`);
                    }
                }
                const publicInstance =
                    principal.audience === "model"
                        ? call.instance === undefined ||
                          call.instance === "current" ||
                          call.instance === activeInstance
                            ? "current"
                            : call.instance
                        : resolvedInstance;
                if (this.#endpoint !== undefined) {
                    const envelope = await createProcessTransport(
                        this.#endpoint,
                        resolvedInstance,
                    ).snapshot(call.signal);
                    return {
                        instance: publicInstance,
                        state: envelope.snapshot.daemonState,
                        workspace,
                    };
                }
                return {
                    instance: publicInstance,
                    state: "ready",
                    workspace,
                };
            },
        };

        try {
            const output = await this.#engine.evaluate({
                bridge,
                ...(request.filename === undefined ? {} : { filename: request.filename }),
                ...(options.onLog === undefined ? {} : { onLog: options.onLog }),
                ...(options.signal === undefined ? {} : { signal: options.signal }),
                source: request.source,
                ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
            });
            return {
                hasValue: output.hasValue,
                logs: output.logs,
                meta: {
                    callId,
                    durationMs: output.durationMs,
                    toolCalls: output.toolCalls,
                    truncatedLogs: output.truncatedLogs,
                    truncatedValue: output.truncatedValue,
                },
                ...(output.hasValue ? { value: output.value } : {}),
            };
        } finally {
            await Promise.allSettled(
                openedHandles.map(async (entry) => {
                    await entry.provider.closeHandle?.(entry.objectId, entry.handleId);
                }),
            );
        }
    }

    #collectDescriptors(
        principal: CodeExecutionPrincipal,
        instance?: string,
    ): CodeObjectDescriptor[] {
        const merged = new Map<string, CodeObjectDescriptor>();
        for (const provider of this.#providers) {
            for (const descriptor of provider.describe(principal, instance)) {
                if (
                    principal.audience === "model" &&
                    descriptor.extensionId !== undefined &&
                    principal.allowedExtensions !== undefined &&
                    !principal.allowedExtensions.includes(descriptor.extensionId)
                ) {
                    continue;
                }
                const filteredMethods = descriptor.methods.filter((method) =>
                    method.audiences.includes(principal.audience),
                );
                if (filteredMethods.length === 0 && descriptor.callable !== true)
                    continue;
                if (!merged.has(descriptor.id)) {
                    merged.set(descriptor.id, {
                        ...descriptor,
                        methods: filteredMethods,
                    });
                }
            }
        }
        return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
    }

    #findProvider(
        objectId: string,
        principal: CodeExecutionPrincipal,
        instance?: string,
    ): CodeObjectProvider {
        for (const provider of this.#providers) {
            if (provider.owns(objectId, principal, instance)) return provider;
        }
        throw new TypeError(`Unknown namespace: devshell.${objectId}`);
    }

    #renderDts(
        objects: readonly CodeObjectDescriptor[],
        target?: string,
        filter?: string,
    ): string {
        if (target === undefined || target.trim().length === 0) {
            return emitOverviewDts(objects, filter);
        }
        const normalized = target.trim().replace(/^devshell\./u, "");
        const exact = objects.find((obj) => obj.id === normalized);
        if (exact !== undefined) {
            return emitObjectDts(exact, filter);
        }
        const dotIndex = normalized.indexOf(".");
        if (dotIndex > 0) {
            const ns = normalized.slice(0, dotIndex);
            const methodName = normalized.slice(dotIndex + 1);
            const parent = objects.find((obj) => obj.id === ns);
            if (parent !== undefined) {
                const exactMethod = parent.methods.find(
                    (method) => method.name === methodName,
                );
                if (exactMethod !== undefined && filter === undefined) {
                    return emitMethodDts(parent, exactMethod);
                }
                return emitObjectDts(parent, filter ?? methodName);
            }
        }
        return [
            `// Unknown namespace "${target}".`,
            `// Available namespaces: ${objects.map((obj) => obj.id).join(", ")}`,
        ].join("\n");
    }
}

function buildInvocationContext(options: {
    instance?: string;
    parentCallId: string;
    principal: CodeExecutionPrincipal;
    remoteAccess?: boolean;
    resolveInstanceTarget?: CodeMethodInvocationContext["resolveInstanceTarget"];
    signal: AbortSignal;
    workingDirectory?: string;
    workspace?: string;
}): CodeMethodInvocationContext {
    return Object.freeze({
        ...(options.principal.allowedExtensions === undefined
            ? {}
            : { allowedExtensions: [...options.principal.allowedExtensions] }),
        audience: options.principal.audience,
        ...(options.principal.autoRemote === true ? { autoRemote: true } : {}),
        ...(options.principal.ctxId === undefined
            ? {}
            : { ctxId: options.principal.ctxId }),
        ...(options.instance === undefined ? {} : { instance: options.instance }),
        localOwner: options.principal.localOwner,
        parentCallId: options.parentCallId,
        ...(options.remoteAccess === undefined
            ? {}
            : { remoteAccess: options.remoteAccess }),
        requestId: options.principal.requestId,
        ...(options.resolveInstanceTarget === undefined
            ? {}
            : { resolveInstanceTarget: options.resolveInstanceTarget }),
        signal: options.signal,
        ...(options.principal.toolCtxId === undefined
            ? {}
            : { toolCtxId: options.principal.toolCtxId }),
        ...(options.workingDirectory === undefined
            ? {}
            : { workingDirectory: options.workingDirectory }),
        ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    });
}

function normalizeWorkspaceComparisonPath(value: string): string {
    const trimmed = value.trim();
    if (/^[A-Za-z]:[\\/]/u.test(trimmed) || trimmed.startsWith("\\\\")) {
        const normalized = win32Path
            .normalize(trimmed)
            .replaceAll("\\", "/")
            .replace(/\/+$/u, "");
        return /^[A-Za-z]:$/u.test(normalized)
            ? `${normalized.toLowerCase()}/`
            : normalized.toLowerCase();
    }
    const normalized = posixPath.normalize(trimmed);
    return normalized.length > 1 ? normalized.replace(/\/+$/u, "") : normalized;
}
