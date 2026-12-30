import { randomUUID } from "node:crypto";

import {
    compactObject,
    generateSid,
    resolveThreadPath,
    slugifySegment,
    type ApprovalProfile,
    type AttachmentRef,
    type CapabilityBoundary,
    type ContextHandoff,
    type ExecutionMode,
    type GlobalSettings,
    type HandoffItem,
    type Interaction,
    type JsonValue,
    type PermissionRule,
    type Project,
    type ReasoningEffort,
    type Session,
    type SessionLifecycle,
    type StepItem,
    type Thread,
    type ThreadBacking,
    type ThreadRole,
    type ThreadStatus,
    type TokenUsage,
    type Turn,
} from "@portable-devshell/harness-contracts";

import {
    buildScopeVisibilitySql,
    colStr,
    commitDomainEvents,
    commitDomainTx,
    parseJsonCol as jParse,
    rowToPermissionRule,
    rowToProject,
    rowToThread,
    type ChangeBus,
    type DomainEventSpec,
    type Store,
} from "../../base/index.js";
import type { McpScope } from "../../gateways/mcp/ToolRegistry.js";

type Row = Record<string, unknown>;
type SqlParam = string | number | null;

export const newId = (prefix: string): string => `${prefix}_${randomUUID().slice(0, 12)}`;

export const ev = (kind: string, payload: unknown, topic = "session"): DomainEventSpec => ({
    topic,
    kind,
    payload: payload as JsonValue,
});

export function settleElapsedMs(
    elapsedMs: number,
    activeSince: string | undefined,
    nowMs: number,
): number {
    if (!activeSince) return elapsedMs;
    const startMs = Date.parse(activeSince);
    return Number.isFinite(startMs) ? elapsedMs + Math.max(0, nowMs - startMs) : elapsedMs;
}

export function inheritOwnedBacking(
    source: Pick<Thread, "backing">,
    externalSessionId?: string,
): Extract<ThreadBacking, { readonly kind: "owned" }> {
    const owned = source.backing.kind === "owned" ? source.backing : undefined;
    return compactObject({
        kind: "owned" as const,
        executionMode: (owned?.executionMode ?? "local-hybrid") as ExecutionMode,
        approvalProfile: (owned?.approvalProfile ?? "workspace-auto") as ApprovalProfile,
        externalSessionId,
    }) as Extract<ThreadBacking, { readonly kind: "owned" }>;
}

export { rowToPermissionRule, rowToProject };

export const rowToSession = (r: Row): Session =>
    compactObject({
        id: String(r.id),
        projectId: String(r.project_id),
        activeThreadId: colStr(r.active_thread_id),
        title: String(r.title),
        titleLocked: r.title_locked ? true : undefined,
        lifecycle: r.lifecycle as SessionLifecycle,
        pendingSwitch: jParse<Session["pendingSwitch"]>(r.pending_switch_json),
        forkedFrom: jParse<Session["forkedFrom"]>(r.forked_from_json),
        revision: Number(r.revision ?? 1),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
    }) as Session;

export const rowToTurn = (r: Row): Turn =>
    compactObject({
        id: String(r.id),
        threadId: String(r.thread_id),
        state: r.state as Turn["state"],
        prompt: String(r.prompt),
        attachments: jParse<AttachmentRef[]>(r.attachments_json),
        checkpointRef: colStr(r.checkpoint_ref),
        usage: jParse<TokenUsage>(r.usage_json),
        timing: jParse<Turn["timing"]>(r.timing_json),
        error: colStr(r.error),
        createdAt: String(r.created_at),
        startedAt: colStr(r.started_at),
        completedAt: colStr(r.completed_at),
    }) as Turn;

export const rowToInteraction = (r: Row): Interaction =>
    compactObject({
        id: String(r.id),
        threadId: String(r.thread_id),
        turnId: colStr(r.turn_id),
        kind: r.kind as Interaction["kind"],
        status: r.status as Interaction["status"],
        toolName: colStr(r.tool_name),
        toolInput: jParse<JsonValue>(r.tool_input_json),
        title: colStr(r.title),
        description: colStr(r.description),
        questions: jParse<Interaction["questions"]>(r.questions_json),
        resolution: jParse<Interaction["resolution"]>(r.resolution_json),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
    }) as Interaction;

