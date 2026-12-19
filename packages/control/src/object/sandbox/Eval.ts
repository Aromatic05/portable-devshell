import { randomUUID } from "node:crypto";
import {
    controlErrorCodes,
    createProcessTransport,
    createRemoteError,
    type CodeDescribeRequest,
    type CodeDescribeResult,
    type CodeEvalRequest,
    type CodeEvalResult,
    type ControlConfig,
    type Endpoint,
    type JsonValue,
    Input,
} from "@portable-devshell/shared";

import { resolveDefaultLocalInstance } from "../../extension/Public.js";
import type { ContextApi } from "../../context/Api.js";
import type { InstanceRegistry } from "../../instance/Api.js";
import type {
    CodeExecutionPrincipal,
    CodeObjectDescriptor,
    CodeObjectProvider,
    CodePort,
    CodeRuntime,
    ObjectCoreRuntime,
    QuickJsEngineLimits,
} from "../Api.js";
import { HandleSession } from "../core/Lease.js";
import { validateMethodCallInput } from "../core/Projection.js";
import {
    emitCodeModeLarkGrammar,
    emitMethodDts,
    emitObjectDts,
    emitOverviewDts,
} from "../schema/Emit.js";
import { buildBootstrapCatalog } from "./Bootstrap.js";
import { QuickJsEngine, type QuickJsHostBridge } from "./Engine.js";
import { resolveCodeEvalTimeoutMs } from "./ModuleCache.js";
import { createCodeTargetRouting, type CodeTargetRouting } from "./TargetRouting.js";

const mergeByName = <T extends { readonly name: string }>(
    base: readonly T[] = [],
    next: readonly T[] = [],
): T[] => {
    const map = new Map(base.map((item) => [item.name, item]));
    for (const item of next) if (!map.has(item.name)) map.set(item.name, item);
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
};

function renderDts(
    descriptors: readonly CodeObjectDescriptor[],
    target?: string,
    filter?: string,
): string {
    const normalized = target?.trim();
    if (!normalized) return emitOverviewDts(descriptors, filter);
    const dot = normalized.indexOf(".");
    const objId = dot === -1 ? normalized : normalized.slice(0, dot);
    const methodName = dot === -1 ? undefined : normalized.slice(dot + 1);
    const obj = descriptors.find((d) => d.id === objId);
    if (!obj) {
        return `// Namespace "${objId}" is not available.\n// Available: ${descriptors.map((d) => d.id).join(", ") || "(none)"}`;
    }
    if (methodName === undefined) return emitObjectDts(obj, filter);
    const method = obj.methods.find((m) => m.name === methodName);
    if (!method) {
        return `// Method "${objId}.${methodName}" is not available.\n// Available on devshell.${objId}: ${obj.methods.map((m) => m.name).join(", ") || "(none)"}`;
    }
    return emitMethodDts(obj, method);
}

export class CodeService implements CodeRuntime {
    readonly #providers: Set<CodeObjectProvider>;
    #cachedGrammar?: { readonly fingerprint: string; readonly grammar: string };
    readonly #config?: () => ControlConfig;
    readonly #endpoint?: Endpoint;
    readonly #engine: QuickJsEngine;
    readonly #instances?: InstanceRegistry;
    readonly #targets: CodeTargetRouting;

