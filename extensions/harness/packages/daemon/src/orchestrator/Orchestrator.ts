import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ControlClientLike } from "@portable-devshell/harness-bridge-devshell";
import type * as C from "@portable-devshell/harness-contracts";
import { AcpDriver } from "@portable-devshell/harness-driver-acp";
import { ClaudeCodeDriver } from "@portable-devshell/harness-driver-claude";
import { CodexDriver } from "@portable-devshell/harness-driver-codex";
import { DriverRegistry, compactObj } from "@portable-devshell/harness-driver-core";
import { NativeDriver } from "@portable-devshell/harness-driver-native";

import { ScopedMcpBridge } from "../bridge/ScopedMcpBridge.js";
import { ChannelManager } from "../channels/ChannelManager.js";
import {
    WebhookChannelAdapter,
    type InboundChannelMessageInput,
} from "../channels/WebhookAdapter.js";
import { EventKernel } from "../kernel/EventKernel.js";
import type { TaskInspector } from "../kernel/TaskWatcher.js";
import { KeepAwake } from "../services/HarnessOps.js";
import { ProviderStatusStore } from "../services/ProviderStatusStore.js";
import { SkillScanner } from "../services/SkillScanner.js";
import { UsageQuotaManager } from "../services/UsageQuotaManager.js";
import type { EventStore } from "../storage/EventStore.js";
import { VcsService } from "../vcs/VcsService.js";

import { BridgeCallbacks } from "./BridgeCallbacks.js";
import { dispatchHarnessCommand } from "./CommandRouter.js";
import { validateHarnessCommand } from "./CommandValidation.js";
import { evaluateCacheExpiryHandoff } from "./ContextLifecycle.js";
import { EffectWorker } from "./EffectWorker.js";
import { buildScopeGrant, getEffectivePermissionPolicy } from "./PermissionPolicy.js";
import { getPromptPreview } from "./PromptPreview.js";
import * as Q from "./Queues.js";
import { ThreadLifecycleService } from "./ThreadLifecycleService.js";
import { TurnExecutor } from "./TurnExecutor.js";
import { WorkspaceAccessService } from "./WorkspaceAccessService.js";

