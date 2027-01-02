import { createHash } from "node:crypto";

import {
    compactObject,
    type AttachmentRef,
    type PlanStep,
    type Project,
    type Session,
    type StepItem,
    type Thread,
    type ThreadStatus,
    type TokenUsage,
    type ToolCallItem,
    type ToolResultItem,
    type Turn,
    type TurnOrigin,
    type UserMessageItem,
} from "@portable-devshell/harness-contracts";
import {
    TurnTimingTracker,
    normalizeDriverError,
    truncateOutputHeadTail,
    type DriverEventSink,
    type DriverInteractionRequest,
    type DriverInteractionResolution,
    type HarnessHandle,
    type TurnDispatchInput,
    type TurnOutcome,
} from "@portable-devshell/harness-driver-core";

import type { ChangeBus, DomainEventSpec, PendingEffects } from "../../base/index.js";
import type { AllocateMcpScopeInput, McpGateway } from "../../gateways/mcp/McpGateway.js";
import type { WorkspaceDomain } from "../workspace/WorkspaceDomain.js";
import type { BackgroundPrewarm } from "./BackgroundPrewarm.js";
import type { ContextPolicyConfig } from "./ContextHandoff.js";
import type { EraHandoffResult } from "./EraHandoff.js";
import type { LiveRegistry } from "./LiveRegistry.js";
import type { LiveThread } from "./LiveThread.js";
import type { ProjectedSync } from "./ProjectedSync.js";
import { ev, newId, settleElapsedMs, type SessionStore } from "./SessionStore.js";

const NATIVE_SPAWN_TOOLS = new Set(["agent", "task", "spawn_agent", "collab", "subagent"]);
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface SendMessageResult {
    readonly sessionId: string;
    readonly threadId: string;
    readonly turn: Turn;
    readonly queued: boolean;
    readonly eraHandoff?: EraHandoffResult;
}

export interface TurnRunnerDeps {
    readonly s: SessionStore;
    readonly bus: ChangeBus;
    readonly mcpGateway: McpGateway;
    readonly liveRegistry: LiveRegistry;
    readonly projectedSync: ProjectedSync;
    readonly workspace?: WorkspaceDomain;
    readonly prewarm?: BackgroundPrewarm;
    readonly pendingEffects?: PendingEffects;
    readonly getContextPolicy: () => ContextPolicyConfig;
    readonly resolveModelContextWindow: (
        driverInstanceId: string,
        modelId?: string,
    ) => number | undefined;
    readonly resolveAttachmentPath?: (
        attachmentId: string,
        scope: { readonly sessionId: string; readonly memoryScopeId?: string },
    ) => string | undefined;
    readonly buildMcpScopeInput: (
        project: Project,
        session: Session,
        thread: Thread,
    ) => Promise<AllocateMcpScopeInput>;
    readonly openDriverHandle: (
        live: LiveThread,
        project: Project,
        systemInstructions?: string,
        signal?: AbortSignal,
    ) => Promise<HarnessHandle>;
    readonly collectContextContributions: (
        project: Project,
        session: Session,
        thread: Thread,
        prompt: string,
        origin?: TurnOrigin,
    ) => Promise<{
        readonly systemInstructions?: string;
        readonly turnContext?: string;
        readonly skillAllowedTools?: readonly string[];
    }>;
    readonly createAndAwaitInteraction: (
        threadId: string,
        req: DriverInteractionRequest,
        turnId?: string,
        signal?: AbortSignal,
    ) => Promise<DriverInteractionResolution>;
    readonly materializePendingSwitch: (sessionId: string) => Promise<EraHandoffResult | undefined>;
    readonly maybeWakeLiveParent: (childThreadId: string) => Promise<void>;
    readonly attemptUsageLimitFailover?: (input: {
        readonly sessionId: string;
        readonly threadId: string;
        readonly turn: Turn;
        readonly outcome: TurnOutcome;
        readonly failoverHops: number;
        readonly triedDriverInstanceIds: readonly string[];
    }) => Promise<boolean>;
    readonly onMainTurnCompleted?: (
        sessionId: string,
        threadId: string,
        prompt: string,
        assistantText: string,
    ) => void;
}

interface SteerEntry {
    readonly id: string;
    readonly prompt: string;
    readonly attachments?: readonly AttachmentRef[];
    readonly origin?: TurnOrigin;
    readonly createdAt: string;
}

interface ActiveTurnSteerState {
    readonly turnId: string;
    handle?: HarnessHandle;
    readyForSteer: boolean;
    sawPostSteerEvent: boolean;
    readonly bufferedSteers: SteerEntry[];
    readonly pendingSteers: SteerEntry[];
}

export class TurnRunner {
    private readonly turnWaiters = new Map<string, Promise<Turn | undefined>>();
    private readonly autoResumeTimers = new Map<string, NodeJS.Timeout>();
    private readonly activeTurns = new Map<string, ActiveTurnSteerState>();

    constructor(private readonly deps: TurnRunnerDeps) {}

    waitForTurn = (turnId: string): Promise<Turn | undefined> =>
        this.turnWaiters.get(turnId) ?? Promise.resolve(this.deps.s.getTurn(turnId));

    private hydrateAttachmentsForDriver(
        attachments: readonly AttachmentRef[] | undefined,
        scope: { readonly sessionId: string; readonly memoryScopeId?: string },
    ): readonly AttachmentRef[] | undefined {
        if (!attachments?.length) return undefined;
        const resolvePath = this.deps.resolveAttachmentPath;
        return attachments.map((att) => {
            const rawUrl = att.url?.trim() ?? "";
            const apiMatch = /^\/api\/attachments\/([a-zA-Z0-9_-]{1,64})$/u.exec(rawUrl);
            const targetId = apiMatch?.[1] ?? (!rawUrl ? att.id : undefined);
            if (targetId && resolvePath) {
                const localPath = resolvePath(targetId, scope);
                if (localPath) return { ...att, url: localPath };
            }
            // Security: never pass arbitrary client-supplied local/file:// URLs to drivers.
            const { url: _dropped, ...safeRef } = att;
            return safeRef;
        });
    }

