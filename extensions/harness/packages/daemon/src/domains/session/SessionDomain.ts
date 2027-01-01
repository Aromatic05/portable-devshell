import {
    attenuateBoundary,
    compactObject,
    parseThreadPath,
    resolveRelativeAddress,
    resolveThreadPath,
    type ApprovalProfile,
    type AttachmentRef,
    type CapabilityBoundary,
    type ContextHandoff,
    type ContextHandoffReason,
    type DriverInstanceConfig,
    type ExecutionMode,
    type InteractMode,
    type Interaction,
    type JsonObject,
    type ListeningPortEntry,
    type PermissionRule,
    type Project,
    type ReasoningEffort,
    type Session,
    type SessionLifecycle,
    type StepItem,
    type Thread,
    type ThreadActivitySnapshot,
    type ThreadRole,
    type ThreadStatus,
    type ThreadTranscriptPage,
    type Turn,
    type UiRenderItem,
} from "@portable-devshell/harness-contracts";
import {
    queryAgySubagentsFromDb,
    readAgySubagentTranscript,
} from "@portable-devshell/harness-driver-agy";
import {
    truncateOutputHeadTail,
    type DriverInteractionRequest,
    type DriverInteractionResolution,
    type DriverOpenOptions,
    type HarnessHandle,
} from "@portable-devshell/harness-driver-core";

import type { ChangeBus, DomainEventSpec, Store } from "../../base/index.js";
import type {
    AllocateMcpScopeInput,
    McpGateway,
    PermissionRuleResolver,
} from "../../gateways/mcp/McpGateway.js";
import type { McpScope } from "../../gateways/mcp/ToolRegistry.js";
import type { ProviderDomain } from "../provider/ProviderDomain.js";
import type { WorkspaceDomain } from "../workspace/WorkspaceDomain.js";
import {
    DEFAULT_CONTEXT_POLICY,
    buildContextHandoff,
    shouldAutoCompact,
    shouldAutoHandoffOnCacheExpiry,
    type ContextContributor,
    type ContextPolicyConfig,
} from "./ContextHandoff.js";
import { EraHandoffController, type EraHandoffResult } from "./EraHandoff.js";
import { LiveRegistry, type LiveRegistryOptions } from "./LiveRegistry.js";
import type { LiveThread } from "./LiveThread.js";
import { ProjectedSync } from "./ProjectedSync.js";
import {
    SessionStore,
    ev,
    inheritOwnedBacking,
    newId,
    rowToSession,
    settleElapsedMs,
    type InsertThreadRowInput,
} from "./SessionStore.js";
import { registerSessionTools } from "./SessionTools.js";
import { TurnRunner, type SendMessageResult } from "./TurnRunner.js";

export type { EraHandoffResult, SendMessageResult };

const TRANSCRIPT_PREVIEW_MAX_CHARS = 8_000;
const IDLE_NATIVE_SYNC_THROTTLE_MS = 3_000;

function previewTranscriptItems(items: readonly StepItem[]): readonly StepItem[] {
    let changed = false;
    const mapped = items.map((item) => {
        if (
            item.kind === "tool_result" &&
            typeof item.output === "string" &&
            item.output.length > TRANSCRIPT_PREVIEW_MAX_CHARS
        ) {
            changed = true;
            return {
                ...item,
                output: item.output.slice(0, TRANSCRIPT_PREVIEW_MAX_CHARS),
                truncated: true,
            };
        }
        return item;
    });
    return changed ? mapped : items;
}

export interface SessionDomainOptions {
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly providers: ProviderDomain;
    readonly mcpGateway: McpGateway;
    readonly workspace?: WorkspaceDomain;
    readonly contributors?: readonly ContextContributor[];
    readonly resolveContextPolicy?: () => Partial<ContextPolicyConfig>;
    readonly resolvePermissionRules?: PermissionRuleResolver;
    readonly liveRegistryOptions?: Partial<
        Pick<
            LiveRegistryOptions,
            "maxLiveThreads" | "idleTimeoutMs" | "sweepIntervalMs" | "keepAwake"
        >
    >;
    readonly projectedBindTimeoutMs?: number;
    readonly autoRegisterTools?: boolean;
    readonly now?: () => Date;
}

export interface CreateSessionInput {
    readonly projectId: string;
    readonly title?: string;
    readonly titleLocked?: boolean;
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly executionMode?: ExecutionMode;
    readonly approvalProfile?: ApprovalProfile;
    readonly workspaceOverride?: Thread["workspaceOverride"];
    readonly boundary?: CapabilityBoundary;
    readonly idempotencyKey?: string;
}

export interface SessionWithMainThread {
    readonly session: Session;
    readonly thread: Thread;
    readonly path: string;
}

export interface ListSessionsOptions {
    readonly projectId?: string;
    readonly lifecycle?: SessionLifecycle;
    readonly includeArchived?: boolean;
}

export interface ForkSessionOptions {
    readonly threadId?: string;
    readonly fromSeq?: number;
    readonly title?: string;
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly signal?: AbortSignal;
}

export interface CreateSideChatOptions {
    readonly fromThreadId?: string;
    readonly fromSeq?: number;
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly displayName?: string;
    readonly signal?: AbortSignal;
}

export interface SendMessageInput {
    readonly prompt: string;
    readonly attachments?: readonly AttachmentRef[];
    readonly mode?: InteractMode;
    readonly idempotencyKey?: string;
}

export interface SteerInput {
    readonly prompt: string;
    readonly attachments?: readonly AttachmentRef[];
}

export interface SteerResult {
    readonly accepted: boolean;
    readonly queued: boolean;
    readonly turn?: Turn;
}

export interface EditQueuedTurnPatch {
    readonly prompt?: string;
    readonly attachments?: readonly AttachmentRef[];
}

export interface SpawnSubagentInput {
    readonly name?: string;
    readonly agentType?: string;
    readonly prompt?: string;
    readonly attachments?: readonly AttachmentRef[];
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly boundary?: CapabilityBoundary;
    readonly spawnedBy?: { readonly turnId: string; readonly callId?: string };
    readonly wakeParent?: boolean;
    readonly role?: "subagent" | "automation";
    readonly rootSegment?: string;
}

export interface AgentInspectResult {
    readonly thread: Thread;
    readonly path: string;
    readonly children: readonly {
        readonly id: string;
        readonly path: string;
        readonly segment: string;
        readonly displayName?: string;
        readonly role: ThreadRole;
        readonly status: ThreadStatus;
        readonly backingKind: "owned" | "projected";
        readonly activeTool?: string;
        readonly elapsedMs: number;
        readonly createdAt: string;
    }[];
    readonly items?: readonly StepItem[];
}

export interface AgentInteractResult {
    readonly targetThreadId: string;
    readonly targetPath: string;
    readonly delivered: boolean;
    readonly queued?: boolean;
    readonly turnId?: string;
}

export interface ResolveInteractionInput {
    readonly decision?: "allow" | "deny" | "allow_session" | "allow_project";
    readonly answers?: Record<string, string | readonly string[]>;
    readonly text?: string;
    readonly attachments?: readonly AttachmentRef[];
}

export interface RecoveryReport {
    readonly abortedTurns: number;
    readonly recoveredThreads: number;
    readonly cancelledInteractions: number;
    readonly scheduledAutoResumes: number;
}

export class SessionDomain {
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly providers: ProviderDomain;
    readonly mcpGateway: McpGateway;
    readonly workspace?: WorkspaceDomain;
    readonly liveRegistry: LiveRegistry;

    private readonly s: SessionStore;
    private readonly projectedSync: ProjectedSync;
    private readonly eraHandoff: EraHandoffController;
    private readonly runner: TurnRunner;
    private readonly contributors: ContextContributor[] = [];
    private readonly resolveContextPolicyFn?: () => Partial<ContextPolicyConfig>;
    private readonly resolvePermissionRulesFn?: PermissionRuleResolver;
    private readonly wakeParentDisabled = new Set<string>();
    private readonly idleNativeSyncAt = new Map<string, number>();
    private readonly unregisterTools?: () => void;

    constructor(options: SessionDomainOptions) {
        this.store = options.store;
        this.bus = options.bus;
        this.providers = options.providers;
        this.mcpGateway = options.mcpGateway;
        this.workspace = options.workspace;
        if (options.contributors) this.contributors.push(...options.contributors);
        this.resolveContextPolicyFn = options.resolveContextPolicy;
        this.resolvePermissionRulesFn = options.resolvePermissionRules;

        this.s = new SessionStore(options.store, options.bus, options.now ?? (() => new Date()));
        this.liveRegistry = new LiveRegistry({
            mcpGateway: this.mcpGateway,
            countQueuedTurns: this.s.countQueuedTurns,
            countRunningProjectedChildren: this.s.countRunningProjectedChildren,
            countAllRunningProjected: this.s.countAllRunningProjected,
            ...options.liveRegistryOptions,
        });
        this.projectedSync = new ProjectedSync(
            this.s,
            this.liveRegistry,
            options.projectedBindTimeoutMs ?? 30_000,
        );
        this.liveRegistry.setProjectedSnapshotHandler((hostId, nodes) =>
            this.projectedSync.handleSnapshot(hostId, nodes),
        );

        this.eraHandoff = new EraHandoffController({
            s: this.s,
            bus: this.bus,
            providers: this.providers,
            liveRegistry: this.liveRegistry,
            ...(this.workspace ? { workspace: this.workspace } : {}),
            resolveDriverInstance: (id) => this.resolveDriverInstance(id),
            collectHandoffNotes: (p, sess, th) => this.collectHandoffNotes(p, sess, th),
            abortThread: (id) => this.abortThread(id),
        });

        this.runner = new TurnRunner({
            s: this.s,
            bus: this.bus,
            mcpGateway: this.mcpGateway,
            liveRegistry: this.liveRegistry,
            projectedSync: this.projectedSync,
            ...(this.workspace ? { workspace: this.workspace } : {}),
            getContextPolicy: () => this.getContextPolicy(),
            resolveModelContextWindow: (dId, mId) => this.resolveModelContextWindow(dId, mId),
            buildMcpScopeInput: (p, sess, th) => this.buildMcpScopeInput(p, sess, th),
            openDriverHandle: (lt, p, sys, sig) => this.openDriverHandle(lt, p, sys, sig),
            collectContextContributions: (p, sess, th, prompt) =>
                this.collectContextContributions(p, sess, th, prompt),
            createAndAwaitInteraction: (tid, req, turnId, sig) =>
                this.createAndAwaitInteraction(tid, req, turnId, sig),
            materializePendingSwitch: (sid) => this.eraHandoff.materializePendingSwitch(sid),
            maybeWakeLiveParent: (cid) => this.maybeWakeLiveParent(cid),
            onMainTurnCompleted: (sid, tid, prompt, reply) =>
                this.scheduleAutoTitle(sid, tid, prompt, reply),
        });

        this.mcpGateway.setPermissionRuleResolver(
            (scope) => this.resolvePermissionRules(scope),
            options.resolvePermissionRules === undefined,
        );
        this.mcpGateway.setInteractionHandlers({
            requestInteraction: (threadId, req, signal) =>
                this.createAndAwaitInteraction(threadId, req, undefined, signal),
        });
        if (options.autoRegisterTools !== false) {
            this.unregisterTools = registerSessionTools(this.mcpGateway.registry, this);
        }
    }

