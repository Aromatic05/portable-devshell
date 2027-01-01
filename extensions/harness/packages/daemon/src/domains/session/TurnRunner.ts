import {
    compactObject,
    type AttachmentRef,
    type DriverKind,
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

import type { ChangeBus, DomainEventSpec } from "../../base/index.js";
import type { AllocateMcpScopeInput, McpGateway } from "../../gateways/mcp/McpGateway.js";
import type { WorkspaceDomain } from "../workspace/WorkspaceDomain.js";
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
    readonly getContextPolicy: () => ContextPolicyConfig;
    readonly resolveModelContextWindow: (
        driverInstanceId: string,
        modelId?: string,
    ) => number | undefined;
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
    ) => Promise<{
        readonly systemInstructions?: string;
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
    readonly onMainTurnCompleted?: (
        sessionId: string,
        threadId: string,
        prompt: string,
        assistantText: string,
    ) => void;
}

interface BufferedSteerEntry {
    readonly id: string;
    readonly prompt: string;
    readonly attachments?: readonly AttachmentRef[];
    readonly createdAt: string;
}

interface PendingSteerEntry extends BufferedSteerEntry {
    readonly textOffset: number;
    preSteerToolsDone: boolean;
    preSteerAssistantSeen: boolean;
    hadPostSteerActivity: boolean;
}

interface ActiveTurnSteerState {
    readonly turnId: string;
    readonly driverKind: DriverKind;
    handle?: HarnessHandle;
    readyForSteer: boolean;
    lastDeltaKind?: "reasoning" | "assistant";
    getStreamedTextLength?: () => number;
    readonly bufferedSteers: BufferedSteerEntry[];
    readonly pendingSteers: PendingSteerEntry[];
}

export class TurnRunner {
    private readonly turnWaiters = new Map<string, Promise<Turn | undefined>>();
    private readonly autoResumeTimers = new Map<string, NodeJS.Timeout>();
    private readonly activeTurns = new Map<string, ActiveTurnSteerState>();

    constructor(private readonly deps: TurnRunnerDeps) {}

    waitForTurn = (turnId: string): Promise<Turn | undefined> =>
        this.turnWaiters.get(turnId) ?? Promise.resolve(this.deps.s.getTurn(turnId));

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

    private pushPendingSteer(
        active: ActiveTurnSteerState,
        live: LiveThread,
        steer: BufferedSteerEntry,
    ): void {
        const noTools = live.activeToolIds.size === 0;
        active.pendingSteers.push({
            ...steer,
            textOffset: active.getStreamedTextLength?.() ?? 0,
            preSteerToolsDone:
                noTools && active.driverKind !== "agy" && active.driverKind !== "opencode",
            preSteerAssistantSeen: noTools && active.lastDeltaKind === "assistant",
            hadPostSteerActivity: false,
        });
    }