    private emitPendingSteers(threadId: string, active: ActiveTurnSteerState): void {
        this.deps.bus.emitTransient({
            type: "transient",
            kind: "steer.pending",
            threadId,
            turnId: active.turnId,
            steers: [...active.bufferedSteers, ...active.pendingSteers].map((st) => ({
                id: st.id,
                prompt: st.prompt,
                createdAt: st.createdAt,
                ...(st.attachments?.length ? { attachments: st.attachments } : {}),
            })),
        });
    }

    async submitLiveSteer(
        threadId: string,
        input: {
            readonly prompt: string;
            readonly attachments?: readonly AttachmentRef[];
            readonly origin?: TurnOrigin;
            readonly deleteQueuedTurnId?: string;
        },
    ): Promise<{ readonly accepted: true; readonly turn?: Turn } | undefined> {
        const { s, liveRegistry } = this.deps;
        const active = this.activeTurns.get(threadId);
        const live = liveRegistry.get(threadId);
        if (
            !active ||
            !live ||
            live.activeTurnId !== active.turnId ||
            live.activeAbort?.signal.aborted
        ) {
            return undefined;
        }
        const now = s.nowIso();
        const atts = input.attachments?.length ? [...input.attachments] : undefined;
        const clearQueued = () => {
            if (!input.deleteQueuedTurnId) return;
            const qid = input.deleteQueuedTurnId;
            const existing = s.getTurn(qid);
            s.commitEvents(() => {
                s.run("DELETE FROM turns WHERE id = ?", qid);
                return {
                    result: existing,
                    events: existing ? [ev("turn.cancelled", { turn: existing })] : [],
                };
            });
        };
        const entry: SteerEntry = {
            id: newId("str"),
            prompt: input.prompt,
            ...(atts ? { attachments: atts } : {}),
            ...(input.origin ? { origin: input.origin } : {}),
            createdAt: now,
        };
        if (active.readyForSteer && active.handle) {
            if (!active.handle.steer) return undefined;
            const latest = s.requireThread(threadId);
            const sess = s.getSession(latest.sessionId);
            const steerScope = {
                sessionId: latest.sessionId,
                ...((input.origin?.memoryScopeId ?? sess?.memoryScopeId)
                    ? { memoryScopeId: input.origin?.memoryScopeId ?? sess?.memoryScopeId }
                    : {}),
            };
            const accepted = await active.handle
                .steer(
                    compactObject({
                        turnId: active.turnId,
                        prompt: input.prompt,
                        attachments: this.hydrateAttachmentsForDriver(atts, steerScope),
                        model: latest.model,
                        reasoningEffort: latest.reasoningEffort,
                    }) as TurnDispatchInput,
                )
                .then((r) => r.accepted === true)
                .catch(() => false);
            if (!accepted) return undefined;
            clearQueued();
            active.pendingSteers.push(entry);
            active.sawPostSteerEvent = false;
        } else {
            // Turn is starting (checkpoint / handle open / session init): buffer for immediate live flush.
            if (atts) return undefined;
            clearQueued();
            active.bufferedSteers.push(entry);
        }
        this.emitPendingSteers(threadId, active);
        const curTurn = s.getTurn(active.turnId);
        return { accepted: true, ...(curTurn ? { turn: curTurn } : {}) };
    }

    clearTimerForThread(threadId: string): void {
        const t = this.autoResumeTimers.get(threadId);
        if (t) {
            clearTimeout(t);
            this.autoResumeTimers.delete(threadId);
        }
    }

    clearAllTimers(): void {
        for (const t of this.autoResumeTimers.values()) clearTimeout(t);
        this.autoResumeTimers.clear();
    }

    scheduleUsageLimitResume(threadId: string, resetAtIso: string): void {
        this.clearTimerForThread(threadId);
        const delayMs = Math.max(0, Date.parse(resetAtIso) - this.deps.s.nowFn().getTime());
        if (!Number.isFinite(delayMs)) return;
        const waitMs = Math.min(delayMs, MAX_TIMEOUT_MS);
        const timer = setTimeout(() => {
            this.autoResumeTimers.delete(threadId);
            if (Date.parse(resetAtIso) > this.deps.s.nowFn().getTime() + 1000) {
                this.scheduleUsageLimitResume(threadId, resetAtIso);
                return;
            }
            void this.drainNextQueuedTurn(threadId);
        }, waitMs);
        timer.unref();
        this.autoResumeTimers.set(threadId, timer);
    }

