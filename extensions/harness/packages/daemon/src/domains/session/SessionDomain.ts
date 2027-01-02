import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";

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
    type ToolCallItem,
    type Turn,
    type TurnOrigin,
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

import type { ChangeBus, DomainEventSpec, PendingEffects, Store } from "../../base/index.js";
import type {
    AllocateMcpScopeInput,
    McpGateway,
    PermissionRuleResolver,
} from "../../gateways/mcp/McpGateway.js";
import type { McpScope } from "../../gateways/mcp/ToolRegistry.js";
import type { ProviderDomain } from "../provider/ProviderDomain.js";
import type { WorkspaceDomain } from "../workspace/WorkspaceDomain.js";
import { attemptUsageLimitFailover } from "./AccountFailover.js";
import { BackgroundPrewarm, type BackgroundPrewarmOptions } from "./BackgroundPrewarm.js";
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
const MAX_TRACKED_THREAD_STATE = 1024;
const INSPECT_DEFAULT_MAX_CHARS = 16_000;
const INSPECT_MIN_MAX_CHARS = 1_000;
const INSPECT_MAX_MAX_CHARS = 32_000;
const INSPECT_EXPORT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const DIALOGUE_ITEM_KINDS = [
    "user_message",
    "assistant_message",
    "compaction",
    "handoff",
    "error",
] as const;

function itemTextSize(item: StepItem): number {
    return JSON.stringify(item).length;
}

function capOversizedItem(item: StepItem, maxChars: number): StepItem {
    if ("text" in item && typeof item.text === "string" && item.text.length > maxChars) {
        return { ...item, text: `${item.text.slice(0, maxChars)}\n...[truncated]` } as StepItem;
    }
    if (
        item.kind === "tool_result" &&
        typeof item.output === "string" &&
        item.output.length > maxChars
    ) {
        return { ...item, output: item.output.slice(0, maxChars), truncated: true };
    }
    return item;
}

function renderItemMarkdown(item: StepItem): string {
    const header = `### [${item.seq}] ${item.kind} (${item.createdAt})`;
    if ("text" in item && typeof item.text === "string") {
        return `${header}\n\n${item.text}\n`;
    }
    if (item.kind === "tool_call") {
        return `${header}\n\n- tool: \`${item.toolName}\` (args omitted in read-only export)\n`;
    }
    if (item.kind === "tool_result") {
        return `${header}\n\n- [tool_result output omitted in read-only export]\n`;
    }
    return `${header}\n\n- [${item.kind}]\n`;
}

function pruneExpiredExports(dir: string, nowMs: number): void {
    try {
        for (const name of readdirSync(dir)) {
            if (!name.endsWith(".md")) continue;
            const p = resolve(dir, name);
            if (!p.startsWith(resolve(dir) + sep)) continue;
            try {
                const st = lstatSync(p);
                if (!st.isFile()) continue;
                if (nowMs - st.mtimeMs > INSPECT_EXPORT_TTL_MS) unlinkSync(p);
            } catch {
                // ignore per-file cleanup errors
            }
        }
    } catch {
        // ignore if dir does not exist yet
    }
}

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
    readonly pendingEffects?: PendingEffects;
    readonly exportDir?: string;
    readonly registerExportAttachment?: (input: {
        readonly name: string;
        readonly mimeType: string;
        readonly data: Uint8Array;
        readonly ownerSessionId?: string;
    }) => Promise<AttachmentRef>;
    readonly onArchiveThreadTail?: (threadId: string, summaryHint?: string) => void;
    readonly onInvalidateThreadHistory?: (
        threadId: string,
        afterSeq: number,
        nowIso: string,
    ) => void;
    readonly isRollbackBlocked?: (sessionId: string) => string | undefined;
    readonly contributors?: readonly ContextContributor[];
    readonly resolveContextPolicy?: () => Partial<ContextPolicyConfig>;
    readonly resolveAttachmentPath?: (
        attachmentId: string,
        scope: { readonly sessionId: string; readonly memoryScopeId?: string },
    ) => string | undefined;
    readonly resolvePermissionRules?: PermissionRuleResolver;
    readonly liveRegistryOptions?: Partial<
        Pick<
            LiveRegistryOptions,
            "maxLiveThreads" | "idleTimeoutMs" | "sweepIntervalMs" | "keepAwake"
        >
    >;
    readonly projectedBindTimeoutMs?: number;
    readonly prewarmOptions?: BackgroundPrewarmOptions;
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
    readonly memoryScopeId?: string;
    readonly profileId?: string;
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
    readonly origin?: TurnOrigin;
    readonly mode?: InteractMode;
    readonly idempotencyKey?: string;
}

export interface SteerInput {
    readonly prompt: string;
    readonly attachments?: readonly AttachmentRef[];
    readonly origin?: TurnOrigin;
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
    readonly origin?: TurnOrigin;
    readonly attachments?: readonly AttachmentRef[];
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly boundary?: CapabilityBoundary;
    readonly spawnedBy?: { readonly turnId: string; readonly callId?: string };
    readonly wakeParent?: boolean;
    readonly isolateWorktree?: boolean;
    readonly role?: "subagent" | "automation";
    readonly rootSegment?: string;
}

export interface AgentInspectEraSummary {
    readonly threadId: string;
    readonly status: ThreadStatus;
    readonly createdAt: string;
    readonly minSeq: number | null;
    readonly maxSeq: number | null;
}

export interface AgentInspectArtifact {
    readonly attachmentId: string;
    readonly path: string;
    readonly instance: "local";
    readonly bytes: number;
    readonly itemCount: number;
    readonly fromSeq: number;
    readonly toSeq: number;
    readonly expiresAt: string;
}

export interface AgentInspectResult {
    readonly thread: Thread;
    readonly path: string;
    readonly eras?: readonly AgentInspectEraSummary[];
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
    readonly truncated?: boolean;
    readonly nextFromSeq?: number | null;
    readonly artifact?: AgentInspectArtifact;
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
    readonly prewarm: BackgroundPrewarm;

    private readonly pendingEffects?: PendingEffects;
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
    private readonly exportDir?: string;
    private readonly registerExportAttachment?: SessionDomainOptions["registerExportAttachment"];
    private readonly onInvalidateThreadHistory?: SessionDomainOptions["onInvalidateThreadHistory"];

