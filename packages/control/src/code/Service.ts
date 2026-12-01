import { randomUUID } from "node:crypto";

import {
    createProcessTransport,
    type CodeDescribeRequest,
    type CodeDescribeResult,
    type CodeEvalRequest,
    type CodeEvalResult,
    type Endpoint,
} from "@portable-devshell/shared";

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

export class CodeService implements CodeRuntime {
    readonly #catalog: DescriptorCatalog;
    readonly #endpoint?: Endpoint;
    readonly #engine: QuickJsEngine;
    readonly #instances?: InstanceRegistry;
    readonly #targets: TargetResolver;

    constructor(options: CodeServiceOptions = {}) {
        this.#catalog = new DescriptorCatalog(options.providers);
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
        return this.#catalog.describe(request, principal);
    }

    larkGrammar(
        principal: CodeExecutionPrincipal,
        instance?: string,
    ): string {
        const objects = this.#catalog.collect(
            principal,
            instance ?? principal.instance,
        );
        return emitCodeModeLarkGrammar(objects);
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
        const workingDirectory =
            request.workingDirectory ?? principal.workingDirectory;

        const descriptors = this.#catalog.collect(principal, activeInstance);
        const remoteAccess =
            principal.audience === "model" && activeInstance !== undefined
                ? this.#targets.hasRemoteAccess(activeInstance)
                : undefined;

        const session = new HandleSession({
            ...(activeInstance === undefined ? {} : { activeInstance }),
            ...(activeWorkspace === undefined ? {} : { activeWorkspace }),
            parentCallId: callId,
            principal,
            ...(remoteAccess === undefined ? {} : { remoteAccess }),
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
            const workspace = await this.#targets.resolveTargetWorkspace({
                ...(activeInstance === undefined ? {} : { activeInstance }),
                ...(activeWorkspace === undefined ? {} : { activeWorkspace }),
                principal,
                ...(requestedWorkspace === undefined
                    ? {}
                    : { requestedWorkspace }),
                ...(instance === undefined ? {} : { resolvedInstance: instance }),
                signal,
            });
            return { instance, workspace };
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
                this.#catalog.renderDts(
                    this.#catalog.collect(principal, activeInstance),
                    target,
                    filter,
                ),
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
                return await provider.invoke(
                    call.objectId,
                    call.method,
                    validatedInput,
                    invocationContext,
                );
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
                    ...(instance === undefined ? {} : { instance }),
                    objectId: call.objectId,
                    provider,
                    signal: call.signal,
                    target: call.target,
                    ...(workspace === undefined ? {} : { workspace }),
                });
            },
            invokeHandle: async (call) => {
                const handleTarget = session.getHandleTarget(
                    call.objectId,
                    call.handleId,
                );
                const resolvedObjects = this.#catalog.collect(
                    principal,
                    handleTarget?.instance ?? activeInstance,
                );
                const descriptor = resolvedObjects.find(
                    (obj) => obj.id === call.objectId,
                );
                let input = call.input;
                if (descriptor?.handleMethods !== undefined) {
                    const method = descriptor.handleMethods.find(
                        (m) => m.name === call.method,
                    );
                    if (method === undefined) {
                        throw new TypeError(
                            `Unknown handle method devshell.${call.objectId}(...).${call.method}.`,
                        );
                    }
                    input = validateMethodInput(
                        call.objectId,
                        method,
                        call.input,
                    );
                }
                return await session.invokeHandle({
                    handleId: call.handleId,
                    input,
                    method: call.method,
                    objectId: call.objectId,
                    signal: call.signal,
                });
            },
            ready: async (call) => {
                const { instance, workspace } = await resolveTarget(
                    call.instance,
                    call.workspace,
                    call.signal,
                );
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

        try {
            const output = await this.#engine.evaluate({
                bridge,
                ...(request.filename === undefined
                    ? {}
                    : { filename: request.filename }),
                ...(options.onLog === undefined ? {} : { onLog: options.onLog }),
                ...(options.signal === undefined
                    ? {}
                    : { signal: options.signal }),
                source: request.source,
                ...(request.timeoutMs === undefined
                    ? {}
                    : { timeoutMs: request.timeoutMs }),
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
            await session.closeAll();
        }
    }
}