    async dispatchOrQueueTurn(
        threadId: string,
        input: {
            readonly prompt: string;
            readonly attachments?: readonly AttachmentRef[];
            readonly origin?: TurnOrigin;
            readonly idempotencyKey?: string;
            readonly eraHandoff?: EraHandoffResult;
            readonly existingQueuedTurnId?: string;
            readonly failoverHops?: number;
            readonly triedDriverInstanceIds?: readonly string[];
        },
    ): Promise<SendMessageResult> {
        const { s, liveRegistry } = this.deps;
        const threadSnap = s.requireThread(threadId);
        const session = s.requireSession(threadSnap.sessionId);
        const project = s.requireProject(session.projectId);
        const live = await liveRegistry.getOrCreate(
            await this.deps.buildMcpScopeInput(project, session, threadSnap),
        );

        const transition = await liveRegistry.threadMutex.run(threadId, async () => {
            if (input.idempotencyKey) {
                const hit = s.getIdempotentResult<SendMessageResult>(
                    input.idempotencyKey,
                    "threads.send",
                );
                if (hit) return { kind: "idempotent" as const, result: hit };
            }
            const latest = s.requireThread(threadId);
            if (latest.status === "frozen") {
                const latestSession = s.requireSession(latest.sessionId);
                if (
                    latest.role === "main" &&
                    latestSession.activeThreadId &&
                    latestSession.activeThreadId !== threadId
                ) {
                    return {
                        kind: "reroute" as const,
                        targetThreadId: latestSession.activeThreadId,
                    };
                }
                throw new Error(`Thread "${threadId}" was frozen concurrently`);
            }
            const busy = liveRegistry.getBusy(threadId);
            if (busy === "compact" || busy === "rollback") {
                throw new Error(
                    `Thread "${threadId}" is busy (${busy}); try again once it finishes`,
                );
            }
            if (live.activeTurnId !== undefined || busy === "turn") {
                if (input.existingQueuedTurnId) return { kind: "already_busy" as const };
                const enq = s.enqueueTurnIdempotent<SendMessageResult>({
                    threadId,
                    prompt: input.prompt,
                    attachments: input.attachments,
                    ...(input.origin ? { origin: input.origin } : {}),
                    idempotencyKey: input.idempotencyKey,
                    idempotencyMethod: "threads.send",
                    buildResult: (turn) => ({
                        sessionId: session.id,
                        threadId,
                        turn,
                        queued: true,
                        ...(input.eraHandoff ? { eraHandoff: input.eraHandoff } : {}),
                    }),
                });
                return enq.cached
                    ? { kind: "idempotent" as const, cached: enq.result }
                    : { kind: "queued" as const, turn: enq.turn };
            }

            const now = s.nowIso();
            const turnId = input.existingQueuedTurnId ?? newId("trn");
            const abortController = new AbortController();

            const committed = s.commitEvents<
                | { readonly kind: "idempotent"; readonly cached: SendMessageResult }
                | { readonly kind: "started"; readonly turn: Turn }
            >(() => {
                if (input.idempotencyKey) {
                    const cached = s.getIdempotentResult<SendMessageResult>(
                        input.idempotencyKey,
                        "threads.send",
                    );
                    if (cached) {
                        return { result: { kind: "idempotent" as const, cached }, events: [] };
                    }
                }
                if (input.existingQueuedTurnId) {
                    s.run(
                        "UPDATE turns SET state = 'running', started_at = ? WHERE id = ?",
                        now,
                        turnId,
                    );
                } else {
                    s.run(
                        `INSERT INTO turns (id, thread_id, state, prompt, attachments_json, origin_json, created_at, started_at)
                         VALUES (?, ?, 'running', ?, ?, ?, ?, ?)`,
                        turnId,
                        threadId,
                        input.prompt,
                        input.attachments?.length ? JSON.stringify(input.attachments) : null,
                        input.origin ? JSON.stringify(input.origin) : null,
                        now,
                        now,
                    );
                }
                const userItem: UserMessageItem = {
                    id: newId("itm"),
                    threadId,
                    turnId,
                    seq: s.store.nextItemSeq(threadId),
                    kind: "user_message",
                    text: input.prompt,
                    ...(input.attachments?.length ? { attachments: [...input.attachments] } : {}),
                    createdAt: now,
                };
                const { event: itemEv } = s.appendItemInTx(userItem);
                const updatedThread = s.patchThread(
                    threadId,
                    {
                        status: "running",
                        activeSinceCoalesce: now,
                        activeTool: null,
                        restartNote: null,
                    },
                    { now },
                )!;

                const createdTurn = s.requireTurn(turnId);
                if (input.idempotencyKey) {
                    s.saveIdempotentResult(
                        input.idempotencyKey,
                        "threads.send",
                        {
                            sessionId: session.id,
                            threadId,
                            turn: createdTurn,
                            queued: false,
                            ...(input.eraHandoff ? { eraHandoff: input.eraHandoff } : {}),
                        },
                        now,
                    );
                }
                return {
                    result: { kind: "started" as const, turn: createdTurn },
                    events: [
                        ev("turn.started", { turn: createdTurn, thread: updatedThread }),
                        itemEv,
                        ev("thread.updated", { thread: updatedThread }),
                    ],
                };
            });

            if (committed.kind === "idempotent") return committed;

            liveRegistry.setBusy(threadId, "turn");
            this.deps.prewarm?.invalidate(threadId);
            live.activeTurnId = committed.turn.id;
            live.activeAbort = abortController;
            live.activeToolIds.clear();
            live.touch();
            this.activeTurns.set(threadId, {
                turnId: committed.turn.id,
                readyForSteer: false,
                sawPostSteerEvent: false,
                bufferedSteers: [],
                pendingSteers: [],
            });
            return { kind: "started" as const, turn: committed.turn, abortController };
        });

        if (transition.kind === "idempotent") {
            return "cached" in transition ? transition.cached : transition.result;
        }
        if (transition.kind === "reroute")
            return this.dispatchOrQueueTurn(transition.targetThreadId, input);
        if (transition.kind === "queued" || transition.kind === "already_busy") {
            const turn =
                transition.kind === "queued"
                    ? transition.turn
                    : s.requireTurn(input.existingQueuedTurnId!);
            return {
                sessionId: session.id,
                threadId,
                turn,
                queued: true,
                ...(input.eraHandoff ? { eraHandoff: input.eraHandoff } : {}),
            };
        }

        liveRegistry.syncKeepAwake();
        const runPromise = this.executeTurnLifecycle(
            live,
            transition.turn,
            transition.abortController,
            input.failoverHops ?? 0,
            input.triedDriverInstanceIds ?? [],
        );
        this.turnWaiters.set(transition.turn.id, runPromise);
        void runPromise.finally(() => {
            if (this.turnWaiters.get(transition.turn.id) === runPromise)
                this.turnWaiters.delete(transition.turn.id);
        });
        return {
            sessionId: session.id,
            threadId,
            turn: transition.turn,
            queued: false,
            ...(input.eraHandoff ? { eraHandoff: input.eraHandoff } : {}),
        };
    }