    constructor(options: SessionDomainOptions) {
        this.store = options.store;
        this.bus = options.bus;
        this.providers = options.providers;
        this.mcpGateway = options.mcpGateway;
        this.workspace = options.workspace;
        this.pendingEffects = options.pendingEffects;
        this.exportDir = options.exportDir;
        this.registerExportAttachment = options.registerExportAttachment;
        this.onInvalidateThreadHistory = options.onInvalidateThreadHistory;
        if (options.contributors) this.contributors.push(...options.contributors);
        this.resolveContextPolicyFn = options.resolveContextPolicy;
        this.resolvePermissionRulesFn = options.resolvePermissionRules;

        this.s = new SessionStore(options.store, options.bus, options.now ?? (() => new Date()));
        this.liveRegistry = new LiveRegistry({
            mcpGateway: this.mcpGateway,
            countQueuedTurns: this.s.countQueuedTurns,
            countRunningProjectedChildren: this.s.countRunningProjectedChildren,
            countAllRunningProjected: this.s.countAllRunningProjected,
            hasActiveListeningPorts: (live) => this.hasActivePortsForLiveThread(live),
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

        this.prewarm = new BackgroundPrewarm(
            {
                s: this.s,
                providers: this.providers,
                collectHandoffNotes: (p, sess, th) => this.collectHandoffNotes(p, sess, th),
                resolveModelContextWindow: (dId, mId) => this.resolveModelContextWindow(dId, mId),
            },
            options.prewarmOptions,
        );

        this.eraHandoff = new EraHandoffController({
            s: this.s,
            bus: this.bus,
            providers: this.providers,
            liveRegistry: this.liveRegistry,
            prewarm: this.prewarm,
            ...(this.workspace ? { workspace: this.workspace } : {}),
            resolveDriverInstance: (id) => this.resolveDriverInstance(id),
            collectHandoffNotes: (p, sess, th) => this.collectHandoffNotes(p, sess, th),
            abortThread: (id) => this.abortThread(id),
            ...(options.onArchiveThreadTail
                ? { onArchiveThreadTail: options.onArchiveThreadTail }
                : {}),
            ...(options.onInvalidateThreadHistory
                ? { onInvalidateThreadHistory: options.onInvalidateThreadHistory }
                : {}),
            ...(options.isRollbackBlocked ? { isRollbackBlocked: options.isRollbackBlocked } : {}),
        });

        this.runner = new TurnRunner({
            s: this.s,
            bus: this.bus,
            mcpGateway: this.mcpGateway,
            liveRegistry: this.liveRegistry,
            projectedSync: this.projectedSync,
            prewarm: this.prewarm,
            ...(this.workspace ? { workspace: this.workspace } : {}),
            ...(this.pendingEffects ? { pendingEffects: this.pendingEffects } : {}),
            getContextPolicy: () => this.getContextPolicy(),
            ...(options.resolveAttachmentPath
                ? { resolveAttachmentPath: options.resolveAttachmentPath }
                : {}),
            resolveModelContextWindow: (dId, mId) => this.resolveModelContextWindow(dId, mId),
            buildMcpScopeInput: (p, sess, th) => this.buildMcpScopeInput(p, sess, th),
            openDriverHandle: (lt, p, sys, sig) => this.openDriverHandle(lt, p, sys, sig),
            collectContextContributions: (p, sess, th, prompt, origin) =>
                this.collectContextContributions(p, sess, th, prompt, origin),
            createAndAwaitInteraction: (tid, req, turnId, sig) =>
                this.createAndAwaitInteraction(tid, req, turnId, sig),
            materializePendingSwitch: (sid) => this.eraHandoff.materializePendingSwitch(sid),
            maybeWakeLiveParent: (cid) => this.maybeWakeLiveParent(cid),
            attemptUsageLimitFailover: (input) =>
                attemptUsageLimitFailover(
                    {
                        s: this.s,
                        providers: this.providers,
                        switchDriver: (sid, drvId, mdl) => this.switchDriver(sid, drvId, mdl),
                        materializePendingSwitch: (sid) =>
                            this.eraHandoff.materializePendingSwitch(sid),
                        redispatchTurn: (tid, req) => this.runner.dispatchOrQueueTurn(tid, req),
                    },
                    input,
                ),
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

        return this.s.commitTx("session.created", () => {
            if (input.idempotencyKey) {
                const cached = this.s.getIdempotentResult<SessionWithMainThread>(
                    input.idempotencyKey,
                    "sessions.create",
                );
                if (cached) return { result: cached, payload: null, skipPublish: true };
            }
            const sid = this.s.allocateUniqueSid();
            const threadId = newId("thr");
            const resolvedMemoryScopeId =
                input.memoryScopeId === "auto:session"
                    ? `session:${sid}`
                    : input.memoryScopeId?.trim() || null;
            this.s.run(
                `INSERT INTO sessions (id, project_id, active_thread_id, memory_scope_id, profile_id, title, title_locked, lifecycle, revision, created_at, updated_at)
                 VALUES (?, ?, NULL, ?, ?, ?, ?, 'alive', 1, ?, ?)`,
                sid,
                project.id,
                resolvedMemoryScopeId,
                input.profileId?.trim() || null,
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

    /**
     * Ensure a Bot session owns a dedicated session-bound memory scope (`session:<sessionId>`),
     * decoupling its active & passive memory from project/global scopes.
     */
    ensureSessionMemoryScope(sessionId: string): string | undefined {
        const cur = this.s.getSession(sessionId);
        if (!cur) return undefined;
        if (cur.memoryScopeId?.trim()) return cur.memoryScopeId.trim();
        const scopeId = `session:${sessionId}`;
        this.s.commitTx("session.updated", () => {
            const now = this.s.nowIso();
            this.s.run(
                "UPDATE sessions SET memory_scope_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
                scopeId,
                now,
                sessionId,
            );
            const updated = this.s.getSession(sessionId)!;
            return { result: updated, payload: { session: updated } };
        });
        if (cur.activeThreadId) {
            const live = this.liveRegistry.get(cur.activeThreadId);
            if (live?.mcpScope) {
                this.mcpGateway.updateScope(live.mcpScope.scopeId, { memoryScopeId: scopeId });
            }
        }
        return scopeId;
    }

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
        return this.updateSession(sessionId, { title, titleLocked: true });
    }

    updateSession(
        sessionId: string,
        patch: { readonly title?: string; readonly titleLocked?: boolean },
    ): Session {
        const cleanTitle = patch.title !== undefined ? patch.title.trim() : undefined;
        if (patch.title !== undefined && !cleanTitle) {
            throw new Error("Session title must not be empty");
        }
        const now = this.s.nowIso();
        return this.s.commitTx("session.updated", () => {
            const existing = this.s.requireSession(sessionId);
            const nextTitle = cleanTitle ?? existing.title;
            const nextLocked =
                patch.titleLocked !== undefined
                    ? patch.titleLocked
                    : cleanTitle !== undefined
                      ? true
                      : Boolean(existing.titleLocked);
            if (nextTitle === existing.title && nextLocked === Boolean(existing.titleLocked)) {
                return { result: existing, payload: null, skipPublish: true };
            }
            this.s.run(
                "UPDATE sessions SET title = ?, title_locked = ?, revision = ?, updated_at = ? WHERE id = ?",
                nextTitle,
                nextLocked ? 1 : 0,
                existing.revision + 1,
                now,
                sessionId,
            );
            const updated = this.s.getSession(sessionId)!;
            return { result: updated, payload: { session: updated } };
        });
    }

    async cancelPendingSwitch(sessionId: string): Promise<Session> {
        const session = this.s.requireSession(sessionId);
        if (!session.pendingSwitch) return session;
        const main = session.activeThreadId ? this.s.getThread(session.activeThreadId) : undefined;
        if (main) return this.switchDriver(sessionId, main.driverInstanceId);
        const now = this.s.nowIso();
        return this.s.commitTx("session.updated", () => {
            const cur = this.s.requireSession(sessionId);
            if (!cur.pendingSwitch) return { result: cur, payload: null, skipPublish: true };
            this.s.run(
                "UPDATE sessions SET pending_switch_json = NULL, revision = ?, updated_at = ? WHERE id = ?",
                cur.revision + 1,
                now,
                sessionId,
            );
            const fresh = this.s.getSession(sessionId)!;
            return { result: fresh, payload: { session: fresh } };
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

    private enqueueWorktreeRemovals(
        worktreeIds: readonly string[],
        callerSessionId?: string,
    ): void {
        if (!this.pendingEffects) return;
        for (const worktreeId of worktreeIds) {
            this.pendingEffects.enqueue("worktree.remove", {
                worktreeId,
                ...(callerSessionId ? { callerSessionId } : {}),
                force: true,
                deleteBranch: true,
                skipIfProtected: true,
            });
        }
    }

    async settleSession(sessionId: string): Promise<Session> {
        const settled = await this.setSessionLifecycle(sessionId, "settled", "session.settled", {
            freezeThreads: true,
        });
        if (this.workspace) {
            if (this.pendingEffects) {
                this.enqueueWorktreeRemovals(
                    this.workspace.listWorktrees({ sessionId }).map((w) => w.id),
                    sessionId,
                );
                await this.pendingEffects.drain().catch(() => {});
            } else {
                await this.workspace
                    .cleanupSessionWorktrees(sessionId, { force: true, deleteBranch: true })
                    .catch(() => {});
            }
        }
        return settled;
    }

    archiveSession = (sessionId: string) =>
        this.setSessionLifecycle(sessionId, "archived", "session.archived");

    async deleteSession(sessionId: string): Promise<boolean> {
        const existing = this.s.getSession(sessionId);
        if (!existing) return false;
        for (const t of this.s.listThreads(sessionId)) {
            this.prewarm.invalidate(t.id);
            this.cleanupThreadState(t.id);
        }
        await this.abortAndEvictSession(sessionId);
        // Capture worktree IDs BEFORE deleting session rows (ON DELETE SET NULL clears session_id)
        const capturedWorktreeIds = this.workspace
            ? this.workspace.listWorktrees({ sessionId }).map((w) => w.id)
            : [];
        const deleted = this.s.commitTx("session.deleted", () => {
            const info = this.s.run("DELETE FROM sessions WHERE id = ?", sessionId);
            if (info.changes === 0) return { result: false, payload: null, skipPublish: true };
            this.enqueueWorktreeRemovals(capturedWorktreeIds);
            return { result: true, payload: { sessionId, projectId: existing.projectId } };
        });
        if (deleted && this.workspace && capturedWorktreeIds.length > 0) {
            if (this.pendingEffects) {
                await this.pendingEffects.drain().catch(() => {});
            } else {
                for (const wtId of capturedWorktreeIds) {
                    await this.workspace
                        .removeWorktree(wtId, {
                            force: true,
                            deleteBranch: true,
                            skipIfProtected: true,
                        })
                        .catch(() => {});
                }
            }
        }
        return deleted;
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
            // NEVER copy parent's externalSessionId (e.g. Codex concurrent writer crash)
            if (forkedExtId && forkedExtId === sourceThread.backing.externalSessionId) {
                forkedExtId = undefined;
            }
        }

        const now = this.s.nowIso();
        const newSid = this.s.allocateUniqueSid();
        const newThreadId = newId("thr");
        const forkedMemoryScopeId = sourceSession.memoryScopeId?.startsWith("session:")
            ? `session:${newSid}`
            : (sourceSession.memoryScopeId ?? null);
        return this.s.commitEvents(() => {
            this.s.run(
                `INSERT INTO sessions (id, project_id, active_thread_id, memory_scope_id, profile_id, title, title_locked, lifecycle, forked_from_json, revision, created_at, updated_at)
                 VALUES (?, ?, NULL, ?, ?, ?, 0, 'alive', ?, 1, ?, ?)`,
                newSid,
                project.id,
                forkedMemoryScopeId,
                sourceSession.profileId ?? null,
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
                    handoffPending: !forkedExtId,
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
        this.prewarm.invalidate(threadId);
        this.cleanupThreadState(threadId);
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
    getTurn = (id: string) => this.s.getTurn(id);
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
        this.idleNativeSyncAt.delete(threadId);
        if (this.idleNativeSyncAt.size >= MAX_TRACKED_THREAD_STATE) {
            const oldest = this.idleNativeSyncAt.keys().next().value;
            if (oldest !== undefined) this.idleNativeSyncAt.delete(oldest);
        }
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
                if (
                    live?.activeTurnId !== undefined ||
                    this.liveRegistry.getBusy(threadId) !== "idle" ||
                    thread.status === "running"
                ) {
                    throw new Error(`Thread "${threadId}" is busy; try clearing again`);
                }
                this.runner.clearTimerForThread(threadId);
                this.prewarm.invalidate(threadId);

                if (live) {
                    live.activeAbort?.abort();
                    live.cancelAllPendingInteractions();
                    live.activeToolIds.clear();
                    live.needsHandleReset = true;
                }

                const now = this.s.nowIso();
                const cleared = this.s.commitEvents(() => {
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
                        "UPDATE threads SET history_version = history_version + 1 WHERE id = ?",
                        threadId,
                    );
                    const fresh = this.s.patchThread(
                        threadId,
                        {
                            status: "idle",
                            backing: nextBacking,
                            handoff: null,
                            handoffPending: false,
                            context: null,
                            planSteps: null,
                            suggestedPrompt: null,
                            activeTool: null,
                            usageLimitResetAt: null,
                            restartNote: null,
                            activeSince: null,
                            elapsedMs: 0,
                        },
                        { now },
                    )!;
                    events.push(ev("thread.cleared", { thread: fresh }));
                    return { result: fresh, events };
                });
                this.onInvalidateThreadHistory?.(threadId, 0, now);
                return cleared;
            }),
        );
    }

    async readThreadTranscript(
        threadId: string,
        opts: {
            readonly beforeSeq?: number;
            readonly fromSeq?: number;
            readonly toSeq?: number;
            readonly kinds?: readonly string[];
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
            compactObject({
                beforeSeq: opts.beforeSeq,
                fromSeq: opts.fromSeq,
                toSeq: opts.toSeq,
                kinds: opts.kinds,
                limit: opts.limit,
            }),
        );
        let turns: Turn[];
        if (opts.beforeSeq !== undefined) {
            const turnIds = new Set<string>();
            for (const item of page.items) {
                if (item.turnId) turnIds.add(item.turnId);
            }
            turns = turnIds.size > 0 ? this.s.listTurnsByIds(Array.from(turnIds)) : [];
        } else {
            turns = this.s.listTurns(threadId);
        }
        return {
            threadId,
            items: previewTranscriptItems(page.items),
            turns,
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
            const projectedResult: SendMessageResult = {
                sessionId: session.id,
                threadId: initial.id,
                turn: {
                    id: newId("trn"),
                    threadId: initial.id,
                    state: "completed",
                    prompt: input.prompt,
                    ...(input.attachments?.length ? { attachments: [...input.attachments] } : {}),
                    ...(input.origin ? { origin: input.origin } : {}),
                    createdAt: now,
                    completedAt: now,
                },
                queued: false,
            };
            if (input.idempotencyKey) {
                this.s.saveIdempotentResult(input.idempotencyKey, "threads.send", projectedResult);
            }
            return projectedResult;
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
                    ...(input.origin ? { origin: input.origin } : {}),
                });
                const turn =
                    steerRes.turn ??
                    (liveNow?.activeTurnId ? this.s.getTurn(liveNow.activeTurnId) : undefined);
                if (turn) {
                    const steerResult: SendMessageResult = {
                        sessionId: session.id,
                        threadId: target.id,
                        turn,
                        queued: steerRes.queued,
                    };
                    if (input.idempotencyKey) {
                        this.s.saveIdempotentResult(
                            input.idempotencyKey,
                            "threads.send",
                            steerResult,
                        );
                    }
                    return steerResult;
                }
            }
            return this.liveRegistry.threadMutex.run(
                target.id,
                async () =>
                    this.s.enqueueTurnIdempotent<SendMessageResult>({
                        threadId: target.id,
                        prompt: input.prompt,
                        attachments: input.attachments,
                        ...(input.origin ? { origin: input.origin } : {}),
                        idempotencyKey: input.idempotencyKey,
                        idempotencyMethod: "threads.send",
                        buildResult: (turn) => ({
                            sessionId: session.id,
                            threadId: target.id,
                            turn,
                            queued: true,
                        }),
                    }).result,
            );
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
            ...(input.origin ? { origin: input.origin } : {}),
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
        const steered = await this.tryLiveSteer(
            threadId,
            input.prompt,
            input.attachments,
            undefined,
            input.origin,
        );
        if (steered) return steered;

        const queuedTurn = this.s.enqueueTurn(threadId, input.prompt, input.attachments, {
            ...(input.origin ? { origin: input.origin } : {}),
        });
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
                turn.origin,
            );
            if (steered) return steered;
            await this.abortThread(turn.threadId);
            await this.runner.drainNextQueuedTurn(turn.threadId, turnId);
            return { accepted: false, queued: false, turn: this.s.getTurn(turnId) ?? turn };
        }
        this.cancelQueuedTurn(turnId);
        return this.sendMessage(turn.threadId, {
            prompt: turn.prompt,
            ...(turn.attachments ? { attachments: turn.attachments } : {}),
            ...(turn.origin ? { origin: turn.origin } : {}),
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
            const t = this.s.patchThread(threadId, { model: clean }, { now })!;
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
            const t = this.s.patchThread(
                threadId,
                { reasoningEffort: reasoningEffort ?? null },
                { now },
            )!;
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

    async setThreadConfig(
        threadId: string,
        patch: {
            readonly model?: string;
            readonly reasoningEffort?: ReasoningEffort;
            readonly approvalProfile?: ApprovalProfile;
            readonly executionMode?: ExecutionMode;
        },
    ): Promise<Thread> {
        let thread = this.s.requireThread(threadId);
        if (patch.model) thread = await this.switchModel(threadId, patch.model);
        if (patch.reasoningEffort) {
            thread = await this.switchReasoning(threadId, patch.reasoningEffort);
        }
        if ((patch.approvalProfile || patch.executionMode) && thread.backing.kind === "owned") {
            const now = this.s.nowIso();
            thread = this.s.commitTx("thread.updated", () => {
                const cur = this.s.requireThread(threadId);
                if (cur.backing.kind !== "owned") {
                    return { result: cur, payload: null, skipPublish: true };
                }
                const nextBacking = {
                    ...cur.backing,
                    ...(patch.approvalProfile ? { approvalProfile: patch.approvalProfile } : {}),
                    ...(patch.executionMode ? { executionMode: patch.executionMode } : {}),
                };
                const fresh = this.s.patchThread(threadId, { backing: nextBacking }, { now })!;
                return { result: fresh, payload: { thread: fresh } };
            });
            const live = this.liveRegistry.get(threadId);
            if (live) {
                this.mcpGateway.updateScope(
                    live.mcpScope.scopeId,
                    compactObject({
                        approvalProfile: patch.approvalProfile,
                        executionMode: patch.executionMode,
                    }),
                );
                if (patch.approvalProfile) {
                    await live.handle
                        ?.setConfig?.({ approvalProfile: patch.approvalProfile })
                        .catch(() => {});
                }
            }
        }
        return thread;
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
                const updatedThread = this.s.patchThread(
                    thread.id,
                    { status: nextStatus },
                    { now, bumpRevision: false },
                )!;
                events.push(ev("thread.updated", { thread: updatedThread }));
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
        const parentLive = this.liveRegistry.get(parentThreadId);
        const parentLiveScope = parentLive
            ? this.mcpGateway.getScope(parentLive.mcpScope.scopeId)
            : undefined;
        const effectiveParentBoundary = parentLiveScope?.boundary ?? parent.boundary;
        if (
            effectiveParentBoundary?.maxDepth !== undefined &&
            effectiveParentBoundary.maxDepth <= 0
        ) {
            throw new Error("Capability boundary maxDepth reached; cannot spawn deeper subagent");
        }
        const boundary = attenuateBoundary(effectiveParentBoundary, input.boundary);
        const inheritedBacking = inheritOwnedBacking(parent);
        const childBacking =
            parentLiveScope && inheritedBacking.kind === "owned"
                ? {
                      ...inheritedBacking,
                      executionMode: parentLiveScope.executionMode,
                      approvalProfile: parentLiveScope.approvalProfile,
                  }
                : inheritedBacking;
        const driver = this.resolveDriverInstance(
            input.driverInstanceId ?? parent.driverInstanceId,
        );
        const model =
            input.model ??
            (driver.id === parent.driverInstanceId ? parent.model : driver.models[0]?.id);
        const role = input.role ?? "subagent";

        const createdWt =
            input.isolateWorktree && this.workspace
                ? await (() => {
                      const project = this.s.requireProject(session.projectId);
                      return this.workspace!.createWorktree(
                          compactObject({
                              projectId: project.id,
                              sessionId: session.id,
                              repoTarget: compactObject({
                                  instance: project.instance,
                                  path: project.path,
                                  attachedEnvironments: project.attachedEnvironments,
                              }),
                              baseRef: project.worktreePolicy?.baseRef,
                              policy: project.worktreePolicy,
                          }) as Parameters<WorkspaceDomain["createWorktree"]>[0],
                      );
                  })()
                : undefined;

        let created: Thread;
        try {
            created = await this.liveRegistry.sessionMutex.run(session.id, async () => {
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
                            backing: childBacking,
                            driverInstanceId: driver.id,
                            driverKind: driver.kind,
                            model,
                            reasoningEffort: input.reasoningEffort ?? parent.reasoningEffort,
                            workspaceOverride: createdWt
                                ? {
                                      path: createdWt.worktree.path,
                                      branch: createdWt.worktree.branch,
                                      ownedByHarness: false,
                                  }
                                : parent.workspaceOverride
                                  ? { ...parent.workspaceOverride, ownedByHarness: false }
                                  : undefined,
                            boundary,
                            createdAt: now,
                        }) as InsertThreadRowInput,
                    );
                    if (createdWt) {
                        this.s.run(
                            "UPDATE worktrees SET thread_id = ? WHERE id = ?",
                            threadId,
                            createdWt.worktree.id,
                        );
                    }
                    const thread = this.s.getThread(threadId)!;
                    return { result: thread, payload: { thread } };
                });
            });
        } catch (err) {
            if (createdWt && this.workspace) {
                await this.workspace
                    .removeWorktree(createdWt.worktree.id, { force: true, deleteBranch: true })
                    .catch(() => {});
            }
            throw err;
        }

        if (input.wakeParent === false || role === "automation") {
            if (this.wakeParentDisabled.size >= MAX_TRACKED_THREAD_STATE) {
                const oldest = this.wakeParentDisabled.values().next().value;
                if (oldest !== undefined) this.wakeParentDisabled.delete(oldest);
            }
            this.wakeParentDisabled.add(created.id);
        }
        const path = this.s.resolveThreadPath(created.id);
        const parentTurnId =
            this.liveRegistry.get(parent.id)?.activeTurnId ?? this.s.getLatestTurn(parent.id)?.id;
        const parentOrigin =
            input.origin ?? (parentTurnId ? this.s.getTurn(parentTurnId)?.origin : undefined);
        const inheritedOrigin: TurnOrigin | undefined = parentOrigin
            ? {
                  ...parentOrigin,
                  ...(parentTurnId ? { parentTurnId } : {}),
              }
            : undefined;
        const turn = input.prompt?.trim()
            ? (
                  await this.sendMessage(created.id, {
                      prompt: input.prompt,
                      ...(input.attachments ? { attachments: input.attachments } : {}),
                      ...(inheritedOrigin ? { origin: inheritedOrigin } : {}),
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
            readonly view?: "all" | "dialogue";
            readonly fromSeq?: number;
            readonly toSeq?: number;
            readonly expectedFirstItemId?: string;
            readonly expectedLastItemId?: string;
            readonly beforeSeq?: number;
            readonly limit?: number;
            readonly maxChars?: number;
            readonly exportToMd?: boolean;
            readonly signal?: AbortSignal;
        } = {},
    ): Promise<AgentInspectResult> {
        const target = this.resolveTargetThread(callerThreadId, targetRef ?? ".", {
            allowFrozen: true,
        });
        const all = this.s.listThreads(target.sessionId);
        const byId = new Map(all.map((t) => [t.id, t] as const));
        const seqBounds = new Map(
            (
                this.store
                    .stmt(
                        "SELECT i.thread_id, MIN(i.seq) AS min_seq, MAX(i.seq) AS max_seq FROM items i JOIN threads t ON t.id = i.thread_id WHERE t.session_id = ? GROUP BY i.thread_id",
                    )
                    .all(target.sessionId) as {
                    thread_id: string;
                    min_seq: number | null;
                    max_seq: number | null;
                }[]
            ).map((r) => [r.thread_id, r] as const),
        );
        const eras: AgentInspectEraSummary[] = all
            .filter((t) => t.role === "main")
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
            .map((t) => {
                const bounds = seqBounds.get(t.id);
                return {
                    threadId: t.id,
                    status: t.status,
                    createdAt: t.createdAt,
                    minSeq: bounds?.min_seq != null ? Number(bounds.min_seq) : null,
                    maxSeq: bounds?.max_seq != null ? Number(bounds.max_seq) : null,
                };
            });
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
        const needItems = Boolean(opts.includeItems || opts.exportToMd);
        let items: StepItem[] | undefined;
        let truncated: boolean | undefined;
        let nextFromSeq: number | null | undefined;
        let artifact: AgentInspectArtifact | undefined;

        if (opts.expectedFirstItemId) {
            const actualFirst = this.store
                .stmt(
                    opts.fromSeq !== undefined
                        ? "SELECT id FROM items WHERE thread_id = ? AND seq = ?"
                        : "SELECT id FROM items WHERE thread_id = ? AND id = ?",
                )
                .get(
                    target.id,
                    opts.fromSeq !== undefined ? opts.fromSeq : opts.expectedFirstItemId,
                ) as { id?: string } | undefined;
            if (!actualFirst || actualFirst.id !== opts.expectedFirstItemId) {
                throw new Error(
                    "Anchor mismatch: firstItemId no longer matches thread history (likely rolled back or cleared).",
                );
            }
        }
        if (opts.expectedLastItemId) {
            const actualLast = this.store
                .stmt(
                    opts.toSeq !== undefined
                        ? "SELECT id FROM items WHERE thread_id = ? AND seq = ?"
                        : "SELECT id FROM items WHERE thread_id = ? AND id = ?",
                )
                .get(target.id, opts.toSeq !== undefined ? opts.toSeq : opts.expectedLastItemId) as
                { id?: string } | undefined;
            if (!actualLast || actualLast.id !== opts.expectedLastItemId) {
                throw new Error(
                    "Anchor mismatch: lastItemId no longer matches thread history (likely rolled back or cleared).",
                );
            }
        }

        if (needItems) {
            const limit = Math.max(1, Math.min(100, Math.trunc(opts.limit ?? 30)));
            const view = opts.view === "dialogue" ? "dialogue" : "all";
            const queryLimit = opts.exportToMd ? Math.max(limit, 500) : limit;
            const page = await this.readThreadTranscript(
                target.id,
                compactObject({
                    beforeSeq: opts.beforeSeq,
                    fromSeq: opts.fromSeq,
                    toSeq: opts.toSeq,
                    kinds: view === "dialogue" ? DIALOGUE_ITEM_KINDS : undefined,
                    limit: queryLimit,
                    signal: opts.signal,
                }),
            );
            const filtered =
                view === "dialogue"
                    ? page.items.filter((it) =>
                          (DIALOGUE_ITEM_KINDS as readonly string[]).includes(it.kind),
                      )
                    : page.items;

            if (opts.includeItems) {
                const cap = Math.max(
                    INSPECT_MIN_MAX_CHARS,
                    Math.min(
                        INSPECT_MAX_MAX_CHARS,
                        Math.trunc(opts.maxChars ?? INSPECT_DEFAULT_MAX_CHARS),
                    ),
                );
                const kept: StepItem[] = [];
                let usedChars = 0;
                let wasTruncated = false;
                for (const it of filtered) {
                    if (kept.length >= limit) {
                        wasTruncated = true;
                        break;
                    }
                    const candidate = kept.length === 0 ? capOversizedItem(it, cap) : it;
                    const sz = itemTextSize(candidate);
                    if (kept.length > 0 && usedChars + sz > cap) {
                        wasTruncated = true;
                        break;
                    }
                    kept.push(candidate);
                    usedChars += sz;
                }
                if (!wasTruncated && page.hasMore && opts.fromSeq !== undefined) {
                    wasTruncated = true;
                }
                items = kept;
                truncated = wasTruncated;
                nextFromSeq =
                    wasTruncated && kept.length > 0 ? kept[kept.length - 1]!.seq + 1 : null;
            }

            if (opts.exportToMd) {
                if (!this.exportDir) {
                    throw new Error("Host read-only export directory is not configured");
                }
                const nowMs = Date.now();
                const exportRoot = resolve(this.exportDir);
                mkdirSync(exportRoot, { recursive: true });
                pruneExpiredExports(exportRoot, nowMs);

                const minSeq = filtered.length > 0 ? filtered[0]!.seq : 0;
                const maxSeq = filtered.length > 0 ? filtered[filtered.length - 1]!.seq : 0;
                const safeId = target.id.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 48);
                const fileName = `${safeId}-seq${minSeq}-${maxSeq}-${randomUUID().slice(0, 8)}.md`;
                const fullPath = resolve(exportRoot, fileName);
                if (!fullPath.startsWith(exportRoot + sep)) {
                    throw new Error("Refusing export outside host-managed read-only directory");
                }
                const mdLines = [
                    `# Thread Transcript Export: ${target.id}`,
                    `- Session: ${target.sessionId}`,
                    `- Status: ${target.status}`,
                    `- Range: seq ${minSeq}..${maxSeq} (${filtered.length} items, view=${view})`,
                    `- Exported At: ${new Date(nowMs).toISOString()}`,
                    "",
                    ...filtered.map(renderItemMarkdown),
                ];
                const content = mdLines.join("\n");
                const contentBuf = Buffer.from(content, "utf8");
                writeFileSync(fullPath, contentBuf, { mode: 0o444, flag: "wx" });
                const registered = this.registerExportAttachment
                    ? await this.registerExportAttachment({
                          name: fileName,
                          mimeType: "text/markdown",
                          data: contentBuf,
                          ownerSessionId: target.sessionId,
                      })
                    : undefined;
                artifact = {
                    attachmentId: registered?.id ?? `att_exp_${randomUUID().slice(0, 12)}`,
                    path: fullPath,
                    instance: "local",
                    bytes: contentBuf.byteLength,
                    itemCount: filtered.length,
                    fromSeq: minSeq,
                    toSeq: maxSeq,
                    expiresAt: new Date(nowMs + INSPECT_EXPORT_TTL_MS).toISOString(),
                };
            }
        }

        return {
            thread: target,
            path: resolveThreadPath(target, byId),
            eras,
            children,
            ...(items !== undefined ? { items } : {}),
            ...(truncated !== undefined ? { truncated } : {}),
            ...(nextFromSeq !== undefined ? { nextFromSeq } : {}),
            ...(artifact ? { artifact } : {}),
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
        const caller = this.s.requireThread(callerThreadId);
        const target = this.resolveTargetThread(callerThreadId, targetRef);
        if (target.id === caller.id) {
            throw new Error("Cannot interrupt self");
        }
        const all = this.s.listThreads(caller.sessionId);
        const byId = new Map(all.map((t) => [t.id, t] as const));
        let cur: Thread | undefined = caller;
        const visited = new Set<string>();
        while (cur?.parentThreadId && !visited.has(cur.parentThreadId)) {
            visited.add(cur.parentThreadId);
            if (cur.parentThreadId === target.id) {
                throw new Error(`Cannot interrupt ancestor thread "${target.id}"`);
            }
            cur = byId.get(cur.parentThreadId);
        }
        if (caller.role === "subagent" && target.role === "main") {
            throw new Error(`Subagent cannot interrupt main thread "${target.id}"`);
        }
        await this.abortThread(target.id);
        return {
            threadId: target.id,
            path: this.s.resolveThreadPath(target.id),
            interrupted: true,
        };
    }

    cancelAllPendingInteractions(): number {
        for (const tid of this.liveRegistry.listLiveThreadIds()) {
            this.liveRegistry.get(tid)?.cancelAllPendingInteractions();
        }
        const now = this.s.nowIso();
        return this.s.commitEvents(() => {
            const pending = this.s.all<{ id: string; thread_id: string }>(
                "SELECT id, thread_id FROM interactions WHERE status = 'pending'",
            );
            if (pending.length === 0) return { result: 0, events: [] };
            this.s.run(
                "UPDATE interactions SET status = 'cancelled', updated_at = ? WHERE status = 'pending'",
                now,
            );
            const events: DomainEventSpec[] = pending.map((r) => ({
                topic: "session",
                kind: "interaction.cancelled",
                payload: { interactionId: r.id, threadId: r.thread_id },
            }));
            for (const threadId of new Set(pending.map((r) => r.thread_id))) {
                const thread = this.s.getThread(threadId);
                if (!thread || thread.status !== "waiting") continue;
                const nextStatus: ThreadStatus = this.liveRegistry.get(threadId)?.activeTurnId
                    ? "running"
                    : "idle";
                const fresh = this.s.patchThread(threadId, { status: nextStatus }, { now });
                if (fresh) events.push(ev("thread.updated", { thread: fresh }));
            }
            return { result: pending.length, events };
        });
    }

    renderUi(threadId: string, spec: JsonObject, title?: string): UiRenderItem {
        this.s.requireThread(threadId);
        this.prewarm.invalidate(threadId);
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
            // Mark orphaned running tool_call items as cancelled so ContextHandoff never truncates
            const orphanToolCalls = this.s.all<{ id: string; payload_json: string }>(
                "SELECT id, payload_json FROM items WHERE kind = 'tool_call' AND json_extract(payload_json, '$.status') = 'running'",
            );
            for (const r of orphanToolCalls) {
                const tc = JSON.parse(r.payload_json) as ToolCallItem;
                const updatedTc: ToolCallItem = { ...tc, status: "cancelled" };
                this.s.run(
                    "UPDATE items SET payload_json = ? WHERE id = ?",
                    JSON.stringify(updatedTc),
                    r.id,
                );
            }
            // Fail stranded queued turns (except threads awaiting scheduled usage-limit auto-resume)
            this.s.run(
                `UPDATE turns SET state = 'failed', error = ?, completed_at = ?
                 WHERE state = 'queued'
                   AND thread_id NOT IN (
                       SELECT id FROM threads
                       WHERE usage_limit_auto_resume = 1 AND usage_limit_reset_at IS NOT NULL
                   )`,
                "Interrupted by daemon restart",
                now,
            );
            const staleThreads = this.s.all<{ id: string }>(
                "SELECT id FROM threads WHERE status IN ('running', 'waiting')",
            );
            for (const r of staleThreads) {
                const t = this.s.getThread(r.id)!;
                const nextStatus: ThreadStatus =
                    t.backing.kind === "projected" && !t.backing.externalId ? "failed" : "idle";
                this.s.patchThread(
                    t.id,
                    {
                        status: nextStatus,
                        activeSince: null,
                        activeTool: null,
                        elapsedMs: settleElapsedMs(t.elapsedMs, t.activeSince, nowMs),
                        restartNote: "Interrupted by daemon restart",
                    },
                    { now },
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
        this.prewarm.close();
        this.runner.clearAllTimers();
        this.wakeParentDisabled.clear();
        this.idleNativeSyncAt.clear();
        await this.liveRegistry.closeAll();
        this.unregisterTools?.();
    }

    private cleanupThreadState(threadId: string): void {
        this.wakeParentDisabled.delete(threadId);
        this.idleNativeSyncAt.delete(threadId);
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
        origin?: TurnOrigin,
    ): Promise<SteerResult | undefined> {
        const res = await this.runner.submitLiveSteer(threadId, {
            prompt,
            ...(attachments ? { attachments } : {}),
            ...(origin ? { origin } : {}),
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
        opts: { readonly freezeThreads?: boolean } = {},
    ): Promise<Session> {
        this.s.requireSession(sessionId);
        await this.abortAndEvictSession(sessionId);
        const now = this.s.nowIso();
        const nowMs = Date.parse(now);
        return this.s.commitEvents(() => {
            const existing = this.s.requireSession(sessionId);
            const events: DomainEventSpec[] = [];
            if (opts.freezeThreads) {
                for (const t of this.s.listThreads(sessionId)) {
                    if (t.status === "frozen" || t.status === "terminated") continue;
                    const frozen = this.s.patchThread(
                        t.id,
                        {
                            status: "frozen",
                            activeSince: null,
                            activeTool: null,
                            elapsedMs: settleElapsedMs(t.elapsedMs, t.activeSince, nowMs),
                        },
                        { now },
                    );
                    if (frozen) events.push(ev("thread.updated", { thread: frozen }));
                }
            }
            this.s.run(
                "UPDATE sessions SET lifecycle = ?, revision = ?, updated_at = ? WHERE id = ?",
                lifecycle,
                existing.revision + 1,
                now,
                sessionId,
            );
            const updated = this.s.getSession(sessionId)!;
            events.push(ev(eventKind, { session: updated }));
            return { result: updated, events };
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

    private assertSameMemoryScope(
        callerSession: Session,
        targetSession: Session | undefined,
        label: string,
    ): void {
        if (targetSession?.id === callerSession.id) return;
        if (
            !callerSession.memoryScopeId ||
            targetSession?.memoryScopeId !== callerSession.memoryScopeId
        ) {
            throw new Error(`Permission denied: ${label} belongs to a different memoryScopeId`);
        }
    }

    private authorizeResolvedThread(
        callerSession: Session,
        target: Thread,
        opts?: { readonly allowFrozen?: boolean },
    ): Thread {
        if (target.sessionId !== callerSession.id) {
            this.assertSameMemoryScope(
                callerSession,
                this.s.getSession(target.sessionId),
                `thread "${target.id}"`,
            );
        }
        if (
            !opts?.allowFrozen &&
            target.status === "frozen" &&
            target.role === "main" &&
            callerSession.activeThreadId
        ) {
            const active = this.s.getThread(callerSession.activeThreadId);
            if (active?.sessionId === target.sessionId) return active;
        }
        return target;
    }

    private resolveTargetThread(
        callerThreadId: string,
        targetRef: string,
        opts?: { readonly allowFrozen?: boolean },
    ): Thread {
        const caller = this.s.requireThread(callerThreadId);
        const session = this.s.requireSession(caller.sessionId);
        const assertSameSession = (candidate: Thread): Thread => {
            if (candidate.sessionId !== caller.sessionId) {
                throw new Error(
                    `Access denied: target thread "${targetRef}" belongs to another session`,
                );
            }
            return candidate;
        };
        const trimmed = targetRef.trim();
        if (!trimmed || trimmed === "." || trimmed === "self") return caller;
        if (opts?.allowFrozen && trimmed.startsWith("session:")) {
            const targetSessionId = trimmed.slice("session:".length).trim();
            if (!targetSessionId) throw new Error(`Invalid session target "${targetRef}"`);
            const targetSession = this.s.requireSession(targetSessionId);
            this.assertSameMemoryScope(session, targetSession, `session "${targetSessionId}"`);
            if (targetSession.activeThreadId) {
                return this.s.requireThread(targetSession.activeThreadId);
            }
            const mains = this.s
                .listThreads(targetSession.id)
                .filter((t) => t.role === "main")
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
            if (mains[0]) return mains[0];
            throw new Error(`Session "${targetSessionId}" has no main thread`);
        }
        if (trimmed === "parent" || trimmed === "..") {
            if (!caller.parentThreadId)
                throw new Error(`Thread "${caller.id}" has no parent thread`);
            const parent = this.s.requireThread(caller.parentThreadId);
            return assertSameSession(
                parent.status === "frozen" && session.activeThreadId && !opts?.allowFrozen
                    ? (this.s.getThread(session.activeThreadId) ?? parent)
                    : parent,
            );
        }
        if (trimmed === "main") {
            if (!session.activeThreadId)
                throw new Error(`Session "${session.id}" has no active main thread`);
            return assertSameSession(this.s.requireThread(session.activeThreadId));
        }
        const byId = this.s.getThread(trimmed);
        if (byId) return this.authorizeResolvedThread(session, assertSameSession(byId), opts);
        const callerPath = this.s.resolveThreadPath(caller.id);
        const resolvedPath = trimmed.startsWith("/")
            ? parseThreadPath(trimmed)
                ? trimmed
                : undefined
            : resolveRelativeAddress(callerPath, trimmed);
        const resolvedId = resolvedPath
            ? this.store.resolvePathToThreadId(resolvedPath)
            : undefined;
        if (resolvedId) {
            return this.authorizeResolvedThread(
                session,
                assertSameSession(this.s.requireThread(resolvedId)),
                opts,
            );
        }
        throw new Error(`Unable to resolve agent target "${targetRef}" from "${callerPath}"`);
    }

    private async hasActivePortsForLiveThread(live: LiveThread): Promise<boolean> {
        if (!this.workspace) return false;
        const pids = new Set<number>(this.workspace.tasks.getRunningPids(live.sessionId));
        const h = live.handle as Record<string, unknown> | undefined;
        if (h) {
            const directPid = h.pid;
            const proc =
                (h.child as Record<string, unknown> | undefined) ??
                ((h.rpc as Record<string, unknown> | undefined)?.child as
                    Record<string, unknown> | undefined);
            const pid =
                typeof directPid === "number" && Number.isInteger(directPid) && directPid > 0
                    ? directPid
                    : typeof proc?.pid === "number" &&
                        Number.isInteger(proc.pid) &&
                        proc.pid > 0 &&
                        proc.exitCode == null &&
                        proc.signalCode == null
                      ? proc.pid
                      : undefined;
            if (pid !== undefined) pids.add(pid);
        }
        if (pids.size === 0) return false;
        const thread = this.s.getThread(live.threadId);
        const project = this.s.getProject(live.projectId);
        if (!project) return false;
        const target = compactObject({
            instance: project.instance,
            path: thread?.workspaceOverride?.path ?? project.path,
            attachedEnvironments: project.attachedEnvironments,
        }) as { instance: string; path: string };
        const ports = await this.workspace.listPorts(target, { pids: [...pids] }).catch(() => []);
        return ports.length > 0;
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
        const childOrigin =
            this.s.getLatestTurn(child.id)?.origin ??
            (child.spawnedBy?.turnId ? this.s.getTurn(child.spawnedBy.turnId)?.origin : undefined);
        await this.sendMessage(parent.id, {
            prompt: `[Subagent ${this.s.resolveThreadPath(child.id)} completed]\n${snippet}`,
            mode: "followUp",
            ...(childOrigin ? { origin: childOrigin } : {}),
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
            const waitingThread = this.s.patchThread(
                threadId,
                { status: "waiting" },
                { now, bumpRevision: false },
            )!;
            const created = this.s.requireInteraction(interactionId);
            return {
                result: created,
                events: [
                    ev("interaction.created", { interaction: created }),
                    ev("thread.updated", { thread: waitingThread }),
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
        const composed = await this.composeSystemPrompt(project, session, host, "");
        return this.liveRegistry.ensureHandle(live, (lt) =>
            this.openDriverHandle(lt, project, composed.systemInstructions, signal),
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
        const liveScope = this.mcpGateway.getScope(live.mcpScope.scopeId) ?? live.mcpScope;
        const effectiveBoundary = liveScope.boundary ?? t.boundary;
        const effectiveExecutionMode = effectiveBoundary
            ? "devshell-strict"
            : (liveScope.executionMode ?? owned?.executionMode ?? "local-hybrid");
        const effectiveApprovalProfile =
            liveScope.approvalProfile ?? owned?.approvalProfile ?? "workspace-auto";
        return this.providers.openHandle(
            compactObject({
                driverInstanceId: t.driverInstanceId,
                threadId: t.id,
                sessionId: t.sessionId,
                cwd: t.workspaceOverride?.path ?? project.path,
                model: t.model,
                reasoningEffort: t.reasoningEffort,
                approvalProfile: effectiveApprovalProfile,
                executionMode: effectiveExecutionMode,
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
            memoryScopeId: session.memoryScopeId,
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
    ): Promise<{
        readonly systemPrompt: string;
        readonly turnContext?: string;
        readonly contextParts: readonly JsonObject[];
    }> {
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
            ...(composed.turnContext ? { turnContext: composed.turnContext } : {}),
            contextParts: composed.contextParts,
        };
    }

    private async composeSystemPrompt(
        project: Project,
        session: Session,
        thread: Thread,
        prompt: string,
        driverInstanceId?: string,
        origin?: TurnOrigin,
    ): Promise<{
        readonly systemInstructions?: string;
        readonly turnContext?: string;
        readonly contextParts: readonly JsonObject[];
        readonly skillAllowedTools?: readonly string[];
    }> {
        const driver = this.providers.getDriverInstance(
            driverInstanceId || thread.driverInstanceId,
        );
        const cfg = driver?.promptConfig;
        const disabled = new Set(cfg?.disabledSections ?? []);
        const contextParts: JsonObject[] = [];
        const staticContents: string[] = [];
        const dynamicContents: string[] = [];
        const push = (source: string, content?: string) => {
            const trimmed = content?.trim();
            if (trimmed) {
                contextParts.push({ source, layer: "era", content: trimmed });
                staticContents.push(trimmed);
            }
        };
        const pushDynamic = (source: string, content?: string) => {
            const trimmed = content?.trim();
            if (trimmed) {
                contextParts.push({ source, layer: "turn", content: trimmed });
                dynamicContents.push(trimmed);
            }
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
                const res = await c.contribute({
                    project,
                    session,
                    thread,
                    prompt,
                    ...(origin ? { origin } : {}),
                });
                if (res?.systemInstruction?.trim()) {
                    const source = c.name === "channel_persona" ? "persona" : c.name;
                    push(source, res.systemInstruction);
                }
                if (res?.turnContext?.trim()) {
                    pushDynamic(c.name, res.turnContext);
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

        if (origin && origin.kind === "bot") {
            const meta = [
                `platform=${origin.platform ?? "unknown"}`,
                origin.chatType ? `chatType=${origin.chatType}` : undefined,
                origin.senderId ? `senderId=${origin.senderId}` : undefined,
                origin.topicId ? `topicId=${origin.topicId}` : undefined,
            ].filter((x): x is string => Boolean(x));
            if (meta.length > 0) {
                pushDynamic("turn_origin", `## Current Turn Origin\n${meta.join(", ")}`);
            }
        }

        const systemInstructions = staticContents.join("\n\n");
        const turnContext =
            dynamicContents.length > 0
                ? `<turn_context>\n${dynamicContents.join("\n\n")}\n</turn_context>`
                : undefined;
        return {
            ...(systemInstructions ? { systemInstructions } : {}),
            ...(turnContext ? { turnContext } : {}),
            contextParts,
            ...(skillAllowedTools !== undefined ? { skillAllowedTools } : {}),
        };
    }

    private async collectContextContributions(
        project: Project,
        session: Session,
        thread: Thread,
        prompt: string,
        origin?: TurnOrigin,
    ): Promise<{
        readonly systemInstructions?: string;
        readonly turnContext?: string;
        readonly skillAllowedTools?: readonly string[];
    }> {
        const composed = await this.composeSystemPrompt(
            project,
            session,
            thread,
            prompt,
            undefined,
            origin,
        );
        return {
            ...(composed.systemInstructions
                ? { systemInstructions: composed.systemInstructions }
                : {}),
            ...(composed.turnContext ? { turnContext: composed.turnContext } : {}),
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

    private resolveModelContextWindow = (
        driverId: string,
        modelId?: string,
    ): number | undefined => {
        const driver = this.providers.getDriverInstance(driverId);
        const target = modelId ?? driver?.defaultModel;
        return target ? driver?.models.find((m) => m.id === target)?.contextWindow : undefined;
    };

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

    async runAutoTitle(
        sessionId: string,
        threadId: string,
        prompt: string,
        reply: string,
        signal?: AbortSignal,
    ): Promise<void> {
        const settings = this.s.readGlobalSettings();
        const sess = this.s.getSession(sessionId);
        if (!sess) return;

        let finalTitle = sess.title !== "New Session" ? sess.title : undefined;
        if (settings?.autoTitle !== false && !sess.titleLocked && sess.title === "New Session") {
            const thread = this.s.getThread(threadId);
            const cleaned = await this.generateCleanTitle({
                ...(thread ? { thread } : {}),
                userText: prompt,
                assistantText: reply,
                ...(signal ? { signal } : {}),
            });
            if (cleaned) {
                const cur = this.s.getSession(sessionId);
                if (cur && !cur.titleLocked && cur.title === "New Session") {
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
                    finalTitle = cleaned;
                }
            }
        }
        await this.maybeRenameWorktreeBranch(threadId, finalTitle ?? prompt, signal);
    }

    private async maybeRenameWorktreeBranch(
        threadId: string,
        label: string,
        signal?: AbortSignal,
    ): Promise<void> {
        if (!this.workspace || !label.trim()) return;
        const thread = this.s.getThread(threadId);
        const ov = thread?.workspaceOverride;
        if (!ov?.path || !ov.branch?.startsWith("harness/wt_")) return;
        await this.workspace
            .renameWorktreeBranch(ov.path, label, signal ? { signal } : undefined)
            .catch(() => {});
    }

    private scheduleAutoTitle(
        sessionId: string,
        threadId: string,
        prompt: string,
        reply: string,
    ): void {
        const settings = this.s.readGlobalSettings();
        const sess = this.s.getSession(sessionId);
        if (!sess) return;
        const needsTitle =
            settings?.autoTitle !== false && !sess.titleLocked && sess.title === "New Session";
        const thread = this.s.getThread(threadId);
        const needsBranchRename = Boolean(
            this.workspace && thread?.workspaceOverride?.branch?.startsWith("harness/wt_"),
        );
        if (!needsTitle && !needsBranchRename) return;

        if (this.pendingEffects) {
            this.pendingEffects.enqueue("session.title", {
                sessionId,
                threadId,
                prompt,
                assistantText: reply,
            });
            return;
        }
        void this.runAutoTitle(sessionId, threadId, prompt, reply).catch(() => {});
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
