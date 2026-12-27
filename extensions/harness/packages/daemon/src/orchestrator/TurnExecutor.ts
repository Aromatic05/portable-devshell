import { randomUUID } from "node:crypto";

import * as BS from "@portable-devshell/harness-bridge-devshell";
import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";
import { computeIdleCompactionDelayMs } from "./ContextLifecycle.js";
import * as Proj from "./DriverEventProjector.js";
import { buildScopeGrant, getEffectivePermissionPolicy } from "./PermissionPolicy.js";
import { buildBoundChannelSummary } from "./PromptPreview.js";
import * as Q from "./Queues.js";
import { fail } from "./Queues.js";
import type { ThreadLifecycleService } from "./ThreadLifecycleService.js";
import type { WorkspaceAccessService } from "./WorkspaceAccessService.js";
const { compactObj, formatErrorMessage } = Core;
const { threadScope } = Q;

const MAX_WAKEUP_SUMMARY_CHARS = 4_000;
const MAX_LIMIT_AUTO_RESUME_MS = 24 * 3_600_000;
type ChildDoneCb = (
    tid: string,
    pid: string | undefined,
    path: string,
    epoch: number,
    kind: "completed" | "failed",
    summary: string,
) => void;
export class TurnExecutor {
    readonly #rt: Q.OrchestratorRuntime;
    readonly #ws: WorkspaceAccessService;
    readonly #threads: ThreadLifecycleService;
    readonly #onChildFinished: ChildDoneCb;
    constructor(
        rt: Q.OrchestratorRuntime,
        ws: WorkspaceAccessService,
        threads: ThreadLifecycleService,
        onChildFinished: ChildDoneCb,
    ) {
        this.#rt = rt;
        this.#ws = ws;
        this.#threads = threads;
        this.#onChildFinished = onChildFinished;
    }
    async handleThreadSend(
        cmd: Extract<C.HarnessCommand, { type: "thread.send" }>,
        isAutoWakeup: boolean,
        suppressUserItem = false,
        inboundChannelContext?: Q.TurnInboundChannelContext,
        preConsumedHandoff?: Q.TurnHandoffBootstrap,
    ): Promise<C.JsonValue> {
        const rt = this.#rt;
        const { store } = rt;
        if (cmd.idempotencyKey) {
            const cached = store.getIdempotentResult(cmd.idempotencyKey);
            if (cached !== undefined) return cached;
        }
        let thread = rt.requireThread(cmd.threadId);
        if (thread.lifecycle !== "alive")
            fail(
                "thread.terminated",
                `Thread "${thread.path}" is ${thread.lifecycle} and cannot accept messages.`,
            );
        if (!isAutoWakeup) rt.autoWakeupCounts.delete(thread.id);
        const mode: C.InteractMode = cmd.mode ?? "followUp";
        const ovObj = compactObj({
            executionMode: cmd.executionMode,
            driverInstanceId: cmd.driverInstanceId,
            model: cmd.model,
            reasoningEffort: cmd.reasoningEffort,
            approvalProfile: cmd.approvalProfile,
        });
        const overrides: Q.QueuedTurnOverrides | undefined = Object.keys(ovObj).length
            ? ovObj
            : undefined;
        const drvCfg = this.#threads.resolveDriverConfig(
            overrides?.driverInstanceId ?? thread.driverInstanceId,
        );
        const driver = rt.registry.require(drvCfg.driver);
        const ret = (res: C.JsonValue): C.JsonValue => {
            if (cmd.idempotencyKey) store.setIdempotentResult(cmd.idempotencyKey, res);
            return res;
        };
        if (
            rt.activeTurnControllers.has(thread.id) &&
            mode === "steer" &&
            driver.capabilities.steer &&
            driver.steer &&
            (await driver.steer(thread.id, cmd.message))
        ) {
            const steerTurnId = thread.lastTurnId ?? randomUUID();
            if (!suppressUserItem)
                rt.emitItem(
                    thread,
                    compactObj({
                        kind: "user_message",
                        id: `user:${randomUUID()}`,
                        turnId: steerTurnId,
                        text: cmd.message,
                        attachments: cmd.attachments,
                    }),
                );
            return ret({
                threadId: thread.id,
                turnId: steerTurnId,
                acceptedMode: "steer",
                status: "running",
            });
        }
        const stillBusy =
            rt.busyThreads.has(thread.id) ||
            rt.activeTurnControllers.has(thread.id) ||
            (rt.pendingDriverTurns.get(thread.id) ?? 0) > 0;
        const now = new Date().toISOString();
        const turnId = randomUUID();
        if (stillBusy && mode !== "interrupt") {
            const queuedTurn = compactObj({
                id: turnId,
                threadId: thread.id,
                state: "queued",
                inputText: cmd.message,
                mode,
                startedAt: now,
                reasoningEffort: overrides?.reasoningEffort ?? thread.reasoningEffort,
                approvalProfile: overrides?.approvalProfile ?? thread.approvalProfile,
            }) as C.TurnRecord;
            const queue = rt.queuedTurnsByThread.get(thread.id) ?? [];
            queue.push(
                compactObj({
                    turn: queuedTurn,
                    abortEpoch: rt.getAbortEpoch(thread.id),
                    overrides,
                    attachments: cmd.attachments,
                    suppressUserItem: suppressUserItem ? true : undefined,
                    inboundChannelContext,
                    handoffBootstrap: preConsumedHandoff,
                }) as Q.QueuedTurnEntry,
            );
            rt.queuedTurnsByThread.set(thread.id, queue);
            rt.emit({ type: "turn.queued", turn: queuedTurn }, threadScope(thread));
            return ret({ threadId: thread.id, turnId, acceptedMode: mode, status: "queued" });
        }
        if (stillBusy && mode === "interrupt") {
            await this.#threads.handleThreadAbort(thread.id);
            await rt.effects.drain("driver", thread.id);
            const refreshed = store.getThread(thread.id);
            if (!refreshed || refreshed.lifecycle !== "alive")
                fail("thread.terminated", `Thread "${thread.path}" is no longer active.`);
            thread = refreshed;
        }
        this.#prepareAndDispatch(thread, {
            turn: {
                id: turnId,
                threadId: thread.id,
                state: "queued",
                inputText: cmd.message,
                mode,
                startedAt: now,
            },
            abortEpoch: rt.getAbortEpoch(thread.id),
            overrides,
            attachments: cmd.attachments,
            suppressUserItem,
            inboundChannelContext,
            handoffBootstrap: preConsumedHandoff,
        });
        return ret({ threadId: thread.id, turnId, acceptedMode: mode, status: "queued" });
    }
    #prepareAndDispatch(thread: C.ThreadRecord, entry: Q.QueuedTurnEntry): void {
        const rt = this.#rt;
        let updated = entry.overrides
            ? this.#applyThreadSendOverrides(thread, entry.overrides)
            : thread;
        let handoffBootstrap = entry.handoffBootstrap;
        if (!handoffBootstrap) {
            const consumed = this.#threads.consumePendingHandoff(
                updated,
                this.#threads.resolveDriverConfig(updated.driverInstanceId),
                updated.model,
            );
            updated = consumed.thread;
            handoffBootstrap = consumed.bootstrap;
        }
        const turn = compactObj({
            ...entry.turn,
            state: "queued",
            startedAt: entry.turn.startedAt || new Date().toISOString(),
            reasoningEffort: updated.reasoningEffort,
            approvalProfile: updated.approvalProfile,
        }) as C.TurnRecord;
        rt.markDriverTurnScheduled(updated.id);
        if (entry.inboundChannelContext)
            rt.turnInboundChannelContext.set(turn.id, entry.inboundChannelContext);
        rt.emit({ type: "turn.started", turn }, threadScope(updated));
        if (!entry.suppressUserItem)
            rt.emitItem(
                updated,
                compactObj({
                    kind: "user_message",
                    id: `user:${turn.id}`,
                    turnId: turn.id,
                    text: turn.inputText,
                    attachments: entry.attachments,
                }),
                turn.startedAt,
            );
        void rt.effects
            .enqueue("driver", updated.id, () =>
                this.#executeTurn(
                    updated.id,
                    turn.id,
                    turn.inputText,
                    turn.mode,
                    entry.abortEpoch,
                    entry.attachments,
                    handoffBootstrap,
                ),
            )
            .catch(() => undefined);
    }
    #applyThreadSendOverrides(thread: C.ThreadRecord, ov: Q.QueuedTurnOverrides): C.ThreadRecord {
        return this.#threads.transitionThreadDriver(thread, {
            driverInstanceId: ov.driverInstanceId,
            resolveModel: (cfg, kindChanged) =>
                ov.model ?? (kindChanged ? cfg.model : thread.model),
            extraPatch: {
                executionMode: ov.executionMode ?? thread.executionMode,
                reasoningEffort: ov.reasoningEffort ?? thread.reasoningEffort,
                approvalProfile: ov.approvalProfile ?? thread.approvalProfile,
            },
        });
    }
    #buildTurnHistory(
        thread: C.ThreadRecord,
        driverKind: C.DriverKind,
        handoffBootstrap?: Q.TurnHandoffBootstrap,
    ): C.StepItem[] {
        const rawHist = this.#rt.store.listItems(thread.id);
        const cut = thread.compactedUpToSeq ?? 0;
        const isMeta = (i: C.StepItem) =>
            i.kind === "system_notice" &&
            (i.id.startsWith("notice:compact:") || i.id.startsWith("notice:handoff:"));
        const mkBoundary = (
            id: string,
            seq: number,
            text: string,
            createdAt: string,
        ): C.StepItem[] => [
            { kind: "system_notice", id, threadId: thread.id, seq, level: "info", text, createdAt },
            ...rawHist.filter((i) => i.seq > seq && !isMeta(i)),
        ];
        if (handoffBootstrap)
            return mkBoundary(
                `handoff-ctx:${thread.id}:${handoffBootstrap.sourceSeq}`,
                handoffBootstrap.sourceSeq,
                `[Context Handoff]\n${handoffBootstrap.packet.trim()}`,
                thread.updatedAt,
            );
        const latestHandoff =
            driverKind === "native"
                ? [...rawHist]
                      .reverse()
                      .find(
                          (i): i is C.SystemNoticeStepItem =>
                              i.kind === "system_notice" &&
                              (i.handoff !== undefined || i.id.startsWith("notice:handoff:")),
                      )
                : undefined;
        if (latestHandoff && latestHandoff.seq > cut)
            return mkBoundary(
                `handoff-ctx:${thread.id}:${latestHandoff.seq}`,
                latestHandoff.seq,
                `[Context Handoff]\n${latestHandoff.text.trim()}`,
                latestHandoff.createdAt,
            );
        if (cut > 0)
            return [
                ...(thread.compactionSummary
                    ? [
                          {
                              kind: "system_notice" as const,
                              id: `compacted:${thread.id}:${cut}`,
                              threadId: thread.id,
                              seq: cut,
                              level: "info" as const,
                              text: `[Compacted Conversation Summary]\n${thread.compactionSummary}`,
                              createdAt: thread.updatedAt,
                          },
                      ]
                    : []),
                ...rawHist.filter((i) => i.seq > cut && !isMeta(i)),
            ];
        return rawHist;
    }
    async #executeTurn(
        threadId: string,
        turnId: string,
        inputText: string,
        mode: C.InteractMode,
        epoch: number,
        attachments?: readonly (C.AttachmentRecord | C.AttachmentRef)[],
        handoffBootstrap?: Q.TurnHandoffBootstrap,
    ): Promise<void> {
        const rt = this.#rt;
        const { store, bridge } = rt;
        if (rt.getAbortEpoch(threadId) !== epoch)
            return this.#drainNextQueuedTurnOrIdle(
                threadId,
                epoch,
                rt.markDriverTurnFinished(threadId),
            );
        const thread = store.getThread(threadId);
        if (!thread || thread.lifecycle !== "alive") {
            if (rt.markDriverTurnFinished(threadId) === 0) rt.busyThreads.delete(threadId);
            return;
        }
        const project = store.getProject(thread.projectId);
        const drvCfg = this.#threads.resolveDriverConfig(thread.driverInstanceId);
        const driver = rt.registry.require(drvCfg.driver);
        const scope = threadScope(thread);
        const ac = new AbortController();
        rt.activeTurnControllers.set(threadId, ac);
        rt.activeTurnIds.set(threadId, turnId);
        rt.bgCompaction.invalidate(threadId);
        rt.clearTimer(`idle-compact:${threadId}`);
        rt.clearTimer(`limit-resume:${threadId}`);
        rt.keepAwake.acquire(turnId);
        let controlSession: BS.ControlBridgeSession | undefined;
        let issuedToken: string | undefined;
        const st = Proj.createTurnStreamState(rt, thread, turnId, drvCfg, scope);
        try {
            const gs = store.getGlobalSettings();
            const policy = getEffectivePermissionPolicy(rt, thread);
            const execMode = policy.boundary.executionMode;
            const attachedEnvs = project?.attachedEnvironments;
            if (execMode === "devshell-strict" && !driver.capabilities.disableBuiltinTools)
                throw new Core.DriverCapabilityError(driver.kind, ["disableBuiltinTools"]);
            rt.emit({ type: "turn.state_changed", threadId, turnId, state: "starting" }, scope);
            const loc = await this.#ws.resolveInstanceLocality(thread.target.instance);
            const workPath = thread.target.worktree?.path ?? thread.target.path;
            const primaryInstance = loc.resolvedName;
            let allowedInst = policy.boundary.allowedInstances;
            if (loc.isLocalHost && allowedInst && !allowedInst.includes(primaryInstance)) {
                const ti = thread.target.instance.trim() || "local";
                if (allowedInst.includes(ti) || allowedInst.includes("local"))
                    allowedInst = [
                        primaryInstance,
                        ...allowedInst.filter((n) => n !== ti && n !== "local"),
                    ];
            }
            const availableRemoteInstances = await this.#ws.resolveRemoteInstances(
                execMode,
                loc,
                primaryInstance,
                thread.target.instance,
                allowedInst,
            );
            let toolSurface: BS.BridgeToolSurface | undefined;
            if (execMode !== "devshell-disabled" && rt.controlClient?.isConnected()) {
                try {
                    controlSession = await rt.controlClient.openWorkspaceSession(
                        compactObj({
                            instance: primaryInstance,
                            workspace: workPath,
                            signal: ac.signal,
                            allowedInstances: allowedInst,
                            attachedEnvironments: attachedEnvs,
                        }),
                    );
                    toolSurface = new BS.BridgeToolSurface(
                        compactObj({
                            client: rt.controlClient,
                            session: controlSession,
                            executionMode: execMode,
                            excludeLocalBuiltins:
                                loc.isLocalHost &&
                                execMode === "local-hybrid" &&
                                driver.kind !== "native",
                            allowedInstances: allowedInst,
                            attachedEnvironments: attachedEnvs,
                        }),
                    );
                    rt.activeToolSurfaces.set(threadId, toolSurface);
                } catch (err) {
                    if (!BS.isControlOfflineError(err)) controlSession = undefined;
                }
            }
            const grant = buildScopeGrant(
                rt,
                thread,
                policy,
                compactObj({
                    driverKind: driver.kind,
                    primaryInstance,
                    isLocalHost: loc.isLocalHost,
                    allowedInstances: allowedInst,
                    toolSurface,
                }),
            );
            const issued = bridge.issueScope(grant);
            issuedToken = issued.token;
            rt.threadToolSurfaceStats.set(threadId, bridge.getToolSurfaceStats(grant));
            const mcpBridge: Core.DriverMcpInjection | undefined =
                execMode === "devshell-disabled" && driver.kind !== "native"
                    ? undefined
                    : driver.capabilities.mcpInjection && rt.bridgeEndpointUrl
                      ? {
                            endpointUrl: rt.bridgeEndpointUrl,
                            bearerToken: issued.token,
                            serverName: "devshell-harness",
                            exposureMode: grant.exposureMode!,
                        }
                      : undefined;
            const history = this.#buildTurnHistory(thread, driver.kind, handoffBootstrap);
            rt.emit({ type: "turn.state_changed", threadId, turnId, state: "running" }, scope);
            const latestThread = store.getThread(threadId) ?? thread;
            let effectiveInput = latestThread.restartNote?.trim()
                ? `${latestThread.restartNote.trim()}\n\n${inputText}`
                : inputText;
            if (driver.kind === "native") {
                const roots = loc.isLocalHost
                    ? [...new Set([workPath, latestThread.target.path].filter(Boolean))]
                    : [];
                effectiveInput = (
                    await rt.skillScanner.expandSkillsForPrompt(effectiveInput, roots)
                ).expandedPrompt;
            } else if (handoffBootstrap?.packet.trim()) {
                effectiveInput = `[Context Handoff]\n${handoffBootstrap.packet.trim()}\n\n---\n\n${effectiveInput}`;
            } else if (!latestThread.externalSessionId && latestThread.compactionSummary?.trim()) {
                effectiveInput = `[Prior Conversation Context]\n${latestThread.compactionSummary.trim()}\n\n---\n\n${effectiveInput}`;
            }
            const botSystemPrompt =
                latestThread.botPersona?.enabled !== false
                    ? latestThread.botPersona?.systemPrompt?.trim() || undefined
                    : undefined;
            const boundChannelSummary = buildBoundChannelSummary(rt, threadId);
            const botCtx =
                botSystemPrompt || boundChannelSummary
                    ? Core.buildDevShellContextBlock(
                          compactObj({
                              executionMode: "devshell-disabled" as const,
                              target: latestThread.target,
                              botSystemPrompt,
                              boundChannelSummary,
                          }),
                      )
                    : undefined;
            const projectInstructions =
                [project?.instructions?.trim(), botCtx?.trim()].filter(Boolean).join("\n\n") ||
                undefined;
            const turnContext = compactObj({
                thread: latestThread,
                turnId,
                inputText: effectiveInput,
                mode,
                approvalProfile: policy.approvalProfile,
                capabilityBoundary: policy.boundary,
                toolDiscoveryMode: gs.toolDiscoveryMode,
                strictKeepWebSearch: gs.strictKeepWebSearch,
                enableProgrammaticToolCalling: gs.enableProgrammaticToolCalling === true,
                refreshPromptCacheTtlOnRead: gs.promptCacheRefreshOnRead,
                history,
                memorySnippets: [
                    ...store.searchMemories({
                        scope: "project",
                        projectId: thread.projectId,
                        limit: 10,
                    }),
                    ...store.searchMemories({ scope: "global", limit: 5 }),
                ],
                toolExecutor: bridge.createDirectToolExecutor(grant),
                requestApproval: (req: {
                    source: C.ApprovalSource;
                    toolName: string;
                    summary: string;
                    input?: C.JsonValue;
                }) =>
                    rt.approvals.requestApproval({
                        threadId,
                        threadPath: latestThread.path,
                        turnId,
                        source: req.source,
                        toolName: req.toolName,
                        summary: req.summary,
                        input: req.input,
                        signal: ac.signal,
                    }),
                requestUserInput: (req: Core.DriverUserInputRequest) =>
                    rt.questions.requestUserInput({
                        threadId,
                        turnId,
                        request: req,
                        signal: ac.signal,
                    }),
                emit: (ev: Core.DriverTurnEvent) => Proj.projectDriverEvent(rt, st, ev),
                signal: ac.signal,
                reasoningEffort: latestThread.reasoningEffort,
                attachedEnvironments: attachedEnvs,
                availableRemoteInstances,
                attachments: Q.normalizeAttachments(attachments),
                projectInstructions,
                globalPrompt: gs.globalPrompt,
                driverPromptConfig: drvCfg.promptConfig,
                mcpBridge,
            }) as Core.DriverTurnContext;
            const isWorktree = Boolean(latestThread.target.worktree?.path);
            let preTurnTree: string | undefined;
            if (isWorktree && loc.isLocalHost && workPath) {
                await rt.effects.drain("vcs", threadId).catch(() => undefined);
                preTurnTree = await rt.vcs.captureTreeSnapshot(workPath).catch(() => undefined);
            }
            const result = await driver.runTurn(drvCfg, turnContext);
            st.flushAllProgress();
            if (st.pendingMeta.length) await Promise.allSettled(st.pendingMeta);
            for (const itemId of st.streamingIds)
                rt.emit(
                    {
                        type: "item.delta",
                        threadId,
                        turnId,
                        itemId,
                        field: "status",
                        streaming: false,
                    },
                    scope,
                );
            if (result.externalSessionId) {
                const cur = store.getThread(threadId);
                if (cur && cur.externalSessionId !== result.externalSessionId)
                    rt.emitThread({
                        ...cur,
                        externalSessionId: result.externalSessionId,
                        updatedAt: new Date().toISOString(),
                    });
            }
            const finalState: C.RunState =
                ac.signal.aborted || result.status === "aborted"
                    ? "aborted"
                    : result.status === "completed"
                      ? "completed"
                      : "failed";
            rt.emitTurnDone(
                scope,
                threadId,
                turnId,
                inputText,
                mode,
                finalState,
                compactObj({ error: result.error, tokenUsage: result.tokenUsage }),
            );
            if (finalState === "completed") {
                if (store.getThread(threadId)?.restartNote)
                    rt.patchThread(threadId, { restartNote: undefined });
                await this.#maybeSendChannelFallback(threadId, turnId, result.assistantText);
            } else if (
                finalState === "failed" &&
                driver.kind !== "native" &&
                result.error &&
                Q.CONTEXT_OVERFLOW_RE.test(result.error)
            ) {
                this.#recoverExternalContextOverflow(threadId, turnId);
            }
            if (result.rateLimitResetAt)
                this.#recordUsageLimitReset(threadId, result.rateLimitResetAt);
            const curUsage = store.getThread(threadId) ?? latestThread;
            const finalUsage = st.lastStepUsage ?? result.tokenUsage;
            const cw =
                st.lastStepUsage?.contextWindow ?? Proj.resolveModelContextWindow(rt, curUsage);
            if (
                finalUsage &&
                (st.lastStepUsage || (cw !== undefined && curUsage.contextWindow !== cw))
            )
                Proj.emitUsageUpdated(rt, threadId, scope, finalUsage, cw);
            if (finalState === "completed") {
                if (workPath)
                    this.#schedulePostTurnVcs(
                        latestThread,
                        turnId,
                        workPath,
                        loc.isLocalHost,
                        preTurnTree,
                    );
                this.#schedulePostTurnLifecycle(threadId, cw, st.nativeTitleUpdated);
            }
            if (finalState === "completed" || finalState === "failed")
                this.#onChildFinished(
                    threadId,
                    latestThread.parentThreadId,
                    latestThread.path,
                    epoch,
                    finalState,
                    finalState === "completed"
                        ? result.assistantText?.slice(0, MAX_WAKEUP_SUMMARY_CHARS) ||
                              "Child turn completed."
                        : `Child failed: ${result.error ?? "unknown error"}`,
                );
        } catch (error) {
            const wasAborted = ac.signal.aborted;
            const message = formatErrorMessage(error);
            rt.emitTurnDone(
                scope,
                threadId,
                turnId,
                inputText,
                mode,
                wasAborted ? "aborted" : "failed",
                wasAborted ? {} : { error: message },
            );
            if (!wasAborted && driver.kind !== "native" && Q.CONTEXT_OVERFLOW_RE.test(message))
                this.#recoverExternalContextOverflow(threadId, turnId);
            if (!wasAborted) {
                const latest = store.getThread(threadId);
                this.#onChildFinished(
                    threadId,
                    latest?.parentThreadId,
                    latest?.path ?? thread.path,
                    epoch,
                    "failed",
                    `Child failed: ${message}`,
                );
            }
        } finally {
            rt.keepAwake.release(turnId);
            st.flushAllProgress();
            if (!ac.signal.aborted) ac.abort();
            if (rt.activeTurnControllers.get(threadId) === ac)
                rt.activeTurnControllers.delete(threadId);
            if (rt.activeTurnIds.get(threadId) === turnId) rt.activeTurnIds.delete(threadId);
            rt.activeToolSurfaces.delete(threadId);
            rt.turnInboundChannelContext.delete(turnId);
            rt.turnOutboundSends.delete(turnId);
            if (issuedToken) bridge.revokeScope(issuedToken);
            if (controlSession) await controlSession.close().catch(() => undefined);
            this.#drainNextQueuedTurnOrIdle(threadId, epoch, rt.markDriverTurnFinished(threadId));
        }
    }
    async #maybeSendChannelFallback(
        threadId: string,
        turnId: string,
        assistantText?: string,
    ): Promise<void> {
        const rt = this.#rt;
        const ctx = rt.turnInboundChannelContext.get(turnId);
        if (ctx?.replyMode !== "fallback") return;
        const sent = rt.turnOutboundSends.get(turnId);
        if (sent?.has(`${ctx.channelId}:${ctx.chatId ?? ""}`) || sent?.has(ctx.channelId)) return;
        const binding = rt.store.getChannelBinding(ctx.bindingId);
        if (binding && !binding.outboundEnabled) return;
        const lastAsst = [...rt.store.listItems(threadId)]
            .reverse()
            .find((i) => i.kind === "assistant_message" && i.turnId === turnId && i.text.trim());
        const text =
            assistantText?.trim() ||
            (lastAsst?.kind === "assistant_message" ? lastAsst.text.trim() : "");
        if (text)
            await rt.channels
                .sendOutboundMessage(ctx.channelId, ctx.chatId ?? binding?.targetChatId, text)
                .catch(() => undefined);
    }
    #schedulePostTurnVcs(
        thread: C.ThreadRecord,
        turnId: string,
        workPath: string,
        isLocalHost: boolean,
        preTurnTree?: string,
    ): void {
        const rt = this.#rt;
        const isWorktree = Boolean(thread.target.worktree?.path);
        void rt.effects
            .enqueue("vcs", thread.id, async () => {
                let checkpointRef: string | undefined;
                let workspaceDiff: C.DiffFileRecord[];
                let turnDiff: C.DiffFileRecord[] = [];
                if (isLocalHost) {
                    checkpointRef = await rt.vcs.captureCheckpoint(workPath, thread.id, turnId);
                    if (checkpointRef)
                        rt.emit(
                            {
                                type: "checkpoint.recorded",
                                threadId: thread.id,
                                turnId,
                                checkpointRef,
                            },
                            threadScope(thread),
                        );
                    workspaceDiff = await rt.vcs.getWorkingDiff(workPath);
                    if (isWorktree && preTurnTree && checkpointRef) {
                        turnDiff = await rt.vcs
                            .getDiffBetweenRefs(workPath, preTurnTree, checkpointRef, {
                                includePatch: false,
                            })
                            .catch(() => []);
                    }
                } else {
                    workspaceDiff = await this.#ws.getThreadDiff(thread.id).catch(() => []);
                }
                rt.emitDiff(thread, workspaceDiff);
                if (isWorktree && turnDiff.length)
                    rt.emitItem(
                        thread,
                        compactObj({
                            kind: "diff_summary",
                            id: `diff:${turnId}`,
                            turnId,
                            files: turnDiff.map(({ path, additions, deletions }) => ({
                                path,
                                additions,
                                deletions,
                            })),
                            checkpointRef,
                        }),
                    );
            })
            .catch(() => undefined);
    }
    #recoverExternalContextOverflow(threadId: string, turnId: string): void {
        const cur = this.#rt.store.getThread(threadId);
        if (!cur) return;
        this.#threads.setPendingHandoff(cur, "overflow", this.#rt.store.listItems(threadId));
        this.#rt.emitItem(cur, {
            kind: "system_notice",
            id: `notice:overflow:${randomUUID()}`,
            turnId,
            level: "warning",
            text: "Context window overflow detected; external session reset with Portable Handoff. Send or retry your prompt to continue.",
        });
    }
    #recordUsageLimitReset(threadId: string, resetAt: string): void {
        const rt = this.#rt;
        const updated = rt.patchThread(threadId, { usageLimitResetAt: resetAt });
        const delayMs =
            updated?.usageLimitAutoResume && updated.lifecycle === "alive"
                ? Date.parse(resetAt) - Date.now()
                : NaN;
        if (!Number.isFinite(delayMs) || delayMs <= 0 || delayMs > MAX_LIMIT_AUTO_RESUME_MS) return;
        rt.setTimer(`limit-resume:${threadId}`, delayMs + 1_000, () => {
            const latest = rt.store.getThread(threadId);
            if (latest?.lifecycle === "alive" && latest.usageLimitAutoResume)
                void this.handleThreadSend(
                    {
                        type: "thread.send",
                        threadId,
                        message: "[Auto-Resume] Rate limit window has reset. Please continue.",
                        mode: "followUp",
                    },
                    true,
                    true,
                ).catch(() => undefined);
        });
    }
    #hasPendingThreadWork = (tid: string): boolean => {
        const rt = this.#rt;
        return (
            rt.activeTurnControllers.has(tid) ||
            (rt.queuedTurnsByThread.get(tid)?.length ?? 0) > 0 ||
            rt.store.listPendingApprovals(tid).length > 0 ||
            rt.store.listPendingQuestions(tid).length > 0 ||
            rt.store
                .listChildThreads(tid)
                .some((c) => c.lifecycle === "alive" && Q.ACTIVE_CHECKOUT_STATES.has(c.runState))
        );
    };
    #schedulePostTurnLifecycle(
        threadId: string,
        contextWindow?: number,
        nativeTitleUpdated?: boolean,
    ): void {
        const rt = this.#rt;
        const { store } = rt;
        const cur = store.getThread(threadId);
        if (cur?.lifecycle !== "alive") return;
        const gs = store.getGlobalSettings();
        const turns = store.listTurns(threadId);
        const enqueueWakeup = (key: string, fn: () => Promise<void>) =>
            void rt.effects.enqueue("wakeup", `${key}:${threadId}`, fn).catch(() => undefined);
        const idleDelay = computeIdleCompactionDelayMs(
            cur,
            turns,
            gs,
            this.#hasPendingThreadWork(threadId),
            Date.now(),
        );
        if (idleDelay !== undefined) {
            rt.setTimer(`idle-compact:${threadId}`, idleDelay, () => {
                const latest = store.getThread(threadId);
                if (
                    latest &&
                    computeIdleCompactionDelayMs(
                        latest,
                        store.listTurns(threadId),
                        store.getGlobalSettings(),
                        this.#hasPendingThreadWork(threadId) || rt.busyThreads.has(threadId),
                        Date.now(),
                    ) !== undefined
                )
                    void this.#threads.handleThreadCompact(threadId, true).catch(() => undefined);
            });
        }
        if (
            rt.bgCompaction.shouldPrepare(cur, gs, contextWindow) &&
            !rt.bgCompaction.hasValid(cur)
        ) {
            const items = store.listItems(threadId);
            const sourceSeq = items.at(-1)?.seq ?? 0;
            if (sourceSeq > (cur.compactedUpToSeq ?? 0))
                enqueueWakeup("bg-compact", async () => {
                    const latest = store.getThread(threadId);
                    const summary =
                        latest?.lifecycle === "alive"
                            ? this.#threads.buildHandoff(latest, items, {
                                  priorSummary: latest.compactionSummary,
                              })
                            : "";
                    if (latest && summary)
                        rt.bgCompaction.set(threadId, {
                            sourceSeq,
                            driverInstanceId: latest.driverInstanceId,
                            ...compactObj({ model: latest.model }),
                            summary,
                            compactedUpToSeq: sourceSeq,
                            createdAt: new Date().toISOString(),
                        });
                });
        }
        if (
            gs.autoTitleEnabled &&
            !nativeTitleUpdated &&
            turns.length === 1 &&
            Q.isDefaultThreadTitle(cur)
        )
            enqueueWakeup("title", async () => {
                const latest = store.getThread(threadId);
                if (latest && Q.isDefaultThreadTitle(latest))
                    await this.#threads.handleRegenerateTitle(threadId);
            });
        if (gs.suggestedNextPromptEnabled !== false && !cur.isSideChat)
            enqueueWakeup("suggest", async () => {
                const latest = store.getThread(threadId);
                if (latest?.lifecycle !== "alive" || rt.busyThreads.has(threadId)) return;
                const recent = store
                    .listItems(threadId)
                    .filter(
                        (i): i is C.UserMessageStepItem | C.AssistantMessageStepItem =>
                            i.kind === "assistant_message" || i.kind === "user_message",
                    )
                    .slice(-4)
                    .map((i) => i.text)
                    .join("\n");
                if (!recent.trim()) return;
                const suggestion = await this.#threads.generateTextForThread(
                    latest,
                    "next_prompt",
                    recent,
                );
                const fresh = store.getThread(threadId);
                if (fresh && suggestion && fresh.suggestedPrompt !== suggestion)
                    rt.patchThread(fresh, { suggestedPrompt: suggestion });
            });
    }
    #drainNextQueuedTurnOrIdle(
        threadId: string,
        _finishedEpoch: number,
        remaining = this.#rt.pendingDriverTurns.get(threadId) ?? 0,
    ): void {
        const rt = this.#rt;
        if (remaining > 0) return;
        const thread = rt.store.getThread(threadId);
        const queue = rt.queuedTurnsByThread.get(threadId);
        if (!thread || thread.lifecycle !== "alive" || !queue?.length) {
            rt.busyThreads.delete(threadId);
            return;
        }
        const curEpoch = rt.getAbortEpoch(threadId);
        let next: Q.QueuedTurnEntry | undefined;
        while (queue.length) {
            const c = queue.shift()!;
            if (c.abortEpoch === curEpoch) {
                next = c;
                break;
            }
        }
        if (!queue.length) rt.queuedTurnsByThread.delete(threadId);
        if (!next) {
            rt.busyThreads.delete(threadId);
            return;
        }
        const scope = threadScope(thread);
        try {
            this.#prepareAndDispatch(thread, {
                ...next,
                turn: { ...next.turn, startedAt: new Date().toISOString() },
            });
        } catch (err) {
            rt.emit({ type: "turn.started", turn: { ...next.turn, state: "queued" } }, scope);
            rt.emitTurnDone(
                scope,
                threadId,
                next.turn.id,
                next.turn.inputText,
                next.turn.mode,
                "failed",
                { error: formatErrorMessage(err) },
            );
            if (rt.queuedTurnsByThread.get(threadId)?.length)
                this.#drainNextQueuedTurnOrIdle(
                    threadId,
                    curEpoch,
                    rt.pendingDriverTurns.get(threadId) ?? 0,
                );
            else if ((rt.pendingDriverTurns.get(threadId) ?? 0) === 0)
                rt.busyThreads.delete(threadId);
        }
    }
}