    async drainNextQueuedTurn(threadId: string, preferredTurnId?: string): Promise<boolean> {
        const { s } = this.deps;
        const thread = s.getThread(threadId);
        const session = thread ? s.getSession(thread.sessionId) : undefined;
        if (!thread || !session || s.countQueuedTurns(threadId) === 0) return false;

        let targetId = threadId;
        if (session.activeThreadId === threadId && session.pendingSwitch) {
            const era = await this.deps.materializePendingSwitch(session.id);
            if (era) targetId = era.newThread.id;
        }
        const preferred = preferredTurnId ? s.getTurn(preferredTurnId) : undefined;
        const next =
            preferred && preferred.state === "queued" && preferred.threadId === targetId
                ? preferred
                : s.getOldestQueuedTurn(targetId);
        if (!next) return false;
        await this.dispatchOrQueueTurn(targetId, {
            prompt: next.prompt,
            ...(next.attachments ? { attachments: next.attachments } : {}),
            existingQueuedTurnId: next.id,
        });
        return true;
    }

    private async executeTurnLifecycle(
        live: LiveThread,
        turn: Turn,
        abortController: AbortController,
        failoverHops = 0,
        triedDriverInstanceIds: readonly string[] = [],
    ): Promise<Turn | undefined> {
        const { s, bus, mcpGateway, liveRegistry, projectedSync, workspace } = this.deps;
        const threadId = live.threadId;
        const thread = s.getThread(threadId);
        const session = thread ? s.getSession(thread.sessionId) : undefined;
        const project = session ? s.getProject(session.projectId) : undefined;
        if (!thread || !session || !project) return undefined;

        const activeState = this.activeTurns.get(threadId) ?? {
            turnId: turn.id,
            readyForSteer: false,
            sawPostSteerEvent: false,
            bufferedSteers: [],
            pendingSteers: [],
        };
        this.activeTurns.set(threadId, activeState);

        const openStart = Date.now();
        let outcome: TurnOutcome;
        let latestUsage: TokenUsage | undefined;
        let latestCacheExpiresAt: string | undefined;
        let latestPlanSteps: readonly PlanStep[] | undefined;
        let tracker = new TurnTimingTracker(0, openStart);
        let textDeltaItemId = newId("itm");
        let reasoningDeltaItemId = `rsn_${turn.id}`;
        let currentSegment = 0;
        let streamedText = "";
        let streamedReasoning = "";
        let lastFlushedReasoningText = "";
        let lastFinalizedAssistantText = "";
        let sentHandoff = false;
        let lastFinalizedReasoningText = "";

        const buildSteerItem = (st: SteerEntry, now: string): UserMessageItem => ({
            id: newId("itm"),
            threadId,
            turnId: turn.id,
            seq: s.store.nextItemSeq(threadId),
            kind: "user_message",
            text: st.prompt,
            ...(st.attachments?.length ? { attachments: [...st.attachments] } : {}),
            steer: true,
            createdAt: now,
        });

        const flushStreamedReasoning = (events?: DomainEventSpec[], nowIso?: string) => {
            if (!streamedReasoning.trim()) {
                streamedReasoning = "";
                return;
            }
            const text = streamedReasoning;
            lastFlushedReasoningText = text.trim();
            lastFinalizedReasoningText = streamedReasoning;
            const item: StepItem = {
                id: reasoningDeltaItemId,
                threadId,
                turnId: turn.id,
                seq: s.store.nextItemSeq(threadId),
                kind: "reasoning",
                text,
                createdAt: nowIso ?? s.nowIso(),
            };
            streamedReasoning = "";
            reasoningDeltaItemId = newId("itm");
            if (events) {
                events.push(s.appendItemInTx(item).event);
            } else {
                this.persistItem(item);
            }
        };

        const flushStreamedText = (events?: DomainEventSpec[], nowIso?: string) => {
            if (!streamedText.trim()) {
                streamedText = "";
                return;
            }
            const text = streamedText;
            const id = textDeltaItemId;
            const seg = currentSegment;
            streamedText = "";
            textDeltaItemId = newId("itm");
            lastFinalizedAssistantText = text;
            const item: StepItem = {
                id,
                threadId,
                turnId: turn.id,
                seq: s.store.nextItemSeq(threadId),
                kind: "assistant_message",
                text,
                ...(seg > 0 ? { segmentIndex: seg } : {}),
                createdAt: nowIso ?? s.nowIso(),
            };
            if (events) {
                events.push(s.appendItemInTx(item).event);
            } else {
                this.persistItem(item);
            }
        };

        const commitPendingSteers = (events?: DomainEventSpec[], nowIso?: string) => {
            if (activeState.pendingSteers.length === 0) return;
            flushStreamedReasoning(events, nowIso);
            flushStreamedText(events, nowIso);
            currentSegment += 1;
            const now = nowIso ?? s.nowIso();
            const batch = activeState.pendingSteers.splice(0);
            if (events) {
                for (const st of batch)
                    events.push(s.appendItemInTx(buildSteerItem(st, now)).event);
            } else {
                s.commitEvents(() => ({
                    result: undefined,
                    events: batch.map((st) => s.appendItemInTx(buildSteerItem(st, now)).event),
                }));
            }
            activeState.sawPostSteerEvent = false;
            this.emitPendingSteers(threadId, activeState);
        };

        try {
            const contrib = await this.deps.collectContextContributions(
                project,
                session,
                thread,
                turn.prompt,
                turn.origin,
            );
            // Unconditionally apply per-turn scope overrides (clears prior turn restriction!)
            const ownedBacking = thread.backing.kind === "owned" ? thread.backing : undefined;
            const effectiveBoundary = turn.origin?.effectiveBoundary ?? thread.boundary;
            const effectiveApproval =
                turn.origin?.effectiveApprovalProfile ??
                ownedBacking?.approvalProfile ??
                "workspace-auto";
            const effectiveMemoryScope = turn.origin?.memoryScopeId ?? session.memoryScopeId;
            const effectiveExecutionMode = effectiveBoundary
                ? "devshell-strict"
                : (ownedBacking?.executionMode ?? "local-hybrid");
            mcpGateway.updateScope(live.mcpScope.scopeId, {
                skillAllowedTools: contrib.skillAllowedTools,
                boundary: effectiveBoundary,
                approvalProfile: effectiveApproval,
                memoryScopeId: effectiveMemoryScope,
                executionMode: effectiveExecutionMode,
                originBindingId: turn.origin?.bindingId,
            });
            await mcpGateway
                .refreshDynamicTools(live.mcpScope, abortController.signal)
                .catch(() => {});

            if (abortController.signal.aborted) {
                throw new Error("Turn aborted before dispatch");
            }

            const wsPath = thread.workspaceOverride?.path ?? project.path;
            if (workspace) {
                await workspace
                    .createCheckpoint(
                        { instance: project.instance, path: wsPath },
                        { scope: session.id, turnId: turn.id, signal: abortController.signal },
                    )
                    .then((cp) => {
                        if (!cp?.ref) return;
                        s.commitEvents(() => {
                            s.run(
                                "UPDATE turns SET checkpoint_ref = ? WHERE id = ?",
                                cp.ref,
                                turn.id,
                            );
                            const updatedTurn = s.getTurn(turn.id);
                            return {
                                result: updatedTurn,
                                events: updatedTurn
                                    ? [ev("turn.updated", { turn: updatedTurn })]
                                    : [],
                            };
                        });
                        if (this.deps.pendingEffects) {
                            this.deps.pendingEffects.enqueue("checkpoint.prune", {
                                instance: project.instance,
                                path: wsPath,
                                scope: session.id,
                                keepLast: 30,
                            });
                        } else {
                            void workspace
                                .pruneCheckpoints(
                                    { instance: project.instance, path: wsPath },
                                    { scope: session.id, keepLast: 30 },
                                )
                                .catch(() => {});
                        }
                    })
                    .catch(() => {});
            }

            if (abortController.signal.aborted) {
                throw new Error("Turn aborted before handle open");
            }

            const nextPrefixHash = createHash("sha256")
                .update(
                    `${effectiveExecutionMode}\0${effectiveApproval}\0${contrib.systemInstructions ?? ""}`,
                )
                .digest("hex")
                .slice(0, 16);
            if (live.handle && live.staticPrefixHash && live.staticPrefixHash !== nextPrefixHash) {
                live.needsHandleReset = true;
            }
            const handle = await liveRegistry.ensureHandle(live, async (lt) => {
                const opened = await this.deps.openDriverHandle(
                    lt,
                    project,
                    contrib.systemInstructions,
                    abortController.signal,
                );
                lt.staticPrefixHash = nextPrefixHash;
                return opened;
            });
            if (abortController.signal.aborted) {
                throw new Error("Turn aborted before dispatch");
            }
            tracker = new TurnTimingTracker(Math.max(0, Date.now() - openStart), Date.now());

            const latest = s.requireThread(threadId);
            const contextWindow = this.deps.resolveModelContextWindow(
                latest.driverInstanceId,
                latest.model,
            );
            const attachmentScope = {
                sessionId: session.id,
                ...(effectiveMemoryScope ? { memoryScopeId: effectiveMemoryScope } : {}),
            };
            const hydratedAttachments = this.hydrateAttachmentsForDriver(
                turn.attachments,
                attachmentScope,
            );
            sentHandoff = Boolean(latest.handoff && latest.handoffPending);
            const dispatchInput = compactObject({
                turnId: turn.id,
                prompt: turn.prompt,
                attachments: hydratedAttachments,
                systemInstructions: contrib.systemInstructions,
                turnContext: contrib.turnContext,
                handoff: sentHandoff ? latest.handoff : undefined,
                model: latest.model,
                contextWindow,
                reasoningEffort: latest.reasoningEffort,
                approvalProfile: effectiveApproval,
                cwd: wsPath,
            }) as TurnDispatchInput;

            const toolCallItemIds = new Map<string, string>();
            const toolCallStartedAt = new Map<string, number>();

            const sink: DriverEventSink = {
                onStartupPhase: (phase) =>
                    bus.emitTransient({
                        type: "transient",
                        kind: "startup_phase",
                        threadId,
                        turnId: turn.id,
                        phase,
                    }),
                onTextDelta: (delta, segmentIndex) => {
                    tracker.onDelta();
                    if (streamedReasoning) flushStreamedReasoning();
                    if (activeState.pendingSteers.length > 0) activeState.sawPostSteerEvent = true;
                    const targetSeg = Math.max(currentSegment, segmentIndex ?? currentSegment);
                    if (targetSeg !== currentSegment) {
                        flushStreamedText();
                        currentSegment = targetSeg;
                    }
                    streamedText += delta;
                    bus.emitTransient({
                        type: "transient",
                        kind: "item.delta",
                        threadId,
                        turnId: turn.id,
                        itemId: textDeltaItemId,
                        itemKind: "assistant_message",
                        delta,
                        ...(currentSegment > 0 ? { segmentIndex: currentSegment } : {}),
                    });
                },
                onReasoningDelta: (delta) => {
                    tracker.onDelta();
                    if (streamedText) flushStreamedText();
                    if (!streamedReasoning) lastFlushedReasoningText = "";
                    if (activeState.pendingSteers.length > 0) activeState.sawPostSteerEvent = true;
                    streamedReasoning += delta;
                    bus.emitTransient({
                        type: "transient",
                        kind: "item.delta",
                        threadId,
                        turnId: turn.id,
                        itemId: reasoningDeltaItemId,
                        itemKind: "reasoning",
                        delta,
                    });
                },
                onAssistantMessage: (text, segmentIndex) => {
                    if (activeState.pendingSteers.length > 0) activeState.sawPostSteerEvent = true;
                    flushStreamedReasoning();
                    streamedText = "";
                    lastFinalizedAssistantText = text;
                    currentSegment = Math.max(currentSegment, segmentIndex ?? currentSegment);
                    const id = textDeltaItemId;
                    textDeltaItemId = newId("itm");
                    this.persistItem({
                        id,
                        threadId,
                        turnId: turn.id,
                        seq: s.store.nextItemSeq(threadId),
                        kind: "assistant_message",
                        text,
                        ...(currentSegment > 0 ? { segmentIndex: currentSegment } : {}),
                        createdAt: s.nowIso(),
                    });
                },
                onReasoning: (text) => {
                    const trimmed = text.trim();
                    if (!trimmed) {
                        streamedReasoning = "";
                        return;
                    }
                    // Deduplicate finalized reasoning callback against already-flushed deltas
                    if (
                        !streamedReasoning &&
                        (trimmed === lastFlushedReasoningText ||
                            text === lastFinalizedReasoningText)
                    ) {
                        return;
                    }
                    if (activeState.pendingSteers.length > 0) activeState.sawPostSteerEvent = true;
                    streamedReasoning = "";
                    lastFlushedReasoningText = trimmed;
                    lastFinalizedReasoningText = text;
                    const id = reasoningDeltaItemId;
                    reasoningDeltaItemId = newId("itm");
                    this.persistItem({
                        id,
                        threadId,
                        turnId: turn.id,
                        seq: s.store.nextItemSeq(threadId),
                        kind: "reasoning",
                        text,
                        createdAt: s.nowIso(),
                    });
                },
                onToolCall: (call) => {
                    if (activeState.pendingSteers.length > 0 && live.activeToolIds.size === 0) {
                        commitPendingSteers();
                    } else if (activeState.pendingSteers.length > 0) {
                        activeState.sawPostSteerEvent = true;
                    }
                    flushStreamedReasoning();
                    flushStreamedText();
                    const existingItemId = toolCallItemIds.get(call.callId);
                    const now = s.nowIso();
                    if (existingItemId) {
                        s.commitEvents(() => {
                            const row = s.one<{ payload_json: string }>(
                                "SELECT payload_json FROM items WHERE id = ?",
                                existingItemId,
                            );
                            if (!row) return { result: undefined, events: [] };
                            const prev = JSON.parse(row.payload_json) as ToolCallItem;
                            const updatedItem: ToolCallItem = {
                                ...prev,
                                toolName: call.toolName || prev.toolName,
                                ...(call.input !== undefined ? { input: call.input } : {}),
                                status: call.status ?? prev.status,
                            };
                            const searchText =
                                `${updatedItem.toolName} ${updatedItem.input !== undefined ? JSON.stringify(updatedItem.input) : ""}`.trim();
                            s.run(
                                "UPDATE items SET text = ?, payload_json = ? WHERE id = ?",
                                searchText,
                                JSON.stringify(updatedItem),
                                existingItemId,
                            );
                            return {
                                result: updatedItem,
                                events: [ev("item.updated", { item: updatedItem })],
                            };
                        });
                        return;
                    }
                    tracker.onToolStart();
                    live.activeToolIds.add(call.callId);
                    toolCallStartedAt.set(call.callId, Date.now());
                    const itemId = newId("itm");
                    toolCallItemIds.set(call.callId, itemId);
                    s.commitEvents(() => {
                        const item: ToolCallItem = {
                            id: itemId,
                            threadId,
                            turnId: turn.id,
                            seq: s.store.nextItemSeq(threadId),
                            kind: "tool_call",
                            callId: call.callId,
                            toolName: call.toolName,
                            ...(call.input !== undefined ? { input: call.input } : {}),
                            status: call.status ?? "running",
                            createdAt: now,
                        };
                        const { event: itemEv } = s.appendItemInTx(item);
                        const updatedThread = s.patchThread(
                            threadId,
                            { activeTool: call.toolName },
                            { now, bumpRevision: false },
                        )!;
                        return {
                            result: item,
                            events: [itemEv, ev("thread.updated", { thread: updatedThread })],
                        };
                    });
                    if (
                        handle.watchNativeSubagents &&
                        NATIVE_SPAWN_TOOLS.has(call.toolName.trim().toLowerCase())
                    ) {
                        projectedSync.ensureUnboundRow(live, turn.id, call.callId, call.toolName);
                    }
                },
                onToolResult: (res) => {
                    tracker.onToolEnd();
                    live.activeToolIds.delete(res.callId);
                    lastFlushedReasoningText = "";
                    const started = toolCallStartedAt.get(res.callId);
                    const durationMs =
                        started !== undefined ? Math.max(0, Date.now() - started) : undefined;
                    const now = s.nowIso();
                    const trunc =
                        res.output !== undefined
                            ? truncateOutputHeadTail(res.output, 16_000)
                            : undefined;
                    s.commitEvents(() => {
                        const events: DomainEventSpec[] = [];
                        const callItemId = toolCallItemIds.get(res.callId);
                        const existingCall = callItemId
                            ? s.one<{ payload_json: string }>(
                                  "SELECT payload_json FROM items WHERE id = ?",
                                  callItemId,
                              )
                            : undefined;
                        if (callItemId && existingCall) {
                            const updatedCall: ToolCallItem = {
                                ...(JSON.parse(existingCall.payload_json) as ToolCallItem),
                                status: res.isError ? "failed" : "completed",
                                ...(durationMs !== undefined ? { durationMs } : {}),
                            };
                            s.run(
                                "UPDATE items SET payload_json = ? WHERE id = ?",
                                JSON.stringify(updatedCall),
                                callItemId,
                            );
                            events.push(ev("item.updated", { item: updatedCall }));
                        }
                        const resultItem = compactObject({
                            id: newId("itm"),
                            threadId,
                            turnId: turn.id,
                            seq: s.store.nextItemSeq(threadId),
                            kind: "tool_result" as const,
                            callId: res.callId,
                            toolName: res.toolName,
                            output: trunc?.text,
                            structured: res.structured,
                            isError: res.isError ? true : undefined,
                            truncated: res.truncated || trunc?.truncated ? true : undefined,
                            artifactPath: res.artifactPath,
                            createdAt: now,
                        }) as ToolResultItem;
                        events.push(s.appendItemInTx(resultItem).event);
                        if (live.activeToolIds.size === 0) {
                            const updatedThread = s.patchThread(
                                threadId,
                                { activeTool: null },
                                { now, bumpRevision: false },
                            )!;
                            events.push(ev("thread.updated", { thread: updatedThread }));
                        }
                        return { result: resultItem, events };
                    });
                    projectedSync.startBindTimerForCall(live, res.callId);
                },
                onPlanUpdate: (steps) => {
                    latestPlanSteps = steps;
                    const now = s.nowIso();
                    s.commitEvents(() => {
                        const { event: itemEv } = s.appendItemInTx({
                            id: newId("itm"),
                            threadId,
                            turnId: turn.id,
                            seq: s.store.nextItemSeq(threadId),
                            kind: "plan_update",
                            steps,
                            createdAt: now,
                        });
                        const updatedThread = s.patchThread(
                            threadId,
                            { planSteps: steps },
                            { now, bumpRevision: false },
                        )!;
                        return {
                            result: undefined,
                            events: [itemEv, ev("thread.updated", { thread: updatedThread })],
                        };
                    });
                },
                onUsage: (usage, cacheExpiresAt) => {
                    latestUsage = usage;
                    if (cacheExpiresAt) latestCacheExpiresAt = cacheExpiresAt;
                    bus.emitTransient({
                        type: "transient",
                        kind: "usage.updated",
                        threadId,
                        usage,
                        ...(cacheExpiresAt ? { cacheExpiresAt } : {}),
                    });
                },
                onStatusNote: (text, level) =>
                    this.persistItem({
                        id: newId("itm"),
                        threadId,
                        turnId: turn.id,
                        seq: s.store.nextItemSeq(threadId),
                        kind: "status_note",
                        text,
                        ...(level ? { level } : {}),
                        createdAt: s.nowIso(),
                    }),
                onCompacting: (active) =>
                    bus.emitTransient({ type: "transient", kind: "compacting", threadId, active }),
                onSteerApplied: (seg) => {
                    if (activeState.pendingSteers.length === 0) return;
                    commitPendingSteers();
                    currentSegment = Math.max(currentSegment, seg);
                },
                onExternalSessionId: (extId) => s.persistExternalSessionId(threadId, extId),
                requestInteraction: (req) =>
                    this.deps.createAndAwaitInteraction(
                        threadId,
                        req,
                        turn.id,
                        abortController.signal,
                    ),
            };

            const sendPromise = handle.send(dispatchInput, sink, abortController.signal);
            activeState.handle = handle;
            activeState.readyForSteer = true;
            if (activeState.bufferedSteers.length > 0 && !abortController.signal.aborted) {
                for (const b of activeState.bufferedSteers.splice(0)) {
                    const accepted = handle.steer
                        ? await handle
                              .steer(
                                  compactObject({
                                      turnId: turn.id,
                                      prompt: b.prompt,
                                      attachments: this.hydrateAttachmentsForDriver(
                                          b.attachments,
                                          attachmentScope,
                                      ),
                                      model: latest.model,
                                      reasoningEffort: latest.reasoningEffort,
                                  }) as TurnDispatchInput,
                              )
                              .then((r) => r.accepted === true)
                              .catch(() => false)
                        : false;
                    if (accepted) {
                        activeState.pendingSteers.push(b);
                        activeState.sawPostSteerEvent = false;
                    } else {
                        s.enqueueTurn(threadId, b.prompt, b.attachments, {
                            ...(b.origin ? { origin: b.origin } : {}),
                        });
                    }
                }
                this.emitPendingSteers(threadId, activeState);
            }
            outcome = await sendPromise;
            if (outcome.externalSessionId)
                s.persistExternalSessionId(threadId, outcome.externalSessionId);
            if (outcome.usage) latestUsage = outcome.usage;
        } catch (err) {
            const norm = normalizeDriverError(err);
            outcome = {
                status:
                    abortController.signal.aborted || norm.code === "driver.aborted"
                        ? "aborted"
                        : "failed",
                error: norm.message,
                ...(norm.usageLimitResetAt ? { usageLimitResetAt: norm.usageLimitResetAt } : {}),
            };
        }

        const settledTurn = await liveRegistry.threadMutex.run(threadId, async () => {
            const now = s.nowIso();
            const nowMs = Date.parse(now);
            const finalTiming = outcome.timing ?? tracker.finish(nowMs);
            const policy = this.deps.getContextPolicy();
            if (this.activeTurns.get(threadId) === activeState) this.activeTurns.delete(threadId);
            live.activeToolIds.clear();
            live.activeTurnId = undefined;
            live.activeAbort = undefined;
            if (liveRegistry.getBusy(threadId) === "turn") liveRegistry.setBusy(threadId, "idle");
            if (
                outcome.status === "aborted" &&
                (thread.driverKind === "agy" || thread.driverKind === "opencode")
            ) {
                live.needsHandleReset = true;
            }
            live.touch(nowMs);

            const unconsumedSteers: SteerEntry[] = [];
            const committed = s.commitEvents(() => {
                const events: DomainEventSpec[] = [];
                // Always flush buffered streamed reasoning & assistant text (including on abort/fail)
                flushStreamedReasoning(events, now);
                flushStreamedText(events, now);

                if (activeState.bufferedSteers.length > 0) {
                    unconsumedSteers.push(...activeState.bufferedSteers.splice(0));
                }
                if (activeState.pendingSteers.length > 0) {
                    if (outcome.status === "completed" && activeState.sawPostSteerEvent) {
                        commitPendingSteers(events, now);
                    } else {
                        unconsumedSteers.push(...activeState.pendingSteers.splice(0));
                    }
                }
                for (const r of s.all<{ id: string; payload_json: string }>(
                    "SELECT id, payload_json FROM items WHERE thread_id = ? AND turn_id = ? AND kind = 'tool_call'",
                    threadId,
                    turn.id,
                )) {
                    const tc = JSON.parse(r.payload_json) as ToolCallItem;
                    if (tc.status === "running") {
                        const updatedTc: ToolCallItem = {
                            ...tc,
                            status: outcome.status === "aborted" ? "cancelled" : "failed",
                        };
                        s.run(
                            "UPDATE items SET payload_json = ? WHERE id = ?",
                            JSON.stringify(updatedTc),
                            r.id,
                        );
                        events.push(ev("item.updated", { item: updatedTc }));
                    }
                }
                if (outcome.status === "failed" && outcome.error) {
                    events.push(
                        s.appendItemInTx({
                            id: newId("itm"),
                            threadId,
                            turnId: turn.id,
                            seq: s.store.nextItemSeq(threadId),
                            kind: "error",
                            message: outcome.error,
                            createdAt: now,
                        }).event,
                    );
                }
                s.run(
                    "UPDATE turns SET state = ?, usage_json = ?, timing_json = ?, error = ?, completed_at = ? WHERE id = ?",
                    outcome.status,
                    latestUsage ? JSON.stringify(latestUsage) : null,
                    JSON.stringify(finalTiming),
                    outcome.error ?? null,
                    now,
                    turn.id,
                );

                const cur = s.getThread(threadId);
                let freshThread: Thread | undefined;
                if (cur) {
                    const nextStatus: ThreadStatus =
                        cur.status === "frozen"
                            ? "frozen"
                            : outcome.status === "failed" && cur.role === "subagent"
                              ? "failed"
                              : "idle";
                    const nextContext = latestUsage
                        ? compactObject({
                              window:
                                  latestUsage.contextWindow ??
                                  this.deps.resolveModelContextWindow(
                                      cur.driverInstanceId,
                                      cur.model,
                                  ) ??
                                  cur.context?.window,
                              inputTokens: latestUsage.inputTokens,
                              cachedTokens: latestUsage.cachedTokens,
                              cacheExpiresAt:
                                  latestCacheExpiresAt ??
                                  new Date(
                                      nowMs + policy.defaultCacheTtlMinutes * 60_000,
                                  ).toISOString(),
                          })
                        : cur.context;
                    const clearHandoffPending =
                        sentHandoff &&
                        (outcome.status === "completed" || Boolean(outcome.externalSessionId));
                    freshThread = s.patchThread(
                        threadId,
                        {
                            status: nextStatus,
                            activeSince: null,
                            activeTool: null,
                            elapsedMs: settleElapsedMs(cur.elapsedMs, cur.activeSince, nowMs),
                            context: (nextContext as Thread["context"] | undefined) ?? null,
                            planSteps: latestPlanSteps ?? cur.planSteps ?? null,
                            usageLimitResetAt: outcome.usageLimitResetAt ?? null,
                            ...(clearHandoffPending ? { handoffPending: false } : {}),
                        },
                        { now },
                    );
                }

                const freshTurn = s.getTurn(turn.id);
                events.push(
                    ev("turn.completed", { turn: freshTurn ?? null, thread: freshThread ?? null }),
                );
                if (freshThread) events.push(ev("thread.updated", { thread: freshThread }));
                return { result: freshTurn, events };
            });
            this.emitPendingSteers(threadId, activeState);
            for (const st of unconsumedSteers)
                s.enqueueTurn(threadId, st.prompt, st.attachments, {
                    ...(st.origin ? { origin: st.origin } : {}),
                });
            return committed;
        });

        liveRegistry.syncKeepAwake();
        if (outcome.status === "failed" && this.deps.attemptUsageLimitFailover) {
            const failedOver = await this.deps
                .attemptUsageLimitFailover({
                    sessionId: session.id,
                    threadId,
                    turn,
                    outcome,
                    failoverHops,
                    triedDriverInstanceIds,
                })
                .catch(() => false);
            if (failedOver) return settledTurn;
        }
        if (outcome.usageLimitResetAt && s.getThread(threadId)?.usageLimitAutoResume) {
            this.scheduleUsageLimitResume(threadId, outcome.usageLimitResetAt);
        }
        const drained =
            outcome.status !== "aborted" ? await this.drainNextQueuedTurn(threadId) : false;
        if (outcome.status === "completed" && thread.role === "main") {
            this.deps.onMainTurnCompleted?.(
                session.id,
                threadId,
                turn.prompt,
                lastFinalizedAssistantText,
            );
        }
        if (!drained && outcome.status === "completed") {
            const fresh = s.getThread(threadId);
            if (fresh) this.deps.prewarm?.maybeSchedule(fresh);
            await this.deps.maybeWakeLiveParent(threadId);
        }
        return settledTurn;
    }

    private persistItem(item: StepItem): void {
        this.deps.prewarm?.invalidate(item.threadId);
        this.deps.s.commitEvents(() => {
            const { item: saved, event } = this.deps.s.appendItemInTx(item);
            return { result: saved, events: [event] };
        });
    }
}