export interface InsertThreadRowInput {
    readonly id: string;
    readonly sessionId: string;
    readonly parentThreadId?: string;
    readonly segment: string;
    readonly displayName?: string;
    readonly agentType?: string;
    readonly spawnedBy?: Thread["spawnedBy"];
    readonly role: ThreadRole;
    readonly status: ThreadStatus;
    readonly backing: ThreadBacking;
    readonly externalId?: string;
    readonly handoff?: ContextHandoff;
    readonly driverInstanceId: string;
    readonly driverKind: Thread["driverKind"];
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly workspaceOverride?: Thread["workspaceOverride"];
    readonly boundary?: CapabilityBoundary;
    readonly activeTool?: string;
    readonly usageLimitAutoResume?: boolean;
    readonly activeSince?: string;
    readonly elapsedMs?: number;
    readonly revision?: number;
    readonly createdAt: string;
    readonly updatedAt?: string;
}

export class SessionStore {
    constructor(
        readonly store: Store,
        readonly bus: ChangeBus,
        readonly nowFn: () => Date,
    ) {}

    nowIso = (): string => this.nowFn().toISOString();

    run = (sql: string, ...params: SqlParam[]) => this.store.stmt(sql).run(...params);
    one = <T = Row>(sql: string, ...params: SqlParam[]) =>
        this.store.stmt(sql).get(...params) as T | undefined;
    all = <T = Row>(sql: string, ...params: SqlParam[]) =>
        this.store.stmt(sql).all(...params) as T[];

    commitTx<T>(
        eventKind: string,
        fn: () => {
            readonly result: T;
            readonly payload: JsonValue | object;
            readonly skipPublish?: boolean;
        },
    ): T {
        return commitDomainTx(this.store, this.bus, "session", eventKind, fn, this.nowIso);
    }

    commitEvents<T>(
        fn: () => { readonly result: T; readonly events: readonly DomainEventSpec[] },
    ): T {
        return commitDomainEvents(this.store, this.bus, fn, this.nowIso);
    }

    getProject = (id: string) => {
        const r = this.one("SELECT * FROM projects WHERE id = ?", id);
        return r ? rowToProject(r) : undefined;
    };
    requireProject = (id: string): Project => {
        const p = this.getProject(id);
        if (!p) throw new Error(`Project "${id}" not found`);
        return p;
    };

    getSession = (id: string) => {
        const r = this.one("SELECT * FROM sessions WHERE id = ?", id);
        return r ? rowToSession(r) : undefined;
    };
    requireSession = (id: string): Session => {
        const s = this.getSession(id);
        if (!s) throw new Error(`Session "${id}" not found`);
        return s;
    };

    getThread = (id: string) => {
        const r = this.one("SELECT * FROM threads WHERE id = ?", id);
        return r ? rowToThread(r) : undefined;
    };
    requireThread = (id: string): Thread => {
        const t = this.getThread(id);
        if (!t) throw new Error(`Thread "${id}" not found`);
        return t;
    };
    listThreads = (sessionId: string): Thread[] =>
        this.all(
            "SELECT * FROM threads WHERE session_id = ? ORDER BY created_at ASC, id ASC",
            sessionId,
        ).map(rowToThread);

    resolveThreadPath(threadId: string): string {
        const thread = this.requireThread(threadId);
        return resolveThreadPath(
            thread,
            new Map(this.listThreads(thread.sessionId).map((t) => [t.id, t] as const)),
        );
    }

    getTurn = (id: string) => {
        const r = this.one("SELECT * FROM turns WHERE id = ?", id);
        return r ? rowToTurn(r) : undefined;
    };
    requireTurn = (id: string): Turn => {
        const t = this.getTurn(id);
        if (!t) throw new Error(`Turn "${id}" not found`);
        return t;
    };
    listTurns = (threadId: string): Turn[] =>
        this.all(
            "SELECT * FROM turns WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC",
            threadId,
        ).map(rowToTurn);

    requireInteraction = (id: string): Interaction => {
        const r = this.one("SELECT * FROM interactions WHERE id = ?", id);
        if (!r) throw new Error(`Interaction "${id}" not found`);
        return rowToInteraction(r);
    };