    constructor(
        options: {
            readonly config?: () => ControlConfig;
            readonly contexts?: ContextApi;
            readonly endpoint?: Endpoint;
            readonly instances?: InstanceRegistry;
            readonly limits?: Partial<QuickJsEngineLimits>;
            readonly objectCore?: ObjectCoreRuntime;
            readonly providers?: readonly CodeObjectProvider[];
        } = {},
    ) {
        this.#providers = new Set(options.providers);
        this.#config = options.config;
        this.#endpoint = options.endpoint;
        this.#engine = new QuickJsEngine(options.limits);
        this.#instances = options.instances;
        this.#targets = createCodeTargetRouting(
            Input.compact({
                config: options.config,
                contexts: options.contexts,
                instances: options.instances,
            }),
        );
    }

    registerProvider(provider: CodeObjectProvider): () => void {
        this.#providers.add(provider);
        return () => {
            this.#providers.delete(provider);
        };
    }

    describe(request: CodeDescribeRequest, principal: CodeExecutionPrincipal): CodeDescribeResult {
        const defaultInstance =
            principal.audience === "native" &&
            request.instance === undefined &&
            principal.instance === undefined
                ? this.#resolveDefaultNativeInstance()
                : undefined;
        const targetInstance = request.instance ?? defaultInstance ?? principal.instance;
        const descriptors = this.#collect(principal, targetInstance);
        return {
            dts: renderDts(descriptors, request.target, request.filter),
            namespaces: descriptors.map((d) => d.id),
        };
    }

    larkGrammar(): string {
        const objects = this.#collectGlobal();
        const fingerprint = objects
            .map(
                (o) =>
                    `${o.scopeLevel}:${o.id}:${o.callable === true ? "1" : "0"}:${o.methods.map((m) => m.name).join(",")}`,
            )
            .join("|");
        if (this.#cachedGrammar?.fingerprint !== fingerprint) {
            this.#cachedGrammar = { fingerprint, grammar: emitCodeModeLarkGrammar(objects) };
        }
        return this.#cachedGrammar.grammar;
    }

    async eval(
        request: CodeEvalRequest,
        options: Parameters<CodePort["eval"]>[1],
    ): Promise<CodeEvalResult> {
        const callId = `code_${randomUUID()}`;
        const { principal } = options;
        const workingDirectory = request.workingDirectory ?? principal.workingDirectory;
        const activeInstance =
            principal.audience === "model"
                ? principal.instance
                : (request.instance ?? principal.instance ?? this.#resolveDefaultNativeInstance());
        const explicitWorkspace =
            principal.audience === "model"
                ? principal.workspace
                : (request.workspace ?? principal.workspace);
        const activeWorkspace =
            explicitWorkspace ??
            (principal.audience === "native" &&
            workingDirectory !== undefined &&
            activeInstance !== undefined &&
            this.#targets.isLocalInstance(activeInstance)
                ? workingDirectory
                : undefined);

        const descriptors = this.#collect(principal, activeInstance);
        const remoteAccess =
            principal.audience === "model" && activeInstance !== undefined
                ? this.#targets.hasRemoteAccess(activeInstance)
                : undefined;
        const effectiveTimeoutMs = resolveCodeEvalTimeoutMs(request.timeoutMs, this.#engine.limits);
        const startedAt = Date.now();
        const observedTasks = new Map<
            string,
            { taskId: string; cursor?: string; status?: string }
        >();
        const recordObservedTask = (value: JsonValue | undefined) => {
            if (!Input.isRecord(value)) return;
            const taskObj = Input.isRecord(value.task) ? value.task : undefined;
            const taskId =
                typeof value.task === "string"
                    ? value.task
                    : typeof taskObj?.id === "string"
                      ? taskObj.id
                      : typeof value.taskId === "string"
                        ? value.taskId
                        : undefined;
            if (!taskId) return;
            const prev = observedTasks.get(taskId);
            observedTasks.set(taskId, {
                taskId,
                ...Input.compact({
                    cursor: typeof value.cursor === "string" ? value.cursor : prev?.cursor,
                    status:
                        typeof taskObj?.status === "string"
                            ? taskObj.status
                            : typeof value.termination === "string"
                              ? value.termination
                              : prev?.status,
                }),
            });
        };

        const requireDescriptor = (objectId: string, instance?: string) => {
            const descriptor = this.#collect(principal, instance).find(
                (obj) => obj.id === objectId,
            );
            if (descriptor === undefined) {
                throw new TypeError(
                    `Namespace devshell.${objectId} is not available in this session.`,
                );
            }
            return descriptor;
        };

        const session = new HandleSession({
            deadlineMs: startedAt + effectiveTimeoutMs,
            parentCallId: callId,
            principal,
            ...Input.compact({ remoteAccess, workingDirectory }),
            revalidateHandle: async ({ instance, objectId }) => {
                if (instance !== undefined && principal.audience === "model") {
                    await this.#targets.revalidateResolvedInstance(
                        principal,
                        activeInstance,
                        instance,
                    );
                }
                return requireDescriptor(objectId, instance);
            },
            resolveModelInstanceTarget: (signal) =>
                this.#targets.createModelInstanceTargetResolver(
                    principal,
                    activeInstance,
                    activeWorkspace,
                    signal,
                ),
        });

        const resolveTarget = async (
            requestedInstance: string | undefined,
            requestedWorkspace: string | undefined,
            signal: AbortSignal,
        ) => {
            const instance = await this.#targets.resolveTargetInstance(
                principal,
                activeInstance,
                requestedInstance,
            );
            signal.throwIfAborted();
            const workspace = await this.#targets.resolveTargetWorkspace({
                ...Input.compact({
                    activeInstance,
                    activeWorkspace,
                    requestedWorkspace,
                    resolvedInstance: instance,
                    workingDirectory,
                }),
                principal,
                signal,
            });
            return { instance, workspace };
        };

        const resolveObjectCall = async (call: {
            readonly instance?: string;
            readonly objectId: string;
            readonly signal: AbortSignal;
            readonly workspace?: string;
        }) => {
            const target = await resolveTarget(call.instance, call.workspace, call.signal);
            return { ...target, descriptor: requireDescriptor(call.objectId, target.instance) };
        };

        const activeInstanceLabel =
            activeInstance === undefined
                ? undefined
                : principal.audience === "model" && principal.autoRemote !== true
                  ? "current"
                  : activeInstance;
        const objectsFor = (label?: string) =>
            this.#collect(
                principal,
                this.#targets.resolveCatalogInstance(principal, activeInstance, label),
            );

        const bridge: QuickJsHostBridge = {
            catalog: buildBootstrapCatalog({
                ...Input.compact({
                    activeInstance: activeInstanceLabel,
                    activeWorkspace,
                    autoRemote: principal.autoRemote === true ? true : undefined,
                }),
                audience: principal.audience,
                objects: descriptors,
            }),
            defaultWorkspace: (label) =>
                principal.audience === "native" &&
                workingDirectory !== undefined &&
                this.#targets.isLocalInstance(label)
                    ? workingDirectory
                    : undefined,
            instanceObjects: (label) =>
                buildBootstrapCatalog({
                    audience: principal.audience,
                    objects: objectsFor(label).filter((obj) => obj.scopeLevel === "instance"),
                }).objects,
            help: (target, filter, label, handleId) =>
                renderDts(
                    handleId !== undefined && target !== undefined
                        ? [session.handleDescriptor(target, handleId)]
                        : objectsFor(label),
                    target,
                    filter,
                ),
            invoke: async (call) => {
                const { descriptor, instance, workspace } = await resolveObjectCall(call);
                const method = descriptor.methods.find((m) => m.name === call.method);
                if (method === undefined)
                    throw new TypeError(`Unknown method devshell.${call.objectId}.${call.method}.`);
                const validatedInput = validateMethodCallInput(call.objectId, method, call.input, {
                    ...(descriptor.requiresWorkspace === undefined
                        ? {}
                        : { objectRequiresWorkspace: descriptor.requiresWorkspace }),
                    ...(workspace === undefined ? {} : { workspace }),
                });
                const provider = this.#findProvider(call.objectId, principal, instance);
                const invocationContext = session.buildInvocationContext({
                    ...Input.compact({ instance, workspace }),
                    signal: call.signal,
                });
                call.signal.throwIfAborted();
                const result = await provider.invoke(
                    call.objectId,
                    call.method,
                    validatedInput,
                    invocationContext,
                );
                recordObservedTask(result);
                return result;
            },
            openHandle: async (call) => {
                const { descriptor, instance, workspace } = await resolveObjectCall(call);
                if (descriptor.callable !== true)
                    throw new TypeError(`devshell.${call.objectId} is not callable.`);
                const provider = this.#findProvider(call.objectId, principal, instance);
                return await session.openHandle({
                    descriptor,
                    ...Input.compact({ instance, workspace }),
                    objectId: call.objectId,
                    provider,
                    signal: call.signal,
                    target: call.target,
                });
            },
            invokeHandle: (call) => session.invokeHandle(call),
            ready: async (call) => {
                const { instance, workspace } = await resolveTarget(
                    call.instance,
                    call.workspace,
                    call.signal,
                );
                call.signal.throwIfAborted();
                if (instance === undefined || workspace === undefined) {
                    throw new Error("ready() requires a bound instance and workspace.");
                }
                if (this.#instances !== undefined && this.#instances.get(instance) === undefined) {
                    throw new Error(`Instance ${instance} is unavailable.`);
                }
                const publicInstance =
                    principal.audience !== "model"
                        ? instance
                        : call.instance === undefined ||
                            call.instance === "current" ||
                            call.instance === activeInstance
                          ? "current"
                          : call.instance;
                const state =
                    this.#endpoint === undefined
                        ? "ready"
                        : (
                              await createProcessTransport(this.#endpoint, instance).snapshot(
                                  call.signal,
                              )
                          ).snapshot.daemonState;
                return { instance: publicInstance, state, workspace };
            },
        };

        const output = await this.#engine.evaluate({
            bridge,
            ...Input.compact({
                filename: request.filename,
                onLog: options.onLog,
                signal: options.signal,
            }),
            onClose: () => session.closeAll(),
            source: request.source,
            timeoutDetails: () =>
                observedTasks.size === 0
                    ? undefined
                    : { observedTasks: [...observedTasks.values()] as unknown as JsonValue },
            timeoutMs: effectiveTimeoutMs,
        });
        return {
            hasValue: output.hasValue,
            logs: output.logs,
            meta: {
                callId,
                durationMs: Date.now() - startedAt,
                toolCalls: output.toolCalls,
                truncatedLogs: output.truncatedLogs,
                truncatedValue: output.truncatedValue,
            },
            ...(output.hasValue ? { value: output.value } : {}),
        };
    }

    #resolveDefaultNativeInstance(): string | undefined {
        const config = this.#config?.();
        const resolved = resolveDefaultLocalInstance(
            Input.compact({
                configuredDefault: config?.control.defaultInstance,
                configuredInstances: config?.instances,
                instances: this.#instances,
            }),
        );
        if (resolved.invalidConfiguredDefault !== undefined) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                details: { instance: resolved.invalidConfiguredDefault },
                message: `Configured control.defaultInstance "${resolved.invalidConfiguredDefault}" is disabled or does not exist. Update control.defaultInstance or pass --instance <name>.`,
                retryable: false,
            });
        }
        return resolved.defaultInstance;
    }

    #collect(principal: CodeExecutionPrincipal, instance?: string): CodeObjectDescriptor[] {
        const merged = new Map<string, CodeObjectDescriptor>();
        const allowed = principal.audience === "model" ? principal.allowedExtensions : undefined;
        const forAud = <T extends { readonly audiences: readonly string[] }>(items: readonly T[]) =>
            items.filter((m) => m.audiences.includes(principal.audience));
        for (const provider of this.#providers) {
            for (const d of provider.describe(principal, instance)) {
                if (d.extensionId && allowed && !allowed.includes(d.extensionId)) continue;
                const methods = forAud(d.methods);
                if ((methods.length === 0 && d.callable !== true) || merged.has(d.id)) continue;
                merged.set(d.id, {
                    ...d,
                    ...(d.handleMethods ? { handleMethods: forAud(d.handleMethods) } : {}),
                    methods,
                });
            }
        }
        return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
    }

    #collectGlobal(): CodeObjectDescriptor[] {
        const merged = new Map<string, CodeObjectDescriptor>();
        for (const provider of this.#providers) {
            for (const d of provider.describeGlobal()) {
                if (d.methods.length === 0 && d.callable !== true) continue;
                const prev = merged.get(d.id);
                const handleMethods = mergeByName(prev?.handleMethods, d.handleMethods);
                const { handleMethods: _omit, ...base } = prev ?? d;
                merged.set(d.id, {
                    ...base,
                    ...(prev?.callable || d.callable ? { callable: true } : {}),
                    methods: mergeByName(prev?.methods, d.methods),
                    ...(handleMethods.length > 0 ? { handleMethods } : {}),
                });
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
        throw new TypeError(`Namespace devshell.${objectId} is not available.`);
    }
}