    addContributor(contributor: ContextContributor): void {
        this.contributors.push(contributor);
    }

    resolvePermissionRules(scope: McpScope): PermissionRule[] {
        return this.resolvePermissionRulesFn
            ? [...this.resolvePermissionRulesFn(scope)]
            : this.s.resolvePermissionRules(scope);
    }

    // ─── Session CRUD & Lifecycle ───────────────────────────────────────────────

    createSession(input: CreateSessionInput): SessionWithMainThread {
        if (input.idempotencyKey) {
            const cached = this.s.getIdempotentResult<SessionWithMainThread>(
                input.idempotencyKey,
                "sessions.create",
            );
            if (cached) return cached;
        }
        const project = this.s.requireProject(input.projectId);
        const settings = this.s.readGlobalSettings();
        const d = project.defaults;
        const driver = this.resolveDriverInstance(
            input.driverInstanceId ?? d?.driverInstanceId ?? settings?.defaultDriverInstanceId,
        );
        const model =
            input.model ??
            (driver.id === d?.driverInstanceId ? d.model : undefined) ??
            (driver.id === settings?.defaultDriverInstanceId ? settings.defaultModel : undefined) ??
            driver.models[0]?.id;
        const executionMode: ExecutionMode =
            input.executionMode ??
            d?.executionMode ??
            settings?.defaultExecutionMode ??
            "local-hybrid";
        const approvalProfile: ApprovalProfile =
            input.approvalProfile ??
            d?.approvalProfile ??
            settings?.defaultApprovalProfile ??
            "workspace-auto";
        const now = this.s.nowIso();
        const sid = this.s.allocateUniqueSid();
        const threadId = newId("thr");

        return this.s.commitTx("session.created", () => {
            this.s.run(
                `INSERT INTO sessions (id, project_id, active_thread_id, title, title_locked, lifecycle, revision, created_at, updated_at)
                 VALUES (?, ?, NULL, ?, ?, 'alive', 1, ?, ?)`,
                sid,
                project.id,
                input.title?.trim() || "New Session",
                input.titleLocked ? 1 : 0,
                now,
                now,
            );
            this.s.insertThreadRow(
                compactObject({
                    id: threadId,
                    sessionId: sid,
                    segment: "main",
                    role: "main" as const,
                    status: "idle" as const,
                    backing: { kind: "owned" as const, executionMode, approvalProfile },
                    driverInstanceId: driver.id,
                    driverKind: driver.kind,
                    model,
                    reasoningEffort:
                        input.reasoningEffort ??
                        d?.reasoningEffort ??
                        settings?.defaultReasoningEffort,
                    workspaceOverride: input.workspaceOverride,
                    boundary: input.boundary,
                    createdAt: now,
                }) as InsertThreadRowInput,
            );
            this.s.run("UPDATE sessions SET active_thread_id = ? WHERE id = ?", threadId, sid);

            const session = this.s.getSession(sid)!;
            const thread = this.s.getThread(threadId)!;
            const result: SessionWithMainThread = { session, thread, path: `/${sid}/main` };
            if (input.idempotencyKey)
                this.s.saveIdempotentResult(input.idempotencyKey, "sessions.create", result, now);
            return {
                result,
                payload: {
                    session,
                    thread,
                },
            };
        });
    }

    getSession = (sessionId: string) => this.s.getSession(sessionId);

