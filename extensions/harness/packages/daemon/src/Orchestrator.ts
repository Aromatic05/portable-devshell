import { randomUUID } from "node:crypto";
import { join } from "node:path";

import {
    BridgeToolSurface,
    isControlOfflineError,
    type ControlBridgeSession,
    type ControlClientLike,
} from "@portable-devshell/harness-bridge-devshell";
import {
    createChildAgentPath,
    createMainAgentPath,
    generateSessionId,
    parseAgentPath,
    type AgentInteractInput,
    type AgentInteractResult,
    type AgentManageInput,
    type AgentManageResult,
    type AgentSpawnInput,
    type AgentSpawnResult,
    type ApprovalDecision,
    type ApprovalRecord,
    type ApprovalSource,
    type BoardPostRecord,
    type DiffCommentRecord,
    type DiffFileRecord,
    type DriverInstanceConfig,
    type DriverStatusEntry,
    type ExecutionMode,
    type HarnessCommand,
    type InstanceStatusEntry,
    type InteractMode,
    type JsonValue,
    type MemoryRecord,
    type ProjectRecord,
    type RunState,
    type ScheduleRecord,
    type SessionRecord,
    type ShellSnapshot,
    type StepItem,
    type ThreadDetailSnapshot,
    type ThreadRecord,
    type ToolCallStepItem,
    type TurnRecord,
} from "@portable-devshell/harness-contracts";
import { AcpDriver } from "@portable-devshell/harness-driver-acp";
import { ClaudeCodeDriver } from "@portable-devshell/harness-driver-claude";
import { CodexDriver } from "@portable-devshell/harness-driver-codex";
import {
    DriverCapabilityError,
    DriverRegistry,
    assertCapabilities,
    type DriverMcpInjection,
    type DriverTurnEvent,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";
import { NativeDriver } from "@portable-devshell/harness-driver-native";

import { ChannelManager, WebhookChannelAdapter } from "./ChannelManager.js";
import { EffectWorker } from "./EffectWorker.js";
import { EventStore } from "./EventStore.js";
import {
    ScopedMcpBridge,
    type BridgeMemoryUpsertInput,
    type BridgeScopeGrant,
} from "./ScopedMcpBridge.js";
import { VcsService } from "./VcsService.js";

export const DEFAULT_MAX_AGENT_DEPTH = 2;
export const DEFAULT_MAX_AUTO_WAKEUPS = 6;

export class OrchestratorError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "OrchestratorError";
        this.code = code;
    }
}

export interface ApprovalRequestInput {
    readonly threadId: string;
    readonly threadPath: string;
    readonly turnId?: string;
    readonly source: ApprovalSource;
    readonly toolName: string;
    readonly summary: string;
    readonly input?: JsonValue;
    readonly signal?: AbortSignal;
}

interface PendingApprovalEntry {
    readonly approval: ApprovalRecord;
    readonly resolve: (decision: ApprovalDecision) => void;
    readonly cleanup: () => void;
}

/**
 * Unified Approval Queue normalizing driver-native and DevShell Bridge
 * permission requests into a single persisted ApprovalRecord flow (INV-8).
 */
export class ApprovalQueue {
    readonly #store: EventStore;
    readonly #pending = new Map<string, PendingApprovalEntry>();
    readonly #sessionApproved = new Map<string, Set<string>>();

    constructor(store: EventStore) {
        this.#store = store;
    }

    isSessionApproved(threadId: string, toolName: string): boolean {
        return this.#sessionApproved.get(threadId)?.has(toolName) === true;
    }

    clearThreadSessionApprovals(threadId: string): void {
        this.#sessionApproved.delete(threadId);
    }

    async requestApproval(
        req: ApprovalRequestInput,
        signal?: AbortSignal,
    ): Promise<ApprovalDecision> {
        if (this.isSessionApproved(req.threadId, req.toolName)) {
            return "approve_session";
        }
        const effectiveSignal =
            req.signal !== undefined && signal !== undefined
                ? AbortSignal.any([req.signal, signal])
                : (signal ?? req.signal);
        if (effectiveSignal?.aborted) {
            return "deny";
        }

        const now = new Date().toISOString();
        const approvalId = randomUUID();
        const thread = this.#store.getThread(req.threadId);
        const approval: ApprovalRecord = {
            id: approvalId,
            threadId: req.threadId,
            threadPath: req.threadPath,
            ...(req.turnId !== undefined ? { turnId: req.turnId } : {}),
            source: req.source,
            toolName: req.toolName,
            summary: req.summary,
            ...(req.input !== undefined ? { input: req.input } : {}),
            status: "pending",
            createdAt: now,
        };

        const scope = {
            projectId: thread?.projectId,
            sid: thread?.sid,
            threadId: req.threadId,
        };

        this.#store.appendEvent({ type: "approval.requested", approval }, scope);

        if (req.turnId) {
            this.#store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        kind: "approval",
                        id: `approval-item:${approvalId}`,
                        threadId: req.threadId,
                        turnId: req.turnId,
                        seq: this.#store.nextItemSeq(req.threadId),
                        approvalId,
                        source: req.source,
                        toolName: req.toolName,
                        summary: req.summary,
                        ...(req.input !== undefined ? { input: req.input } : {}),
                        status: "pending",
                        createdAt: now,
                    },
                },
                scope,
            );
            this.#store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId: req.threadId,
                    turnId: req.turnId,
                    state: "waiting_approval",
                },
                scope,
            );
        }

        return await new Promise<ApprovalDecision>((resolveDecision) => {
            const onAbort = () => {
                const entry = this.#pending.get(approvalId);
                if (!entry) return;
                this.#pending.delete(approvalId);
                entry.cleanup();
                const expired: ApprovalRecord = {
                    ...entry.approval,
                    status: "expired",
                    reason: "Turn aborted while awaiting approval",
                    resolvedAt: new Date().toISOString(),
                };
                this.#store.appendEvent({ type: "approval.resolved", approval: expired }, scope);
                resolveDecision("deny");
            };

            effectiveSignal?.addEventListener("abort", onAbort, { once: true });

            this.#pending.set(approvalId, {
                approval,
                resolve: resolveDecision,
                cleanup: () => {
                    effectiveSignal?.removeEventListener("abort", onAbort);
                },
            });
        });
    }

    resolveApproval(
        approvalId: string,
        decision: ApprovalDecision,
        reason?: string,
    ): ApprovalRecord {
        const stored = this.#store.getApproval(approvalId);
        if (!stored) {
            throw new OrchestratorError(
                "approval.not_found",
                `Approval "${approvalId}" not found.`,
            );
        }
        if (stored.status !== "pending") {
            throw new OrchestratorError(
                "approval.already_resolved",
                `Approval "${approvalId}" is already ${stored.status}.`,
            );
        }

        if (decision === "approve_session") {
            let set = this.#sessionApproved.get(stored.threadId);
            if (!set) {
                set = new Set();
                this.#sessionApproved.set(stored.threadId, set);
            }
            set.add(stored.toolName);
        }

        const resolvedAt = new Date().toISOString();
        const updated: ApprovalRecord = {
            ...stored,
            status: decision === "deny" ? "denied" : "approved",
            decision,
            ...(reason !== undefined ? { reason } : {}),
            resolvedAt,
        };

        const thread = this.#store.getThread(stored.threadId);
        const scope = {
            projectId: thread?.projectId,
            sid: thread?.sid,
            threadId: stored.threadId,
        };
        this.#store.appendEvent({ type: "approval.resolved", approval: updated }, scope);

        if (
            stored.turnId &&
            thread?.runState === "waiting_approval" &&
            this.#store.listPendingApprovals(stored.threadId).length === 0
        ) {
            this.#store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId: stored.threadId,
                    turnId: stored.turnId,
                    state: "running",
                },
                scope,
            );
        }

        const pending = this.#pending.get(approvalId);
        if (pending) {
            this.#pending.delete(approvalId);
            pending.cleanup();
            pending.resolve(decision);
        }

        return updated;
    }

    cancelAll(): void {
        const entries = [...this.#pending.values()];
        this.#pending.clear();
        for (const entry of entries) {
            entry.cleanup();
            entry.resolve("deny");
        }
    }
}