const DIFF_CACHE_TTL_MS = 15_000;
const COLD_SKILLS_WAIT_MS = 150;
export interface HarnessOrchestratorOptions {
    readonly store: EventStore;
    readonly effects?: EffectWorker;
    readonly registry?: DriverRegistry;
    readonly vcs?: VcsService;
    readonly controlClient?: ControlClientLike;
    readonly dataDir?: string;
    readonly maxAgentDepth?: number;
    readonly maxAutoWakeups?: number;
    readonly bridgeEndpointUrl?: string;
    readonly registerDefaultWebhook?: boolean;
    readonly defaultWebhookSecret?: string;
    readonly homeDir?: string;
    readonly providerProbeTimeoutMs?: number;
    readonly backgroundRefreshDelayMs?: number;
    readonly autoBackgroundRefresh?: boolean;
    readonly usageCooldownMs?: number;
    readonly usageMinCooldownMs?: number;
    readonly usageNow?: () => number;
    readonly eventWaitHeartbeatMs?: number;
    readonly taskPollInitialMs?: number;
    readonly taskPollMaxMs?: number;
    readonly taskInspector?: TaskInspector;
    readonly channelFetch?: typeof fetch;
    readonly disableTelegramPolling?: boolean;
}
export class HarnessOrchestrator {
    readonly store: EventStore;
    readonly effects: EffectWorker;
    readonly registry: DriverRegistry;
    readonly vcs: VcsService;
    readonly approvals: Q.ApprovalQueue;
    readonly questions: Q.QuestionQueue;
    readonly bridge: ScopedMcpBridge;
    readonly channels: ChannelManager;
    readonly eventKernel: EventKernel;
    readonly usageQuota: UsageQuotaManager;
    readonly providerStatus: ProviderStatusStore;
    readonly skillScanner: SkillScanner;
    readonly #rt: Q.OrchestratorRuntime;
    readonly #ws: WorkspaceAccessService;
    readonly #threads: ThreadLifecycleService;
    readonly #turns: TurnExecutor;
    readonly #callbacks: BridgeCallbacks;
    #draining = false;
    constructor(opts: HarnessOrchestratorOptions) {
        this.store = opts.store;
        this.effects = opts.effects ?? new EffectWorker();
        this.registry = opts.registry ?? new DriverRegistry();
        const dataDir = opts.dataDir ?? join(tmpdir(), "devshell-harness-data");
        this.vcs = opts.vcs ?? new VcsService({ worktreesRoot: join(dataDir, "worktrees") });
        for (const d of [
            new NativeDriver(),
            new ClaudeCodeDriver(),
            new CodexDriver(),
            new AcpDriver(),
        ])
            if (!this.registry.has(d.kind)) this.registry.register(d);
        this.usageQuota = new UsageQuotaManager(
            compactObj({
                dataDir,
                cooldownMs: opts.usageCooldownMs,
                minCooldownMs: opts.usageMinCooldownMs,
                now: opts.usageNow,
            }),
        );
        this.providerStatus = new ProviderStatusStore(
            compactObj({
                dataDir,
                store: this.store,
                registry: this.registry,
                usageQuota: this.usageQuota,
                probeTimeoutMs: opts.providerProbeTimeoutMs,
                backgroundRefreshDelayMs: opts.backgroundRefreshDelayMs,
            }),
        );
        this.skillScanner = new SkillScanner(compactObj({ homeDir: opts.homeDir }));
        this.approvals = new Q.ApprovalQueue(this.store);
        this.questions = new Q.QuestionQueue(this.store);
        this.#rt = new Q.OrchestratorRuntime({
            store: this.store,
            effects: this.effects,
            registry: this.registry,
            vcs: this.vcs,
            approvals: this.approvals,
            questions: this.questions,
            usageQuota: this.usageQuota,
            providerStatus: this.providerStatus,
            skillScanner: this.skillScanner,
            keepAwake: new KeepAwake({
                enabled: this.store.getGlobalSettings().keepAwakeWhileRunning,
            }),
            controlClient: opts.controlClient,
            dataDir,
            maxAgentDepth: opts.maxAgentDepth ?? Q.DEFAULT_MAX_AGENT_DEPTH,
            maxAutoWakeups: opts.maxAutoWakeups ?? Q.DEFAULT_MAX_AUTO_WAKEUPS,
            autoBackgroundRefresh: opts.autoBackgroundRefresh ?? true,
            bridgeEndpointUrl: opts.bridgeEndpointUrl,
        });
        this.#ws = new WorkspaceAccessService(this.#rt, (...a) => this.getThreadDiff(...a));
        this.#threads = new ThreadLifecycleService(this.#rt, this.#ws);
        this.#callbacks = new BridgeCallbacks(this.#rt, this.#ws, this.#threads);
        this.#turns = new TurnExecutor(this.#rt, this.#ws, this.#threads, (...a) =>
            this.#callbacks.maybeWakeParent(...a),
        );
        this.#callbacks.bindTurnExecutor(this.#turns);
        this.eventKernel = new EventKernel(
            compactObj({
                store: this.store,
                onTriggerFire: (tr: C.TriggerRecord, m: readonly C.HarnessEventMatch[]) =>
                    this.#callbacks.deliverTriggerEvent(tr, m),
                inspectTask:
                    opts.taskInspector ??
                    ((p: Parameters<TaskInspector>[0]) => this.#ws.inspectTaskForThread(p)),
                resolveAgentThread: (id: string, ref: string) =>
                    this.#callbacks.resolveAgentThreadForKernel(id, ref),
                heartbeatIntervalMs: opts.eventWaitHeartbeatMs,
                taskPollInitialMs: opts.taskPollInitialMs,
                taskPollMaxMs: opts.taskPollMaxMs,
            }),
        );
        this.bridge = new ScopedMcpBridge(this.#callbacks.createBridgeHost());
        this.channels = new ChannelManager(
            this.store,
            this.effects,
            (c) => this.handleCommand(c),
            compactObj({
                fetch: opts.channelFetch,
                disableTelegramPolling: opts.disableTelegramPolling,
                onInboundChannelMessage: (i: InboundChannelMessageInput) =>
                    this.#callbacks.handleInboundChannelMessage(i),
            }),
        );
        this.#rt.eventKernel = this.eventKernel;
        this.#rt.bridge = this.bridge;
        this.#rt.channels = this.channels;
        if (opts.registerDefaultWebhook && opts.defaultWebhookSecret?.trim())
            this.channels.registerAdapter(
                new WebhookChannelAdapter({
                    id: "default-webhook",
                    name: "Inbound Webhook",
                    secret: opts.defaultWebhookSecret.trim(),
                }),
            );
    }
    get dataDir(): string {
        return this.#rt.dataDir;
    }
    isControlConnected = (): boolean => this.#rt.controlClient?.isConnected() ?? false;
    isDraining = (): boolean => this.#draining;
    getActiveTurnCount = (): number => {
        const activeThreads = new Set<string>(this.#rt.activeTurnControllers.keys());
        for (const [threadId, pending] of this.#rt.pendingDriverTurns.entries()) {
            if (pending > 0) activeThreads.add(threadId);
        }
        return activeThreads.size;
    };
    async beginDrain(): Promise<{ readonly draining: true; readonly activeTurnCount: number }> {
        this.#draining = true;
        this.#rt.queuedTurnsByThread.clear();
        const activeThreadIds = new Set<string>(this.#rt.activeTurnControllers.keys());
        for (const [threadId, pending] of this.#rt.pendingDriverTurns.entries()) {
            if (pending > 0) activeThreadIds.add(threadId);
        }
        const activeDriverKinds = new Set<C.DriverKind>();
        let allActiveDriversResolved = true;
        for (const threadId of activeThreadIds) {
            const thread = this.store.getThread(threadId);
            if (!thread) {
                allActiveDriversResolved = false;
                continue;
            }
            try {
                activeDriverKinds.add(
                    this.#threads.resolveDriverConfig(thread.driverInstanceId).driver,
                );
            } catch {
                allActiveDriversResolved = false;
            }
        }
        if (allActiveDriversResolved) {
            const idleDrivers = this.registry
                .list()
                .filter((driver) => !activeDriverKinds.has(driver.kind));
            await Promise.allSettled(idleDrivers.map(async (driver) => driver.dispose?.()));
        }
        return { draining: true, activeTurnCount: this.getActiveTurnCount() };
    }
    setBridgeEndpointUrl = (url: string): void => {
        this.#rt.bridgeEndpointUrl = url;
    };
    async start(): Promise<void> {
        const rt = this.#rt;
        rt.closed = false;
        this.#draining = false;
        const persistedQueuedTurns: Array<{
            readonly threadId: string;
            readonly turns: C.TurnRecord[];
        }> = [];
        for (const t of this.store.listThreads()) {
            if (t.lifecycle !== "alive") continue;
            const queued = this.store.listQueuedTurns(t.id);
            if (queued.length > 0) persistedQueuedTurns.push({ threadId: t.id, turns: queued });
        }
        this.store.recoverInterruptedRuns();
        await this.providerStatus.hydrate();
        if (rt.autoBackgroundRefresh) {
            this.providerStatus.scheduleBackgroundRefresh();
            this.#ws.refreshInstancesInBackground();
            void this.getDiscoveredSkills().catch(() => undefined);
        }
        await this.channels.start();
        this.eventKernel.start();
        rt.setTimer("step-retention", 500, () => {
            try {
                this.store.runStepRetention();
            } catch {
                /* ignore */
            }
        });
        for (const t of this.store.listThreads())
            if (t.lifecycle === "alive" && t.snoozedUntil) this.#threads.scheduleSnoozeWake(t);
        if (persistedQueuedTurns.length > 0) {
            rt.setTimer("resume-queued-turns", 10, () => {
                if (rt.closed || this.#draining) return;
                void this.#resumePersistedQueuedTurns(persistedQueuedTurns);
            });
        }
        if (rt.autoBackgroundRefresh && process.env.NODE_ENV !== "test")
            this.#schedulePeriodicVcsPoll();
    }
    async #resumePersistedQueuedTurns(
        batches: readonly { readonly threadId: string; readonly turns: readonly C.TurnRecord[] }[],
    ): Promise<void> {
        const rt = this.#rt;
        for (const { threadId, turns } of batches) {
            if (rt.closed || this.#draining) return;
            const latest = this.store.getThread(threadId);
            if (
                !latest ||
                latest.lifecycle !== "alive" ||
                rt.isThreadActive(latest) ||
                latest.runState === "interrupted"
            ) {
                continue;
            }
            for (let idx = 0; idx < turns.length; idx += 1) {
                if (rt.closed || this.#draining) return;
                const qt = turns[idx]!;
                const mode: C.InteractMode =
                    idx > 0 && qt.mode === "interrupt" ? "followUp" : qt.mode;
                await this.#turns
                    .handleThreadSend(
                        compactObj({
                            type: "thread.send" as const,
                            threadId,
                            message: qt.inputText,
                            mode,
                            reasoningEffort: qt.reasoningEffort,
                            approvalProfile: qt.approvalProfile,
                        }),
                        false,
                    )
                    .catch(() => undefined);
            }
        }
    }
    #schedulePeriodicVcsPoll(): void {
        this.#rt.setTimer("vcs-pr-poll", 5 * 60_000, () => {
            void this.pollVcsAndPullRequests()
                .catch(() => undefined)
                .finally(() => {
                    if (this.#rt.autoBackgroundRefresh && process.env.NODE_ENV !== "test")
                        this.#schedulePeriodicVcsPoll();
                });
        });
    }
    pollVcsAndPullRequests = () =>
        this.#ws.pollVcsAndPullRequests((id) => this.#threads.handleThreadSettle(id, false));
    async close(): Promise<void> {
        const rt = this.#rt;
        rt.closed = true;
        rt.instancesInFlight = undefined;
        for (const t of rt.timers.values()) clearTimeout(t);
        rt.timers.clear();
        rt.keepAwake.dispose();
        rt.bgCompaction.clear();
        this.eventKernel.close();
        this.providerStatus.close();
        await this.channels.stop();
        this.approvals.cancelAll();
        this.questions.cancelAll();
        for (const [tid, ac] of rt.activeTurnControllers.entries()) {
            rt.bumpAbortEpoch(tid);
            ac.abort();
        }
        for (const m of [
            rt.activeTurnControllers,
            rt.activeTurnIds,
            rt.activeToolSurfaces,
            rt.turnInboundChannelContext,
            rt.turnOutboundSends,
            rt.busyThreads,
            rt.pendingDriverTurns,
            rt.queuedTurnsByThread,
            rt.threadToolSurfaceStats,
            rt.diffCache,
            rt.diffInFlight,
        ])
            m.clear();
        await this.effects.close();
        await this.registry.disposeAll();
    }
    getEffectivePermissionPolicy = (t: C.ThreadRecord) => getEffectivePermissionPolicy(this.#rt, t);
    async getShellSnapshot(): Promise<C.ShellSnapshot> {
        return this.store.getShellSnapshot({
            drivers: this.providerStatus.getStatuses(),
            instances: this.#ws.getInstancesForSnapshot(),
            channels: this.channels.listStatuses(),
            controlConnected: this.isControlConnected(),
            skills: await this.#getSkillsForSnapshot(),
            bots: this.channels.listBotStatuses(),
            botAdapters: this.channels.listAdapterDescriptors(),
        });
    }
    async getThreadDetail(threadId: string): Promise<C.ThreadDetailSnapshot | undefined> {
        const rt = this.#rt;
        const thread = this.store.getThread(threadId);
        if (!thread) return undefined;
        const cached = rt.diffCache.get(threadId);
        if (!cached || Date.now() - cached.fetchedAt >= DIFF_CACHE_TTL_MS)
            this.#ws.refreshDiffInBackground(thread);
        const base = this.store.getThreadDetail(threadId, cached?.diff ?? [], {
            availableCommands:
                rt.threadAvailableCommands.get(threadId) ??
                this.store.getThreadAvailableCommands(threadId),
            preparedCompactionReady: rt.bgCompaction.hasValid(thread),
        });
        if (!base) return undefined;
        const latestItem =
            !base.pendingHandoff && !rt.isThreadActive(thread)
                ? this.store.getLatestItem(threadId)
                : undefined;
        const pendingHandoff =
            base.pendingHandoff ??
            (!rt.isThreadActive(thread)
                ? evaluateCacheExpiryHandoff(
                      thread,
                      base.turns,
                      latestItem ? [latestItem] : [],
                      this.store.getGlobalSettings(),
                      Date.now(),
                  )
                : undefined);
        const policy = this.getEffectivePermissionPolicy(thread);
        return {
            ...base,
            ...(pendingHandoff && !base.pendingHandoff
                ? {
                      thread: { ...base.thread, pendingHandoff },
                      pendingHandoff,
                  }
                : {}),
            toolSurfaceStats: rt.threadToolSurfaceStats.get(threadId) ?? {
                ...this.bridge.getToolSurfaceStats(buildScopeGrant(rt, thread, policy)),
                devshellEnabled:
                    policy.boundary.executionMode !== "devshell-disabled" &&
                    this.isControlConnected(),
            },
        };
    }
    async #getSkillsForSnapshot(): Promise<C.SlashCommandDescriptor[]> {
        const roots = this.#ws.listLocalProjectRoots();
        const cached = this.skillScanner.getCached(roots);
        if (cached) {
            if (!cached.fresh && !this.#rt.closed)
                void this.skillScanner.scan(roots, true).catch(() => undefined);
            return cached.skills;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                this.skillScanner.scan(roots).catch(() => [] as C.SlashCommandDescriptor[]),
                new Promise<C.SlashCommandDescriptor[]>((r) => {
                    timer = setTimeout(() => r([]), COLD_SKILLS_WAIT_MS);
                    timer.unref?.();
                }),
            ]);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    }
    invalidateDriverStatusCache = () => this.providerStatus.invalidateMemoryCache();
    getDriverStatuses = (force = false) =>
        force
            ? this.providerStatus.probeAllEnabled()
            : Promise.resolve(this.providerStatus.getStatuses());
    getDiscoveredSkills = (roots?: readonly string[]) =>
        this.skillScanner.scan(roots ? [...roots] : this.#ws.listLocalProjectRoots());
    getPromptPreview = (input: { driverInstanceId: string; projectId?: string }) =>
        getPromptPreview(this.#rt, this.#ws, input);
    resolveInstanceLocality = (name: string) => this.#ws.resolveInstanceLocality(name);
    getInstanceStatuses = () => this.#ws.getInstanceStatuses();
    resolveThreadLocalWorkPath = (id: string) => this.#ws.resolveThreadLocalWorkPath(id);
    listThreadFiles = (id: string, q?: string, lim?: number, o?: { includeDirs?: boolean }) =>
        this.#ws.listThreadFiles(id, q, lim, o);
    readThreadFile = (id: string, p: string) => this.#ws.readThreadFile(id, p);
    execThreadCommand = (id: string, cmd: string, sig?: AbortSignal) =>
        this.#ws.execThreadCommand(id, cmd, sig);
    getThreadDiff = (id: string, base?: string, o?: C.ThreadDiffQueryOptions) =>
        this.#ws.getThreadDiff(id, base, o);
    stageThreadChanges = (id: string, p?: readonly string[]) => this.#ws.stageThreadChanges(id, p);
    unstageThreadChanges = (id: string, p?: readonly string[]) =>
        this.#ws.unstageThreadChanges(id, p);
    discardThreadChanges = (id: string, p: readonly string[]) =>
        this.#ws.discardThreadChanges(id, p);
    commitThreadChanges = (id: string, m: string, all?: boolean) =>
        this.#ws.commitThreadChanges(id, m, all);
    pushThreadChanges = (id: string) => this.#ws.pushThreadChanges(id);
    createThreadPullRequest = (
        id: string,
        o: {
            readonly title: string;
            readonly body?: string;
            readonly base?: string;
            readonly draft?: boolean;
        },
    ) => this.#ws.createThreadPullRequest(id, o);
    async generateThreadCommitMessage(threadId: string): Promise<{ message: string }> {
        const thread = this.#rt.requireThread(threadId);
        const text =
            (await this.#ws.getThreadDiff(threadId))
                .map((f) => f.patch || `${f.status} ${f.path}`)
                .join("\n\n") || thread.title;
        return {
            message: await this.#threads.generateTextForThread(thread, "commit_message", text),
        };
    }
    getThreadVcsStatus = (id: string) => this.#ws.getThreadVcsStatus(id);
    browseDirectory = (o?: { instance?: string; path?: string; includeHidden?: boolean }) =>
        this.#ws.browseDirectory(o);
    assertCheckoutIdle = (wp: string, excl?: string) => this.#ws.assertCheckoutIdle(wp, excl);
    isCheckpointRestoreIsolated = (t: C.ThreadRecord) => this.#ws.isCheckpointRestoreIsolated(t);
    getThreadActivity = (id: string, ports?: readonly C.ListeningPortEntry[], term?: boolean) =>
        this.#ws.getThreadActivity(id, ports, term);
    #enqueueTurnWhileDraining(
        cmd: Extract<C.HarnessCommand, { type: "thread.send" }>,
    ): C.JsonValue {
        const rt = this.#rt;
        if (cmd.idempotencyKey) {
            const cached = this.store.getIdempotentResult(cmd.idempotencyKey);
            if (cached !== undefined) return cached;
        }
        const thread = rt.requireThread(cmd.threadId);
        if (thread.lifecycle !== "alive") {
            Q.fail(
                "thread.terminated",
                `Thread "${thread.path}" is ${thread.lifecycle} and cannot accept messages.`,
            );
        }
        const mode: C.InteractMode = cmd.mode ?? "followUp";
        const turnId = randomUUID();
        const queuedTurn = compactObj({
            id: turnId,
            threadId: thread.id,
            state: "queued",
            inputText: cmd.message,
            mode,
            startedAt: new Date().toISOString(),
            reasoningEffort: cmd.reasoningEffort ?? thread.reasoningEffort,
            approvalProfile: cmd.approvalProfile ?? thread.approvalProfile,
        }) as C.TurnRecord;
        rt.emit({ type: "turn.queued", turn: queuedTurn }, Q.threadScope(thread));
        const result: C.JsonValue = {
            threadId: thread.id,
            turnId,
            acceptedMode: mode,
            status: "queued",
        };
        if (cmd.idempotencyKey) this.store.setIdempotentResult(cmd.idempotencyKey, result);
        return result;
    }
    handleCommand = async (rawCommand: C.HarnessCommand): Promise<C.JsonValue> => {
        if (this.#draining && rawCommand && rawCommand.type === "thread.send") {
            const cmd = validateHarnessCommand(rawCommand) as Extract<
                C.HarnessCommand,
                { type: "thread.send" }
            >;
            return this.#enqueueTurnWhileDraining(cmd);
        }
        return await dispatchHarnessCommand(
            {
                rt: this.#rt,
                ws: this.#ws,
                threads: this.#threads,
                turns: this.#turns,
                callbacks: this.#callbacks,
                getThreadDiff: (...a) => this.getThreadDiff(...a),
            },
            rawCommand,
        );
    };
}