    listSessions(opts: ListSessionsOptions = {}): Session[] {
        const clauses: string[] = [];
        const params: string[] = [];
        if (opts.projectId) {
            clauses.push("project_id = ?");
            params.push(opts.projectId);
        }
        if (opts.lifecycle) {
            clauses.push("lifecycle = ?");
            params.push(opts.lifecycle);
        } else if (!opts.includeArchived) {
            clauses.push("lifecycle != 'archived'");
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        return this.s
            .all(
                `SELECT * FROM sessions ${where} ORDER BY updated_at DESC, created_at DESC`,
                ...params,
            )
            .map(rowToSession);
    }

    renameSession(sessionId: string, title: string): Session {
        const clean = title.trim();
        if (!clean) throw new Error("Session title must not be empty");
        const now = this.s.nowIso();
        return this.s.commitTx("session.updated", () => {
            const existing = this.s.requireSession(sessionId);
            this.s.run(
                "UPDATE sessions SET title = ?, title_locked = 1, revision = ?, updated_at = ? WHERE id = ?",
                clean,
                existing.revision + 1,
                now,
                sessionId,
            );
            const updated = this.s.getSession(sessionId)!;
            return { result: updated, payload: { session: updated } };
        });
    }

    async moveProject(sessionId: string, projectId: string): Promise<Session> {
        const initial = this.s.requireSession(sessionId);
        this.s.requireProject(projectId);
        if (initial.projectId === projectId) return initial;
        await this.abortAndEvictSession(sessionId);
        const now = this.s.nowIso();
        return this.s.commitTx("session.updated", () => {
            const existing = this.s.requireSession(sessionId);
            this.s.requireProject(projectId);
            if (existing.projectId === projectId) {
                return { result: existing, payload: null, skipPublish: true };
            }
            this.s.run(
                "UPDATE sessions SET project_id = ?, revision = ?, updated_at = ? WHERE id = ?",
                projectId,
                existing.revision + 1,
                now,
                sessionId,
            );
            const updated = this.s.getSession(sessionId)!;
            return { result: updated, payload: { session: updated } };
        });
    }

    async regenerateTitle(sessionId: string, signal?: AbortSignal): Promise<Session> {
        const session = this.s.requireSession(sessionId);
        const firstUser = this.s.one<{ text: string }>(
            `SELECT i.text FROM items i
             JOIN threads t ON t.id = i.thread_id
             WHERE t.session_id = ? AND i.kind = 'user_message'
             ORDER BY t.created_at ASC, i.seq ASC LIMIT 1`,
            sessionId,
        );
        const firstAssistant = this.s.one<{ text: string }>(
            `SELECT i.text FROM items i
             JOIN threads t ON t.id = i.thread_id
             WHERE t.session_id = ? AND i.kind = 'assistant_message'
             ORDER BY t.created_at ASC, i.seq ASC LIMIT 1`,
            sessionId,
        );
        const thread = session.activeThreadId
            ? this.s.getThread(session.activeThreadId)
            : this.s.listThreads(sessionId)[0];
        const cleaned = await this.generateCleanTitle({
            ...(thread ? { thread } : {}),
            ...(firstUser?.text ? { userText: firstUser.text } : {}),
            ...(firstAssistant?.text ? { assistantText: firstAssistant.text } : {}),
            ...(signal ? { signal } : {}),
        });
        if (!cleaned) return session;

        const now = this.s.nowIso();
        return this.s.commitTx("session.updated", () => {
            const cur = this.s.requireSession(sessionId);
            this.s.run(
                "UPDATE sessions SET title = ?, revision = ?, updated_at = ? WHERE id = ?",
                cleaned,
                cur.revision + 1,
                now,
                sessionId,
            );
            const updated = this.s.getSession(sessionId)!;
            return { result: updated, payload: { session: updated } };
        });
    }

    settleSession = (sessionId: string) =>
        this.setSessionLifecycle(sessionId, "settled", "session.settled");
    archiveSession = (sessionId: string) =>
        this.setSessionLifecycle(sessionId, "archived", "session.archived");

    async deleteSession(sessionId: string): Promise<boolean> {
        const existing = this.s.getSession(sessionId);
        if (!existing) return false;
        await this.abortAndEvictSession(sessionId);
        return this.s.commitTx("session.deleted", () => {
            const info = this.s.run("DELETE FROM sessions WHERE id = ?", sessionId);
            return info.changes === 0
                ? { result: false, payload: null, skipPublish: true }
                : { result: true, payload: { sessionId, projectId: existing.projectId } };
        });
    }

    async forkSession(
        sessionId: string,
        opts: ForkSessionOptions = {},
    ): Promise<SessionWithMainThread> {
        const { sourceSession, sourceThread, project, handoff, driver, model } =
            await this.prepareBranchHandoff(sessionId, "fork", opts);
        let forkedExtId: string | undefined;
        if (driver.id === sourceThread.driverInstanceId && sourceThread.backing.kind === "owned") {
            forkedExtId = await this.liveRegistry
                .get(sourceThread.id)
                ?.handle?.fork?.(handoff.fromSeq)
                .then((r) => r?.externalSessionId)
                .catch(() => undefined);
        }

        const now = this.s.nowIso();
        const newSid = this.s.allocateUniqueSid();
        const newThreadId = newId("thr");
        return this.s.commitEvents(() => {
            this.s.run(
                `INSERT INTO sessions (id, project_id, active_thread_id, title, title_locked, lifecycle, forked_from_json, revision, created_at, updated_at)
                 VALUES (?, ?, NULL, ?, 0, 'alive', ?, 1, ?, ?)`,
                newSid,
                project.id,
                opts.title?.trim() || `${sourceSession.title} (Fork)`,
                JSON.stringify({
                    sessionId: sourceSession.id,
                    threadId: sourceThread.id,
                    seq: handoff.fromSeq,
                }),
                now,
                now,
            );
            this.s.insertThreadRow(
                compactObject({
                    id: newThreadId,
                    sessionId: newSid,
                    segment: "main",
                    role: "main" as const,
                    status: "idle" as const,
                    backing: inheritOwnedBacking(sourceThread, forkedExtId),
                    handoff,
                    driverInstanceId: driver.id,
                    driverKind: driver.kind,
                    model,
                    reasoningEffort: sourceThread.reasoningEffort,
                    boundary: sourceThread.boundary,
                    createdAt: now,
                }) as InsertThreadRowInput,
            );
            this.s.run(
                "UPDATE sessions SET active_thread_id = ? WHERE id = ?",
                newThreadId,
                newSid,
            );

            const handoffEv = this.s.appendHandoffItemInTx(newThreadId, handoff, now);
            const session = this.s.getSession(newSid)!;
            const thread = this.s.getThread(newThreadId)!;
            return {
                result: { session, thread, path: `/${newSid}/main` },
                events: [ev("session.created", { session, thread }), handoffEv],
            };
        });
    }

    // ─── SideChat (R13: ownedByHarness: false, deleteSideChat NEVER deletes parent worktree)

    async createSideChat(sessionId: string, opts: CreateSideChatOptions = {}): Promise<Thread> {
        const { sourceThread, handoff, driver, model } = await this.prepareBranchHandoff(
            sessionId,
            "sidechat",
            compactObject({
                threadId: opts.fromThreadId,
                fromSeq: opts.fromSeq,
                driverInstanceId: opts.driverInstanceId,
                model: opts.model,
                signal: opts.signal,
            }),
        );
        return this.liveRegistry.sessionMutex.run(sessionId, async () => {
            const now = this.s.nowIso();
            const threadId = newId("thr");
            return this.s.commitEvents(() => {
                this.s.insertThreadRow(
                    compactObject({
                        id: threadId,
                        sessionId,
                        segment: this.s.nextHiddenRootSegment(sessionId, "side"),
                        displayName: opts.displayName,
                        role: "sidechat" as const,
                        status: "idle" as const,
                        backing: inheritOwnedBacking(sourceThread),
                        handoff,
                        driverInstanceId: driver.id,
                        driverKind: driver.kind,
                        model,
                        reasoningEffort: sourceThread.reasoningEffort,
                        workspaceOverride: sourceThread.workspaceOverride
                            ? { ...sourceThread.workspaceOverride, ownedByHarness: false }
                            : undefined,
                        boundary: sourceThread.boundary,
                        createdAt: now,
                    }) as InsertThreadRowInput,
                );
                const handoffEv = this.s.appendHandoffItemInTx(threadId, handoff, now);
                const thread = this.s.getThread(threadId)!;
                return { result: thread, events: [ev("thread.created", { thread }), handoffEv] };
            });
        });
    }

    async deleteSideChat(threadId: string): Promise<boolean> {
        const thread = this.s.getThread(threadId);
        if (!thread) return false;
        if (thread.role !== "sidechat") {
            throw new Error(`Thread "${threadId}" is not a sidechat (role=${thread.role})`);
        }
        await this.abortThread(threadId).catch(() => {});
        await this.liveRegistry.evictThread(threadId, { force: true });
        return this.s.commitTx("thread.deleted", () => {
            const info = this.s.run("DELETE FROM threads WHERE id = ?", threadId);
            return info.changes === 0
                ? { result: false, payload: null, skipPublish: true }
                : { result: true, payload: { threadId, sessionId: thread.sessionId } };
        });
    }

    // ─── Threads, Turns, Transcripts ────────────────────────────────────────────

    getThread = (id: string) => this.s.getThread(id);
    listThreads = (sid: string) => {
        try {
            this.syncIdleNativeSubagentsForSession(sid);
        } catch {
            // non-fatal best-effort idle native subagent sync
        }
        return this.s.listThreads(sid);
    };
    resolveThreadPath = (id: string) => this.s.resolveThreadPath(id);

    syncIdleNativeSubagentsForThread(threadId: string, opts?: { readonly force?: boolean }): void {
        const thread = this.s.getThread(threadId);
        if (
            !thread ||
            thread.driverKind !== "agy" ||
            thread.backing.kind !== "owned" ||
            !thread.backing.externalSessionId
        ) {
            return;
        }
        if (this.liveRegistry.get(threadId)?.projectedWatch) return;
        const nowMs = Date.now();
        const prev = this.idleNativeSyncAt.get(threadId) ?? 0;
        if (!opts?.force && nowMs - prev < IDLE_NATIVE_SYNC_THROTTLE_MS) return;
        this.idleNativeSyncAt.set(threadId, nowMs);

        const drv = this.providers.getDriverInstance(thread.driverInstanceId);
        const nodes = queryAgySubagentsFromDb({
            parentSessionId: thread.backing.externalSessionId,
            args: drv?.args,
            homeDir: drv?.env?.HOME,
        });
        const hostIdle = !this.liveRegistry.get(threadId)?.handle && thread.status !== "running";
        const settled = hostIdle
            ? nodes.map((n) =>
                  n.status === "running"
                      ? { ...n, status: "idle" as const, activeTool: undefined }
                      : n,
              )
            : nodes;
        if (settled.length > 0) this.projectedSync.handleSnapshot(thread.id, settled);
    }

    syncIdleNativeSubagentsForSession(
        sessionId: string,
        opts?: { readonly force?: boolean },
    ): void {
        for (const t of this.s.listThreads(sessionId)) {
            if (
                t.driverKind === "agy" &&
                t.backing.kind === "owned" &&
                t.backing.externalSessionId
            ) {
                this.syncIdleNativeSubagentsForThread(t.id, opts);
            }
        }
    }

    syncAllIdleNativeSubagents(): void {
        for (const sess of this.listSessions({ includeArchived: false })) {
            try {
                this.syncIdleNativeSubagentsForSession(sess.id, { force: true });
            } catch {
                // isolate per-session sync errors on startup
            }
        }
    }
    listTurns = (id: string) => this.s.listTurns(id);
    listPendingInteractions = (id?: string) => this.s.listPendingInteractions(id);
    waitForTurn = (id: string) => this.runner.waitForTurn(id);

    getItem(threadId: string, itemId: string): StepItem | undefined {
        const row = this.s.one<{ payload_json: string }>(
            "SELECT payload_json FROM items WHERE thread_id = ? AND id = ?",
            threadId,
            itemId,
        );
        return row ? (JSON.parse(row.payload_json) as StepItem) : undefined;
    }

    getThreadActivity(
        sessionId: string,
        threadId: string,
        ports: readonly ListeningPortEntry[],
    ): ThreadActivitySnapshot {
        const allThreads = this.s.listThreads(sessionId);
        const targetThread =
            allThreads.find((t) => t.id === threadId) ?? this.s.getThread(threadId);
        const activeSubagents = allThreads.filter(
            (t) =>
                t.id !== threadId &&
                (t.role === "subagent" || t.role === "automation") &&
                (t.status === "running" || t.status === "waiting"),
        );

        const activeToolSet = new Set<string>();
        if (targetThread?.activeTool) activeToolSet.add(targetThread.activeTool);
        const live = this.liveRegistry.get(threadId);
        if (live && live.activeToolIds.size > 0) {
            const rows = this.s.all<{ payload_json: string }>(
                `SELECT payload_json FROM items
                 WHERE thread_id = ? AND kind = 'tool_call'
                 ORDER BY seq DESC LIMIT 32`,
                threadId,
            );
            for (const row of rows) {
                const parsed = JSON.parse(row.payload_json) as {
                    callId?: string;
                    toolName?: string;
                };
                if (parsed.callId && live.activeToolIds.has(parsed.callId) && parsed.toolName) {
                    activeToolSet.add(parsed.toolName);
                }
            }
        }

        const backgroundTasks: {
            readonly id: string;
            readonly label: string;
            readonly status: string;
        }[] = [];
        for (const sub of activeSubagents) {
            backgroundTasks.push({
                id: sub.id,
                label: sub.displayName ?? sub.segment,
                status: sub.status,
            });
        }
        for (const turn of this.s.listTurns(threadId)) {
            if (turn.state === "queued") {
                backgroundTasks.push({
                    id: turn.id,
                    label: turn.prompt.trim().slice(0, 60) || "Queued turn",
                    status: "queued",
                });
            }
        }
        if (live && live.activeEventWaits > 0) {
            backgroundTasks.push({
                id: `wait:${threadId}`,
                label: `Waiting for ${live.activeEventWaits} event(s)`,
                status: "waiting",
            });
        }

        return {
            sessionId,
            threadId,
            runningSubagents: activeSubagents.length,
            activeTools: Array.from(activeToolSet),
            ports: [...ports],
            backgroundTasks,
        };
    }

    async clearThread(threadId: string): Promise<Thread> {
        const initial = this.s.requireThread(threadId);
        this.assertClearableThread(initial);
        // Abort any active turn BEFORE entering sessionMutex -> threadMutex so async driver
        // interrupt/wait never runs while holding a mutex.
        await this.abortThread(threadId).catch(() => {});

        return this.liveRegistry.sessionMutex.run(initial.sessionId, () =>
            this.liveRegistry.threadMutex.run(threadId, async () => {
                const thread = this.s.requireThread(threadId);
                this.assertClearableThread(thread);
                const live = this.liveRegistry.get(threadId);
                if (live?.activeTurnId !== undefined || thread.status === "running") {
                    throw new Error(`Thread "${threadId}" is busy; try clearing again`);
                }
                this.runner.clearTimerForThread(threadId);

                if (live) {
                    live.activeAbort?.abort();
                    live.cancelAllPendingInteractions();
                    live.activeToolIds.clear();
                    live.needsHandleReset = true;
                }

                const now = this.s.nowIso();
                return this.s.commitEvents(() => {
                    const events: DomainEventSpec[] = [];
                    const pending = this.s.all<{ id: string }>(
                        "SELECT id FROM interactions WHERE thread_id = ? AND status = 'pending'",
                        threadId,
                    );
                    if (pending.length > 0) {
                        this.s.run(
                            "UPDATE interactions SET status = 'cancelled', updated_at = ? WHERE thread_id = ? AND status = 'pending'",
                            now,
                            threadId,
                        );
                        for (const r of pending) {
                            events.push(
                                ev("interaction.cancelled", {
                                    interaction: this.s.requireInteraction(r.id),
                                }),
                            );
                        }
                    }

                    this.s.run("DELETE FROM items WHERE thread_id = ?", threadId);
                    this.s.run("DELETE FROM turns WHERE thread_id = ?", threadId);

                    const nextBacking =
                        thread.backing.kind === "owned"
                            ? inheritOwnedBacking(thread)
                            : thread.backing;
                    this.s.run(
                        `UPDATE threads
                         SET status = 'idle',
                             backing_json = ?,
                             handoff_json = NULL,
                             context_json = NULL,
                             plan_steps_json = NULL,
                             suggested_prompt = NULL,
                             active_tool = NULL,
                             usage_limit_reset_at = NULL,
                             restart_note = NULL,
                             active_since = NULL,
                             elapsed_ms = 0,
                             revision = ?,
                             updated_at = ?
                         WHERE id = ?`,
                        JSON.stringify(nextBacking),
                        thread.revision + 1,
                        now,
                        threadId,
                    );
                    const fresh = this.s.requireThread(threadId);
                    events.push(ev("thread.cleared", { thread: fresh }));
                    return { result: fresh, events };
                });
            }),
        );
    }

    async readThreadTranscript(
        threadId: string,
        opts: {
            readonly beforeSeq?: number;
            readonly limit?: number;
            readonly signal?: AbortSignal;
        } = {},
    ): Promise<ThreadTranscriptPage> {
        const thread = this.s.requireThread(threadId);
        if (thread.backing.kind === "projected") {
            if (!thread.backing.externalId)
                return { threadId, items: [], turns: [], hasMore: false };
            const liveHandle = this.liveRegistry.get(thread.backing.hostThreadId)?.handle;
            if (!liveHandle && thread.driverKind === "agy") {
                const drv = this.providers.getDriverInstance(thread.driverInstanceId);
                const items = await readAgySubagentTranscript(
                    compactObject({
                        conversationId: thread.backing.externalId,
                        args: drv?.args,
                        homeDir: drv?.env?.HOME,
                        limit: opts.limit,
                        signal: opts.signal,
                    }) as Parameters<typeof readAgySubagentTranscript>[0],
                );
                return {
                    threadId,
                    items: previewTranscriptItems(items),
                    turns: [],
                    hasMore: false,
                };
            }
            const host =
                liveHandle ??
                (await this.ensureHostHandleForProjected(thread.backing.hostThreadId, opts.signal));
            const items = host.readNativeSubagentTranscript
                ? await host.readNativeSubagentTranscript(
                      thread.backing.externalId,
                      compactObject({ limit: opts.limit, signal: opts.signal }),
                  )
                : [];
            return { threadId, items: previewTranscriptItems(items), turns: [], hasMore: false };
        }
        try {
            this.syncIdleNativeSubagentsForThread(threadId);
        } catch {
            // non-fatal best-effort idle native subagent sync
        }
        const page = this.store.listItems(
            threadId,
            compactObject({ beforeSeq: opts.beforeSeq, limit: opts.limit }),
        );
        return {
            threadId,
            items: previewTranscriptItems(page.items),
            turns: this.s.listTurns(threadId),
            hasMore: page.hasMore,
            ...(page.oldestSeq !== undefined ? { oldestSeq: page.oldestSeq } : {}),
        };
    }

    // ─── Messaging, Steer, Queue, Abort ─────────────────────────────────────────

    async sendMessage(threadId: string, input: SendMessageInput): Promise<SendMessageResult> {
        if (input.idempotencyKey) {
            const cached = this.s.getIdempotentResult<SendMessageResult>(
                input.idempotencyKey,
                "threads.send",
            );
            if (cached) return cached;
        }
        const initial = this.s.requireThread(threadId);
        const session = this.s.requireSession(initial.sessionId);

        if (initial.backing.kind === "projected") {
            await this.projectedSync.interact(
                initial,
                { message: input.prompt, mode: input.mode ?? "followUp" },
                (hostId) => this.ensureHostHandleForProjected(hostId),
            );
            const now = this.s.nowIso();
            return {
                sessionId: session.id,
                threadId: initial.id,
                turn: {
                    id: newId("trn"),
                    threadId: initial.id,
                    state: "completed",
                    prompt: input.prompt,
                    ...(input.attachments?.length ? { attachments: [...input.attachments] } : {}),
                    createdAt: now,
                    completedAt: now,
                },
                queued: false,
            };
        }

        let target = initial;
        if (target.status === "frozen") {
            if (target.role === "main" && session.activeThreadId)
                target = this.s.requireThread(session.activeThreadId);
            else throw new Error(`Thread "${target.id}" is frozen`);
        }

        const liveNow = this.liveRegistry.get(target.id);
        if (liveNow?.activeTurnId !== undefined || target.status === "running") {
            if (input.mode === "steer") {
                const steerRes = await this.steer(target.id, {
                    prompt: input.prompt,
                    ...(input.attachments ? { attachments: input.attachments } : {}),
                });
                const turn =
                    steerRes.turn ??
                    (liveNow?.activeTurnId ? this.s.getTurn(liveNow.activeTurnId) : undefined);
                if (turn)
                    return {
                        sessionId: session.id,
                        threadId: target.id,
                        turn,
                        queued: steerRes.queued,
                    };
            }
            const queuedTurn = this.s.enqueueTurn(target.id, input.prompt, input.attachments);
            const result: SendMessageResult = {
                sessionId: session.id,
                threadId: target.id,
                turn: queuedTurn,
                queued: true,
            };
            if (input.idempotencyKey)
                this.s.saveIdempotentResult(input.idempotencyKey, "threads.send", result);
            return result;
        }

        let eraHandoff: EraHandoffResult | undefined;
        const freshSession = this.s.requireSession(session.id);
        const isMain = target.id === freshSession.activeThreadId;
        const policy = this.getContextPolicy();
        if (isMain && freshSession.pendingSwitch) {
            eraHandoff = await this.eraHandoff.materializePendingSwitch(freshSession.id);
            target = eraHandoff
                ? eraHandoff.newThread
                : this.s.requireThread(
                      this.s.requireSession(session.id).activeThreadId ?? target.id,
                  );
        } else if (
            isMain &&
            shouldAutoHandoffOnCacheExpiry(target, policy, this.s.nowFn().getTime())
        ) {
            eraHandoff = await this.eraHandoff.handoffThread(target.id, "cache_expired");
            target = eraHandoff.newThread;
        } else if (shouldAutoCompact(target, policy)) {
            target = (await this.eraHandoff.compactThread(target.id)).thread;
        }

        return this.runner.dispatchOrQueueTurn(target.id, {
            prompt: input.prompt,
            ...(input.attachments ? { attachments: input.attachments } : {}),
            ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            ...(eraHandoff ? { eraHandoff } : {}),
        });
    }

    async steer(threadId: string, input: SteerInput): Promise<SteerResult> {
        const thread = this.s.requireThread(threadId);
        if (thread.backing.kind === "projected") {
            await this.projectedSync.interact(
                thread,
                { message: input.prompt, mode: "steer" },
                (hostId) => this.ensureHostHandleForProjected(hostId),
            );
            return { accepted: true, queued: false };
        }
        const steered = await this.tryLiveSteer(threadId, input.prompt, input.attachments);
        if (steered) return steered;

        const queuedTurn = this.s.enqueueTurn(threadId, input.prompt, input.attachments);
        if (!this.liveRegistry.get(threadId)?.activeTurnId)
            void this.runner.drainNextQueuedTurn(threadId);
        return { accepted: false, queued: true, turn: queuedTurn };
    }

    editQueuedTurn(turnId: string, patch: EditQueuedTurnPatch): Turn {
        return this.s.commitTx("turn.updated", () => {
            const existing = this.s.requireTurn(turnId);
            if (existing.state !== "queued")
                throw new Error(`Turn "${turnId}" is not queued (state=${existing.state})`);
            const nextAtt =
                patch.attachments !== undefined ? patch.attachments : existing.attachments;
            this.s.run(
                "UPDATE turns SET prompt = ?, attachments_json = ? WHERE id = ?",
                patch.prompt ?? existing.prompt,
                nextAtt?.length ? JSON.stringify(nextAtt) : null,
                turnId,
            );
            const updated = this.s.requireTurn(turnId);
            return { result: updated, payload: { turn: updated } };
        });
    }

    cancelQueuedTurn(turnId: string): Turn {
        return this.s.commitTx("turn.cancelled", () => {
            const existing = this.s.requireTurn(turnId);
            if (existing.state !== "queued")
                throw new Error(`Turn "${turnId}" is not queued (state=${existing.state})`);
            this.s.run("DELETE FROM turns WHERE id = ?", turnId);
            return { result: existing, payload: { turn: existing } };
        });
    }

    async sendQueuedNow(turnId: string): Promise<SendMessageResult | SteerResult> {
        const turn = this.s.requireTurn(turnId);
        if (turn.state !== "queued")
            throw new Error(`Turn "${turnId}" is not queued (state=${turn.state})`);
        if (this.liveRegistry.get(turn.threadId)?.activeTurnId) {
            const steered = await this.tryLiveSteer(
                turn.threadId,
                turn.prompt,
                turn.attachments,
                turnId,
            );
            if (steered) return steered;
            this.s.run(
                "UPDATE turns SET created_at = '1970-01-01T00:00:00.000Z' WHERE id = ?",
                turnId,
            );
            await this.abortThread(turn.threadId);
            await this.runner.drainNextQueuedTurn(turn.threadId);
            return { accepted: false, queued: true, turn: this.s.getTurn(turnId) ?? turn };
        }
        this.cancelQueuedTurn(turnId);
        return this.sendMessage(turn.threadId, {
            prompt: turn.prompt,
            ...(turn.attachments ? { attachments: turn.attachments } : {}),
        });
    }

    async abortThread(threadId: string): Promise<void> {
        const thread = this.s.getThread(threadId);
        if (!thread) return;
        if (thread.backing.kind === "projected") {
            if (thread.backing.externalId) {
                const host = await this.ensureHostHandleForProjected(thread.backing.hostThreadId);
                await host.interruptNativeSubagent?.(thread.backing.externalId);
            }
            return;
        }
        const captured = await this.liveRegistry.threadMutex.run(threadId, async () => {
            const live = this.liveRegistry.get(threadId);
            if (!live) return undefined;
            live.activeAbort?.abort();
            live.cancelAllPendingInteractions();
            return { handle: live.handle, activeTurnId: live.activeTurnId };
        });
        this.cancelDbInteractions("thread_id = ? AND status = 'pending'", [threadId]);
        if (captured?.handle && captured.activeTurnId)
            await captured.handle.interrupt().catch(() => {});
        if (captured?.activeTurnId) await this.waitForTurn(captured.activeTurnId).catch(() => {});
    }

    // ─── Hot Model/Reasoning Switch & Cross-Driver pendingSwitch ────────────────

    async switchModel(threadId: string, model: string): Promise<Thread> {
        const clean = model.trim();
        if (!clean) throw new Error("model must not be empty");
        const existing = this.s.requireThread(threadId);
        if (existing.model === clean) return existing;
        const now = this.s.nowIso();
        const updated = this.s.commitTx("thread.updated", () => {
            this.s.run(
                "UPDATE threads SET model = ?, revision = ?, updated_at = ? WHERE id = ?",
                clean,
                existing.revision + 1,
                now,
                threadId,
            );
            const t = this.s.getThread(threadId)!;
            return { result: t, payload: { thread: t } };
        });
        const live = this.liveRegistry.get(threadId);
        if (live) {
            this.mcpGateway.updateScope(live.mcpScope.scopeId, {
                model: clean,
                supportsSearchTool: this.resolveSupportsSearchTool(updated.driverInstanceId, clean),
            });
            await live.handle?.setConfig?.({ model: clean }).catch(() => {});
        }
        return updated;
    }

    async switchReasoning(
        threadId: string,
        reasoningEffort: ReasoningEffort | undefined,
    ): Promise<Thread> {
        const existing = this.s.requireThread(threadId);
        if (existing.reasoningEffort === reasoningEffort) return existing;
        const now = this.s.nowIso();
        const updated = this.s.commitTx("thread.updated", () => {
            this.s.run(
                "UPDATE threads SET reasoning_effort = ?, revision = ?, updated_at = ? WHERE id = ?",
                reasoningEffort ?? null,
                existing.revision + 1,
                now,
                threadId,
            );
            const t = this.s.getThread(threadId)!;
            return { result: t, payload: { thread: t } };
        });
        const live = this.liveRegistry.get(threadId);
        if (live?.handle?.setConfig) {
            await live.handle
                .setConfig({ reasoningEffort } as { readonly reasoningEffort?: ReasoningEffort })
                .catch(() => {});
        }
        return updated;
    }

    async switchDriver(
        sessionId: string,
        targetDriverInstanceId: string,
        targetModel?: string,
    ): Promise<Session> {
        const targetDriver = this.resolveDriverInstance(targetDriverInstanceId);
        const session = this.s.requireSession(sessionId);
        const main = session.activeThreadId ? this.s.getThread(session.activeThreadId) : undefined;
        const now = this.s.nowIso();

        if (main && main.driverInstanceId === targetDriver.id) {
            const updatedSession = this.s.commitTx("session.updated", () => {
                if (!session.pendingSwitch)
                    return { result: session, payload: null, skipPublish: true };
                this.s.run(
                    "UPDATE sessions SET pending_switch_json = NULL, revision = ?, updated_at = ? WHERE id = ?",
                    session.revision + 1,
                    now,
                    sessionId,
                );
                const fresh = this.s.getSession(sessionId)!;
                return { result: fresh, payload: { session: fresh } };
            });
            if (targetModel && targetModel !== main.model)
                await this.switchModel(main.id, targetModel);
            return updatedSession;
        }
        const pendingSwitch = compactObject({
            targetDriverInstanceId: targetDriver.id,
            targetModel,
            requestedAt: now,
        });
        return this.s.commitTx("session.updated", () => {
            this.s.run(
                "UPDATE sessions SET pending_switch_json = ?, revision = ?, updated_at = ? WHERE id = ?",
                JSON.stringify(pendingSwitch),
                session.revision + 1,
                now,
                sessionId,
            );
            const updated = this.s.getSession(sessionId)!;
            return { result: updated, payload: { session: updated } };
        });
    }

    // ─── Compaction, Handoff, Rollback, Edit & Resend ───────────────────────────

    compactThread = (threadId: string, opts?: { readonly signal?: AbortSignal }) =>
        this.eraHandoff.compactThread(threadId, opts);
    handoffThread = (
        threadId: string,
        reason: ContextHandoffReason = "overflow",
        opts?: { readonly signal?: AbortSignal },
    ) => this.eraHandoff.handoffThread(threadId, reason, opts);
    rollbackThread = (
        threadId: string,
        target: { readonly turnId?: string; readonly seq?: number },
        opts?: { readonly restoreFiles?: boolean },
    ) => this.eraHandoff.rollbackThread(threadId, target, opts);

    async editAndResend(
        threadId: string,
        turnId: string,
        input: {
            readonly prompt: string;
            readonly attachments?: readonly AttachmentRef[];
            readonly restoreFiles?: boolean;
        },
    ): Promise<SendMessageResult> {
        await this.rollbackThread(
            threadId,
            { turnId },
            compactObject({ restoreFiles: input.restoreFiles }),
        );
        return this.sendMessage(threadId, {
            prompt: input.prompt,
            ...(input.attachments ? { attachments: input.attachments } : {}),
        });
    }

    // ─── Interactions (P0: interaction.resolved + permission_rule.created + thread.updated)

    async resolveInteraction(
        interactionId: string,
        resolution: ResolveInteractionInput,
    ): Promise<Interaction> {
        const now = this.s.nowIso();
        const existing = this.s.requireInteraction(interactionId);
        if (existing.status !== "pending") {
            throw new Error(`Interaction "${interactionId}" is not pending (${existing.status})`);
        }
        const thread = this.s.requireThread(existing.threadId);
        const session = this.s.requireSession(thread.sessionId);
        const resolvedPayload = compactObject({
            decision: resolution.decision,
            answers: resolution.answers,
            text: resolution.text,
            attachments: resolution.attachments?.length ? [...resolution.attachments] : undefined,
            resolvedAt: now,
        });

        const updated = this.s.commitEvents(() => {
            const events: DomainEventSpec[] = [];
            this.s.run(
                "UPDATE interactions SET status = 'resolved', resolution_json = ?, updated_at = ? WHERE id = ?",
                JSON.stringify(resolvedPayload),
                now,
                interactionId,
            );
            const fresh = this.s.requireInteraction(interactionId);
            events.push(ev("interaction.resolved", { interaction: fresh }));

            if (
                existing.kind === "approval" &&
                existing.toolName &&
                (resolution.decision === "allow_session" || resolution.decision === "allow_project")
            ) {
                const scope = resolution.decision === "allow_session" ? "session" : "project";
                const ruleId = newId("rule");
                this.s.run(
                    `INSERT INTO permission_rules (id, scope, project_id, session_id, thread_id, tool_pattern, decision, note, created_at)
                     VALUES (?, ?, ?, ?, NULL, ?, 'allow', ?, ?)`,
                    ruleId,
                    scope,
                    scope === "project" ? session.projectId : null,
                    scope === "session" ? session.id : null,
                    existing.toolName,
                    `Approved via interaction ${interactionId}`,
                    now,
                );
                events.push(
                    ev(
                        "permission_rule.created",
                        { rule: this.s.getPermissionRule(ruleId)! },
                        "settings",
                    ),
                );
            }

            if (
                thread.status === "waiting" &&
                this.s.listPendingInteractions(thread.id).length === 0
            ) {
                const nextStatus: ThreadStatus = this.liveRegistry.get(thread.id)?.activeTurnId
                    ? "running"
                    : "idle";
                this.s.run(
                    "UPDATE threads SET status = ?, updated_at = ? WHERE id = ?",
                    nextStatus,
                    now,
                    thread.id,
                );
                events.push(ev("thread.updated", { thread: this.s.getThread(thread.id)! }));
            }
            return { result: fresh, events };
        });

        const live = this.liveRegistry.get(existing.threadId);
        const waiter = live?.pendingInteractions.get(interactionId);
        if (waiter) {
            live!.pendingInteractions.delete(interactionId);
            waiter.resolve(compactObject({ ...resolution }) as DriverInteractionResolution);
        }
        return updated;
    }

    // ─── Subagents & Agent Tools ────────────────────────────────────────────────

    async spawnSubagent(
        parentThreadId: string,
        input: SpawnSubagentInput,
    ): Promise<{ readonly thread: Thread; readonly path: string; readonly turn?: Turn }> {
        const parent = this.s.requireThread(parentThreadId);
        const session = this.s.requireSession(parent.sessionId);
        if (parent.boundary?.maxDepth !== undefined && parent.boundary.maxDepth <= 0) {
            throw new Error("Capability boundary maxDepth reached; cannot spawn deeper subagent");
        }
        const boundary = attenuateBoundary(parent.boundary, input.boundary);
        const driver = this.resolveDriverInstance(
            input.driverInstanceId ?? parent.driverInstanceId,
        );
        const model =
            input.model ??
            (driver.id === parent.driverInstanceId ? parent.model : driver.models[0]?.id);
        const role = input.role ?? "subagent";

        const created = await this.liveRegistry.sessionMutex.run(session.id, async () => {
            const now = this.s.nowIso();
            const isHiddenRoot = role === "automation" || input.rootSegment !== undefined;
            const threadId = newId("thr");
            return this.s.commitTx("thread.created", () => {
                this.s.insertThreadRow(
                    compactObject({
                        id: threadId,
                        sessionId: session.id,
                        parentThreadId: isHiddenRoot ? undefined : parent.id,
                        segment: isHiddenRoot
                            ? (input.rootSegment ??
                              this.s.nextHiddenRootSegment(session.id, "auto"))
                            : this.s.allocateUniqueChildSegment(
                                  session.id,
                                  parent.id,
                                  input.name || input.agentType || "worker",
                              ),
                        displayName: input.name,
                        agentType: input.agentType,
                        spawnedBy: input.spawnedBy,
                        role,
                        status: "idle" as const,
                        backing: inheritOwnedBacking(parent),
                        driverInstanceId: driver.id,
                        driverKind: driver.kind,
                        model,
                        reasoningEffort: input.reasoningEffort ?? parent.reasoningEffort,
                        workspaceOverride: parent.workspaceOverride
                            ? { ...parent.workspaceOverride, ownedByHarness: false }
                            : undefined,
                        boundary,
                        createdAt: now,
                    }) as InsertThreadRowInput,
                );
                const thread = this.s.getThread(threadId)!;
                return { result: thread, payload: { thread } };
            });
        });

        if (input.wakeParent === false || role === "automation")
            this.wakeParentDisabled.add(created.id);
        const path = this.s.resolveThreadPath(created.id);
        const turn = input.prompt?.trim()
            ? (
                  await this.sendMessage(created.id, {
                      prompt: input.prompt,
                      ...(input.attachments ? { attachments: input.attachments } : {}),
                  })
              ).turn
            : undefined;
        return { thread: this.s.getThread(created.id) ?? created, path, ...(turn ? { turn } : {}) };
    }

    async inspectAgent(
        callerThreadId: string,
        targetRef?: string,
        opts: {
            readonly includeItems?: boolean;
            readonly limit?: number;
            readonly signal?: AbortSignal;
        } = {},
    ): Promise<AgentInspectResult> {
        const target = this.resolveTargetThread(callerThreadId, targetRef ?? ".");
        const all = this.s.listThreads(target.sessionId);
        const byId = new Map(all.map((t) => [t.id, t] as const));
        const children = all
            .filter((t) => t.parentThreadId === target.id)
            .map(
                (c) =>
                    compactObject({
                        id: c.id,
                        path: resolveThreadPath(c, byId),
                        segment: c.segment,
                        displayName: c.displayName,
                        role: c.role,
                        status: c.status,
                        backingKind: c.backing.kind,
                        activeTool: c.activeTool,
                        elapsedMs: c.elapsedMs,
                        createdAt: c.createdAt,
                    }) as AgentInspectResult["children"][number],
            );
        const items = opts.includeItems
            ? (
                  await this.readThreadTranscript(
                      target.id,
                      compactObject({ limit: opts.limit ?? 30, signal: opts.signal }),
                  )
              ).items
            : undefined;
        return {
            thread: target,
            path: resolveThreadPath(target, byId),
            children,
            ...(items !== undefined ? { items } : {}),
        };
    }

    async interactAgent(
        callerThreadId: string,
        targetRef: string,
        input: {
            readonly message: string;
            readonly mode?: InteractMode;
            readonly attachments?: readonly AttachmentRef[];
        },
    ): Promise<AgentInteractResult> {
        const target = this.resolveTargetThread(callerThreadId, targetRef);
        const sent = await this.sendMessage(target.id, {
            prompt: input.message,
            mode: input.mode ?? "followUp",
            ...(input.attachments ? { attachments: input.attachments } : {}),
        });
        return {
            targetThreadId: sent.threadId,
            targetPath: this.s.resolveThreadPath(sent.threadId),
            delivered: true,
            ...(target.backing.kind !== "projected"
                ? { queued: sent.queued, turnId: sent.turn.id }
                : {}),
        };
    }

    async interruptAgent(
        callerThreadId: string,
        targetRef: string,
    ): Promise<{
        readonly threadId: string;
        readonly path: string;
        readonly interrupted: boolean;
    }> {
        const target = this.resolveTargetThread(callerThreadId, targetRef);
        await this.abortThread(target.id);
        return {
            threadId: target.id,
            path: this.s.resolveThreadPath(target.id),
            interrupted: true,
        };
    }

    renderUi(threadId: string, spec: JsonObject, title?: string): UiRenderItem {
        this.s.requireThread(threadId);
        const live = this.liveRegistry.get(threadId);
        return this.s.commitEvents(() => {
            const item = compactObject({
                id: newId("itm"),
                threadId,
                turnId: live?.activeTurnId,
                seq: this.store.nextItemSeq(threadId),
                kind: "ui_render" as const,
                title,
                spec,
                createdAt: this.s.nowIso(),
            }) as UiRenderItem;
            return { result: item, events: [this.s.appendItemInTx(item).event] };
        });
    }

    // ─── Startup Recovery (R12) & Shutdown ──────────────────────────────────────

    recoverOnStartup(): RecoveryReport {
        const now = this.s.nowIso();
        const nowMs = Date.parse(now);
        const report = this.s.commitTx("session.recovered", () => {
            const staleTurns = this.s.all<{ id: string }>(
                "SELECT id FROM turns WHERE state = 'running'",
            );
            for (const r of staleTurns) {
                this.s.run(
                    "UPDATE turns SET state = 'aborted', error = ?, completed_at = ? WHERE id = ?",
                    "Interrupted by daemon restart",
                    now,
                    r.id,
                );
            }
            const staleThreads = this.s.all<{ id: string }>(
                "SELECT id FROM threads WHERE status IN ('running', 'waiting')",
            );
            for (const r of staleThreads) {
                const t = this.s.getThread(r.id)!;
                const nextStatus: ThreadStatus =
                    t.backing.kind === "projected" && !t.backing.externalId ? "failed" : "idle";
                this.s.run(
                    `UPDATE threads
                     SET status = ?, active_since = NULL, active_tool = NULL, elapsed_ms = ?,
                         restart_note = ?, revision = ?, updated_at = ?
                     WHERE id = ?`,
                    nextStatus,
                    settleElapsedMs(t.elapsedMs, t.activeSince, nowMs),
                    "Interrupted by daemon restart",
                    t.revision + 1,
                    now,
                    t.id,
                );
            }
            const cancelled = this.s.run(
                "UPDATE interactions SET status = 'cancelled', updated_at = ? WHERE status = 'pending'",
                now,
            );
            const autoResumes = this.s.all<{ id: string; usage_limit_reset_at: string }>(
                "SELECT id, usage_limit_reset_at FROM threads WHERE usage_limit_auto_resume = 1 AND usage_limit_reset_at IS NOT NULL",
            );
            const result: RecoveryReport = {
                abortedTurns: staleTurns.length,
                recoveredThreads: staleThreads.length,
                cancelledInteractions: Number(cancelled.changes),
                scheduledAutoResumes: autoResumes.length,
            };
            const hasWork =
                result.abortedTurns > 0 ||
                result.recoveredThreads > 0 ||
                result.cancelledInteractions > 0;
            return { result, payload: result, skipPublish: !hasWork };
        });

        for (const r of this.s.all<{ id: string; usage_limit_reset_at: string }>(
            "SELECT id, usage_limit_reset_at FROM threads WHERE usage_limit_auto_resume = 1 AND usage_limit_reset_at IS NOT NULL",
        )) {
            this.runner.scheduleUsageLimitResume(r.id, r.usage_limit_reset_at);
        }
        this.syncAllIdleNativeSubagents();
        return report;
    }

    async close(): Promise<void> {
        this.runner.clearAllTimers();
        await this.liveRegistry.closeAll();
        this.unregisterTools?.();
    }

    /**
     * Invalidates live driver handles bound to `driverInstanceId` after credentials or profile
     * isolation settings change: evicts idle handles immediately and marks active turns for
     * handle reset on completion so subsequent turns respawn with fresh credentials.
     */
    async invalidateDriverHandles(driverInstanceId: string): Promise<number> {
        const liveIds = this.liveRegistry.listLiveThreadIds();
        let affected = 0;
        for (const threadId of liveIds) {
            const thread = this.s.getThread(threadId);
            if (!thread || thread.driverInstanceId !== driverInstanceId) continue;
            affected += 1;
            const evicted = await this.liveRegistry.evictThread(threadId);
            if (!evicted) {
                const live = this.liveRegistry.get(threadId);
                if (live) live.needsHandleReset = true;
            }
        }
        return affected;
    }

    // ─── Internal Helpers ───────────────────────────────────────────────────────

    private async tryLiveSteer(
        threadId: string,
        prompt: string,
        attachments: readonly AttachmentRef[] | undefined,
        deleteQueuedTurnId?: string,
    ): Promise<SteerResult | undefined> {
        const res = await this.runner.submitLiveSteer(threadId, {
            prompt,
            ...(attachments ? { attachments } : {}),
            ...(deleteQueuedTurnId ? { deleteQueuedTurnId } : {}),
        });
        return res
            ? { accepted: true, queued: false, ...(res.turn ? { turn: res.turn } : {}) }
            : undefined;
    }

    private async setSessionLifecycle(
        sessionId: string,
        lifecycle: SessionLifecycle,
        eventKind: string,
    ): Promise<Session> {
        this.s.requireSession(sessionId);
        await this.abortAndEvictSession(sessionId);
        const now = this.s.nowIso();
        return this.s.commitTx(eventKind, () => {
            const existing = this.s.requireSession(sessionId);
            this.s.run(
                "UPDATE sessions SET lifecycle = ?, revision = ?, updated_at = ? WHERE id = ?",
                lifecycle,
                existing.revision + 1,
                now,
                sessionId,
            );
            const updated = this.s.getSession(sessionId)!;
            return { result: updated, payload: { session: updated } };
        });
    }

    private async prepareBranchHandoff(
        sessionId: string,
        reason: "fork" | "sidechat",
        opts: {
            readonly threadId?: string;
            readonly fromSeq?: number;
            readonly driverInstanceId?: string;
            readonly model?: string;
            readonly signal?: AbortSignal;
        },
    ): Promise<{
        readonly sourceSession: Session;
        readonly sourceThread: Thread;
        readonly project: Project;
        readonly handoff: ContextHandoff;
        readonly driver: DriverInstanceConfig;
        readonly model?: string;
    }> {
        const sourceSession = this.s.requireSession(sessionId);
        const sourceThreadId = opts.threadId ?? sourceSession.activeThreadId;
        if (!sourceThreadId) throw new Error(`Session "${sessionId}" has no active thread`);
        const sourceThread = this.s.requireThread(sourceThreadId);
        const project = this.s.requireProject(sourceSession.projectId);
        const handoff = await buildContextHandoff({
            store: this.store,
            providers: this.providers,
            project,
            session: sourceSession,
            fromThread: sourceThread,
            fromPath: this.s.resolveThreadPath(sourceThread.id),
            reason,
            ...(opts.fromSeq !== undefined ? { explicitFromSeq: opts.fromSeq } : {}),
            handoffNotes: await this.collectHandoffNotes(project, sourceSession, sourceThread),
            ...(opts.signal ? { signal: opts.signal } : {}),
            now: this.s.nowIso(),
        });
        const driver = this.resolveDriverInstance(
            opts.driverInstanceId ?? sourceThread.driverInstanceId,
        );
        const model =
            opts.model ??
            (driver.id === sourceThread.driverInstanceId
                ? sourceThread.model
                : driver.models[0]?.id);
        return {
            sourceSession,
            sourceThread,
            project,
            handoff,
            driver,
            ...(model ? { model } : {}),
        };
    }

    private resolveTargetThread(callerThreadId: string, targetRef: string): Thread {
        const caller = this.s.requireThread(callerThreadId);
        const session = this.s.requireSession(caller.sessionId);
        const trimmed = targetRef.trim();
        if (!trimmed || trimmed === "." || trimmed === "self") return caller;
        if (trimmed === "parent" || trimmed === "..") {
            if (!caller.parentThreadId)
                throw new Error(`Thread "${caller.id}" has no parent thread`);
            const parent = this.s.requireThread(caller.parentThreadId);
            return parent.status === "frozen" && session.activeThreadId
                ? (this.s.getThread(session.activeThreadId) ?? parent)
                : parent;
        }
        if (trimmed === "main") {
            if (!session.activeThreadId)
                throw new Error(`Session "${session.id}" has no active main thread`);
            return this.s.requireThread(session.activeThreadId);
        }
        const byId = this.s.getThread(trimmed);
        if (byId) {
            if (byId.status === "frozen" && byId.role === "main" && session.activeThreadId) {
                const active = this.s.getThread(session.activeThreadId);
                if (active?.sessionId === byId.sessionId) return active;
            }
            return byId;
        }
        const callerPath = this.s.resolveThreadPath(caller.id);
        const resolvedPath = trimmed.startsWith("/")
            ? parseThreadPath(trimmed)
                ? trimmed
                : undefined
            : resolveRelativeAddress(callerPath, trimmed);
        const resolvedId = resolvedPath
            ? this.store.resolvePathToThreadId(resolvedPath)
            : undefined;
        if (resolvedId) return this.s.requireThread(resolvedId);
        throw new Error(`Unable to resolve agent target "${targetRef}" from "${callerPath}"`);
    }

    private async maybeWakeLiveParent(childThreadId: string): Promise<void> {
        if (this.wakeParentDisabled.has(childThreadId)) return;
        const child = this.s.getThread(childThreadId);
        if (!child || child.role !== "subagent" || !child.parentThreadId) return;
        const session = this.s.getSession(child.sessionId);
        if (!session) return;
        let parent = this.s.getThread(child.parentThreadId);
        if (parent?.status === "frozen" && session.activeThreadId)
            parent = this.s.getThread(session.activeThreadId);
        if (!parent || parent.status === "frozen" || parent.status === "terminated") return;
        const last = this.s.one<{ text: string }>(
            "SELECT text FROM items WHERE thread_id = ? AND kind = 'assistant_message' ORDER BY seq DESC LIMIT 1",
            child.id,
        );
        const snippet = last?.text ? truncateOutputHeadTail(last.text, 1_500).text : "Completed.";
        await this.sendMessage(parent.id, {
            prompt: `[Subagent ${this.s.resolveThreadPath(child.id)} completed]\n${snippet}`,
            mode: "followUp",
        }).catch(() => {});
    }

    private async createAndAwaitInteraction(
        threadId: string,
        req: DriverInteractionRequest,
        turnId?: string,
        signal?: AbortSignal,
    ): Promise<DriverInteractionResolution> {
        this.s.requireThread(threadId);
        const live = this.liveRegistry.get(threadId);
        const interactionId = newId("int");
        const now = this.s.nowIso();

        this.s.commitEvents(() => {
            this.s.run(
                `INSERT INTO interactions (id, thread_id, turn_id, kind, status, tool_name, tool_input_json, title, description, questions_json, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
                interactionId,
                threadId,
                turnId ?? live?.activeTurnId ?? null,
                req.kind,
                req.toolName ?? null,
                req.toolInput !== undefined ? JSON.stringify(req.toolInput) : null,
                req.title ?? null,
                req.description ?? null,
                req.questions ? JSON.stringify(req.questions) : null,
                now,
                now,
            );
            this.s.run(
                "UPDATE threads SET status = 'waiting', updated_at = ? WHERE id = ?",
                now,
                threadId,
            );
            const created = this.s.requireInteraction(interactionId);
            return {
                result: created,
                events: [
                    ev("interaction.created", { interaction: created }),
                    ev("thread.updated", { thread: this.s.getThread(threadId)! }),
                ],
            };
        });

        return new Promise<DriverInteractionResolution>((resolve) => {
            let settled = false;
            const finish = (res: DriverInteractionResolution) => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener("abort", onAbort);
                live?.pendingInteractions.delete(interactionId);
                resolve(res);
            };
            const onAbort = () => {
                this.cancelDbInteractions("id = ? AND status = 'pending'", [interactionId]);
                finish({ decision: "deny" });
            };
            if (signal?.aborted) {
                onAbort();
                return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
            live?.pendingInteractions.set(interactionId, {
                interactionId,
                resolve: finish,
                cancel: onAbort,
            });
        });
    }

    private cancelDbInteractions(whereSql: string, params: readonly string[]): void {
        const now = this.s.nowIso();
        this.s.commitEvents(() => {
            const pending = this.s.all<{ id: string }>(
                `SELECT id FROM interactions WHERE ${whereSql}`,
                ...params,
            );
            if (pending.length === 0) return { result: 0, events: [] };
            this.s.run(
                `UPDATE interactions SET status = 'cancelled', updated_at = ? WHERE ${whereSql}`,
                now,
                ...params,
            );
            return {
                result: pending.length,
                events: pending.map((r) =>
                    ev("interaction.cancelled", { interaction: this.s.requireInteraction(r.id) }),
                ),
            };
        });
    }

    private async ensureHostHandleForProjected(
        hostThreadId: string,
        signal?: AbortSignal,
    ): Promise<HarnessHandle> {
        const host = this.s.requireThread(hostThreadId);
        const session = this.s.requireSession(host.sessionId);
        const project = this.s.requireProject(session.projectId);
        const live = await this.liveRegistry.getOrCreate(
            await this.buildMcpScopeInput(project, session, host),
        );
        return this.liveRegistry.ensureHandle(live, (lt) =>
            this.openDriverHandle(lt, project, undefined, signal),
        );
    }

    private async openDriverHandle(
        live: LiveThread,
        project: Project,
        systemInstructions?: string,
        signal?: AbortSignal,
    ): Promise<HarnessHandle> {
        const t = this.s.requireThread(live.threadId);
        const owned = t.backing.kind === "owned" ? t.backing : undefined;
        const targetInstance = project.instance?.trim();
        let spawnProcess: DriverOpenOptions["spawnProcess"];
        if (this.workspace && targetInstance) {
            const isRemote = !this.workspace.pool.isLocalInstance(targetInstance);
            if (isRemote || (await this.workspace.pool.probe(signal))) {
                spawnProcess = this.workspace.pool.createProcessSpawner(targetInstance);
            }
        }
        return this.providers.openHandle(
            compactObject({
                driverInstanceId: t.driverInstanceId,
                threadId: t.id,
                sessionId: t.sessionId,
                cwd: t.workspaceOverride?.path ?? project.path,
                model: t.model,
                reasoningEffort: t.reasoningEffort,
                approvalProfile: owned?.approvalProfile ?? "workspace-auto",
                executionMode: owned?.executionMode ?? "local-hybrid",
                externalSessionId: owned?.externalSessionId,
                mcpBridgeUrl: this.mcpGateway.getBridgeUrl(),
                mcpToken: live.mcpScope.token,
                systemInstructions,
                toolExecutor:
                    t.driverKind === "native"
                        ? this.mcpGateway.createDriverToolExecutor(live.mcpScope.scopeId)
                        : undefined,
                spawnProcess,
                signal,
            }) as Omit<DriverOpenOptions, "instanceConfig"> & { readonly driverInstanceId: string },
        );
    }

    private async buildMcpScopeInput(
        project: Project,
        session: Session,
        thread: Thread,
    ): Promise<AllocateMcpScopeInput> {
        const isRemotePrimary = this.workspace
            ? !this.workspace.pool.isLocalInstance(project.instance)
            : project.instance !== "local";
        const hasAttached = Boolean(project.attachedEnvironments?.length);
        let hasRemote = isRemotePrimary || hasAttached;
        if (!hasRemote && this.workspace) {
            hasRemote = await this.workspace.pool
                .listInstances()
                .then((list) =>
                    list.some((i) => i.enabled && !this.workspace!.pool.isLocalInstance(i.name)),
                )
                .catch(() => false);
        }
        const owned = thread.backing.kind === "owned" ? thread.backing : undefined;
        return compactObject({
            threadId: thread.id,
            sessionId: session.id,
            projectId: project.id,
            driverKind: thread.driverKind,
            model: thread.model,
            supportsSearchTool: this.resolveSupportsSearchTool(
                thread.driverInstanceId,
                thread.model,
            ),
            executionMode: owned?.executionMode ?? "local-hybrid",
            approvalProfile: owned?.approvalProfile ?? "workspace-auto",
            boundary: thread.boundary,
            hasRemoteInstances: hasRemote,
            isRemotePrimaryWorkspace: isRemotePrimary,
            hasAttachedEnvironments: hasAttached,
            workspacePath: thread.workspaceOverride?.path ?? project.path,
        }) as AllocateMcpScopeInput;
    }

    async previewSystemPrompt(
        threadId: string,
        opts: { readonly prompt?: string; readonly driverInstanceId?: string } = {},
    ): Promise<{ readonly systemPrompt: string; readonly contextParts: readonly JsonObject[] }> {
        const thread = this.s.requireThread(threadId);
        const session = this.s.requireSession(thread.sessionId);
        const project = this.s.requireProject(session.projectId);
        const composed = await this.composeSystemPrompt(
            project,
            session,
            thread,
            opts.prompt ?? "",
            opts.driverInstanceId,
        );
        return {
            systemPrompt: composed.systemInstructions ?? "",
            contextParts: composed.contextParts,
        };
    }

    private async composeSystemPrompt(
        project: Project,
        session: Session,
        thread: Thread,
        prompt: string,
        driverInstanceId?: string,
    ): Promise<{
        readonly systemInstructions?: string;
        readonly contextParts: readonly JsonObject[];
        readonly skillAllowedTools?: readonly string[];
    }> {
        const driver = this.providers.getDriverInstance(
            driverInstanceId || thread.driverInstanceId,
        );
        const cfg = driver?.promptConfig;
        const disabled = new Set(cfg?.disabledSections ?? []);
        const contextParts: JsonObject[] = [];
        const push = (source: string, content?: string) => {
            const trimmed = content?.trim();
            if (trimmed) contextParts.push({ source, content: trimmed });
        };

        push("base", cfg?.basePrompt);
        if (!disabled.has("globalPrompt")) {
            push("global_settings", this.getContextPolicy().customInstructions);
        }
        if (!disabled.has("projectInstructions")) {
            push("project", project.instructions);
        }

        let skillAllowedTools: string[] | undefined;
        for (const c of this.contributors) {
            if (c.name === "memory" && disabled.has("memory")) continue;
            if (c.name === "skills" && disabled.has("skills")) continue;
            try {
                const res = await c.contribute({ project, session, thread, prompt });
                if (res?.systemInstruction?.trim()) {
                    const source = c.name === "channel_persona" ? "persona" : c.name;
                    push(source, res.systemInstruction);
                }
                if (res?.skillAllowedTools !== undefined) {
                    skillAllowedTools = skillAllowedTools
                        ? Array.from(new Set([...skillAllowedTools, ...res.skillAllowedTools]))
                        : [...res.skillAllowedTools];
                }
            } catch {
                // isolate contributor failures
            }
        }
        push("agent_appendix", cfg?.appendix);

        const systemInstructions = contextParts.map((x) => String(x.content)).join("\n\n");
        return {
            ...(systemInstructions ? { systemInstructions } : {}),
            contextParts,
            ...(skillAllowedTools !== undefined ? { skillAllowedTools } : {}),
        };
    }

    private async collectContextContributions(
        project: Project,
        session: Session,
        thread: Thread,
        prompt: string,
    ): Promise<{
        readonly systemInstructions?: string;
        readonly skillAllowedTools?: readonly string[];
    }> {
        const composed = await this.composeSystemPrompt(project, session, thread, prompt);
        return {
            ...(composed.systemInstructions
                ? { systemInstructions: composed.systemInstructions }
                : {}),
            ...(composed.skillAllowedTools !== undefined
                ? { skillAllowedTools: composed.skillAllowedTools }
                : {}),
        };
    }

    private async collectHandoffNotes(
        project: Project,
        session: Session,
        thread: Thread,
    ): Promise<string[]> {
        const notes: string[] = [];
        for (const c of this.contributors) {
            const note = await Promise.resolve(
                c.contribute({ project, session, thread, prompt: "" }),
            )
                .then((r) => r?.handoffNote?.trim())
                .catch(() => undefined);
            if (note) notes.push(note);
        }
        return notes;
    }

    private async abortAndEvictSession(sessionId: string): Promise<void> {
        for (const t of this.s.listThreads(sessionId)) {
            this.runner.clearTimerForThread(t.id);
            if (this.liveRegistry.get(t.id)?.activeTurnId)
                await this.abortThread(t.id).catch(() => {});
        }
        await this.liveRegistry.evictSessionThreads(sessionId);
    }

    private resolveSupportsSearchTool = (driverId: string, modelId?: string): boolean =>
        Boolean(
            modelId &&
            this.providers.getDriverInstance(driverId)?.models.find((m) => m.id === modelId)
                ?.supportsSearchTool === true,
        );

    private resolveModelContextWindow = (driverId: string, modelId?: string): number | undefined =>
        modelId
            ? this.providers.getDriverInstance(driverId)?.models.find((m) => m.id === modelId)
                  ?.contextWindow
            : undefined;

    private getContextPolicy(): ContextPolicyConfig {
        const stored = this.s.readGlobalSettings();
        const ov = this.resolveContextPolicyFn?.();
        const customInstructions = ov?.customInstructions ?? stored?.customInstructions;
        return {
            autoCompactThresholdPct:
                ov?.autoCompactThresholdPct ??
                stored?.autoCompactThresholdPct ??
                DEFAULT_CONTEXT_POLICY.autoCompactThresholdPct,
            autoHandoffOnCacheExpiry:
                ov?.autoHandoffOnCacheExpiry ??
                stored?.autoHandoffOnCacheExpiry ??
                DEFAULT_CONTEXT_POLICY.autoHandoffOnCacheExpiry,
            handoffMinTokens:
                ov?.handoffMinTokens ??
                stored?.handoffMinTokens ??
                DEFAULT_CONTEXT_POLICY.handoffMinTokens,
            defaultCacheTtlMinutes:
                ov?.defaultCacheTtlMinutes ??
                stored?.defaultCacheTtlMinutes ??
                DEFAULT_CONTEXT_POLICY.defaultCacheTtlMinutes,
            ...(customInstructions ? { customInstructions } : {}),
        };
    }

    private assertClearableThread(thread: Thread): void {
        if (thread.backing.kind === "projected") {
            throw new Error(`Cannot clear projected thread "${thread.id}"`);
        }
        if (thread.status === "frozen" || thread.status === "terminated") {
            throw new Error(`Cannot clear ${thread.status} thread "${thread.id}"`);
        }
    }

    private async generateCleanTitle(opts: {
        readonly thread?: Thread;
        readonly userText?: string;
        readonly assistantText?: string;
        readonly signal?: AbortSignal;
    }): Promise<string | undefined> {
        const parts: string[] = [];
        if (opts.userText?.trim()) parts.push(`User: ${opts.userText.trim().slice(0, 400)}`);
        if (opts.assistantText?.trim()) {
            parts.push(`Assistant: ${opts.assistantText.trim().slice(0, 400)}`);
        }
        if (parts.length === 0) return undefined;

        const titleInstructions = this.s.readGlobalSettings()?.titleInstructions?.trim();
        const fallbackTitle = (opts.userText ?? opts.assistantText ?? "")
            .replace(/\s+/gu, " ")
            .trim()
            .slice(0, 48);
        const timeoutSig = AbortSignal.timeout(15_000);
        const combinedSignal = opts.signal
            ? AbortSignal.any([opts.signal, timeoutSig])
            : timeoutSig;

        let generated = "";
        try {
            generated = await this.providers.completeText("thread_title", {
                prompt: parts.join("\n"),
                ...(titleInstructions ? { system: titleInstructions } : {}),
                ...(opts.thread ? { driverInstanceId: opts.thread.driverInstanceId } : {}),
                ...(opts.thread?.model ? { model: opts.thread.model } : {}),
                signal: combinedSignal,
            });
        } catch {
            generated = fallbackTitle;
        }
        const cleaned = (generated || fallbackTitle)
            .replace(/^["'`#\s]+|["'`\s]+$/gu, "")
            .replace(/\r?\n.*$/su, "")
            .trim()
            .slice(0, 60);
        return cleaned || undefined;
    }

    private scheduleAutoTitle(
        sessionId: string,
        threadId: string,
        prompt: string,
        reply: string,
    ): void {
        const settings = this.s.readGlobalSettings();
        if (settings?.autoTitle === false) return;
        const sess = this.s.getSession(sessionId);
        if (!sess || sess.titleLocked || sess.title !== "New Session") return;
        const thread = this.s.getThread(threadId);
        void this.generateCleanTitle({
            ...(thread ? { thread } : {}),
            userText: prompt,
            assistantText: reply,
        })
            .then((cleaned) => {
                if (!cleaned) return;
                const cur = this.s.getSession(sessionId);
                if (!cur || cur.titleLocked || cur.title !== "New Session") return;
                this.s.commitEvents(() => {
                    const now = this.s.nowIso();
                    this.s.run(
                        "UPDATE sessions SET title = ?, revision = ?, updated_at = ? WHERE id = ?",
                        cleaned,
                        cur.revision + 1,
                        now,
                        sessionId,
                    );
                    const updated = this.s.requireSession(sessionId);
                    return {
                        result: updated,
                        events: [ev("session.updated", { session: updated })],
                    };
                });
            })
            .catch(() => {});
    }

    private resolveDriverInstance(preferredId?: string): DriverInstanceConfig {
        if (preferredId) {
            const found = this.providers.getDriverInstance(preferredId);
            if (!found) throw new Error(`Driver instance "${preferredId}" not found`);
            if (!found.enabled) throw new Error(`Driver instance "${preferredId}" is disabled`);
            return found;
        }
        const first = this.providers.listDrivers().find((d) => d.enabled);
        if (!first) throw new Error("No enabled driver instance is configured");
        return first;
    }
}