export interface HarnessOrchestratorOptions {
    readonly store: EventStore;
    readonly effects?: EffectWorker;
    readonly registry?: DriverRegistry;
    readonly vcs?: VcsService;
    readonly controlClient?: ControlClientLike;
    readonly maxAgentDepth?: number;
    readonly maxAutoWakeups?: number;
    readonly bridgeEndpointUrl?: string;
    readonly scheduleTickIntervalMs?: number;
    readonly autoStartSchedules?: boolean;
    readonly registerDefaultWebhook?: boolean;
}

export class HarnessOrchestrator {
    readonly store: EventStore;
    readonly effects: EffectWorker;
    readonly registry: DriverRegistry;
    readonly vcs: VcsService;
    readonly approvals: ApprovalQueue;
    readonly bridge: ScopedMcpBridge;
    readonly channels: ChannelManager;

    readonly #controlClient?: ControlClientLike;
    readonly #maxAgentDepth: number;
    readonly #maxAutoWakeups: number;
    readonly #activeTurnControllers = new Map<string, AbortController>();
    readonly #autoWakeupCounts = new Map<string, number>();
    #bridgeEndpointUrl?: string;

    constructor(options: HarnessOrchestratorOptions) {
        this.store = options.store;
        this.effects = options.effects ?? new EffectWorker();
        this.registry = options.registry ?? new DriverRegistry();
        this.vcs = options.vcs ?? new VcsService();
        this.#controlClient = options.controlClient;
        this.#maxAgentDepth = options.maxAgentDepth ?? DEFAULT_MAX_AGENT_DEPTH;
        this.#maxAutoWakeups = options.maxAutoWakeups ?? DEFAULT_MAX_AUTO_WAKEUPS;
        this.#bridgeEndpointUrl = options.bridgeEndpointUrl;

        // Register first-party drivers if caller did not supply overrides
        if (!this.registry.has("native")) {
            this.registry.register(new NativeDriver());
        }
        if (!this.registry.has("claude")) {
            this.registry.register(new ClaudeCodeDriver());
        }
        if (!this.registry.has("codex")) {
            this.registry.register(new CodexDriver());
        }
        if (!this.registry.has("acp")) {
            this.registry.register(new AcpDriver());
        }

        this.approvals = new ApprovalQueue(this.store);
        this.bridge = new ScopedMcpBridge({
            store: this.store,
            spawnAgent: async (scope, input) => await this.#bridgeSpawnAgent(scope, input),
            interactAgent: async (scope, target, input) =>
                await this.#bridgeInteractAgent(scope, target, input),
            manageAgent: async (scope, target, input) =>
                await this.#bridgeManageAgent(scope, target, input),
            upsertMemory: async (scope, input) => this.#bridgeUpsertMemory(scope, input),
            postBoard: async (scope, title, content) =>
                this.#bridgePostBoard(scope, title, content),
            requestBridgeApproval: async (scope, req) => {
                const activeController = this.#activeTurnControllers.get(scope.threadId);
                const activeThread = this.store.getThread(scope.threadId);
                return await this.approvals.requestApproval(
                    {
                        threadId: scope.threadId,
                        threadPath: scope.selfPath,
                        ...(activeController !== undefined && activeThread?.lastTurnId !== undefined
                            ? { turnId: activeThread.lastTurnId }
                            : {}),
                        source: "bridge",
                        toolName: req.toolName,
                        summary: req.summary,
                        input: req.input,
                    },
                    activeController?.signal,
                );
            },
        });

        this.channels = new ChannelManager(
            this.store,
            this.effects,
            async (command) => await this.handleCommand(command),
            {
                tickIntervalMs: options.scheduleTickIntervalMs,
                autoStartTimer: options.autoStartSchedules ?? false,
            },
        );

        if (options.registerDefaultWebhook !== false) {
            this.channels.registerAdapter(
                new WebhookChannelAdapter({
                    id: "default-webhook",
                    name: "Inbound Webhook",
                }),
            );
        }
    }

    setBridgeEndpointUrl(url: string): void {
        this.#bridgeEndpointUrl = url;
    }

    async start(): Promise<void> {
        this.store.recoverInterruptedRuns();
        await this.channels.start();
    }

    async close(): Promise<void> {
        await this.channels.stop();
        this.approvals.cancelAll();
        for (const controller of this.#activeTurnControllers.values()) {
            controller.abort();
        }
        this.#activeTurnControllers.clear();
        await this.effects.close();
        await this.registry.disposeAll();
    }

    // ---- Snapshot & Query Helpers ----

    async getShellSnapshot(): Promise<ShellSnapshot> {
        const [drivers, instances] = await Promise.all([
            this.getDriverStatuses(),
            this.getInstanceStatuses(),
        ]);
        return this.store.getShellSnapshot({
            drivers,
            instances,
            channels: this.channels.listStatuses(),
            controlConnected: this.#controlClient?.isConnected() ?? false,
        });
    }

    async getThreadDetail(threadId: string): Promise<ThreadDetailSnapshot | undefined> {
        const thread = this.store.getThread(threadId);
        if (!thread) return undefined;
        let diff: DiffFileRecord[] = [];
        const workPath = thread.target.worktree?.path ?? thread.target.path;
        if (workPath && (thread.target.instance === "local" || thread.target.instance === "")) {
            diff = await this.vcs.getWorkingDiff(workPath).catch(() => []);
        }
        return this.store.getThreadDetail(threadId, diff);
    }

    async getDriverStatuses(): Promise<DriverStatusEntry[]> {
        const configs = this.store.listDriverConfigs();
        return await Promise.all(
            configs.map(async (config): Promise<DriverStatusEntry> => {
                const driver = this.registry.get(config.driver);
                if (!driver) {
                    return {
                        config,
                        capabilities: {
                            streaming: false,
                            thinking: false,
                            resume: false,
                            steer: false,
                            followUp: false,
                            fork: false,
                            rollbackConversation: false,
                            approvalInterception: false,
                            mcpInjection: false,
                            disableBuiltinTools: false,
                            modelSelection: false,
                        },
                        available: false,
                        detail: `Driver "${config.driver}" is not registered.`,
                    };
                }
                if (!config.enabled) {
                    return {
                        config,
                        capabilities: driver.capabilities,
                        available: false,
                        detail: "Disabled in configuration",
                    };
                }
                try {
                    const health = await driver.probe(config);
                    return {
                        config,
                        capabilities: driver.capabilities,
                        available: health.available,
                        ...(health.detail !== undefined ? { detail: health.detail } : {}),
                    };
                } catch (error: unknown) {
                    return {
                        config,
                        capabilities: driver.capabilities,
                        available: false,
                        detail: error instanceof Error ? error.message : String(error),
                    };
                }
            }),
        );
    }

