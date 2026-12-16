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
import {
    QuickJsEngine,
    type QuickJsHostBridge,
} from "./runtime/Engine.js";
import { emitCodeModeLarkGrammar } from "./schema/LarkGrammarEmitter.js";
import { validateMethodInput } from "./schema/Validate.js";
import { TargetResolver } from "./TargetResolver.js";
import { resolveCodeEvalTimeoutMs } from "./Timeout.js";

export class CodeService implements CodeRuntime {
    readonly #catalog: DescriptorCatalog;
    #cachedGrammar?: { readonly fingerprint: string; readonly grammar: string };
    readonly #config?: () => ControlConfig;
    readonly #endpoint?: Endpoint;
    readonly #engine: QuickJsEngine;
    readonly #instances?: InstanceRegistry;
    readonly #targets: TargetResolver;

    constructor(options: CodeServiceOptions = {}) {
        this.#catalog = new DescriptorCatalog(options.providers);
        this.#config = options.config;
        this.#endpoint = options.endpoint;
        this.#engine = new QuickJsEngine(options.limits);
        this.#instances = options.instances;
        this.#targets = new TargetResolver({
            ...(options.config === undefined ? {} : { config: options.config }),
            ...(options.contexts === undefined
                ? {}
                : { contexts: options.contexts }),
            ...(options.instances === undefined
                ? {}
                : { instances: options.instances }),
        });
    }

    registerProvider(provider: CodeObjectProvider): () => void {
        return this.#catalog.register(provider);
    }

    describe(
        request: CodeDescribeRequest,
        principal: CodeExecutionPrincipal,
    ): CodeDescribeResult {
        const resolvedDefault =
            principal.audience === "native" &&
            request.instance === undefined &&
            principal.instance === undefined
                ? this.#resolveDefaultNativeInstance()
                : undefined;
        if (resolvedDefault?.invalidConfiguredDefault !== undefined) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                details: {
                    instance: resolvedDefault.invalidConfiguredDefault,
                },
                message: `Configured control.defaultInstance "${resolvedDefault.invalidConfiguredDefault}" is disabled or does not exist. Update control.defaultInstance or pass --instance <name>.`,
                retryable: false,
            });
        }
        const defaultInstance = resolvedDefault?.defaultInstance;
        return this.#catalog.describe(
            defaultInstance === undefined
                ? request
                : { ...request, instance: defaultInstance },
            principal,
        );
    }

    larkGrammar(): string {
        const objects = this.#catalog.collectGlobal();
        const fingerprint = objects
            .map(
                (obj) =>
                    `${obj.scopeLevel}:${obj.id}:${obj.callable === true ? "1" : "0"}:${obj.methods.map((m) => m.name).join(",")}`,
            )
            .join("|");
        if (this.#cachedGrammar?.fingerprint === fingerprint) {
            return this.#cachedGrammar.grammar;
        }
        const grammar = emitCodeModeLarkGrammar(objects);
        this.#cachedGrammar = { fingerprint, grammar };
        return grammar;
    }

    async eval(
        request: CodeEvalRequest,
        options: CodeEvalOptions,
    ): Promise<CodeEvalResult> {
        const callId = `code_${randomUUID()}`;
        const principal = options.principal;
        const workingDirectory =
            request.workingDirectory ?? principal.workingDirectory;
        let activeInstance: string | undefined;
        if (principal.audience === "model") {
            activeInstance = principal.instance;
        } else {
            const explicitInstance = request.instance ?? principal.instance;
            if (explicitInstance !== undefined) {
                activeInstance = explicitInstance;
            } else {
                const defaultResolution = this.#resolveDefaultNativeInstance();
                if (defaultResolution.invalidConfiguredDefault !== undefined) {
                    throw createRemoteError({
                        code: controlErrorCodes.invalidTarget,
                        details: {
                            instance:
                                defaultResolution.invalidConfiguredDefault,
                        },
                        message: `Configured control.defaultInstance "${defaultResolution.invalidConfiguredDefault}" is disabled or does not exist. Update control.defaultInstance or pass --instance <name>.`,
                        retryable: false,
                    });
                }
                activeInstance = defaultResolution.defaultInstance;
            }
        }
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

        const effectiveTimeoutMs = resolveCodeEvalTimeoutMs(
            request.timeoutMs,
            this.#engine.limits,
        );
        const startedAt = Date.now();
        const deadlineMs = startedAt + effectiveTimeoutMs;
        const observedTasks = new Map<
            string,
            { taskId: string; cursor?: string; status?: string }
        >();
        const recordObservedTask = (value: JsonValue | undefined) => {
            if (typeof value !== "object" || value === null || Array.isArray(value)) return;
            const rawTask = value.task;
            const taskId =
                typeof rawTask === "string"
                    ? rawTask
                    : typeof rawTask === "object" &&
                        rawTask !== null &&
                        !Array.isArray(rawTask) &&
                        typeof rawTask.id === "string"
                      ? rawTask.id
                      : typeof value.taskId === "string"
                        ? value.taskId
                        : undefined;
            if (taskId === undefined || taskId.length === 0) return;
            const cursor =
                typeof value.cursor === "string" ? value.cursor : undefined;
            const status =
                typeof rawTask === "object" &&
                rawTask !== null &&
                !Array.isArray(rawTask) &&
                typeof rawTask.status === "string"
                    ? rawTask.status
                    : typeof value.termination === "string"
                      ? value.termination
                      : undefined;
            const previous = observedTasks.get(taskId);
            observedTasks.set(taskId, {
                taskId,
                ...(cursor !== undefined
                    ? { cursor }
                    : previous?.cursor !== undefined
                      ? { cursor: previous.cursor }
                      : {}),
                ...(status !== undefined
                    ? { status }
                    : previous?.status !== undefined
                      ? { status: previous.status }
                      : {}),
            });
        };

        const session = new HandleSession({
            deadlineMs,
            parentCallId: callId,
            principal,
            ...(remoteAccess === undefined ? {} : { remoteAccess }),
            revalidateHandle: async ({ instance, objectId }) => {
                if (
                    instance !== undefined &&
                    principal.audience === "model"
                ) {
                    // Re-verify already-resolved target instance ACL, mask, attachment, and availability against live state.
                    await this.#targets.revalidateResolvedInstance(
                        principal,
                        activeInstance,
                        instance,
                    );
                }
                const resolvedObjects = this.#catalog.collect(
                    principal,
                    instance,
                );
                const descriptor = resolvedObjects.find(
                    (obj) => obj.id === objectId,
                );
                if (descriptor === undefined) {
                    throw new TypeError(
                        `Namespace devshell.${objectId} is not available in this session.`,
                    );
                }
                return descriptor;
            },
            resolveModelInstanceTarget: (signal) =>
                this.#targets.createModelInstanceTargetResolver(
                    principal,
                    activeInstance,
                    activeWorkspace,
                    signal,
                ),
            ...(workingDirectory === undefined ? {} : { workingDirectory }),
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
                ...(activeInstance === undefined ? {} : { activeInstance }),
                ...(activeWorkspace === undefined ? {} : { activeWorkspace }),
                principal,
                ...(requestedWorkspace === undefined
                    ? {}
                    : { requestedWorkspace }),
                ...(instance === undefined ? {} : { resolvedInstance: instance }),
                signal,
                ...(workingDirectory === undefined
                    ? {}
                    : { workingDirectory }),
            });
            return { instance, workspace };
        };

        const activeInstanceLabel =
            activeInstance === undefined
                ? undefined
                : principal.audience === "model" && principal.autoRemote !== true
                  ? "current"
                  : activeInstance;

        const objectsFor = (label?: string) => this.#catalog.collect(
            principal, this.#targets.resolveCatalogInstance(principal, activeInstance, label),
        );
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
            defaultWorkspace: (label) =>
                principal.audience === "native" &&
                workingDirectory !== undefined &&
                this.#targets.isLocalInstance(label)
                    ? workingDirectory
                    : undefined,
            instanceObjects: (label) => buildBootstrapCatalog({
                audience: principal.audience,
                objects: objectsFor(label).filter((obj) => obj.scopeLevel === "instance"),
            }).objects,
            help: (target, filter, label, handleId) => {
                const objects = handleId !== undefined && target !== undefined
                    ? [session.handleDescriptor(target, handleId)]
                    : objectsFor(label);
                return this.#catalog.renderDts(objects, target, filter);
            },
            invoke: async (call) => {
                const { instance, workspace } = await resolveTarget(
                    call.instance,
                    call.workspace,
                    call.signal,
                );
                const resolvedObjects = this.#catalog.collect(
                    principal,
                    instance,
                );
                const descriptor = resolvedObjects.find(
                    (obj) => obj.id === call.objectId,
                );
                if (descriptor === undefined) {
                    throw new TypeError(
                        `Namespace devshell.${call.objectId} is not available in this session.`,
                    );
                }
                const method = descriptor.methods.find(
                    (m) => m.name === call.method,
                );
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
                const requiresWorkspace =
                    method.requiresWorkspace ?? descriptor.requiresWorkspace;
                if (
                    requiresWorkspace === true &&
                    workspace === undefined &&
                    !(
                        typeof validatedInput === "object" &&
                        validatedInput !== null &&
                        !Array.isArray(validatedInput) &&
                        typeof (validatedInput as Record<string, unknown>)
                            .workspace === "string"
                    )
                ) {
                    throw new TypeError(
                        `Method devshell.${call.objectId}.${call.method} requires an active workspace.`,
                    );
                }
                const provider = this.#catalog.findProvider(
                    call.objectId,
                    principal,
                    instance,
                );
                const invocationContext = session.buildInvocationContext({
                    ...(instance === undefined ? {} : { instance }),
                    signal: call.signal,
                    ...(workspace === undefined ? {} : { workspace }),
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
                const { instance, workspace } = await resolveTarget(
                    call.instance,
                    call.workspace,
                    call.signal,
                );
                const resolvedObjects = this.#catalog.collect(
                    principal,
                    instance,
                );
                const descriptor = resolvedObjects.find(
                    (obj) => obj.id === call.objectId,
                );
                if (descriptor === undefined) {
                    throw new TypeError(
                        `Namespace devshell.${call.objectId} is not available in this session.`,
                    );
                }
                if (descriptor.callable !== true) {
                    throw new TypeError(
                        `devshell.${call.objectId} is not callable.`,
                    );
                }
                const provider = this.#catalog.findProvider(
                    call.objectId,
                    principal,
                    instance,
                );
                return await session.openHandle({
                    descriptor,
                    ...(instance === undefined ? {} : { instance }),
                    objectId: call.objectId,
                    provider,
                    signal: call.signal,
                    target: call.target,
                    ...(workspace === undefined ? {} : { workspace }),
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
                    throw new Error(
                        "ready() requires a bound instance and workspace.",
                    );
                }
                if (
                    this.#instances !== undefined &&
                    this.#instances.get(instance) === undefined
                ) {
                    throw new Error(`Instance ${instance} is unavailable.`);
                }
                const publicInstance =
                    principal.audience === "model"
                        ? call.instance === undefined ||
                          call.instance === "current" ||
                          call.instance === activeInstance
                            ? "current"
                            : call.instance
                        : instance;
                if (this.#endpoint !== undefined) {
                    const envelope = await createProcessTransport(
                        this.#endpoint,
                        instance,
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

        const output = await this.#engine.evaluate({
            bridge,
            onClose: () => session.closeAll(),
            ...(request.filename === undefined
                ? {}
                : { filename: request.filename }),
            ...(options.onLog === undefined ? {} : { onLog: options.onLog }),
            ...(options.signal === undefined
                ? {}
                : { signal: options.signal }),
            source: request.source,
            timeoutDetails: () =>
                observedTasks.size === 0
                    ? undefined
                    : {
                          observedTasks: [...observedTasks.values()] as unknown as JsonValue,
                      },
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

    #resolveDefaultNativeInstance() {
        const config = this.#config?.();
        return resolveDefaultLocalInstance({
            ...(config?.control.defaultInstance === undefined
                ? {}
                : { configuredDefault: config.control.defaultInstance }),
            ...(config?.instances === undefined
                ? {}
                : { configuredInstances: config.instances }),
            ...(this.#instances === undefined
                ? {}
                : { instances: this.#instances }),
        });
    }
}
