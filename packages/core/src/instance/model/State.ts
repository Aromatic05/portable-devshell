import {
    createRemoteError,
    runtimeErrorCodes,
    type ApprovalRequest,
    type ControlInstanceConfig,
    type Endpoint,
    type InstanceName,
    type JsonValue,
    type ToolDefinition,
    createToolCallRuntime,
    createToolCallTargetTransport,
    type ToolCallRuntime,
    type WorkerWorkspacePrepareResult,
} from "@portable-devshell/shared";

import type { ApprovalRuntime } from "../../approval/Api.js";
import { createApprovalRuntime } from "../../approval/index.js";
import { registerApprovalToolCallReview } from "../../approval/Public.js";
import type { AuditRuntime } from "../../audit/Api.js";
import type { TaskRuntime } from "../../task/Api.js";
import { createTaskRuntime } from "../../task/index.js";
import {
    installWorkspaceGoalTool,
    isWaitHandoffCandidate,
    rewriteWaitToolCall,
    workspaceGoalDefinition,
} from "../../task/Public.js";
import { mcpAppActionDefinition, mcpAppReentryDefinition, mcpAppOpenDefinition } from "../mcpapp/Definition.js";
import { installMcpAppOpen } from "../mcpapp/Open.js";
import { installMcpAppAction } from "../mcpapp/index.js";
import { installMcpAppReentry } from "../mcpapp/Reentry.js";
import type { TerminalRuntime } from "../../terminal/Api.js";
import { createTerminalRuntime } from "../../terminal/index.js";
import type {
    ToolCallDispatchRequest,
    ToolCallExecutionRuntime,
    ToolCallTarget,
} from "../../toolcall/Api.js";
import { createToolCallExecutionRuntime } from "../../toolcall/index.js";
import type { WorkerTerminalPort } from "../../terminal/Api.js";
import type { InstancePaths } from "./Paths.js";
import {
    InstanceToolCatalog,
    type InstanceToolDefinitionRegistration,
} from "./Tools.js";

interface InstanceStateDependencies {
    acquireLease(): { release(): void };
    appendEvent(type: string, data?: JsonValue): Promise<void>;
    audit: AuditRuntime;
    assertReady(): void;
    config: ControlInstanceConfig;
    endpoint: Endpoint;
    instanceName: InstanceName;
    paths: InstancePaths;
    prepareWorkspace(workspace: string): Promise<WorkerWorkspacePrepareResult>;
    readTools(): Promise<readonly ToolDefinition[]>;
    releaseWorkspace(workspace: string): Promise<void>;
    terminal: WorkerTerminalPort;
}

export class InstanceState {
    readonly approval: ApprovalRuntime;
    readonly audit: AuditRuntime;
    readonly task: TaskRuntime;
    readonly terminal: TerminalRuntime;
    readonly tools: ToolCallExecutionRuntime;
    readonly toolCalls: ToolCallRuntime;
    readonly #acquireLease: InstanceStateDependencies["acquireLease"];
    readonly #instanceName: InstanceName;
    readonly #endpoint: Endpoint;
    readonly #toolDefinitions = new InstanceToolCatalog();
    readonly #workerToolRegistration: InstanceToolDefinitionRegistration;
    readonly #domainToolRegistration: InstanceToolDefinitionRegistration;
    readonly #toolCallUnregister: readonly (() => void)[];
    #terminalNotificationUnregister?: () => void;
    #toolCallEndpoint?: Endpoint;
    #closePromise?: Promise<void>;
    #retirePromise?: Promise<void>;
    #retiring = false;