    async getInstanceStatuses(): Promise<InstanceStatusEntry[]> {
        if (this.#controlClient && this.#controlClient.isConnected()) {
            try {
                const list = await this.#controlClient.listInstances();
                return list.map((item) => ({
                    name: item.name,
                    ready: item.ready,
                    ...(item.kind !== undefined ? { kind: item.kind } : {}),
                }));
            } catch (error) {
                if (!isControlOfflineError(error)) {
                    throw error;
                }
            }
        }
        return [{ name: "local", ready: true, kind: "local" }];
    }

    // ---- Command Processor ----

    async handleCommand(command: HarnessCommand): Promise<JsonValue> {
        switch (command.type) {
            case "project.create":
                return this.#handleProjectCreate(command);
            case "project.update":
                return this.#handleProjectUpdate(command);
            case "project.delete":
                return this.#handleProjectDelete(command.projectId);
            case "thread.create":
                return await this.#handleThreadCreate(command);
            case "thread.send":
                return await this.#handleThreadSend(command, false);
            case "thread.abort":
                return await this.#handleThreadAbort(command.threadId);
            case "thread.terminate":
                return await this.#handleThreadTerminate(command.threadId, command.reason);
            case "thread.rollback":
                return await this.#handleThreadRollback(command.threadId, command.turnId);
            case "thread.switch_driver":
                return this.#handleThreadSwitchDriver(
                    command.threadId,
                    command.driverInstanceId,
                    command.model,
                );
            case "approval.resolve": {
                const resolved = this.approvals.resolveApproval(
                    command.approvalId,
                    command.decision,
                    command.reason,
                );
                return { approvalId: resolved.id, status: resolved.status };
            }
            case "memory.upsert": {
                const mem = this.#upsertMemoryRecord(command);
                return { memoryId: mem.id, key: mem.key, scope: mem.scope };
            }
            case "memory.delete": {
                this.store.appendEvent({ type: "memory.deleted", memoryId: command.memoryId });
                return { memoryId: command.memoryId, deleted: true };
            }
            case "diff.add_comment":
                return await this.#handleDiffAddComment(command);
            case "driver.upsert": {
                const saved = this.store.upsertDriverConfig(command.config);
                return { driverInstanceId: saved.id };
            }
            case "driver.delete": {
                const deleted = this.store.deleteDriverConfig(command.driverInstanceId);
                return { driverInstanceId: command.driverInstanceId, deleted };
            }
            case "schedule.upsert": {
                const existing = command.id ? this.store.getSchedule(command.id) : undefined;
                const record: ScheduleRecord = {
                    id: existing?.id ?? command.id ?? randomUUID(),
                    projectId: command.projectId,
                    name: command.name,
                    cronExpr: command.cronExpr,
                    prompt: command.prompt,
                    ...(command.driverInstanceId !== undefined
                        ? { driverInstanceId: command.driverInstanceId }
                        : {}),
                    ...(command.reuseThreadId !== undefined
                        ? { reuseThreadId: command.reuseThreadId }
                        : {}),
                    enabled: command.enabled,
                    ...(command.maxSteps !== undefined ? { maxSteps: command.maxSteps } : {}),
                    ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
                    createdAt: existing?.createdAt ?? new Date().toISOString(),
                };
                this.store.upsertSchedule(record);
                return { scheduleId: record.id };
            }
            case "schedule.delete": {
                const deleted = this.store.deleteSchedule(command.scheduleId);
                return { scheduleId: command.scheduleId, deleted };
            }
            case "schedule.trigger":
                return await this.channels.triggerSchedule(command.scheduleId);
        }
    }

    // ---- Command Handlers ----

    #handleProjectCreate(cmd: Extract<HarnessCommand, { type: "project.create" }>): JsonValue {
        const now = new Date().toISOString();
        const project: ProjectRecord = {
            id: randomUUID(),
            name: cmd.name.trim(),
            target: cmd.target,
            ...(cmd.defaultDriverInstanceId !== undefined
                ? { defaultDriverInstanceId: cmd.defaultDriverInstanceId }
                : {}),
            ...(cmd.gitWorktreeDefault !== undefined
                ? { gitWorktreeDefault: cmd.gitWorktreeDefault }
                : {}),
            ...(cmd.instructions !== undefined ? { instructions: cmd.instructions } : {}),
            createdAt: now,
            updatedAt: now,
        };
        this.store.appendEvent({ type: "project.upserted", project }, { projectId: project.id });
        return { projectId: project.id };
    }

    #handleProjectUpdate(cmd: Extract<HarnessCommand, { type: "project.update" }>): JsonValue {
        const existing = this.store.getProject(cmd.projectId);
        if (!existing) {
            throw new OrchestratorError(
                "project.not_found",
                `Project "${cmd.projectId}" not found.`,
            );
        }
        const updated: ProjectRecord = {
            ...existing,
            ...(cmd.name !== undefined ? { name: cmd.name.trim() } : {}),
            ...(cmd.target !== undefined ? { target: cmd.target } : {}),
            ...(cmd.defaultDriverInstanceId !== undefined
                ? { defaultDriverInstanceId: cmd.defaultDriverInstanceId }
                : {}),
            ...(cmd.gitWorktreeDefault !== undefined
                ? { gitWorktreeDefault: cmd.gitWorktreeDefault }
                : {}),
            ...(cmd.instructions !== undefined ? { instructions: cmd.instructions } : {}),
            updatedAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "project.upserted", project: updated },
            { projectId: updated.id },
        );
        return { projectId: updated.id };
    }

    #handleProjectDelete(projectId: string): JsonValue {
        this.store.appendEvent({ type: "project.deleted", projectId }, { projectId });
        return { projectId, deleted: true };
    }

    async #handleThreadCreate(
        cmd: Extract<HarnessCommand, { type: "thread.create" }>,
    ): Promise<JsonValue> {
        const project = this.store.getProject(cmd.projectId);
        if (!project) {
            throw new OrchestratorError(
                "project.not_found",
                `Project "${cmd.projectId}" not found.`,
            );
        }

        const driverConfig = this.#resolveDriverConfig(
            cmd.driverInstanceId ?? project.defaultDriverInstanceId,
        );

        const now = new Date().toISOString();
        let sid: string;
        let path: string;
        let parentThreadId: string | undefined;
        let parentPath: string | undefined;

        if (cmd.parentThreadId) {
            const parent = this.store.getThread(cmd.parentThreadId);
            if (!parent) {
                throw new OrchestratorError(
                    "thread.parent_not_found",
                    `Parent thread "${cmd.parentThreadId}" not found.`,
                );
            }
            sid = parent.sid;
            parentThreadId = parent.id;
            parentPath = parent.path;
            const childName = cmd.name?.trim() || `agent-${randomUUID().slice(0, 6)}`;
            path = createChildAgentPath(parent.path, childName);
        } else {
            sid = cmd.sid ?? generateSessionId(8);
            const existingSession = this.store.getSession(sid);
            if (!existingSession) {
                const session: SessionRecord = {
                    sid,
                    projectId: project.id,
                    title: cmd.title?.trim() || `${project.name} session`,
                    createdAt: now,
                    updatedAt: now,
                    archived: false,
                };
                this.store.appendEvent(
                    { type: "session.created", session },
                    { projectId: project.id, sid },
                );
            }
            const mainPath = createMainAgentPath(sid);
            const existingMain = this.store.resolveActiveThreadByPath(mainPath);
            if (!existingMain) {
                path = mainPath;
            } else {
                const childName = cmd.name?.trim() || `branch-${randomUUID().slice(0, 6)}`;
                path = createChildAgentPath(mainPath, childName);
                parentThreadId = existingMain.id;
                parentPath = existingMain.path;
            }
        }

        const existingActive = this.store.resolveActiveThreadByPath(path);
        if (existingActive) {
            throw new OrchestratorError(
                "thread.path_exists",
                `An active thread already exists at "${path}".`,
            );
        }

        const baseTarget = cmd.target ?? project.target;
        let target = { ...baseTarget };
        const shouldCreateWorktree =
            cmd.worktree === true ||
            (cmd.worktree === undefined &&
                project.gitWorktreeDefault === true &&
                parentThreadId !== undefined);

        if (
            shouldCreateWorktree &&
            !target.worktree &&
            (target.instance === "local" || target.instance === "") &&
            (await this.vcs.isGitRepo(target.path))
        ) {
            const parsed = parseAgentPath(path);
            const branchName = `harness/${sid}/${parsed.name}-${randomUUID().slice(0, 4)}`;
            const worktreePath = join(
                target.path,
                ".harness-worktrees",
                `${sid}-${parsed.name}-${randomUUID().slice(0, 4)}`,
            );
            const worktree = await this.vcs.createWorktree(target.path, branchName, worktreePath);
            target = {
                ...target,
                worktree,
            };
        }

        const executionMode: ExecutionMode =
            cmd.executionMode ?? driverConfig.defaultExecutionMode ?? "local-hybrid";
        const model = cmd.model ?? driverConfig.model;

        const thread: ThreadRecord = {
            id: randomUUID(),
            sid,
            projectId: project.id,
            path,
            ...(parentThreadId !== undefined ? { parentThreadId } : {}),
            ...(parentPath !== undefined ? { parentPath } : {}),
            origin: cmd.origin ?? "user",
            lifecycle: "alive",
            runState: "idle",
            driverInstanceId: driverConfig.id,
            driverKind: driverConfig.driver,
            ...(model !== undefined ? { model } : {}),
            executionMode,
            target,
            title: cmd.title?.trim() || parseAgentPath(path).name,
            pendingApprovalCount: 0,
            createdAt: now,
            updatedAt: now,
        };

        this.store.appendEvent(
            { type: "thread.created", thread },
            { projectId: project.id, sid, threadId: thread.id },
        );

        return {
            threadId: thread.id,
            sid: thread.sid,
            path: thread.path,
        };
    }

    async #handleThreadSend(
        cmd: Extract<HarnessCommand, { type: "thread.send" }>,
        isAutoWakeup: boolean,
    ): Promise<JsonValue> {
        if (cmd.idempotencyKey) {
            const cached = this.store.getIdempotentResult(cmd.idempotencyKey);
            if (cached !== undefined) {
                return cached;
            }
        }

        let thread = this.store.getThread(cmd.threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }
        if (thread.lifecycle !== "alive") {
            throw new OrchestratorError(
                "thread.terminated",
                `Thread "${thread.path}" is ${thread.lifecycle} and cannot accept messages.`,
            );
        }

        if (!isAutoWakeup) {
            this.#autoWakeupCounts.delete(thread.id);
        }

        // Apply optional per-send overrides
        if (
            cmd.executionMode !== undefined ||
            cmd.driverInstanceId !== undefined ||
            cmd.model !== undefined
        ) {
            const nextDriver =
                cmd.driverInstanceId !== undefined
                    ? this.#resolveDriverConfig(cmd.driverInstanceId)
                    : this.#resolveDriverConfig(thread.driverInstanceId);
            const switchedDriverKind = nextDriver.driver !== thread.driverKind;
            thread = {
                ...thread,
                driverInstanceId: nextDriver.id,
                driverKind: nextDriver.driver,
                model: cmd.model ?? (switchedDriverKind ? nextDriver.model : thread.model),
                executionMode: cmd.executionMode ?? thread.executionMode,
                ...(switchedDriverKind ? { externalSessionId: undefined } : {}),
                updatedAt: new Date().toISOString(),
            };
            this.store.appendEvent(
                { type: "thread.updated", thread },
                { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
            );
        }

        const mode: InteractMode = cmd.mode ?? "followUp";
        const driverConfig = this.#resolveDriverConfig(thread.driverInstanceId);
        const driver = this.registry.require(driverConfig.driver);

        // Live steering when thread is currently running
        const isActive = this.#activeTurnControllers.has(thread.id);
        if (isActive && mode === "steer" && driver.capabilities.steer && driver.steer) {
            const steered = await driver.steer(thread.id, cmd.message);
            if (steered) {
                const steerTurnId = thread.lastTurnId ?? randomUUID();
                this.store.appendEvent(
                    {
                        type: "item.appended",
                        item: {
                            kind: "user_message",
                            id: `user:${randomUUID()}`,
                            threadId: thread.id,
                            turnId: steerTurnId,
                            seq: this.store.nextItemSeq(thread.id),
                            text: cmd.message,
                            ...(cmd.attachments ? { attachments: cmd.attachments } : {}),
                            createdAt: new Date().toISOString(),
                        },
                    },
                    { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
                );
                const result: JsonValue = {
                    threadId: thread.id,
                    turnId: steerTurnId,
                    acceptedMode: "steer",
                    status: "running",
                };
                if (cmd.idempotencyKey) {
                    this.store.setIdempotentResult(cmd.idempotencyKey, result);
                }
                return result;
            }
        }

        if (isActive && mode === "interrupt") {
            await this.#handleThreadAbort(thread.id);
        }

        const now = new Date().toISOString();
        const turnId = randomUUID();
        const turn: TurnRecord = {
            id: turnId,
            threadId: thread.id,
            state: "queued",
            inputText: cmd.message,
            mode,
            startedAt: now,
        };
        const scope = {
            projectId: thread.projectId,
            sid: thread.sid,
            threadId: thread.id,
        };

        this.store.appendEvent({ type: "turn.started", turn }, scope);
        this.store.appendEvent(
            {
                type: "item.appended",
                item: {
                    kind: "user_message",
                    id: `user:${turnId}`,
                    threadId: thread.id,
                    turnId,
                    seq: this.store.nextItemSeq(thread.id),
                    text: cmd.message,
                    ...(cmd.attachments ? { attachments: cmd.attachments } : {}),
                    createdAt: now,
                },
            },
            scope,
        );

        // Schedule asynchronous execution on the per-thread "driver" lane (INV-4)
        void this.effects
            .enqueue("driver", thread.id, async () => {
                await this.#executeTurn(thread.id, turnId, cmd.message, mode);
            })
            .catch(() => undefined);

        const result: JsonValue = {
            threadId: thread.id,
            turnId,
            acceptedMode: mode,
            status: "queued",
        };
        if (cmd.idempotencyKey) {
            this.store.setIdempotentResult(cmd.idempotencyKey, result);
        }
        return result;
    }

    async #handleThreadAbort(threadId: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const controller = this.#activeTurnControllers.get(threadId);
        if (controller) {
            controller.abort();
        }
        const driver = this.registry.get(thread.driverKind);
        if (driver?.abort) {
            await driver.abort(threadId).catch(() => undefined);
        }
        return { threadId, aborted: true };
    }

    async #handleThreadTerminate(threadId: string, reason?: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        await this.#handleThreadAbort(threadId);
        this.bridge.revokeThreadScopes(threadId);
        this.approvals.clearThreadSessionApprovals(threadId);
        this.store.appendEvent(
            {
                type: "thread.terminated",
                threadId: thread.id,
                path: thread.path,
                ...(reason !== undefined ? { reason } : {}),
            },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return { threadId, terminated: true };
    }

    async #handleThreadRollback(threadId: string, turnId: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }

        const driverConfig = this.#resolveDriverConfig(thread.driverInstanceId);
        const driver = this.registry.require(driverConfig.driver);

        // Honest capability invariant (INV-5 & Section 5.1): check BEFORE touching VCS!
        assertCapabilities(driver, ["rollbackConversation"]);

        // Wait for any in-flight VCS checkpoints on this thread before restoring
        await this.effects.drain("vcs", threadId);

        const targetTurn = this.store.getTurn(turnId);
        if (!targetTurn || targetTurn.threadId !== threadId) {
            throw new OrchestratorError(
                "turn.not_found",
                `Turn "${turnId}" not found on thread "${threadId}".`,
            );
        }

        if (driver.rollbackConversation) {
            const ok = await driver.rollbackConversation(driverConfig, thread, turnId);
            if (!ok) {
                throw new DriverCapabilityError(driver.kind, ["rollbackConversation"]);
            }
        }

        let vcsRestored = false;
        if (targetTurn.checkpointRef) {
            const workPath = thread.target.worktree?.path ?? thread.target.path;
            if (workPath && (thread.target.instance === "local" || thread.target.instance === "")) {
                vcsRestored = await this.vcs.restoreCheckpoint(workPath, targetTurn.checkpointRef);
            }
        }

        this.store.rollbackThreadProjection(threadId, turnId);
        const refreshed = this.store.getThread(threadId);
        if (refreshed) {
            this.store.appendEvent(
                { type: "thread.updated", thread: refreshed },
                { projectId: refreshed.projectId, sid: refreshed.sid, threadId: refreshed.id },
            );
        }
        this.store.appendEvent(
            {
                type: "item.appended",
                item: {
                    kind: "system_notice",
                    id: `notice:rollback:${randomUUID()}`,
                    threadId,
                    turnId,
                    seq: this.store.nextItemSeq(threadId),
                    level: "info",
                    text: `Rolled back thread to turn ${turnId}${vcsRestored ? " (VCS checkpoint restored)" : ""}.`,
                    createdAt: new Date().toISOString(),
                },
            },
            { projectId: thread.projectId, sid: thread.sid, threadId },
        );

        return { threadId, turnId, vcsRestored };
    }

    #handleThreadSwitchDriver(
        threadId: string,
        driverInstanceId: string,
        model?: string,
    ): JsonValue {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const config = this.#resolveDriverConfig(driverInstanceId);
        const kindChanged = config.driver !== thread.driverKind;
        const updated: ThreadRecord = {
            ...thread,
            driverInstanceId: config.id,
            driverKind: config.driver,
            model: model ?? config.model ?? (kindChanged ? undefined : thread.model),
            ...(kindChanged ? { externalSessionId: undefined } : {}),
            updatedAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "thread.updated", thread: updated },
            { projectId: updated.projectId, sid: updated.sid, threadId: updated.id },
        );
        return {
            threadId: updated.id,
            driverInstanceId: updated.driverInstanceId,
            driverKind: updated.driverKind,
        };
    }

    async #handleDiffAddComment(
        cmd: Extract<HarnessCommand, { type: "diff.add_comment" }>,
    ): Promise<JsonValue> {
        const thread = this.store.getThread(cmd.threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }
        const comment: DiffCommentRecord = {
            id: randomUUID(),
            threadId: thread.id,
            filePath: cmd.filePath,
            line: cmd.line,
            body: cmd.body,
            resolved: false,
            createdAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "diff.comment_added", comment },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );

        if (cmd.sendToAgent) {
            await this.#handleThreadSend(
                {
                    type: "thread.send",
                    threadId: thread.id,
                    message: `[Diff Review Comment on ${cmd.filePath}:${cmd.line}]\n${cmd.body}`,
                    mode: "followUp",
                },
                false,
            );
        }

        return { commentId: comment.id };
    }

    // ---- Turn Execution Pipeline (Driver Lane) ----

    async #executeTurn(
        threadId: string,
        turnId: string,
        inputText: string,
        mode: InteractMode,
    ): Promise<void> {
        const thread = this.store.getThread(threadId);
        if (!thread || thread.lifecycle !== "alive") {
            return;
        }

        const project = this.store.getProject(thread.projectId);
        const driverConfig = this.#resolveDriverConfig(thread.driverInstanceId);
        const driver: EngineDriver = this.registry.require(driverConfig.driver);
        const eventScope = {
            projectId: thread.projectId,
            sid: thread.sid,
            threadId: thread.id,
        };

        const abortController = new AbortController();
        this.#activeTurnControllers.set(threadId, abortController);

        let controlSession: ControlBridgeSession | undefined;
        let issuedScopeToken: string | undefined;

        try {
            // Honest executionMode check: devshell-strict requires disableBuiltinTools
            if (
                thread.executionMode === "devshell-strict" &&
                !driver.capabilities.disableBuiltinTools
            ) {
                throw new DriverCapabilityError(driver.kind, ["disableBuiltinTools"]);
            }

            this.store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId,
                    turnId,
                    state: "starting",
                },
                eventScope,
            );

            // Optional Control IPC workspace session for DevShell Bridge tools
            let toolSurface: BridgeToolSurface | undefined;
            if (this.#controlClient && this.#controlClient.isConnected()) {
                try {
                    const workPath = thread.target.worktree?.path ?? thread.target.path;
                    controlSession = await this.#controlClient.openWorkspaceSession({
                        instance:
                            thread.target.instance === "local" ? undefined : thread.target.instance,
                        workspace: workPath,
                        signal: abortController.signal,
                    });
                    toolSurface = new BridgeToolSurface({
                        client: this.#controlClient,
                        session: controlSession,
                        executionMode: thread.executionMode,
                        excludeLocalBuiltins:
                            thread.executionMode === "local-hybrid" && driver.kind !== "native",
                    });
                } catch (error) {
                    if (!isControlOfflineError(error)) {
                        // Degrade gracefully if session fails while standalone
                        controlSession = undefined;
                    }
                }
            }

            const parsedPath = parseAgentPath(thread.path);
            const currentDepth = Math.max(0, parsedPath.segments.length - 1);
            const scopeGrant: BridgeScopeGrant = {
                threadId: thread.id,
                sid: thread.sid,
                selfPath: thread.path,
                ...(thread.parentThreadId !== undefined
                    ? { parentThreadId: thread.parentThreadId }
                    : {}),
                ...(thread.parentPath !== undefined ? { parentPath: thread.parentPath } : {}),
                projectId: thread.projectId,
                executionMode: thread.executionMode,
                allowedSessions: [],
                maxDepth: this.#maxAgentDepth,
                currentDepth,
                canSpawn: currentDepth < this.#maxAgentDepth,
                ...(toolSurface !== undefined ? { toolSurface } : {}),
            };
            const issued = this.bridge.issueScope(scopeGrant);
            issuedScopeToken = issued.token;

            const directToolExecutor = this.bridge.createDirectToolExecutor(scopeGrant);
            const mcpBridge: DriverMcpInjection | undefined =
                driver.capabilities.mcpInjection && this.#bridgeEndpointUrl
                    ? {
                          endpointUrl: this.#bridgeEndpointUrl,
                          bearerToken: issued.token,
                          serverName: "devshell-harness",
                      }
                    : undefined;

            const history = this.store.listItems(threadId);
            const memorySnippets = [
                ...this.store.searchMemories({
                    scope: "project",
                    projectId: thread.projectId,
                    limit: 10,
                }),
                ...this.store.searchMemories({ scope: "global", limit: 5 }),
            ];

            this.store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId,
                    turnId,
                    state: "running",
                },
                eventScope,
            );

            const createdItems = new Set<string>();
            const toolCallItemIds = new Map<string, string>();
            const streamingItemIds = new Set<string>();

            const emitDriverEvent = (ev: DriverTurnEvent): void => {
                const now = new Date().toISOString();
                switch (ev.type) {
                    case "startup_phase":
                        return;

                    case "thinking_delta": {
                        if (!createdItems.has(ev.itemId)) {
                            createdItems.add(ev.itemId);
                            streamingItemIds.add(ev.itemId);
                            this.store.appendEvent(
                                {
                                    type: "item.appended",
                                    item: {
                                        kind: "thinking",
                                        id: ev.itemId,
                                        threadId,
                                        turnId,
                                        seq: this.store.nextItemSeq(threadId),
                                        text: ev.delta,
                                        streaming: true,
                                        createdAt: now,
                                    },
                                },
                                eventScope,
                            );
                        } else {
                            this.store.appendEvent(
                                {
                                    type: "item.delta",
                                    threadId,
                                    turnId,
                                    itemId: ev.itemId,
                                    field: "text",
                                    delta: ev.delta,
                                    streaming: true,
                                },
                                eventScope,
                            );
                        }
                        return;
                    }

                    case "assistant_delta": {
                        if (!createdItems.has(ev.itemId)) {
                            createdItems.add(ev.itemId);
                            streamingItemIds.add(ev.itemId);
                            this.store.appendEvent(
                                {
                                    type: "item.appended",
                                    item: {
                                        kind: "assistant_message",
                                        id: ev.itemId,
                                        threadId,
                                        turnId,
                                        seq: this.store.nextItemSeq(threadId),
                                        text: ev.delta,
                                        streaming: true,
                                        createdAt: now,
                                    },
                                },
                                eventScope,
                            );
                        } else {
                            this.store.appendEvent(
                                {
                                    type: "item.delta",
                                    threadId,
                                    turnId,
                                    itemId: ev.itemId,
                                    field: "text",
                                    delta: ev.delta,
                                    streaming: true,
                                },
                                eventScope,
                            );
                        }
                        return;
                    }

                    case "tool_start": {
                        const itemId = `tool:${turnId}:${ev.callId}`;
                        toolCallItemIds.set(ev.callId, itemId);
                        createdItems.add(itemId);
                        const item: ToolCallStepItem = {
                            kind: "tool_call",
                            id: itemId,
                            threadId,
                            turnId,
                            seq: this.store.nextItemSeq(threadId),
                            callId: ev.callId,
                            toolName: ev.toolName,
                            source: ev.source,
                            input: ev.input,
                            status: "running",
                            createdAt: now,
                        };
                        this.store.appendEvent({ type: "item.appended", item }, eventScope);
                        return;
                    }

                    case "tool_progress": {
                        const itemId = toolCallItemIds.get(ev.callId);
                        if (!itemId) return;
                        this.store.appendEvent(
                            {
                                type: "item.delta",
                                threadId,
                                turnId,
                                itemId,
                                field: "output",
                                delta: ev.chunk,
                            },
                            eventScope,
                        );
                        return;
                    }

                    case "tool_end": {
                        const itemId = toolCallItemIds.get(ev.callId);
                        if (!itemId) return;
                        this.store.appendEvent(
                            {
                                type: "item.delta",
                                threadId,
                                turnId,
                                itemId,
                                field: ev.error ? "error" : "output",
                                ...(ev.output !== undefined ? { delta: ev.output } : {}),
                                status: ev.error ? "failed" : "completed",
                                ...(ev.error !== undefined ? { error: ev.error } : {}),
                                ...(ev.durationMs !== undefined
                                    ? { durationMs: ev.durationMs }
                                    : {}),
                            },
                            eventScope,
                        );
                        return;
                    }

                    case "external_session": {
                        const latest = this.store.getThread(threadId);
                        if (latest && latest.externalSessionId !== ev.externalSessionId) {
                            this.store.appendEvent(
                                {
                                    type: "thread.updated",
                                    thread: {
                                        ...latest,
                                        externalSessionId: ev.externalSessionId,
                                        updatedAt: now,
                                    },
                                },
                                eventScope,
                            );
                        }
                        return;
                    }

                    case "token_usage":
                        return;

                    case "notice": {
                        this.store.appendEvent(
                            {
                                type: "item.appended",
                                item: {
                                    kind: "system_notice",
                                    id: `notice:${randomUUID()}`,
                                    threadId,
                                    turnId,
                                    seq: this.store.nextItemSeq(threadId),
                                    level: ev.level,
                                    text: ev.text,
                                    createdAt: now,
                                },
                            },
                            eventScope,
                        );
                        return;
                    }
                }
            };

            const latestThread = this.store.getThread(threadId) ?? thread;
            const result = await driver.runTurn(driverConfig, {
                thread: latestThread,
                turnId,
                inputText,
                mode,
                history,
                memorySnippets,
                ...(project?.instructions !== undefined
                    ? { projectInstructions: project.instructions }
                    : {}),
                ...(mcpBridge !== undefined ? { mcpBridge } : {}),
                toolExecutor: directToolExecutor,
                requestApproval: async (req) =>
                    await this.approvals.requestApproval({
                        threadId,
                        threadPath: latestThread.path,
                        turnId,
                        source: req.source,
                        toolName: req.toolName,
                        summary: req.summary,
                        input: req.input,
                        signal: abortController.signal,
                    }),
                emit: emitDriverEvent,
                signal: abortController.signal,
            });

            // Close streaming flags on any streamed assistant/thinking items
            for (const itemId of streamingItemIds) {
                this.store.appendEvent(
                    {
                        type: "item.delta",
                        threadId,
                        turnId,
                        itemId,
                        field: "status",
                        streaming: false,
                    },
                    eventScope,
                );
            }

            if (result.externalSessionId) {
                const current = this.store.getThread(threadId);
                if (current && current.externalSessionId !== result.externalSessionId) {
                    this.store.appendEvent(
                        {
                            type: "thread.updated",
                            thread: {
                                ...current,
                                externalSessionId: result.externalSessionId,
                                updatedAt: new Date().toISOString(),
                            },
                        },
                        eventScope,
                    );
                }
            }

            const existingTurn = this.store.getTurn(turnId);
            const finalState: RunState =
                result.status === "completed"
                    ? "completed"
                    : result.status === "aborted"
                      ? "aborted"
                      : "failed";
            const finishedAt = new Date().toISOString();
            const completedTurn: TurnRecord = {
                id: turnId,
                threadId,
                state: finalState,
                inputText,
                mode,
                ...(existingTurn?.checkpointRef !== undefined
                    ? { checkpointRef: existingTurn.checkpointRef }
                    : {}),
                ...(result.error !== undefined ? { error: result.error } : {}),
                ...(result.tokenUsage !== undefined ? { tokenUsage: result.tokenUsage } : {}),
                startedAt: existingTurn?.startedAt ?? finishedAt,
                finishedAt,
            };
            this.store.appendEvent({ type: "turn.completed", turn: completedTurn }, eventScope);

            // Enqueue VCS hidden ref checkpoint asynchronously (INV-4)
            const workPath = latestThread.target.worktree?.path ?? latestThread.target.path;
            if (
                finalState === "completed" &&
                workPath &&
                (latestThread.target.instance === "local" || latestThread.target.instance === "")
            ) {
                void this.effects
                    .enqueue("vcs", threadId, async () => {
                        const checkpointRef = await this.vcs.captureCheckpoint(
                            workPath,
                            threadId,
                            turnId,
                        );
                        if (checkpointRef) {
                            this.store.appendEvent(
                                {
                                    type: "checkpoint.recorded",
                                    threadId,
                                    turnId,
                                    checkpointRef,
                                },
                                eventScope,
                            );
                        }
                        const diff = await this.vcs.getWorkingDiff(workPath);
                        if (diff.length > 0) {
                            this.store.appendEvent(
                                {
                                    type: "item.appended",
                                    item: {
                                        kind: "diff_summary",
                                        id: `diff:${turnId}`,
                                        threadId,
                                        turnId,
                                        seq: this.store.nextItemSeq(threadId),
                                        files: diff.map((f) => ({
                                            path: f.path,
                                            additions: f.additions,
                                            deletions: f.deletions,
                                            patch: f.patch,
                                        })),
                                        ...(checkpointRef !== undefined ? { checkpointRef } : {}),
                                        createdAt: new Date().toISOString(),
                                    },
                                },
                                eventScope,
                            );
                        }
                    })
                    .catch(() => undefined);
            }

            // Reactive Wakeup to parent thread when child finishes or fails
            if (
                latestThread.parentThreadId &&
                (finalState === "completed" || finalState === "failed")
            ) {
                const summary =
                    finalState === "completed"
                        ? result.assistantText?.slice(0, 600) || "Child turn completed."
                        : `Child failed: ${result.error ?? "unknown error"}`;
                this.#scheduleParentWakeup(
                    latestThread.parentThreadId,
                    latestThread.path,
                    finalState === "completed" ? "completed" : "failed",
                    summary,
                );
            }
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            const existingTurn = this.store.getTurn(turnId);
            const finishedAt = new Date().toISOString();
            const failedTurn: TurnRecord = {
                id: turnId,
                threadId,
                state: "failed",
                inputText,
                mode,
                error: message,
                startedAt: existingTurn?.startedAt ?? finishedAt,
                finishedAt,
            };
            this.store.appendEvent({ type: "turn.completed", turn: failedTurn }, eventScope);

            const latest = this.store.getThread(threadId);
            if (latest?.parentThreadId) {
                this.#scheduleParentWakeup(
                    latest.parentThreadId,
                    latest.path,
                    "failed",
                    `Child failed: ${message}`,
                );
            }
        } finally {
            if (!abortController.signal.aborted) {
                abortController.abort();
            }
            if (this.#activeTurnControllers.get(threadId) === abortController) {
                this.#activeTurnControllers.delete(threadId);
            }
            if (issuedScopeToken) {
                this.bridge.revokeScope(issuedScopeToken);
            }
            if (controlSession) {
                await controlSession.close().catch(() => undefined);
            }
        }
    }

    // ---- Reactive Wakeup ----

    #scheduleParentWakeup(
        parentThreadId: string,
        childPath: string,
        eventKind: "completed" | "failed" | "message",
        summary: string,
    ): void {
        const parent = this.store.getThread(parentThreadId);
        if (!parent || parent.lifecycle !== "alive") {
            return;
        }

        const now = new Date().toISOString();
        const eventScope = {
            projectId: parent.projectId,
            sid: parent.sid,
            threadId: parent.id,
        };

        this.store.appendEvent(
            {
                type: "item.appended",
                item: {
                    kind: "agent_event",
                    id: `agent-event:${randomUUID()}`,
                    threadId: parent.id,
                    turnId: parent.lastTurnId ?? "wakeup",
                    seq: this.store.nextItemSeq(parent.id),
                    targetPath: childPath,
                    eventKind,
                    summary,
                    createdAt: now,
                },
            },
            eventScope,
        );

        const count = this.#autoWakeupCounts.get(parentThreadId) ?? 0;
        if (count >= this.#maxAutoWakeups) {
            this.store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        kind: "system_notice",
                        id: `notice:wakeup-limit:${randomUUID()}`,
                        threadId: parent.id,
                        seq: this.store.nextItemSeq(parent.id),
                        level: "warning",
                        text: `Auto-wakeup limit (${this.#maxAutoWakeups}) reached for ${parent.path}; manual intervention required.`,
                        createdAt: now,
                    },
                },
                eventScope,
            );
            return;
        }
        this.#autoWakeupCounts.set(parentThreadId, count + 1);

        const wakeupMessage = `[Reactive Wakeup from ${childPath} (${eventKind})]\n${summary}`;

        void this.effects
            .enqueue("wakeup", parentThreadId, async () => {
                const currentParent = this.store.getThread(parentThreadId);
                if (!currentParent || currentParent.lifecycle !== "alive") {
                    return;
                }
                const driver = this.registry.get(currentParent.driverKind);
                const parentActive = this.#activeTurnControllers.has(parentThreadId);
                if (parentActive && driver?.capabilities.steer) {
                    await this.#handleThreadSend(
                        {
                            type: "thread.send",
                            threadId: parentThreadId,
                            message: wakeupMessage,
                            mode: "steer",
                        },
                        true,
                    );
                } else {
                    await this.#handleThreadSend(
                        {
                            type: "thread.send",
                            threadId: parentThreadId,
                            message: wakeupMessage,
                            mode: "followUp",
                        },
                        true,
                    );
                }
            })
            .catch(() => undefined);
    }

    // ---- Scoped Bridge Callbacks ----

    async #bridgeSpawnAgent(
        scope: BridgeScopeGrant,
        input: AgentSpawnInput,
    ): Promise<AgentSpawnResult> {
        let driverInstanceId = input.driverInstanceId;
        if (!driverInstanceId && input.driver) {
            const matching = this.store
                .listDriverConfigs()
                .find((cfg) => cfg.driver === input.driver && cfg.enabled);
            const fallback = this.store
                .listDriverConfigs()
                .find((cfg) => cfg.driver === input.driver);
            driverInstanceId = matching?.id ?? fallback?.id;
        }

        const createdRaw = await this.#handleThreadCreate({
            type: "thread.create",
            projectId: scope.projectId,
            parentThreadId: scope.threadId,
            name: input.name,
            title: input.name,
            origin: "agent",
            ...(driverInstanceId !== undefined ? { driverInstanceId } : {}),
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
            ...(input.executionMode !== undefined ? { executionMode: input.executionMode } : {}),
        });

        const created = createdRaw as { threadId: string; path: string };
        const child = this.store.getThread(created.threadId);
        if (!child) {
            throw new Error(`Spawned child thread "${created.threadId}" could not be loaded.`);
        }

        // Optional fork: copy compact summary of parent items as initial context
        if (input.fork) {
            const parentItems = this.store.listItems(scope.threadId);
            const now = new Date().toISOString();
            for (const parentItem of parentItems.slice(-20)) {
                if (parentItem.kind === "user_message" || parentItem.kind === "assistant_message") {
                    const cloned: StepItem = {
                        ...parentItem,
                        id: `fork:${randomUUID()}`,
                        threadId: child.id,
                        seq: this.store.nextItemSeq(child.id),
                        createdAt: now,
                    };
                    this.store.appendEvent(
                        { type: "item.appended", item: cloned },
                        { projectId: child.projectId, sid: child.sid, threadId: child.id },
                    );
                }
            }
        }

        // Record spawn agent_event on caller thread
        const caller = this.store.getThread(scope.threadId);
        if (caller) {
            this.store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        kind: "agent_event",
                        id: `agent-spawn:${randomUUID()}`,
                        threadId: caller.id,
                        turnId: caller.lastTurnId ?? "spawn",
                        seq: this.store.nextItemSeq(caller.id),
                        targetPath: child.path,
                        eventKind: "spawned",
                        summary: `Spawned ${child.path} (${child.driverKind})`,
                        createdAt: new Date().toISOString(),
                    },
                },
                { projectId: caller.projectId, sid: caller.sid, threadId: caller.id },
            );
        }

        // Immediately kick off the child's task asynchronously (non-blocking spawn!)
        await this.#handleThreadSend(
            {
                type: "thread.send",
                threadId: child.id,
                message: input.task,
                mode: "followUp",
            },
            false,
        );

        return {
            agent: child.path,
            threadId: child.id,
            self: scope.selfPath,
            status: "starting",
            driver: child.driverKind,
        };
    }

    async #bridgeInteractAgent(
        scope: BridgeScopeGrant,
        target: ThreadRecord,
        input: AgentInteractInput,
    ): Promise<AgentInteractResult> {
        const mode: InteractMode = input.mode ?? "followUp";

        // Messaging direct parent triggers Reactive Wakeup
        if (scope.parentThreadId && target.id === scope.parentThreadId) {
            this.#scheduleParentWakeup(target.id, scope.selfPath, "message", input.message);
            const refreshed = this.store.getThread(target.id) ?? target;
            return {
                agent: target.path,
                threadId: target.id,
                acceptedMode: mode,
                status: refreshed.runState,
            };
        }

        const res = (await this.#handleThreadSend(
            {
                type: "thread.send",
                threadId: target.id,
                message: `[Message from ${scope.selfPath}]\n${input.message}`,
                mode,
            },
            false,
        )) as { turnId?: string; acceptedMode: InteractMode; status: RunState };

        return {
            agent: target.path,
            threadId: target.id,
            ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
            acceptedMode: res.acceptedMode,
            status: res.status,
        };
    }

    async #bridgeManageAgent(
        _scope: BridgeScopeGrant,
        target: ThreadRecord,
        input: AgentManageInput,
    ): Promise<AgentManageResult> {
        if (input.action === "interrupt") {
            await this.#handleThreadAbort(target.id);
        } else {
            await this.#handleThreadTerminate(target.id, input.reason);
        }
        const refreshed = this.store.getThread(target.id) ?? target;
        return {
            agent: refreshed.path,
            threadId: refreshed.id,
            action: input.action,
            lifecycle: refreshed.lifecycle,
            runState: refreshed.runState,
        };
    }

    #bridgeUpsertMemory(scope: BridgeScopeGrant, input: BridgeMemoryUpsertInput): MemoryRecord {
        return this.#upsertMemoryRecord({
            id: input.id,
            scope: input.scope,
            projectId: input.scope === "project" ? scope.projectId : undefined,
            threadId: input.scope === "thread" ? scope.threadId : undefined,
            key: input.key,
            title: input.title,
            content: input.content,
            tags: input.tags,
            sourceThreadPath: scope.selfPath,
        });
    }

    #bridgePostBoard(scope: BridgeScopeGrant, title: string, content: string): BoardPostRecord {
        const post: BoardPostRecord = {
            id: randomUUID(),
            sid: scope.sid,
            authorPath: scope.selfPath,
            title,
            content,
            createdAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "board.posted", post },
            { projectId: scope.projectId, sid: scope.sid, threadId: scope.threadId },
        );
        return post;
    }

    #upsertMemoryRecord(input: {
        id?: string;
        scope: MemoryRecord["scope"];
        projectId?: string;
        threadId?: string;
        key: string;
        title: string;
        content: string;
        tags?: readonly string[];
        sourceThreadPath?: string;
    }): MemoryRecord {
        const now = new Date().toISOString();
        const existing =
            (input.id ? this.store.getMemory(input.id) : undefined) ??
            this.store.findMemoryByKey(input.scope, input.key, input.projectId, input.threadId);

        const memory: MemoryRecord = {
            id: existing?.id ?? input.id ?? randomUUID(),
            scope: input.scope,
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            key: input.key,
            title: input.title,
            content: input.content,
            tags: input.tags ? [...input.tags] : (existing?.tags ?? []),
            ...(input.sourceThreadPath !== undefined
                ? { sourceThreadPath: input.sourceThreadPath }
                : existing?.sourceThreadPath !== undefined
                  ? { sourceThreadPath: existing.sourceThreadPath }
                  : {}),
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
        };
        this.store.appendEvent(
            { type: "memory.upserted", memory },
            { projectId: memory.projectId, threadId: memory.threadId },
        );
        return memory;
    }

    #resolveDriverConfig(driverInstanceId?: string): DriverInstanceConfig {
        if (driverInstanceId) {
            const explicit = this.store.getDriverConfig(driverInstanceId);
            if (explicit) return explicit;
        }
        const all = this.store.listDriverConfigs();
        const enabled = all.find((cfg) => cfg.enabled);
        if (enabled) return enabled;
        if (all[0]) return all[0];
        throw new OrchestratorError("driver.none_configured", "No driver instances configured.");
    }
}