    listPendingInteractions = (threadId?: string): Interaction[] =>
        (threadId
            ? this.all(
                  "SELECT * FROM interactions WHERE status = 'pending' AND thread_id = ? ORDER BY created_at ASC",
                  threadId,
              )
            : this.all(
                  "SELECT * FROM interactions WHERE status = 'pending' ORDER BY created_at ASC",
              )
        ).map(rowToInteraction);

    getPermissionRule = (id: string) => {
        const r = this.one("SELECT * FROM permission_rules WHERE id = ?", id);
        return r ? rowToPermissionRule(r) : undefined;
    };

    resolvePermissionRules(scope: McpScope): PermissionRule[] {
        const vis = buildScopeVisibilitySql("pr", {
            projectId: scope.projectId,
            sessionId: scope.sessionId,
            threadId: scope.threadId,
        });
        return this.all(
            `SELECT pr.* FROM permission_rules pr WHERE ${vis.clause} ORDER BY pr.created_at ASC`,
            ...vis.params,
        ).map(rowToPermissionRule);
    }

    appendItemInTx<T extends StepItem>(
        item: T,
    ): { readonly item: T; readonly event: DomainEventSpec } {
        this.store.insertItem(item);
        return { item, event: ev("item.created", { item }) };
    }

    appendHandoffItemInTx(threadId: string, handoff: ContextHandoff, now: string): DomainEventSpec {
        const item: HandoffItem = {
            id: newId("itm"),
            threadId,
            seq: this.store.nextItemSeq(threadId),
            kind: "handoff",
            handoff,
            createdAt: now,
        };
        return this.appendItemInTx(item).event;
    }

    enqueueTurn(threadId: string, prompt: string, attachments?: readonly AttachmentRef[]): Turn {
        const now = this.nowIso();
        const turnId = newId("trn");
        return this.commitTx("turn.queued", () => {
            this.run(
                "INSERT INTO turns (id, thread_id, state, prompt, attachments_json, created_at) VALUES (?, ?, 'queued', ?, ?, ?)",
                turnId,
                threadId,
                prompt,
                attachments?.length ? JSON.stringify(attachments) : null,
                now,
            );
            const turn = this.requireTurn(turnId);
            return { result: turn, payload: { turn } };
        });
    }

    getOldestQueuedTurn = (threadId: string): Turn | undefined => {
        const r = this.one(
            "SELECT * FROM turns WHERE thread_id = ? AND state = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1",
            threadId,
        );
        return r ? rowToTurn(r) : undefined;
    };

    countQueuedTurns = (threadId: string): number =>
        Number(
            this.one<{ c: number }>(
                "SELECT COUNT(*) AS c FROM turns WHERE thread_id = ? AND state = 'queued'",
                threadId,
            )?.c ?? 0,
        );

    countRunningProjectedChildren = (hostThreadId: string): number =>
        Number(
            this.one<{ c: number }>(
                `SELECT COUNT(*) AS c FROM threads
                 WHERE backing_kind = 'projected' AND status IN ('running', 'waiting')
                   AND json_extract(backing_json, '$.hostThreadId') = ?`,
                hostThreadId,
            )?.c ?? 0,
        );

    countAllRunningProjected = (): number =>
        Number(
            this.one<{ c: number }>(
                "SELECT COUNT(*) AS c FROM threads WHERE backing_kind = 'projected' AND status IN ('running', 'waiting')",
            )?.c ?? 0,
        );

    hasSentTurnBefore = (threadId: string, currentTurnId: string): boolean =>
        Number(
            this.one<{ c: number }>(
                "SELECT COUNT(*) AS c FROM turns WHERE thread_id = ? AND id != ? AND state IN ('completed', 'failed', 'aborted')",
                threadId,
                currentTurnId,
            )?.c ?? 0,
        ) > 0;

    persistExternalSessionId(threadId: string, externalSessionId: string): void {
        const t = this.getThread(threadId);
        if (!t || t.backing.kind !== "owned" || t.backing.externalSessionId === externalSessionId)
            return;
        this.run(
            "UPDATE threads SET backing_json = ?, updated_at = ? WHERE id = ?",
            JSON.stringify({ ...t.backing, externalSessionId }),
            this.nowIso(),
            threadId,
        );
        this.store.noteWrite();
    }