    constructor(dependencies: InstanceStateDependencies) {
        const { audit, config, instanceName, paths } = dependencies;
        this.#acquireLease = dependencies.acquireLease;
        this.#instanceName = instanceName;
        this.#endpoint = dependencies.endpoint;
        this.audit = audit;
        const appendEvent = dependencies.appendEvent;
        this.approval = createApprovalRuntime({
            appendEvent,
            instanceName,
            policy: config.approvalPolicy,
            stateStore: audit.api.state<ApprovalRequest>("approvals"),
        });
        this.tools = createToolCallExecutionRuntime({
            appendEvent,
            assertReady: dependencies.assertReady,
            audit: audit.api,
            endpoint: dependencies.endpoint,
            instanceName,
            onExecutionActivity: (ctxId, kind) => this.task.api.goal.touch(ctxId, kind),
            prepareWorkspace: dependencies.prepareWorkspace,
            readTools: dependencies.readTools,
            releaseWorkspace: dependencies.releaseWorkspace,
        });
        this.task = createTaskRuntime({
            appendEvent: async (type, data) => {
                await appendEvent(type, data);
            },
            instanceName,
            invokeTool: (toolName, input, context, signal) =>
                this.tools.invokeInternal(toolName, input, context, signal),
            waitLeases: this.tools.waitLeases,
            paths,
        });
        this.terminal = createTerminalRuntime(dependencies.terminal, {
            onControlReleased: async (session) => {
                await appendEvent("terminal.controlReleased", {
                    cols: session.cols,
                    ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
                    generation: session.generation,
                    ...(session.name === undefined ? {} : { name: session.name }),
                    releasedAt: new Date().toISOString(),
                    rows: session.rows,
                    terminalId: session.terminalId,
                    ...(session.workspace === undefined
                        ? {}
                        : { workspace: session.workspace }),
                });
            },
        });
        if (typeof dependencies.terminal?.onNotification === "function") {
            this.#terminalNotificationUnregister =
                dependencies.terminal.onNotification((notification) => {
                    if (
                        this.#retiring ||
                        notification.method !== "terminal.control" ||
                        notification.params.humanControl !== false
                    ) {
                        return;
                    }
                    const registered = this.terminal.sessions.api
                        .list(instanceName)
                        .some(
                            (session) =>
                                session.terminalId ===
                                notification.params.terminalId,
                        );
                    if (registered) return;
                    const {
                        cols,
                        cwd,
                        generation,
                        name,
                        rows,
                        terminalId,
                        workspace,
                    } = notification.params;
                    void appendEvent("terminal.controlReleased", {
                        ...(cols === undefined ? {} : { cols }),
                        ...(cwd === undefined ? {} : { cwd }),
                        generation,
                        ...(name === undefined ? {} : { name }),
                        releasedAt: new Date().toISOString(),
                        ...(rows === undefined ? {} : { rows }),
                        terminalId,
                        ...(workspace === undefined ? {} : { workspace }),
                    }).catch(() => undefined);
                });
        }
        this.#workerToolRegistration = this.#toolDefinitions.register([]);
        this.#domainToolRegistration = this.#toolDefinitions.register(
            [workspaceGoalDefinition(), mcpAppActionDefinition(), mcpAppReentryDefinition(), mcpAppOpenDefinition()],
        );
        this.toolCalls = createToolCallRuntime({
            resolveTarget: (target) => {
                // Local calls already hold admission at the Host Route or
                // Instance ingress. A second lease after Approval would reject
                // an admitted call once retirement has begun.
                if (target === instanceName)
                    return { dispatch: (request) => this.callTool(request) };
                if (this.#toolCallEndpoint === undefined) {
                    throw createRemoteError({
                        code: runtimeErrorCodes.instanceNotReady,
                        details: { instance: target },
                        message: `Instance ${instanceName} cannot route a tool call to ${target} before its host endpoint is attached.`,
                        retryable: false,
                    });
                }
                return createToolCallTargetTransport(this.#toolCallEndpoint, target);
            },
        });
        this.#toolCallUnregister = [
            registerApprovalToolCallReview(
                this.toolCalls.hooks,
                this.approval.api,
            ),
            installWorkspaceGoalTool(this.toolCalls.hooks, this.task.api.goal),
            installMcpAppAction(this.toolCalls.hooks, {
                approval: this.approval.api,
                task: this.task.api,
            }),
            installMcpAppReentry(this.toolCalls.hooks, this.task.api),
            installMcpAppOpen(this.toolCalls.hooks),
        ];
    }

    get toolDefinitions(): InstanceToolCatalog {
        return this.#toolDefinitions;
    }

    attachToolCallEndpoint(endpoint: Endpoint): void {
        this.#toolCallEndpoint = endpoint;
    }

    async callTool(request: ToolCallDispatchRequest): Promise<JsonValue> {
        // Instance-owned executors and Wait effects are resolved after routing.
        // Caller hooks/adapters still travel through the existing Target Transport.
        const execute = this.toolCalls.lookupExecute(request.value.toolName);
        const value = await rewriteWaitToolCall({
            callId: request.callId, direction: "inbound", value: request.value,
        }, this.task.api.wait);
        const handoff = isWaitHandoffCandidate(value);
        const { waitHandoff: _waitHandoff, ...context } = value.context;
        if (handoff) await this.task.beginWaitCall(request.callId);
        return await this.tools.target().dispatch({
            ...request,
            execute,
            ...(handoff ? { finalize: () => this.task.finishWaitCall(request.callId) } : {}),
            value: {
                ...value,
                context: handoff ? { ...context, waitHandoff: true } : context,
            },
            hooks: {
                review: (input) => request.hooks.review(input),
                rewrite: async (input) => rewriteWaitToolCall({
                    ...input, value: await request.hooks.rewrite(input),
                }, this.task.api.wait),
            },
        });
    }

    target(): ToolCallTarget {
        return {
            dispatch: async (request) => {
                const lease = this.#acquireLease();
                try {
                    return await this.callTool(request);
                } finally {
                    lease.release();
                }
            },
        };
    }

    setPresentationImagePersister(
        persister?: import("../../toolcall/Api.js").ToolCallPresentationImagePersister,
    ): void {
        this.tools.setPresentationImagePersister(persister);
    }

    async refreshTools(): Promise<void> {
        if (this.#retiring)
            throw new Error(
                `Instance ${this.#instanceName} domains are retiring.`,
            );
        const identity = this.#endpoint.connectionIdentity;
        const definitions = await this.tools.refreshTools();
        if (this.#retiring || this.#endpoint.connectionIdentity !== identity) return;
        this.#workerToolRegistration.replace(definitions);
        this.task.resume();
    }

    async prepareRetirement(): Promise<void> {
        this.#retiring = true;
        await this.approval.retire("Instance generation retired.");
    }

    retire(): Promise<void> {
        this.#retirePromise ??= this.#retire().catch((error) => {
            this.#retirePromise = undefined;
            throw error;
        });
        return this.#retirePromise;
    }

    close(): Promise<void> {
        this.#closePromise ??= this.#close().catch((error) => {
            this.#closePromise = undefined;
            throw error;
        });
        return this.#closePromise;
    }

    async handleReadyChanged(ready: boolean): Promise<void> {
        if (this.#retiring) return;
        if (ready) await this.refreshTools();
        else this.#workerToolRegistration.replace([]);
    }

    async #retire(): Promise<void> {
        this.#retiring = true;
        const failures: unknown[] = [];
        const close = async (operation: () => unknown | Promise<unknown>) => {
            try {
                await operation();
            } catch (error) {
                failures.push(error);
            }
        };
        await close(() => this.approval.close());
        await close(() => this.task.close());
        for (const unregister of [...this.#toolCallUnregister].reverse())
            await close(() => unregister());
        await close(() => this.toolCalls.close());
        await close(() => this.tools.close());
        await close(() => {
            this.#terminalNotificationUnregister?.();
            this.#terminalNotificationUnregister = undefined;
        });
        await close(() => this.terminal.sessions.close());
        await close(() => this.#workerToolRegistration.dispose());
        await close(() => this.#domainToolRegistration.dispose());
        if (failures.length > 0)
            throw new AggregateError(
                failures,
                `Instance ${this.#instanceName} domains failed to close.`,
            );
    }

    async #close(): Promise<void> {
        // Domain retirement may append terminal Audit events. Preserve the
        // database if retirement fails so the next close() can retry safely.
        await this.retire();
        await this.audit.close();
    }
}