    async submitLiveSteer(
        threadId: string,
        input: {
            readonly prompt: string;
            readonly attachments?: readonly AttachmentRef[];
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
        const entry: BufferedSteerEntry = {
            id: newId("str"),
            prompt: input.prompt,
            ...(atts ? { attachments: atts } : {}),
            createdAt: now,
        };
        if (active.readyForSteer && active.handle) {
            if (!active.handle.steer) return undefined;
            const latest = s.requireThread(threadId);
            const accepted = await active.handle
                .steer(
                    compactObject({
                        turnId: active.turnId,
                        prompt: input.prompt,
                        attachments: atts,
                        model: latest.model,
                        reasoningEffort: latest.reasoningEffort,
                    }) as TurnDispatchInput,
                )
                .then((r) => r.accepted === true)
                .catch(() => false);
            if (!accepted) return undefined;
            clearQueued();
            this.pushPendingSteer(active, live, entry);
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
            readonly idempotencyKey?: string;
            readonly eraHandoff?: EraHandoffResult;
            readonly existingQueuedTurnId?: string;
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
            if (live.activeTurnId !== undefined) {
                return input.existingQueuedTurnId
                    ? { kind: "already_busy" as const }
                    : {
                          kind: "queued" as const,
                          turn: s.enqueueTurn(threadId, input.prompt, input.attachments),
                      };
            }

            const now = s.nowIso();
            const turnId = input.existingQueuedTurnId ?? newId("trn");
            const abortController = new AbortController();

            const turn = s.commitEvents(() => {
                if (input.existingQueuedTurnId) {
                    s.run(
                        "UPDATE turns SET state = 'running', started_at = ? WHERE id = ?",
                        now,
                        turnId,
                    );
                } else {
                    s.run(
                        `INSERT INTO turns (id, thread_id, state, prompt, attachments_json, created_at, started_at)
                         VALUES (?, ?, 'running', ?, ?, ?, ?)`,
                        turnId,
                        threadId,
                        input.prompt,
                        input.attachments?.length ? JSON.stringify(input.attachments) : null,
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
                s.run(
                    `UPDATE threads
                     SET status = 'running', active_since = COALESCE(active_since, ?),
                         active_tool = NULL, restart_note = NULL, revision = ?, updated_at = ?
                     WHERE id = ?`,
                    now,
                    latest.revision + 1,
                    now,
                    threadId,
                );

                const createdTurn = s.requireTurn(turnId);
                const updatedThread = s.getThread(threadId)!;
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
                    result: createdTurn,
                    events: [
                        ev("turn.started", { turn: createdTurn, thread: updatedThread }),
                        itemEv,
                        ev("thread.updated", { thread: updatedThread }),
                    ],
                };
            });

            live.activeTurnId = turn.id;
            live.activeAbort = abortController;
            live.activeToolIds.clear();
            live.touch();
            this.activeTurns.set(threadId, {
                turnId: turn.id,
                driverKind: latest.driverKind,
                readyForSteer: false,
                bufferedSteers: [],
                pendingSteers: [],
            });
            return { kind: "started" as const, turn, abortController };
        });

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

    async drainNextQueuedTurn(threadId: string): Promise<boolean> {
        const { s } = this.deps;
        const thread = s.getThread(threadId);
        const session = thread ? s.getSession(thread.sessionId) : undefined;
        if (!thread || !session || s.countQueuedTurns(threadId) === 0) return false;

        let targetId = threadId;
        if (session.activeThreadId === threadId && session.pendingSwitch) {
            const era = await this.deps.materializePendingSwitch(session.id);
            if (era) targetId = era.newThread.id;
        }
        const next = s.getOldestQueuedTurn(targetId);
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
    ): Promise<Turn | undefined> {
        const { s, bus, mcpGateway, liveRegistry, projectedSync, workspace } = this.deps;
        const threadId = live.threadId;
        const thread = s.getThread(threadId);
        const session = thread ? s.getSession(thread.sessionId) : undefined;
        const project = session ? s.getProject(session.projectId) : undefined;
        if (!thread || !session || !project) return undefined;

        const activeState = this.activeTurns.get(threadId) ?? {
            turnId: turn.id,
            driverKind: thread.driverKind,
            readyForSteer: false,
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
        let lastFinalizedAssistantText = "";
        activeState.getStreamedTextLength = () => streamedText.length;

        const buildSteerItem = (
            st: Pick<PendingSteerEntry, "prompt" | "attachments">,
            now: string,
        ): UserMessageItem => ({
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

        const commitPendingSteers = (predicate?: (p: PendingSteerEntry) => boolean) => {
            const list = activeState.pendingSteers;
            let count = predicate ? 0 : list.length;
            if (predicate) while (count < list.length && predicate(list[count]!)) count += 1;
            if (count === 0) return;
            flushStreamedReasoning();
            flushStreamedText();
            currentSegment += 1;
            const now = s.nowIso();
            const batch = list.splice(0, count);
            s.commitEvents(() => ({
                result: undefined,
                events: batch.map((st) => s.appendItemInTx(buildSteerItem(st, now)).event),
            }));
            this.emitPendingSteers(threadId, activeState);
        };
        const maybeCommitOnNewBlock = (isNewBlock: boolean) => {
            if (
                isNewBlock &&
                activeState.pendingSteers.length > 0 &&
                live.activeToolIds.size === 0
            ) {
                commitPendingSteers((p) => p.preSteerToolsDone || p.preSteerAssistantSeen);
            }
        };

        const flushStreamedReasoning = (events?: DomainEventSpec[], nowIso?: string) => {
            if (!streamedReasoning.trim()) {
                streamedReasoning = "";
                return;
            }
            const item: StepItem = {
                id: reasoningDeltaItemId,
                threadId,
                turnId: turn.id,
                seq: s.store.nextItemSeq(threadId),
                kind: "reasoning",
                text: streamedReasoning,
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

        try {
            const contrib = await this.deps.collectContextContributions(
                project,
                session,
                thread,
                turn.prompt,
            );
            // P1-4: Unconditionally update skillAllowedTools (clears prior turn restriction!)
            mcpGateway.updateScope(live.mcpScope.scopeId, {
                skillAllowedTools: contrib.skillAllowedTools,
            });

            const wsPath = thread.workspaceOverride?.path ?? project.path;
            if (workspace) {
                await workspace
                    .createCheckpoint(
                        { instance: project.instance, path: wsPath },
                        { turnId: turn.id, signal: abortController.signal },
                    )
                    .then((cp) => {
                        if (cp?.ref)
                            s.run(
                                "UPDATE turns SET checkpoint_ref = ? WHERE id = ?",
                                cp.ref,
                                turn.id,
                            );
                    })
                    .catch(() => {});
            }

            const handle = await liveRegistry.ensureHandle(live, (lt) =>
                this.deps.openDriverHandle(lt, project, contrib.systemInstructions),
            );
            tracker = new TurnTimingTracker(Math.max(0, Date.now() - openStart), Date.now());

            const latest = s.requireThread(threadId);
            const dispatchInput = compactObject({
                turnId: turn.id,
                prompt: turn.prompt,
                attachments: turn.attachments?.length ? turn.attachments : undefined,
                systemInstructions: contrib.systemInstructions,
                handoff:
                    latest.handoff && !s.hasSentTurnBefore(threadId, turn.id)
                        ? latest.handoff
                        : undefined,
                model: latest.model,
                reasoningEffort: latest.reasoningEffort,
                approvalProfile:
                    latest.backing.kind === "owned" ? latest.backing.approvalProfile : undefined,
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
                    maybeCommitOnNewBlock(!streamedText);
                    activeState.lastDeltaKind = "assistant";
                    const targetSeg = Math.max(currentSegment, segmentIndex ?? currentSegment);
                    if (targetSeg !== currentSegment) {
                        flushStreamedText();
                        currentSegment = targetSeg;
                    }
                    streamedText += delta;
                    for (const p of activeState.pendingSteers) {
                        if (streamedText.length > p.textOffset) p.hadPostSteerActivity = true;
                    }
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
                    if (live.activeToolIds.size === 0) {
                        for (const p of activeState.pendingSteers) p.preSteerAssistantSeen = true;
                    }
                },
                onReasoningDelta: (delta) => {
                    tracker.onDelta();
                    if (streamedText) flushStreamedText();
                    maybeCommitOnNewBlock(!streamedReasoning);
                    activeState.lastDeltaKind = "reasoning";
                    for (const p of activeState.pendingSteers) p.hadPostSteerActivity = true;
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
                    maybeCommitOnNewBlock(!streamedText);
                    activeState.lastDeltaKind = "assistant";
                    for (const p of activeState.pendingSteers) p.hadPostSteerActivity = true;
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
                    if (live.activeToolIds.size === 0) {
                        for (const p of activeState.pendingSteers) p.preSteerAssistantSeen = true;
                    }
                },
                onReasoning: (text) => {
                    maybeCommitOnNewBlock(!streamedReasoning);
                    activeState.lastDeltaKind = "reasoning";
                    for (const p of activeState.pendingSteers) p.hadPostSteerActivity = true;
                    streamedReasoning = "";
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
                        commitPendingSteers((p) => p.preSteerToolsDone);
                    }
                    activeState.lastDeltaKind = undefined;
                    for (const p of activeState.pendingSteers) {
                        p.preSteerAssistantSeen = false;
                        p.hadPostSteerActivity = true;
                    }
                    flushStreamedReasoning();
                    flushStreamedText();
                    tracker.onToolStart();
                    live.activeToolIds.add(call.callId);
                    toolCallStartedAt.set(call.callId, Date.now());
                    const itemId = newId("itm");
                    toolCallItemIds.set(call.callId, itemId);
                    const now = s.nowIso();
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
                        s.run(
                            "UPDATE threads SET active_tool = ?, updated_at = ? WHERE id = ?",
                            call.toolName,
                            now,
                            threadId,
                        );
                        return {
                            result: item,
                            events: [
                                itemEv,
                                ev("thread.updated", { thread: s.getThread(threadId)! }),
                            ],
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
                            s.run(
                                "UPDATE threads SET active_tool = NULL, updated_at = ? WHERE id = ?",
                                now,
                                threadId,
                            );
                            events.push(ev("thread.updated", { thread: s.getThread(threadId)! }));
                        }
                        return { result: resultItem, events };
                    });
                    if (live.activeToolIds.size === 0 && activeState.pendingSteers.length > 0) {
                        for (const p of activeState.pendingSteers) p.preSteerToolsDone = true;
                    }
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
                        s.run(
                            "UPDATE threads SET plan_steps_json = ?, updated_at = ? WHERE id = ?",
                            JSON.stringify(steps),
                            now,
                            threadId,
                        );
                        return {
                            result: undefined,
                            events: [
                                itemEv,
                                ev("thread.updated", { thread: s.getThread(threadId)! }),
                            ],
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
                    if (live.activeToolIds.size === 0) {
                        commitPendingSteers();
                        currentSegment = Math.max(currentSegment, seg);
                    } else {
                        for (const p of activeState.pendingSteers) p.preSteerToolsDone = true;
                    }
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
                                      attachments: b.attachments,
                                      model: latest.model,
                                      reasoningEffort: latest.reasoningEffort,
                                  }) as TurnDispatchInput,
                              )
                              .then((r) => r.accepted === true)
                              .catch(() => false)
                        : false;
                    if (accepted) this.pushPendingSteer(activeState, live, b);
                    else s.enqueueTurn(threadId, b.prompt, b.attachments);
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
            if (
                outcome.status === "aborted" &&
                (thread.driverKind === "agy" || thread.driverKind === "opencode")
            ) {
                live.needsHandleReset = true;
            }
            live.touch(nowMs);

            const unconsumedSteers: BufferedSteerEntry[] = [];
            const committed = s.commitEvents(() => {
                const events: DomainEventSpec[] = [];
                if (outcome.status === "completed") {
                    if (activeState.bufferedSteers.length > 0) {
                        unconsumedSteers.push(...activeState.bufferedSteers.splice(0));
                    }
                    if (activeState.pendingSteers.length === 0) {
                        flushStreamedReasoning(events, now);
                        flushStreamedText(events, now);
                    } else {
                        const remaining = activeState.pendingSteers.splice(0);
                        const first = remaining[0]!;
                        if (streamedText.length > first.textOffset && first.textOffset > 0) {
                            // Case A: Continuous plain-text stream absorbed steer without block switch
                            flushStreamedReasoning(events, now);
                            const nlIdx = streamedText.indexOf("\n", first.textOffset);
                            const splitAt =
                                nlIdx !== -1 && nlIdx - first.textOffset <= 48
                                    ? nlIdx + 1
                                    : first.textOffset;
                            const before = streamedText.slice(0, splitAt);
                            const after = streamedText.slice(splitAt);
                            streamedText = before;
                            flushStreamedText(events, now);
                            currentSegment += 1;
                            for (const st of remaining)
                                events.push(s.appendItemInTx(buildSteerItem(st, now)).event);
                            streamedText = after;
                            flushStreamedText(events, now);
                        } else if (first.textOffset === 0 && streamedText.trim().length > 0) {
                            // Case B: Model started streaming text AFTER steer arrived at offset 0
                            flushStreamedReasoning(events, now);
                            currentSegment += 1;
                            for (const st of remaining)
                                events.push(s.appendItemInTx(buildSteerItem(st, now)).event);
                            flushStreamedText(events, now);
                        } else if (first.hadPostSteerActivity) {
                            flushStreamedReasoning(events, now);
                            flushStreamedText(events, now);
                            currentSegment += 1;
                            for (const st of remaining)
                                events.push(s.appendItemInTx(buildSteerItem(st, now)).event);
                        } else {
                            // Case C: Turn finished before steer could be consumed — re-enqueue cleanly
                            flushStreamedReasoning(events, now);
                            flushStreamedText(events, now);
                            unconsumedSteers.push(...remaining);
                        }
                    }
                } else {
                    activeState.pendingSteers.length = 0;
                    activeState.bufferedSteers.length = 0;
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
                                  cur.context?.window ??
                                  this.deps.resolveModelContextWindow(
                                      cur.driverInstanceId,
                                      cur.model,
                                  ),
                              inputTokens: latestUsage.inputTokens,
                              cachedTokens: latestUsage.cachedTokens,
                              cacheExpiresAt:
                                  latestCacheExpiresAt ??
                                  new Date(
                                      nowMs + policy.defaultCacheTtlMinutes * 60_000,
                                  ).toISOString(),
                          })
                        : cur.context;
                    const planJson = latestPlanSteps
                        ? JSON.stringify(latestPlanSteps)
                        : cur.planSteps
                          ? JSON.stringify(cur.planSteps)
                          : null;
                    s.run(
                        `UPDATE threads
                         SET status = ?, active_since = NULL, active_tool = NULL, elapsed_ms = ?,
                             context_json = ?, plan_steps_json = ?, usage_limit_reset_at = ?,
                             revision = ?, updated_at = ?
                         WHERE id = ?`,
                        nextStatus,
                        settleElapsedMs(cur.elapsedMs, cur.activeSince, nowMs),
                        nextContext ? JSON.stringify(nextContext) : null,
                        planJson,
                        outcome.usageLimitResetAt ?? null,
                        cur.revision + 1,
                        now,
                        threadId,
                    );
                }

                const freshTurn = s.getTurn(turn.id);
                const freshThread = s.getThread(threadId);
                events.push(
                    ev("turn.completed", { turn: freshTurn ?? null, thread: freshThread ?? null }),
                );
                if (freshThread) events.push(ev("thread.updated", { thread: freshThread }));
                return { result: freshTurn, events };
            });
            this.emitPendingSteers(threadId, activeState);
            for (const st of unconsumedSteers) s.enqueueTurn(threadId, st.prompt, st.attachments);
            return committed;
        });

        liveRegistry.syncKeepAwake();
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
        if (!drained && outcome.status === "completed")
            await this.deps.maybeWakeLiveParent(threadId);
        return settledTurn;
    }

    private persistItem(item: StepItem): void {
        this.deps.s.commitEvents(() => {
            const { item: saved, event } = this.deps.s.appendItemInTx(item);
            return { result: saved, events: [event] };
        });
    }
}
