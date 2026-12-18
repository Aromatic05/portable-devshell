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

import { resolveDefaultLocalInstance } from "../extension/Public.js";
import type { InstanceRegistry } from "../instance/Api.js";
import type {
    CodeEvalOptions,
    CodeExecutionPrincipal,
    CodeObjectProvider,
    CodeRuntime,
    CodeServiceOptions,
} from "./Api.js";
import { DescriptorCatalog } from "./DescriptorCatalog.js";
import { HandleSession } from "./HandleSession.js";
import { buildBootstrapCatalog } from "./model/Bridge.js";
import { QuickJsEngine, type QuickJsHostBridge } from "./runtime/Engine.js";
import { emitCodeModeLarkGrammar } from "./schema/LarkGrammarEmitter.js";
import { validateMethodInput } from "./schema/Validate.js";
import { createCodeTargetRouting, type CodeTargetRouting } from "./Routing.js";
import { resolveCodeEvalTimeoutMs } from "./Timeout.js";

const opt = <T extends Record<string, unknown>>(
    o: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
    return out as { [K in keyof T]?: Exclude<T[K], undefined> };
};

const hasStringWorkspace = (v: unknown): boolean =>
    Input.isRecord(v) && typeof v.workspace === "string";

export class CodeService implements CodeRuntime {
    readonly #catalog: DescriptorCatalog;
    #cachedGrammar?: { readonly fingerprint: string; readonly grammar: string };
    readonly #config?: () => ControlConfig;
    readonly #endpoint?: Endpoint;
    readonly #engine: QuickJsEngine;
    readonly #instances?: InstanceRegistry;
    readonly #targets: CodeTargetRouting;

    constructor(options: CodeServiceOptions = {}) {
        this.#catalog = new DescriptorCatalog(options.providers);
        this.#config = options.config;
        this.#endpoint = options.endpoint;
        this.#engine = new QuickJsEngine(options.limits);
        this.#instances = options.instances;
        this.#targets = createCodeTargetRouting(
            opt({
                config: options.config,
                contexts: options.contexts,
                instances: options.instances,
            }),
        );
    }

    registerProvider(provider: CodeObjectProvider): () => void {
        return this.#catalog.register(provider);
    }

    describe(request: CodeDescribeRequest, principal: CodeExecutionPrincipal): CodeDescribeResult {
        const defaultInstance =
            principal.audience === "native" &&
            request.instance === undefined &&
            principal.instance === undefined
                ? this.#resolveDefaultNativeInstance()
                : undefined;
        return this.#catalog.describe(
            defaultInstance === undefined ? request : { ...request, instance: defaultInstance },
            principal,
        );
    }

    larkGrammar(): string {
        const objects = this.#catalog.collectGlobal();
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

    async eval(request: CodeEvalRequest, options: CodeEvalOptions): Promise<CodeEvalResult> {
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

        const descriptors = this.#catalog.collect(principal, activeInstance);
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
            const rawTask = value.task;
            const taskObj = Input.isRecord(rawTask) ? rawTask : undefined;
            const taskId =
                typeof rawTask === "string"
                    ? rawTask
                    : typeof taskObj?.id === "string"
                      ? taskObj.id
                      : typeof value.taskId === "string"
                        ? value.taskId
                        : undefined;
            if (!taskId) return;
            const prev = observedTasks.get(taskId);
            const cursor = typeof value.cursor === "string" ? value.cursor : prev?.cursor;
            const status =
                typeof taskObj?.status === "string"
                    ? taskObj.status
                    : typeof value.termination === "string"
                      ? value.termination
                      : prev?.status;
            observedTasks.set(taskId, { taskId, ...opt({ cursor, status }) });
        };

        const requireDescriptor = (objectId: string, instance?: string) => {
            const descriptor = this.#catalog
                .collect(principal, instance)
                .find((obj) => obj.id === objectId);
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
            ...opt({ remoteAccess, workingDirectory }),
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
                ...opt({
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
            this.#catalog.collect(
                principal,
                this.#targets.resolveCatalogInstance(principal, activeInstance, label),
            );

        const bridge: QuickJsHostBridge = {
            catalog: buildBootstrapCatalog({
                ...opt({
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
                this.#catalog.renderDts(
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
                const validatedInput = validateMethodInput(call.objectId, method, call.input);
                if (
                    (method.requiresWorkspace ?? descriptor.requiresWorkspace) === true &&
                    workspace === undefined &&
                    !hasStringWorkspace(validatedInput)
                ) {
                    throw new TypeError(
                        `Method devshell.${call.objectId}.${call.method} requires an active workspace.`,
                    );
                }
                const provider = this.#catalog.findProvider(call.objectId, principal, instance);
                const invocationContext = session.buildInvocationContext({
                    ...opt({ instance, workspace }),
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
                const provider = this.#catalog.findProvider(call.objectId, principal, instance);
                return await session.openHandle({
                    descriptor,
                    ...opt({ instance, workspace }),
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
            ...opt({ filename: request.filename, onLog: options.onLog, signal: options.signal }),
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
            opt({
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
}