    insertThreadRow(t: InsertThreadRowInput): void {
        this.run(
            `INSERT INTO threads (
                id, session_id, parent_thread_id, segment, display_name, agent_type,
                spawned_by_json, role, status, backing_kind, backing_json, external_id,
                handoff_json, driver_instance_id, driver_kind, model, reasoning_effort,
                workspace_override_json, boundary_json, active_tool, usage_limit_auto_resume,
                active_since, elapsed_ms, revision, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            t.id,
            t.sessionId,
            t.parentThreadId ?? null,
            t.segment,
            t.displayName ?? null,
            t.agentType ?? null,
            t.spawnedBy ? JSON.stringify(t.spawnedBy) : null,
            t.role,
            t.status,
            t.backing.kind,
            JSON.stringify(t.backing),
            t.externalId ??
                (t.backing.kind === "projected" ? (t.backing.externalId ?? null) : null),
            t.handoff ? JSON.stringify(t.handoff) : null,
            t.driverInstanceId,
            t.driverKind,
            t.model ?? null,
            t.reasoningEffort ?? null,
            t.workspaceOverride ? JSON.stringify(t.workspaceOverride) : null,
            t.boundary ? JSON.stringify(t.boundary) : null,
            t.activeTool ?? null,
            t.usageLimitAutoResume ? 1 : 0,
            t.activeSince ?? null,
            t.elapsedMs ?? 0,
            t.revision ?? 1,
            t.createdAt,
            t.updatedAt ?? t.createdAt,
        );
    }

    nextHiddenRootSegment(sessionId: string, kind: "era" | "side" | "auto"): string {
        const re = new RegExp(`^\\.${kind}-(\\d+)$`, "u");
        let max = 0;
        for (const r of this.all<{ segment: string }>(
            "SELECT segment FROM threads WHERE session_id = ? AND parent_thread_id IS NULL",
            sessionId,
        )) {
            const m = re.exec(r.segment);
            if (m?.[1]) max = Math.max(max, Number(m[1]));
        }
        return `.${kind}-${max + 1}`;
    }

    allocateUniqueChildSegment(sessionId: string, parentThreadId: string, rawName: string): string {
        const base = slugifySegment(rawName, "worker");
        const existing = new Set(
            this.all<{ segment: string }>(
                "SELECT segment FROM threads WHERE session_id = ? AND parent_thread_id = ?",
                sessionId,
                parentThreadId,
            ).map((r) => r.segment),
        );
        if (!existing.has(base)) return base;
        for (let i = 2; i < 10_000; i++) {
            const suffix = `-${i}`;
            const candidate = `${base.slice(0, 48 - suffix.length)}${suffix}`;
            if (!existing.has(candidate)) return candidate;
        }
        return slugifySegment(`${base.slice(0, 38)}-${randomUUID().slice(0, 8)}`, "worker");
    }

    allocateUniqueSid(): string {
        for (let i = 0; i < 16; i++) {
            const sid = generateSid();
            if (!this.one("SELECT id FROM sessions WHERE id = ?", sid)) return sid;
        }
        throw new Error("Failed to allocate unique session id");
    }

    readGlobalSettings(): Partial<GlobalSettings> | undefined {
        const r = this.one<{ settings_json: string }>(
            "SELECT settings_json FROM global_settings WHERE id = 1",
        );
        try {
            return r ? (JSON.parse(r.settings_json) as Partial<GlobalSettings>) : undefined;
        } catch {
            return undefined;
        }
    }

    getIdempotentResult<T>(key: string, method: string): T | undefined {
        const r = this.one<{ method: string; result_json: string }>(
            "SELECT method, result_json FROM idempotency_keys WHERE key = ?",
            key,
        );
        return r && r.method === method ? (JSON.parse(r.result_json) as T) : undefined;
    }

    saveIdempotentResult(key: string, method: string, value: unknown, now = this.nowIso()): void {
        this.run(
            "INSERT OR REPLACE INTO idempotency_keys (key, method, result_json, created_at) VALUES (?, ?, ?, ?)",
            key,
            method,
            JSON.stringify(value),
            now,
        );
    }
}
