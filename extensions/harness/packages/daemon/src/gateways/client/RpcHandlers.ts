import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import {
    compactObject,
    type ApprovalProfile,
    type AttachmentRef,
    type BootstrapSnapshot,
    type ChannelReplyMode,
    type ExecutionMode,
    type GitDiffFile,
    type JsonObject,
    type LinkedPr,
    type PermissionDecision,
    type Project,
    type ReasoningEffort,
    type RpcMethodName,
    type RpcResult,
    type StackedGitActionKind,
    type StackedGitActionResult,
    type StepItem,
    type Thread,
    type TriggerKind,
    type Turn,
    type WorkspaceFileEntry,
} from "@portable-devshell/harness-contracts";

import {
    asObj,
    optBool,
    optNum,
    optStr,
    rowToThread,
    type ChangeBus,
    type Store,
} from "../../base/index.js";
import {
    sanitizeTrigger,
    type AutomationDomain,
} from "../../domains/automation/AutomationDomain.js";
import type { BoardDomain } from "../../domains/board/BoardDomain.js";
import { sanitizeBot, type ChannelDomain } from "../../domains/channel/ChannelDomain.js";
import type { InboxDomain } from "../../domains/inbox/InboxDomain.js";
import type { MemoryDomain } from "../../domains/memory/MemoryDomain.js";
import type { ProjectDomain } from "../../domains/project/ProjectDomain.js";
import { sanitizeDriver, type ProviderDomain } from "../../domains/provider/ProviderDomain.js";
import type { ReviewDomain } from "../../domains/review/ReviewDomain.js";
import type { SessionDomain } from "../../domains/session/SessionDomain.js";
import type { SettingsPolicyDomain } from "../../domains/settings/SettingsPolicyDomain.js";
import type { SkillsDomain } from "../../domains/skills/SkillsDomain.js";
import { validateGitRef } from "../../domains/workspace/Git.js";
import type { PrStatusResult, WorkspaceTarget } from "../../domains/workspace/Types.js";
import type { WorkspaceDomain } from "../../domains/workspace/WorkspaceDomain.js";
import { DomainRouteRegistry, RpcRouteError, type RpcRouteHandler } from "./DomainRouteRegistry.js";

export interface DaemonDomains {
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly projects: ProjectDomain;
    readonly sessions: SessionDomain;
    readonly providers: ProviderDomain;
    readonly workspace: WorkspaceDomain;
    readonly memory: MemoryDomain;
    readonly board: BoardDomain;
    readonly review: ReviewDomain;
    readonly inbox: InboxDomain;
    readonly skills: SkillsDomain;
    readonly settings: SettingsPolicyDomain;
    readonly automation: AutomationDomain;
    readonly channels: ChannelDomain;
    readonly getEndpointInfo?: () => {
        readonly directBaseUrl: string;
        readonly directWsBaseUrl: string;
    };
}

const badParam = (msg: string): never => {
    throw new RpcRouteError("rpc.invalid_params", msg, 400);
};
const notFound = (label: string, id: string): never => {
    throw new RpcRouteError("rpc.not_found", `${label} "${id}" not found`, 404);
};

const rpcReqStr = (p: JsonObject, k: string): string =>
    optStr(p[k]) ?? badParam(`${k} must be a non-empty string`);
const rpcOptStr = (p: JsonObject, k: string): string | undefined => optStr(p[k]);
const rpcOptBool = (p: JsonObject, k: string): boolean | undefined => optBool(p[k]);
const rpcOptNum = (p: JsonObject, k: string): number | undefined => {
    const v = optNum(p[k]);
    return v !== undefined && Number.isFinite(v) ? v : undefined;
};

const reqPosInt = (p: JsonObject, k: string): number => {
    const v = p[k];
    return typeof v === "number" && Number.isInteger(v) && v >= 1
        ? v
        : badParam(`${k} must be a positive integer`);
};
const reqFields = <T>(
    p: JsonObject,
    keys: readonly string[],
    intKeys: readonly string[] = [],
): T => {
    for (const k of keys) rpcReqStr(p, k);
    for (const k of intKeys) reqPosInt(p, k);
    const copy: Record<string, unknown> = { ...p };
    return copy as T;
};

const optRaw = (p: JsonObject, k: string): string | undefined =>
    typeof p[k] === "string" ? (p[k] as string) : undefined;

const isAttachmentRef = (v: unknown): v is AttachmentRef => {
    const o = asObj(v);
    return (
        o !== undefined &&
        typeof o.id === "string" &&
        o.id.trim().length > 0 &&
        typeof o.name === "string" &&
        o.name.trim().length > 0 &&
        typeof o.mimeType === "string" &&
        o.mimeType.trim().length > 0 &&
        typeof o.size === "number" &&
        Number.isFinite(o.size) &&
        o.size >= 0 &&
        (o.url === undefined || typeof o.url === "string")
    );
};

const VALID_APPROVAL_PROFILES = new Set<ApprovalProfile>(["auto", "workspace-auto", "plan", "ask"]);
const VALID_EXECUTION_MODES = new Set<ExecutionMode>([
    "devshell-strict",
    "local-hybrid",
    "local-only",
]);
const VALID_REASONING_EFFORTS = new Set<ReasoningEffort>(["low", "medium", "high", "xhigh", "max"]);
const VALID_GIT_DIFF_MODES = new Set(["working", "staged", "unstaged"]);
const VALID_STACKED_GIT_ACTIONS = new Set<StackedGitActionKind>([
    "commit",
    "commit_push",
    "commit_push_pr",
]);
const VALID_CONFLICT_ACTIONS = new Set<"continue" | "abort">(["continue", "abort"]);
const VALID_PERMISSION_DECISIONS = new Set<PermissionDecision>(["allow", "deny", "ask"]);
const VALID_REPLY_MODES = new Set<ChannelReplyMode>(["fallback", "auto", "explicit_only"]);
const optAtts = (p: JsonObject): AttachmentRef[] | undefined =>
    Array.isArray(p.attachments)
        ? p.attachments.filter(isAttachmentRef).map((att) => ({
              id: att.id.trim(),
              name: att.name,
              mimeType: att.mimeType,
              size: att.size,
              ...(att.url !== undefined ? { url: att.url } : {}),
          }))
        : undefined;
const optStrArr = (p: JsonObject, k: string): string[] | undefined =>
    Array.isArray(p[k])
        ? (p[k] as unknown[]).filter((x): x is string => typeof x === "string")
        : undefined;
const optPrRef = (p: JsonObject): string | number | undefined =>
    typeof p.prRef === "string" || typeof p.prRef === "number" ? p.prRef : undefined;

function pickOpt<T = Record<string, unknown>>(
    p: JsonObject,
    strKeys: readonly string[] = [],
    numKeys: readonly string[] = [],
    boolKeys: readonly string[] = [],
    extra: Record<string, unknown> = {},
): T {
    const out: Record<string, unknown> = {};
    for (const k of strKeys) {
        const v = rpcOptStr(p, k);
        if (v !== undefined) out[k] = v;
    }
    for (const k of numKeys) {
        const v = rpcOptNum(p, k);
        if (v !== undefined) out[k] = v;
    }
    for (const k of boolKeys) {
        const v = rpcOptBool(p, k);
        if (v !== undefined) out[k] = v;
    }
    for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined) out[k] = v;
    }
    return out as T;
}

const repoTargetOf = (project: Project, pathOverride?: string): WorkspaceTarget =>
    compactObject({
        instance: project.instance,
        path: pathOverride ?? project.path,
        attachedEnvironments: project.attachedEnvironments,
    }) as WorkspaceTarget;

function extractHandlePid(handle: unknown): number | undefined {
    const o = asObj(handle);
    if (!o) return undefined;
    if (typeof o.pid === "number" && Number.isInteger(o.pid) && o.pid > 0) return o.pid;
    const proc = asObj(o.child) ?? asObj(asObj(o.rpc)?.child);
    const pid = proc?.pid;
    return typeof pid === "number" &&
        Number.isInteger(pid) &&
        pid > 0 &&
        proc?.exitCode == null &&
        proc?.signalCode == null
        ? pid
        : undefined;
}

function collectOwnedPids(
    d: DaemonDomains,
    scope: { projectId?: string; sessionId?: string; threadId?: string },
): number[] {
    const pids = new Set<number>();
    const add = (tid: string) => {
        const pid = extractHandlePid(d.sessions.liveRegistry.get(tid)?.handle);
        if (pid !== undefined) pids.add(pid);
    };
    if (scope.threadId) {
        add(scope.threadId);
        const sid = scope.sessionId ?? d.sessions.getThread(scope.threadId)?.sessionId;
        if (sid) {
            const all = d.sessions.listThreads(sid);
            const seen = new Set([scope.threadId]);
            for (let grew = true; grew;) {
                grew = false;
                for (const th of all) {
                    if (th.parentThreadId && seen.has(th.parentThreadId) && !seen.has(th.id)) {
                        seen.add(th.id);
                        add(th.id);
                        grew = true;
                    }
                }
            }
        }
    } else if (scope.sessionId) {
        for (const th of d.sessions.listThreads(scope.sessionId)) add(th.id);
    } else {
        for (const tid of d.sessions.liveRegistry.listLiveThreadIds()) {
            const live = d.sessions.liveRegistry.get(tid);
            if (live && (!scope.projectId || live.projectId === scope.projectId)) add(tid);
        }
    }
    for (const pid of d.workspace.tasks.getRunningPids(scope.sessionId)) pids.add(pid);
    return [...pids];
}

function resolveWorkspaceTarget(d: DaemonDomains, p: JsonObject): WorkspaceTarget {
    const threadId = rpcOptStr(p, "threadId");
    const sessionId = rpcOptStr(p, "sessionId");
    let thread: Thread | undefined;
    let pid = rpcOptStr(p, "projectId");
    if (threadId) {
        thread = d.sessions.getThread(threadId) ?? notFound("Thread", threadId);
        pid = (d.sessions.getSession(thread.sessionId) ?? notFound("Session", thread.sessionId))
            .projectId;
    } else if (sessionId) {
        const s = d.sessions.getSession(sessionId) ?? notFound("Session", sessionId);
        thread = s.activeThreadId ? d.sessions.getThread(s.activeThreadId) : undefined;
        pid = s.projectId;
    }
    if (!pid) badParam("One of projectId, sessionId, or threadId is required");
    const project = d.projects.get(pid!) ?? notFound("Project", pid!);
    return repoTargetOf(project, thread?.workspaceOverride?.path);
}

function orderMainEraThreads(threads: readonly Thread[]): Thread[] {
    const eras = threads
        .filter((t) => !t.parentThreadId && /^\.era-\d+$/u.test(t.segment))
        .sort((a, b) => Number(a.segment.slice(5)) - Number(b.segment.slice(5)));
    const main = threads.find((t) => !t.parentThreadId && t.segment === "main");
    return main ? [...eras, main] : eras;
}

function formatStepItemMd(item: StepItem): string {
    switch (item.kind) {
        case "user_message":
            return `### User\n\n${item.text}`;
        case "assistant_message":
            return `### Assistant\n\n${item.text}`;
        case "reasoning":
            return `<details>\n<summary>Reasoning</summary>\n\n${item.text}\n\n</details>`;
        case "tool_call":
            return `> **Tool Call**: \`${item.toolName}\` (${item.status})`;
        case "tool_result":
            return `> **Tool Result**: \`${item.toolName}\`${item.isError ? " (error)" : ""}\n>\n> \`\`\`\n> ${(item.output ?? "").replace(/\n/gu, "\n> ")}\n> \`\`\``;
        case "compaction":
            return `---\n\n*Context Compacted*\n\n${item.summary}\n\n---`;
        case "handoff":
            return `---\n\n*Context Handoff (${item.handoff.reason})*\n\n${item.handoff.summary}\n\n---`;
        case "plan_update":
            return `**Plan**\n${item.steps.map((s) => `- [${s.status}] ${s.title}`).join("\n")}`;
        case "diff_summary":
            return `**Diff Summary**\n${item.files.map((f) => `- \`${f.path}\` (+${f.additions}/-${f.deletions})`).join("\n")}`;
        case "status_note":
            return `> *Note*: ${item.text}`;
        case "ui_render":
            return `> *UI Render*: ${item.title ?? "Widget"}`;
        case "error":
            return `> **Error**: ${item.message}`;
    }
}

/** Registers every `<domain>.<method>` JSON-RPC handler expected by `HarnessClient`. */
export function registerClientRpcRoutes(registry: DomainRouteRegistry, d: DaemonDomains): void {
    const q = <M extends RpcMethodName>(
        method: M,
        handler: RpcRouteHandler<RpcResult<M>>,
        scope?: "read" | "operate" | "admin",
    ) => registry.register(method, handler, { mutating: false, ...(scope ? { scope } : {}) });
    const m = <M extends RpcMethodName>(
        method: M,
        handler: RpcRouteHandler<RpcResult<M>>,
        scope?: "read" | "operate" | "admin",
    ) => registry.register(method, handler, { mutating: true, ...(scope ? { scope } : {}) });
    const { store, bus, projects, sessions, providers, workspace, memory, board, review, inbox } =
        d;
    const { skills, settings, automation, channels } = d;

    const delBy =
        (
            key: string,
            fn: (id: string) => boolean | Promise<boolean>,
        ): RpcRouteHandler<{ readonly deleted: boolean }> =>
        async (p) => ({ deleted: await fn(rpcReqStr(p, key)) });
    const patchBy =
        <P, R>(key: string, fn: (id: string, patch: P) => R): RpcRouteHandler<R> =>
        (p) => {
            const id = rpcReqStr(p, key);
            const rest: Record<string, unknown> = { ...p };
            delete rest[key];
            return fn(id, rest as P);
        };
    const wsOk =
        (
            fn: (t: WorkspaceTarget, p: JsonObject, signal: AbortSignal) => Promise<unknown>,
        ): RpcRouteHandler<{ readonly ok: true }> =>
        async (p, ctx) => {
            await fn(resolveWorkspaceTarget(d, p), p, ctx.signal);
            return { ok: true };
        };
    const linkPrFromStatus = (sessionId: string, pr: PrStatusResult): LinkedPr =>
        review.linkPr(
            compactObject({
                sessionId,
                url: pr.url,
                number: pr.number,
                title: pr.title,
                state: pr.state,
                headBranch: pr.headBranch,
                baseBranch: pr.baseBranch,
            }) as Parameters<ReviewDomain["linkPr"]>[0],
        );
    const projectPathOf = (p: JsonObject) => {
        const id = rpcOptStr(p, "projectId");
        return id ? projects.get(id)?.path : undefined;
    };

    // ─── Sync & Projects ─────────────────────────────────────────────────────
    q("sync.bootstrap", async (): Promise<BootstrapSnapshot> => {
        // Await async filesystem scan BEFORE taking the synchronous SQLite snapshot so
        // `revision` and snapshot rows are strictly atomic.
        const skillList = await skills.list();
        return {
            revision: bus.getRevision(),
            eventLogId: store.getEventLogId(),
            projects: projects.list(),
            sessions: sessions.listSessions({ includeArchived: true }),
            threads: (
                store.stmt("SELECT * FROM threads ORDER BY created_at ASC, id ASC").all() as Record<
                    string,
                    unknown
                >[]
            ).map(rowToThread),
            inbox: inbox.list(),
            drivers: providers.listDrivers().map(sanitizeDriver),
            favoriteModels: providers.listFavoriteModels(),
            quotas: providers.listQuotas(),
            settings: settings.getSettings(),
            permissionRules: settings.listRules(),
            skills: skillList,
            pendingInteractions: sessions.listPendingInteractions(),
        };
    });
    q("sync.since", (p) => {
        const rev = rpcOptNum(p, "lastRevision");
        return rev !== undefined
            ? bus.readSince(Math.trunc(rev), rpcOptStr(p, "eventLogId"))
            : badParam("lastRevision must be a number");
    });

    m("projects.create", (p) => projects.create(reqFields(p, ["name", "path"])));
    m("projects.update", patchBy("projectId", projects.update.bind(projects)));
    m("projects.openScratch", (p, ctx) =>
        projects.openScratch(rpcOptStr(p, "instance"), ctx.signal),
    );
    m("projects.delete", async (p) => {
        const projectId = rpcReqStr(p, "projectId");
        for (const s of sessions.listSessions({ projectId, includeArchived: true })) {
            await sessions.deleteSession(s.id).catch(() => {});
        }
        await workspace
            .cleanupProjectWorktrees(projectId, { force: true, deleteBranch: true })
            .catch(() => {});
        return { deleted: projects.delete(projectId) };
    });

    // ─── Sessions ────────────────────────────────────────────────────────────

    m("sessions.create", async (p, ctx) => {
        const projectId = rpcReqStr(p, "projectId");
        const project = projects.get(projectId) ?? notFound("Project", projectId);
        const wantWt =
            rpcOptBool(p, "useWorktree") ?? project.worktreePolicy?.enabledByDefault ?? false;
        const createdWt = wantWt
            ? await workspace.createWorktree(
                  compactObject({
                      projectId,
                      repoTarget: repoTargetOf(project),
                      baseRef: rpcOptStr(p, "baseRef") ?? project.worktreePolicy?.baseRef,
                      policy: project.worktreePolicy,
                      signal: ctx.signal,
                  }) as Parameters<WorkspaceDomain["createWorktree"]>[0],
              )
            : undefined;
        try {
            const created = sessions.createSession(
                pickOpt(
                    p,
                    [
                        "title",
                        "driverInstanceId",
                        "model",
                        "executionMode",
                        "approvalProfile",
                        "reasoningEffort",
                        "memoryScopeId",
                        "profileId",
                    ],
                    [],
                    [],
                    {
                        projectId,
                        workspaceOverride: createdWt
                            ? {
                                  path: createdWt.worktree.path,
                                  branch: createdWt.worktree.branch,
                                  ownedByHarness: false,
                              }
                            : undefined,
                    },
                ),
            );
            if (createdWt) {
                store
                    .stmt("UPDATE worktrees SET session_id = ?, thread_id = ? WHERE id = ?")
                    .run(created.session.id, created.thread.id, createdWt.worktree.id);
                store.noteWrite();
            }
            const groupId = rpcOptStr(p, "groupId");
            const groupName = rpcOptStr(p, "groupName");
            if (groupId !== undefined || groupName !== undefined) {
                inbox.patch(created.session.id, compactObject({ groupId, groupName }));
            }
            return { session: created.session, thread: created.thread };
        } catch (err) {
            if (createdWt)
                await workspace
                    .removeWorktree(createdWt.worktree.id, { force: true })
                    .catch(() => {});
            throw err;
        }
    });
    m("sessions.update", (p) => {
        const sessionId = rpcReqStr(p, "sessionId");
        if (!sessions.getSession(sessionId)) notFound("Session", sessionId);
        return sessions.updateSession(
            sessionId,
            compactObject({
                title: rpcOptStr(p, "title"),
                titleLocked: rpcOptBool(p, "titleLocked"),
            }),
        );
    });
    m("sessions.delete", async (p) => ({
        deleted: await sessions.deleteSession(rpcReqStr(p, "sessionId")),
    }));
    m("sessions.settle", (p) => sessions.settleSession(rpcReqStr(p, "sessionId")));
    m("sessions.archive", (p) => sessions.archiveSession(rpcReqStr(p, "sessionId")));
    m("sessions.fork", async (p, ctx) => {
        const res = await sessions.forkSession(
            rpcReqStr(p, "sessionId"),
            pickOpt(p, ["threadId", "title"], [], [], {
                fromSeq: rpcOptNum(p, "seq"),
                signal: ctx.signal,
            }),
        );
        return { session: res.session, thread: res.thread };
    });
    m("sessions.switchDriver", (p) =>
        sessions.switchDriver(
            rpcReqStr(p, "sessionId"),
            rpcReqStr(p, "targetDriverInstanceId"),
            rpcOptStr(p, "targetModel"),
        ),
    );
    m("sessions.cancelPendingSwitch", (p) => {
        const sessionId = rpcReqStr(p, "sessionId");
        if (!sessions.getSession(sessionId)) notFound("Session", sessionId);
        return sessions.cancelPendingSwitch(sessionId);
    });
    m("sessions.moveProject", (p) =>
        sessions.moveProject(rpcReqStr(p, "sessionId"), rpcReqStr(p, "projectId")),
    );
    m("sessions.regenerateTitle", (p, ctx) =>
        sessions.regenerateTitle(rpcReqStr(p, "sessionId"), ctx.signal),
    );
    m("sessions.createSideChat", (p, ctx) =>
        sessions.createSideChat(
            rpcReqStr(p, "sessionId"),
            pickOpt(p, ["driverInstanceId", "model"], [], [], { signal: ctx.signal }),
        ),
    );
    m("sessions.deleteSideChat", delBy("threadId", sessions.deleteSideChat.bind(sessions)));

    // ─── Threads ─────────────────────────────────────────────────────────────

    q("threads.getItem", (p) => {
        const threadId = rpcReqStr(p, "threadId");
        const itemId = rpcReqStr(p, "itemId");
        return sessions.getItem(threadId, itemId) ?? notFound("Item", itemId);
    });
    q("threads.activity", async (p) => {
        const rawThreadId = rpcOptStr(p, "threadId");
        const rawSessionId = rpcOptStr(p, "sessionId");
        let thread: Thread | undefined;
        let sessionId = rawSessionId;
        if (rawThreadId) {
            thread = sessions.getThread(rawThreadId) ?? notFound("Thread", rawThreadId);
            if (rawSessionId && rawSessionId !== thread.sessionId) {
                badParam(`Thread "${rawThreadId}" does not belong to session "${rawSessionId}"`);
            }
            sessionId ??= thread.sessionId;
        } else if (sessionId) {
            const session = sessions.getSession(sessionId) ?? notFound("Session", sessionId);
            thread = session.activeThreadId
                ? sessions.getThread(session.activeThreadId)
                : sessions.listThreads(sessionId)[0];
        }
        if (!sessionId || !thread) {
            badParam("threads.activity requires threadId or sessionId with an active thread");
        }
        const target = resolveWorkspaceTarget(d, { threadId: thread!.id });
        const pids = collectOwnedPids(d, { sessionId: sessionId!, threadId: thread!.id });
        const ports = await workspace.listPorts(target, { pids }).catch(() => []);
        const act = sessions.getThreadActivity(sessionId!, thread!.id, ports);
        const runningTasks = workspace.tasks
            .list({ sessionId: sessionId! })
            .filter((t) => t.status === "running")
            .map((t) => ({ id: t.id, label: t.name, status: t.status }));
        return runningTasks.length > 0
            ? { ...act, backgroundTasks: [...act.backgroundTasks, ...runningTasks] }
            : act;
    });
    m("threads.clear", async (p) => ({
        cleared: true,
        thread: await sessions.clearThread(rpcReqStr(p, "threadId")),
    }));
    q("threads.transcript", (p, ctx) =>
        sessions.readThreadTranscript(
            rpcReqStr(p, "threadId"),
            pickOpt(p, [], ["beforeSeq", "limit"], [], { signal: ctx.signal }),
        ),
    );
    m(
        "threads.send",
        async (p) =>
            (
                await sessions.sendMessage(
                    rpcReqStr(p, "threadId"),
                    pickOpt(p, ["mode", "idempotencyKey"], [], [], {
                        prompt: optRaw(p, "prompt") ?? "",
                        attachments: optAtts(p),
                    }),
                )
            ).turn,
    );
    m(
        "threads.abort",
        async (p) => (await sessions.abortThread(rpcReqStr(p, "threadId")), { aborted: true }),
    );
    m("threads.setConfig", async (p) => {
        const threadId = rpcReqStr(p, "threadId");
        if (!sessions.getThread(threadId)) notFound("Thread", threadId);
        const model = rpcOptStr(p, "model");
        const reasoningEffort = rpcOptStr(p, "reasoningEffort");
        if (
            reasoningEffort !== undefined &&
            !VALID_REASONING_EFFORTS.has(reasoningEffort as ReasoningEffort)
        ) {
            badParam(`Invalid reasoningEffort "${reasoningEffort}"`);
        }
        const approvalProfile = rpcOptStr(p, "approvalProfile");
        if (
            approvalProfile !== undefined &&
            !VALID_APPROVAL_PROFILES.has(approvalProfile as ApprovalProfile)
        ) {
            badParam(`Invalid approvalProfile "${approvalProfile}"`);
        }
        const executionMode = rpcOptStr(p, "executionMode");
        if (
            executionMode !== undefined &&
            !VALID_EXECUTION_MODES.has(executionMode as ExecutionMode)
        ) {
            badParam(`Invalid executionMode "${executionMode}"`);
        }
        return sessions.setThreadConfig(
            threadId,
            compactObject({
                model,
                reasoningEffort: reasoningEffort as ReasoningEffort | undefined,
                approvalProfile: approvalProfile as ApprovalProfile | undefined,
                executionMode: executionMode as ExecutionMode | undefined,
            }),
        );
    });
    m("threads.compact", async (p, ctx) => ({
        compacted: true,
        summary: (await sessions.compactThread(rpcReqStr(p, "threadId"), { signal: ctx.signal }))
            .summary,
    }));
    m("threads.rollback", async (p) => {
        await sessions.rollbackThread(
            rpcReqStr(p, "threadId"),
            { turnId: rpcReqStr(p, "turnId") },
            pickOpt(p, [], [], ["restoreFiles"]),
        );
        return { rolledBack: true };
    });
    m(
        "threads.editAndResend",
        async (p) =>
            (
                await sessions.editAndResend(
                    rpcReqStr(p, "threadId"),
                    rpcReqStr(p, "turnId"),
                    pickOpt(p, [], [], ["restoreFiles"], {
                        prompt: optRaw(p, "prompt") ?? "",
                        attachments: optAtts(p),
                    }),
                )
            ).turn,
    );
    m("threads.updateQueuedTurn", (p) =>
        sessions.editQueuedTurn(
            rpcReqStr(p, "turnId"),
            compactObject({ prompt: optRaw(p, "prompt"), attachments: optAtts(p) }),
        ),
    );
    m("threads.cancelQueuedTurn", (p) => {
        sessions.cancelQueuedTurn(rpcReqStr(p, "turnId"));
        return { cancelled: true };
    });
    m("threads.sendQueuedNow", async (p): Promise<Turn> => {
        const turnId = rpcReqStr(p, "turnId");
        const res = await sessions.sendQueuedNow(turnId);
        return (
            ("turn" in res && res.turn) || {
                id: turnId,
                threadId: rpcOptStr(p, "threadId") ?? "",
                state: "running",
                prompt: "",
                createdAt: new Date().toISOString(),
            }
        );
    });
    m("threads.resolveInteraction", async (p) => {
        await sessions.resolveInteraction(
            rpcReqStr(p, "interactionId"),
            pickOpt(p, ["decision"], [], [], {
                answers:
                    p.answers && typeof p.answers === "object" && !Array.isArray(p.answers)
                        ? p.answers
                        : undefined,
                text: optRaw(p, "text"),
                attachments: optAtts(p),
            }),
        );
        return { resolved: true };
    });

    // ─── Providers ───────────────────────────────────────────────────────────

    m("providers.create", (p) =>
        sanitizeDriver(providers.createDriver(reqFields(p, ["name", "kind"]))),
    );
    m(
        "providers.update",
        patchBy("driverInstanceId", (id, patch) =>
            sanitizeDriver(
                providers.updateDriver(id, patch as Parameters<ProviderDomain["updateDriver"]>[1]),
            ),
        ),
    );
    m("providers.delete", delBy("driverInstanceId", providers.deleteDriver.bind(providers)));
    m("providers.refreshModels", (p, ctx) =>
        providers.refreshModels(rpcReqStr(p, "driverInstanceId"), ctx.signal),
    );
    m("providers.probe", (p, ctx) => providers.probe(rpcOptStr(p, "driverInstanceId"), ctx.signal));

    m("providers.toggleFavorite", (p) =>
        providers.toggleFavoriteModel(rpcReqStr(p, "driverInstanceId"), rpcReqStr(p, "modelId")),
    );
    q("providers.listQuotas", () => providers.listQuotas());
    m(
        "providers.refreshQuota",
        async (p, ctx) =>
            (await providers.refreshQuota(
                rpcReqStr(p, "driverInstanceId"),
                pickOpt(p, [], [], ["force"], { signal: ctx.signal }),
            )) ?? null,
    );
    q("providers.authConnections", (p) =>
        providers.listAuthConnections(rpcReqStr(p, "driverInstanceId")),
    );
    m("providers.authStart", (p) =>
        providers.startAuth(
            rpcReqStr(p, "driverInstanceId"),
            pickOpt(p, ["method", "apiKey", "targetProvider", "label"], [], []) as Parameters<
                ProviderDomain["startAuth"]
            >[1],
        ),
    );
    q("providers.authStatus", (p) => providers.getAuthStatus(rpcReqStr(p, "flowId")));
    m("providers.authSubmit", (p) =>
        providers.submitAuth(rpcReqStr(p, "flowId"), rpcReqStr(p, "input")),
    );
    m("providers.authCancel", (p) => providers.cancelAuth(rpcReqStr(p, "flowId")));
    m("providers.authLogout", (p) =>
        providers.logoutAuth(
            rpcReqStr(p, "driverInstanceId"),
            pickOpt(p, ["targetProvider", "credentialId"], [], []) as Parameters<
                ProviderDomain["logoutAuth"]
            >[1],
        ),
    );
    m("providers.authSwitch", (p) =>
        providers.switchAuthCredential(
            rpcReqStr(p, "driverInstanceId"),
            rpcReqStr(p, "targetProvider"),
            rpcOptStr(p, "credentialId"),
        ),
    );

    // ─── Workspace ───────────────────────────────────────────────────────────
    q("workspace.listDirs", (p, ctx) =>
        workspace.listDirs(pickOpt(p, ["instance", "path"], [], ["includeHidden"]), {
            signal: ctx.signal,
        }),
    );
    q("workspace.listPorts", (p) => {
        const scope = compactObject({
            projectId: rpcOptStr(p, "projectId"),
            sessionId: rpcOptStr(p, "sessionId"),
            threadId: rpcOptStr(p, "threadId"),
        }) as { projectId?: string; sessionId?: string; threadId?: string };
        return workspace.listPorts(
            scope.projectId || scope.sessionId || scope.threadId
                ? resolveWorkspaceTarget(d, p)
                : undefined,
            { pids: collectOwnedPids(d, scope) },
        );
    });
    q("workspace.listFiles", (p, ctx) =>
        workspace.listFiles(resolveWorkspaceTarget(d, p), rpcOptStr(p, "path"), {
            signal: ctx.signal,
        }),
    );
    q("workspace.readFile", async (p, ctx) => ({
        content: (
            await workspace.readFile(resolveWorkspaceTarget(d, p), rpcReqStr(p, "path"), {
                signal: ctx.signal,
            })
        ).content,
    }));
    m("workspace.writeFile", async (p, ctx) => {
        await workspace.writeFile(
            resolveWorkspaceTarget(d, p),
            rpcReqStr(p, "path"),
            optRaw(p, "content") ?? "",
            { signal: ctx.signal },
        );
        return { written: true };
    });
    q("workspace.searchFiles", async (p, ctx): Promise<WorkspaceFileEntry[]> => {
        const mode =
            (rpcOptStr(p, "mode") as "content" | "filename" | "all" | undefined) ?? "filename";
        const hits = await workspace.searchFiles(
            resolveWorkspaceTarget(d, p),
            optRaw(p, "query") ?? "",
            {
                mode,
                maxResults: rpcOptNum(p, "limit") ?? 100,
                signal: ctx.signal,
            },
        );
        const seen = new Set<string>();
        return hits.reduce<WorkspaceFileEntry[]>((acc, h) => {
            const key = mode === "content" ? `${h.path}:${h.line ?? 0}` : h.path;
            if (!seen.has(key)) {
                seen.add(key);
                acc.push({
                    path: h.path,
                    name: basename(h.path),
                    isDirectory: false,
                    ...(h.line !== undefined ? { line: h.line } : {}),
                    ...(h.text ? { snippet: h.text } : {}),
                });
            }
            return acc;
        }, []);
    });
    q("workspace.gitStatus", (p, ctx) =>
        workspace.gitStatus(resolveWorkspaceTarget(d, p), { signal: ctx.signal }),
    );
    q("workspace.gitDiff", async (p, ctx): Promise<readonly GitDiffFile[]> => {
        const mode = rpcOptStr(p, "mode");
        if (mode !== undefined && !VALID_GIT_DIFF_MODES.has(mode)) {
            badParam(`Invalid gitDiff mode "${mode}"`);
        }
        return workspace.gitDiff(
            resolveWorkspaceTarget(d, p),
            pickOpt(p, ["path", "baseRef", "mode"], [], ["staged", "ignoreWhitespace"], {
                signal: ctx.signal,
            }),
        );
    });
    m("workspace.gitSwitchBranch", async (p, ctx) => {
        const res = await workspace.gitSwitchBranch(
            resolveWorkspaceTarget(d, p),
            pickOpt(p, ["baseRef"], [], ["create"], { branch: rpcReqStr(p, "branch") }),
            { signal: ctx.signal },
        );
        return { ok: true, branch: res.branch };
    });
    m("workspace.gitDiscard", async (p, ctx) => {
        const res = await workspace.gitDiscard(
            resolveWorkspaceTarget(d, p),
            optStrArr(p, "paths") ?? [],
            { signal: ctx.signal },
        );
        return { ok: true, discarded: res.discarded };
    });
    const generateCommitMessage = async (
        target: WorkspaceTarget,
        p: JsonObject,
        signal: AbortSignal,
        explicitStaged?: boolean,
    ): Promise<string> => {
        let files = await workspace.gitDiff(target, { staged: explicitStaged ?? true, signal });
        if (files.length === 0 && explicitStaged === undefined) {
            files = await workspace.gitDiff(target, { staged: false, signal });
        }
        if (files.length === 0) {
            badParam("No git changes found to generate a commit message");
        }
        const diffSummary = files
            .map((f) => {
                const header = `${f.status} ${f.path} (+${f.additions}/-${f.deletions})`;
                return f.patch ? `${header}\n${f.patch}` : header;
            })
            .join("\n\n")
            .slice(0, 16_000);
        return providers.completeText(
            "commit_message",
            pickOpt(p, ["driverInstanceId", "model"], [], [], { prompt: diffSummary, signal }),
        );
    };
    m("workspace.generateCommitMessage", async (p, ctx) => ({
        message: await generateCommitMessage(
            resolveWorkspaceTarget(d, p),
            p,
            ctx.signal,
            rpcOptBool(p, "staged"),
        ),
    }));
    m("workspace.execScript", (p, ctx) =>
        workspace.execScript(
            resolveWorkspaceTarget(d, p),
            rpcReqStr(p, "command"),
            pickOpt(p, [], ["timeoutMs"], [], { signal: ctx.signal }),
        ),
    );
    q("workspace.listTasks", (p) => {
        const target = resolveWorkspaceTarget(d, p);
        const sessionId = rpcOptStr(p, "sessionId");
        return workspace.tasks.list({ ...(sessionId ? { sessionId } : {}), cwd: target.path });
    });
    m("workspace.startTask", (p) => {
        const target = resolveWorkspaceTarget(d, p);
        const sessionId = rpcOptStr(p, "sessionId");
        return workspace.tasks.start(target, {
            ...(rpcOptStr(p, "name") ? { name: rpcOptStr(p, "name") } : {}),
            command: rpcReqStr(p, "command"),
            ...(sessionId ? { sessionId } : {}),
            isLocal: workspace.pool.isLocalInstance(target.instance),
        });
    });
    q("workspace.readTaskOutput", (p) =>
        workspace.tasks.readOutput(
            rpcReqStr(p, "taskId"),
            rpcOptNum(p, "tailBytes"),
            rpcOptStr(p, "sessionId"),
        ),
    );
    m("workspace.stopTask", (p) =>
        workspace.tasks.stop(
            rpcReqStr(p, "taskId"),
            compactObject({
                force: rpcOptBool(p, "force"),
                sessionId: rpcOptStr(p, "sessionId"),
            }),
        ),
    );
    m(
        "workspace.gitStage",
        wsOk((t, p, signal) => workspace.gitStage(t, optStrArr(p, "paths"), { signal })),
    );
    m(
        "workspace.gitUnstage",
        wsOk((t, p, signal) => workspace.gitUnstage(t, optStrArr(p, "paths"), { signal })),
    );
    m(
        "workspace.gitStageHunk",
        wsOk((t, p, signal) =>
            workspace.gitStageHunk(t, optRaw(p, "patch") ?? "", {
                signal,
                unstage: rpcOptBool(p, "unstage"),
            }),
        ),
    );
    m(
        "workspace.gitDiscardHunk",
        wsOk((t, p, signal) => workspace.gitDiscardHunk(t, optRaw(p, "patch") ?? "", { signal })),
    );
    m("workspace.gitConflictAction", async (p, ctx) => {
        const action = rpcReqStr(p, "action") as "continue" | "abort";
        if (!VALID_CONFLICT_ACTIONS.has(action)) badParam(`Invalid conflict action "${action}"`);
        const { operation } = await workspace.gitConflictAction(
            resolveWorkspaceTarget(d, p),
            action,
            { signal: ctx.signal },
        );
        return { ok: true, operation };
    });
    m("workspace.runStackedGitAction", async (p, ctx): Promise<StackedGitActionResult> => {
        const action = rpcReqStr(p, "action") as StackedGitActionKind;
        if (!VALID_STACKED_GIT_ACTIONS.has(action)) {
            badParam(`Invalid stacked git action "${action}"`);
        }
        const rawBase = rpcOptStr(p, "baseBranch");
        let baseBranch: string | undefined;
        if (rawBase !== undefined) {
            try {
                baseBranch = validateGitRef("baseBranch", rawBase);
            } catch (err) {
                badParam(err instanceof Error ? err.message : String(err));
            }
        }
        const target = resolveWorkspaceTarget(d, p);
        if (rpcOptBool(p, "stageAll") === true) {
            await workspace.gitStage(target, undefined, { signal: ctx.signal });
        }
        const message =
            optRaw(p, "message")?.trim() ||
            (await generateCommitMessage(target, p, ctx.signal, true)).trim();
        if (!message) badParam("Commit message must not be empty");
        const committed = await workspace.gitCommit(target, message, { signal: ctx.signal });

        const shouldPush = action === "commit_push" || action === "commit_push_pr";
        if (shouldPush) {
            const hasUpstream = await workspace.gitHasUpstream(target, { signal: ctx.signal });
            await workspace.gitPush(target, { setUpstream: !hasUpstream, signal: ctx.signal });
        }

        let prUrl: string | undefined;
        let pr: LinkedPr | undefined;
        if (action === "commit_push_pr") {
            const [firstLine, ...restLines] = message.split(/\r?\n/u);
            let prStatus: PrStatusResult | null;
            try {
                prStatus = await workspace.createPr(
                    target,
                    pickOpt(p, [], [], ["draft"], {
                        title: rpcOptStr(p, "prTitle") ?? (firstLine?.trim() || "Update"),
                        body: optRaw(p, "prBody") ?? restLines.join("\n").trim(),
                        base: baseBranch,
                        signal: ctx.signal,
                    }),
                );
            } catch (err) {
                if (!/already exists/iu.test(err instanceof Error ? err.message : String(err))) {
                    throw err;
                }
                prStatus = await workspace.getPrStatus(target, undefined, { signal: ctx.signal });
                if (!prStatus) throw err;
            }
            prUrl = prStatus.url || undefined;
            const sessionId = rpcOptStr(p, "sessionId");
            if (sessionId && prStatus.url) {
                pr = {
                    ...linkPrFromStatus(sessionId, prStatus),
                    ...(prStatus.checks ? { checks: prStatus.checks } : {}),
                };
            }
        }

        return compactObject({
            commitSha: committed.sha,
            message,
            pushed: shouldPush,
            prUrl,
            pr,
        }) as StackedGitActionResult;
    });
    m("workspace.gitCommit", async (p, ctx) => ({
        sha: (
            await workspace.gitCommit(resolveWorkspaceTarget(d, p), rpcReqStr(p, "message"), {
                signal: ctx.signal,
            })
        ).sha,
    }));
    m(
        "workspace.gitPush",
        wsOk((t, _p, signal) => workspace.gitPush(t, { signal })),
    );
    q("workspace.gitBranches", async (p, ctx) => {
        const b = await workspace.gitBranches(resolveWorkspaceTarget(d, p), { signal: ctx.signal });
        return [...b.local, ...b.remote.map((r) => `remotes/${r}`)];
    });
    m(
        "workspace.initGit",
        wsOk((t, _p, signal) => workspace.initGit(t, { signal })),
    );
    m("workspace.cloneGit", (p, ctx) => {
        const destPath = rpcReqStr(p, "destPath");
        const pid = rpcOptStr(p, "projectId");
        const target = pid
            ? resolveWorkspaceTarget(d, { projectId: pid })
            : { instance: "local", path: dirname(destPath) };
        return workspace.cloneGit(target, rpcReqStr(p, "repoUrl"), destPath, {
            signal: ctx.signal,
        });
    });
    m("workspace.createPr", async (p, ctx): Promise<LinkedPr> => {
        const sessionId = rpcReqStr(p, "sessionId");
        const pr = await workspace.createPr(
            resolveWorkspaceTarget(d, { sessionId }),
            pickOpt(p, ["base"], [], ["draft"], {
                title: rpcReqStr(p, "title"),
                body: optRaw(p, "body"),
                signal: ctx.signal,
            }),
        );
        return linkPrFromStatus(sessionId, pr);
    });
    // Mutating: syncs `linked_prs` state and may trigger `onPrMerged` -> `settleSession` (R32).
    m("workspace.getPrStatus", async (p, ctx): Promise<LinkedPr> => {
        const sessionId = rpcReqStr(p, "sessionId");
        const status = await workspace.getPrStatus(
            resolveWorkspaceTarget(d, { sessionId }),
            optPrRef(p),
            { signal: ctx.signal },
        );
        if (!status) throw new RpcRouteError("rpc.not_found", "No pull request found", 404);
        const existing = review
            .listPrs(sessionId)
            .find((e) => e.url === status.url || e.number === status.number);
        const updated = existing
            ? review.updatePrState(existing.id, status.state, {
                  number: status.number,
                  title: status.title,
                  headBranch: status.headBranch ?? null,
                  baseBranch: status.baseBranch ?? null,
              })
            : linkPrFromStatus(sessionId, status);
        return status.checks ? { ...updated, checks: status.checks } : updated;
    });
    q("workspace.getPrChecks", async (p, ctx) => {
        const status = await workspace.getPrStatus(resolveWorkspaceTarget(d, p), optPrRef(p), {
            signal: ctx.signal,
        });
        return {
            ...(status?.number ? { prNumber: status.number } : {}),
            ...(status?.url ? { prUrl: status.url } : {}),
            checks: status?.checks ?? [],
        };
    });
    q("workspace.getFailedCheckLogs", (p, ctx) => {
        const prNumber = p.prNumber !== undefined ? reqPosInt(p, "prNumber") : undefined;
        return workspace.getFailedCheckLogs(
            resolveWorkspaceTarget(d, p),
            compactObject({ runId: rpcOptStr(p, "runId"), prNumber }),
            { signal: ctx.signal },
        );
    });
    q("workspace.listWorktrees", (p) => workspace.listWorktrees(pickOpt(p, ["projectId"])));
    m("workspace.createWorktree", async (p, ctx) => {
        const projectId = rpcReqStr(p, "projectId");
        const project = projects.get(projectId) ?? notFound("Project", projectId);
        return (
            await workspace.createWorktree(
                pickOpt(p, ["sessionId", "branch", "baseRef"], [], [], {
                    projectId,
                    repoTarget: repoTargetOf(project),
                    policy: project.worktreePolicy,
                    signal: ctx.signal,
                }),
            )
        ).worktree;
    });
    m("workspace.removeWorktree", async (p, ctx) => ({
        removed: (
            await workspace.removeWorktree(
                rpcReqStr(p, "worktreeId"),
                pickOpt(p, [], [], ["force"], { signal: ctx.signal }),
            )
        ).removed,
    }));
    q("workspace.scanCleanableWorktrees", (p, ctx) =>
        workspace.scanCleanableWorktrees(pickOpt(p, ["projectId"]), { signal: ctx.signal }),
    );
    m("workspace.pruneCleanableWorktrees", (p, ctx) =>
        workspace.pruneCleanableWorktrees(
            compactObject({
                projectId: rpcOptStr(p, "projectId"),
                worktreeIds: optStrArr(p, "worktreeIds"),
            }),
            { signal: ctx.signal },
        ),
    );
    q("workspace.listCheckpoints", (p, ctx) => {
        const sessionId = rpcReqStr(p, "sessionId");
        return workspace.listCheckpoints(resolveWorkspaceTarget(d, { sessionId }), {
            scope: sessionId,
            signal: ctx.signal,
        });
    });
    m("workspace.createCheckpoint", (p, ctx) => {
        const sessionId = rpcReqStr(p, "sessionId");
        return workspace.createCheckpoint(
            resolveWorkspaceTarget(d, { sessionId }),
            pickOpt(p, ["message"], [], [], { scope: sessionId, signal: ctx.signal }),
        );
    });
    m("workspace.restoreCheckpoint", async (p, ctx) => {
        await workspace.restoreCheckpoint(
            resolveWorkspaceTarget(d, { sessionId: rpcReqStr(p, "sessionId") }),
            rpcReqStr(p, "ref"),
            { signal: ctx.signal },
        );
        return { restored: true };
    });
    q("workspace.diffCheckpoints", async (p, ctx): Promise<readonly GitDiffFile[]> => {
        const res = await workspace.diffCheckpoints(
            resolveWorkspaceTarget(d, p),
            rpcReqStr(p, "fromRef"),
            rpcOptStr(p, "toRef"),
            {
                ignoreWhitespace: rpcOptBool(p, "ignoreWhitespace"),
                signal: ctx.signal,
            },
        );
        return res.files;
    });
    q("workspace.listInstances", async (_p, ctx) =>
        (await workspace.pool.listInstances(ctx.signal).catch(() => [])).map(
            (entry) => compactObject({ ...entry }) as JsonObject,
        ),
    );

    // ─── Memory, Board, Review, Inbox, Skills ────────────────────────────────
    q("memory.list", (p) => {
        const sessionId = rpcOptStr(p, "sessionId");
        const explicitScope = rpcOptStr(p, "memoryScopeId");
        const sessionScope = sessionId ? sessions.getSession(sessionId)?.memoryScopeId : undefined;
        const resolvedScope = explicitScope ?? sessionScope ?? null;
        return memory.list({
            ...pickOpt(p, ["scope", "projectId", "sessionId", "threadId"], ["limit"]),
            memoryScopeId: resolvedScope,
        });
    });

    m("memory.upsert", (p) => {
        const input = reqFields<Parameters<typeof memory.upsert>[0]>(p, [
            "scope",
            "key",
            "title",
            "content",
        ]);
        if (input.scope === "session" && input.sessionId) {
            const scopeId =
                sessions.ensureSessionMemoryScope(input.sessionId) ?? `session:${input.sessionId}`;
            return memory.upsert({ ...input, memoryScopeId: scopeId });
        }
        return memory.upsert(input);
    });
    m("memory.delete", delBy("memoryId", memory.delete.bind(memory)));
    q("memory.search", (p) => {
        const sessionId = rpcOptStr(p, "sessionId");
        const explicitScope = rpcOptStr(p, "memoryScopeId");
        const sessionScope = sessionId ? sessions.getSession(sessionId)?.memoryScopeId : undefined;
        const resolvedScope = explicitScope ?? sessionScope ?? null;
        return memory.search(rpcReqStr(p, "query"), {
            ...pickOpt(p, ["projectId", "sessionId"], ["limit"]),
            memoryScopeId: resolvedScope,
        });
    });
    q("memory.listScopes", () => memory.listScopes());
    q("memory.listPassiveTopics", (p) =>
        memory
            .listPassiveTopics(rpcReqStr(p, "memoryScopeId"), rpcOptNum(p, "limit") ?? 50)
            .map((t) => compactObject({ ...t }) as JsonObject),
    );
    q("memory.listPassiveEvents", (p) =>
        memory
            .listPassiveEvents(
                rpcReqStr(p, "memoryScopeId"),
                rpcOptStr(p, "topicId"),
                rpcOptNum(p, "limit") ?? 50,
            )
            .map((e) => compactObject({ ...e }) as JsonObject),
    );
    m("memory.deletePassiveTopic", (p) => ({
        deleted: memory.deletePassiveTopic(rpcReqStr(p, "memoryScopeId"), rpcReqStr(p, "topicId")),
    }));

    q("board.list", (p) => board.list(rpcReqStr(p, "sessionId"), pickOpt(p, ["topic"], ["limit"])));
    m("board.post", (p) => {
        const authorThreadId = rpcOptStr(p, "authorThreadId");
        let authorPath: string | undefined;
        if (authorThreadId) {
            try {
                authorPath = sessions.resolveThreadPath(authorThreadId);
            } catch {
                authorPath = undefined;
            }
        }
        return board.post(
            compactObject({
                sessionId: rpcReqStr(p, "sessionId"),
                topic: rpcReqStr(p, "topic"),
                body: rpcReqStr(p, "body"),
                authorThreadId,
                authorPath,
            }) as Parameters<BoardDomain["post"]>[0],
        );
    });
    m("board.delete", delBy("postId", board.delete.bind(board)));

    q("review.listComments", (p) => review.listComments(rpcReqStr(p, "sessionId")));
    m("review.addComment", async (p) => {
        const comment = review.addComment(
            reqFields(p, ["sessionId", "filePath", "body"], ["lineStart"]),
        );
        if (rpcOptBool(p, "sendToAgent") === true) {
            const session = sessions.getSession(comment.sessionId);
            const activeThreadId = session?.activeThreadId;
            if (activeThreadId) {
                const lineRange =
                    comment.lineEnd !== undefined && comment.lineEnd !== comment.lineStart
                        ? `${comment.lineStart}-${comment.lineEnd}`
                        : `${comment.lineStart}`;
                const sideTag = comment.side ? ` (${comment.side})` : "";
                const excerptBlock = comment.excerpt
                    ? `\n\n${comment.excerpt.includes("```") ? "````" : "```"}\n${comment.excerpt}\n${comment.excerpt.includes("```") ? "````" : "```"}`
                    : "";
                try {
                    await sessions.sendMessage(activeThreadId, {
                        prompt: `Review comment on \`${comment.filePath}:${lineRange}\`${sideTag}:${excerptBlock}\n\n${comment.body}`,
                        mode: "followUp",
                    });
                } catch {
                    // Comment is already committed; do not fail RPC and cause duplicate retries.
                }
            }
        }
        return comment;
    });
    m("review.updateComment", patchBy("commentId", review.updateComment.bind(review)));
    m("review.deleteComment", delBy("commentId", review.deleteComment.bind(review)));
    q("review.listPrs", (p) => review.listPrs(rpcReqStr(p, "sessionId")));
    m("review.linkPr", (p) => review.linkPr(reqFields(p, ["sessionId", "url"])));
    m("review.unlinkPr", delBy("prId", review.unlinkPr.bind(review)));

    m("inbox.update", patchBy("sessionId", inbox.patch.bind(inbox)));

    q("skills.list", (p) => skills.list(projectPathOf(p)));
    q("skills.refresh", (p) => skills.scan(projectPathOf(p)));
    q("skills.get", async (p) => {
        const name = rpcReqStr(p, "name");
        const skill = (await skills.get(name, projectPathOf(p))) ?? notFound("Skill", name);
        return {
            skill,
            content: await readFile(join(skill.path, "SKILL.md"), "utf8").catch(() => ""),
        };
    });

    // ─── Settings, Permissions & Prompts Preview ─────────────────────────────
    q("settings.get", () => settings.getSettings());
    m("settings.update", (p) => {
        const patch: Record<string, unknown> = { ...p };
        return settings.updateSettings(
            patch as Parameters<SettingsPolicyDomain["updateSettings"]>[0],
        );
    });
    m("settings.reset", () => settings.reset());

    m("permissions.addRule", (p) =>
        settings.addRule(reqFields(p, ["scope", "toolPattern", "decision"])),
    );
    m("permissions.updateRule", (p) => {
        const ruleId = rpcReqStr(p, "ruleId");
        if (!settings.getRule(ruleId)) notFound("Permission rule", ruleId);
        const decision = rpcOptStr(p, "decision");
        if (
            decision !== undefined &&
            !VALID_PERMISSION_DECISIONS.has(decision as PermissionDecision)
        ) {
            badParam(`Invalid permission decision "${decision}"`);
        }
        if (p.toolPattern === null) badParam("toolPattern must not be empty");
        const toolPattern = typeof p.toolPattern === "string" ? p.toolPattern.trim() : undefined;
        if (toolPattern !== undefined && !toolPattern) badParam("toolPattern must not be empty");
        return settings.updateRule(
            ruleId,
            compactObject({
                toolPattern,
                commandPattern:
                    p.commandPattern === null
                        ? null
                        : typeof p.commandPattern === "string"
                          ? p.commandPattern
                          : undefined,
                decision: decision as PermissionDecision | undefined,
                note: p.note === null ? null : typeof p.note === "string" ? p.note : undefined,
            }),
        );
    });
    m("permissions.deleteRule", delBy("ruleId", settings.deleteRule.bind(settings)));

    q("prompts.preview", (p) =>
        sessions.previewSystemPrompt(
            rpcReqStr(p, "threadId"),
            pickOpt(p, ["prompt", "driverInstanceId"]),
        ),
    );

    // ─── Automation, Channels, Search & Export ───────────────────────────────
    q("automation.listTriggers", (p) =>
        automation.listTriggers(pickOpt(p, ["sessionId"], ["limit"])).map(sanitizeTrigger),
    );
    m("automation.createTrigger", (p) => {
        const rawHours =
            p.activeHours && typeof p.activeHours === "object" && !Array.isArray(p.activeHours)
                ? (p.activeHours as { start?: unknown; end?: unknown })
                : undefined;
        const activeHours =
            typeof rawHours?.start === "string" && typeof rawHours?.end === "string"
                ? { start: rawHours.start, end: rawHours.end }
                : undefined;
        return sanitizeTrigger(
            automation.createTrigger(
                pickOpt(
                    p,
                    [
                        "threadId",
                        "deliveryMode",
                        "callbackSecret",
                        "taskId",
                        "at",
                        "timezone",
                        "bindingId",
                        "staticText",
                    ],
                    ["intervalMs"],
                    ["enabled", "isolated", "once", "idleOnly", "silentWhenOk"],
                    {
                        sessionId: rpcReqStr(p, "sessionId"),
                        name: rpcReqStr(p, "name"),
                        kind: rpcReqStr(p, "kind") as TriggerKind,
                        prompt: rpcReqStr(p, "prompt"),
                        cronExpression: optRaw(p, "cronExpression"),
                        eventType: optRaw(p, "eventType"),
                        callbackToken: optRaw(p, "callbackToken"),
                        ...(activeHours ? { activeHours } : {}),
                    },
                ),
            ),
        );
    });
    m(
        "automation.updateTrigger",
        patchBy("triggerId", (id, patch) =>
            sanitizeTrigger(
                automation.updateTrigger(
                    id,
                    patch as Parameters<AutomationDomain["updateTrigger"]>[1],
                ),
            ),
        ),
    );
    m("automation.deleteTrigger", delBy("triggerId", automation.deleteTrigger.bind(automation)));
    m("automation.fireTrigger", (p) => {
        const triggerId = rpcReqStr(p, "triggerId");
        if (!automation.getTrigger(triggerId)) notFound("Trigger", triggerId);
        return automation.fireTriggerNow(triggerId);
    });

    q("channels.listBots", () => channels.listBots().map(sanitizeBot));
    m("channels.createBot", (p) =>
        sanitizeBot(channels.createBot(reqFields(p, ["name", "platform"]))),
    );
    m(
        "channels.updateBot",
        patchBy("botId", (id, patch) =>
            sanitizeBot(channels.updateBot(id, patch as Parameters<ChannelDomain["updateBot"]>[1])),
        ),
    );
    m("channels.deleteBot", delBy("botId", channels.deleteBot.bind(channels)));
    m("channels.testBot", (p, ctx) => channels.testBot(rpcReqStr(p, "botId"), ctx.signal));
    q("channels.getPersona", (p) => channels.getPersona(rpcReqStr(p, "sessionId")) ?? null);
    m("channels.setPersona", (p) => channels.upsertPersona(reqFields(p, ["sessionId", "name"])));
    q("channels.listBindings", (p) => channels.listBindings(pickOpt(p, ["botId", "sessionId"])));
    m("channels.createBinding", (p) =>
        channels.createBinding(reqFields(p, ["botId", "sessionId", "externalChatId"])),
    );
    m("channels.updateBinding", (p) => {
        const bindingId = rpcReqStr(p, "bindingId");
        if (!channels.getBinding(bindingId)) notFound("Channel binding", bindingId);
        const replyMode = rpcOptStr(p, "replyMode");
        if (replyMode !== undefined && !VALID_REPLY_MODES.has(replyMode as ChannelReplyMode)) {
            badParam(`Invalid replyMode "${replyMode}"`);
        }
        const { bindingId: _ignore, ...rest } = p;
        return channels.updateBinding(
            bindingId,
            compactObject({
                ...rest,
                label: p.label === null ? null : typeof p.label === "string" ? p.label : undefined,
                replyMode: replyMode as ChannelReplyMode | undefined,
                inboundEnabled: rpcOptBool(p, "inboundEnabled"),
                outboundEnabled: rpcOptBool(p, "outboundEnabled"),
                enabled: rpcOptBool(p, "enabled"),
            }) as Parameters<ChannelDomain["updateBinding"]>[1],
        );
    });
    m("channels.deleteBinding", delBy("bindingId", channels.deleteBinding.bind(channels)));
    q("channels.listProfiles", () => channels.listProfiles());
    m("channels.upsertProfile", (p) => channels.upsertProfile(reqFields(p, ["name"])));
    m("channels.deleteProfile", delBy("profileId", channels.deleteProfile.bind(channels)));
    q("channels.listPrincipals", (p) => channels.listPrincipals(pickOpt(p, ["botId", "role"])));
    m("channels.upsertPrincipal", (p) =>
        channels.upsertPrincipal(reqFields(p, ["botId", "platformUserId", "role"])),
    );
    m("channels.deletePrincipal", delBy("principalId", channels.deletePrincipal.bind(channels)));
    q(
        "channels.endpointInfo",
        () => d.getEndpointInfo?.() ?? { directBaseUrl: "", directWsBaseUrl: "" },
    );
    q("channels.listPairings", (p) => channels.listPendingPairings(rpcOptStr(p, "botId")));
    m("channels.approvePairing", (p) => {
        const rawRole = rpcOptStr(p, "role");
        if (
            rawRole !== undefined &&
            rawRole !== "owner" &&
            rawRole !== "trusted" &&
            rawRole !== "member"
        ) {
            badParam(`Invalid principal role "${rawRole}"`);
        }
        const role: "owner" | "trusted" | "member" | undefined =
            rawRole === "owner" || rawRole === "trusted" || rawRole === "member"
                ? rawRole
                : undefined;
        return channels.approvePairing({
            code: rpcReqStr(p, "code"),
            ...(role ? { role } : {}),
            ...(rpcOptStr(p, "displayName") ? { displayName: rpcOptStr(p, "displayName") } : {}),
            ...(rpcOptStr(p, "sessionId") ? { sessionId: rpcOptStr(p, "sessionId") } : {}),
        });
    });
    m("channels.revokePairing", (p) => ({
        revoked: channels.revokePairing(rpcReqStr(p, "code")),
    }));
    q("channels.listOutbox", (p) => {
        const rawStatus = rpcOptStr(p, "status");
        const validStatuses = new Set([
            "pending",
            "sending",
            "delivered",
            "retryable",
            "failed",
            "uncertain",
        ]);
        if (rawStatus !== undefined && !validStatuses.has(rawStatus)) {
            badParam(`Invalid outbox status "${rawStatus}"`);
        }
        return channels.listOutbox(
            compactObject({
                botId: rpcOptStr(p, "botId"),
                status: rawStatus as
                    | "pending"
                    | "sending"
                    | "delivered"
                    | "retryable"
                    | "failed"
                    | "uncertain"
                    | undefined,
                turnId: rpcOptStr(p, "turnId"),
                limit: rpcOptNum(p, "limit"),
            }),
        );
    });
    m("channels.redeliverOutbox", (p) => channels.redeliverOutbox(rpcReqStr(p, "outboxId")));
    q("channels.discoverChats", (p) => channels.discoverChats(rpcReqStr(p, "botId")));
    q("channels.listInbox", (p) =>
        channels.listInbox(
            compactObject({
                botId: rpcOptStr(p, "botId"),
                status: rpcOptStr(p, "status") as
                    "pending" | "processing" | "completed" | "failed" | undefined,
                limit: rpcOptNum(p, "limit"),
            }),
        ),
    );
    q("channels.getQuotaUsage", (p) => channels.getQuotaUsage(rpcReqStr(p, "botId")));
    q("channels.getE2eeStatus", (p) => channels.getMatrixE2eeStatus(rpcReqStr(p, "botId")));
    m("channels.resolveVerification", (p) =>
        channels.resolveMatrixVerification(
            rpcReqStr(p, "botId"),
            rpcReqStr(p, "transactionId"),
            Boolean(p.accept),
        ),
    );

    q("search.query", (p) => {
        const query = rpcReqStr(p, "query");
        const projectId = rpcOptStr(p, "projectId");
        const sessionId = rpcOptStr(p, "sessionId");
        const explicitScope = rpcOptStr(p, "memoryScopeId");
        const sessionScope = sessionId ? sessions.getSession(sessionId)?.memoryScopeId : undefined;
        const resolvedScope = explicitScope ?? sessionScope ?? null;
        const limit = rpcOptNum(p, "limit") ?? 50;
        let hits = store.searchItems(
            query,
            compactObject({
                projectId,
                sessionId,
                limit: projectId && !sessionId ? limit * 3 : limit,
            }),
        );
        if (projectId && !sessionId) {
            const allowed = new Set(
                sessions
                    .listSessions({ projectId, includeArchived: true })
                    .filter((s) =>
                        resolvedScope ? s.memoryScopeId === resolvedScope : !s.memoryScopeId,
                    )
                    .map((s) => s.id),
            );
            hits = hits.filter((h) => allowed.has(h.sessionId)).slice(0, limit);
        }
        const items = hits.map((h) => ({
            item: JSON.parse(h.payloadJson) as StepItem,
            sessionId: h.sessionId,
            snippet: h.text.slice(0, 240),
        }));
        const memories = rpcOptBool(p, "includeMemories")
            ? memory.search(query, {
                  ...compactObject({ projectId, sessionId, limit }),
                  memoryScopeId: resolvedScope,
              })
            : undefined;
        return { items, ...(memories !== undefined ? { memories } : {}) };
    });

    q("export.transcript", async (p, ctx) => {
        const sessionId = rpcReqStr(p, "sessionId");
        const session = sessions.getSession(sessionId) ?? notFound("Session", sessionId);
        const format = rpcReqStr(p, "format");
        if (format !== "jsonl" && format !== "md")
            badParam(`Unsupported export format "${format}"`);
        const explicitId = rpcOptStr(p, "threadId");
        let targets: Thread[];
        if (explicitId) {
            const explicitThread = sessions.getThread(explicitId) ?? notFound("Thread", explicitId);
            if (explicitThread.sessionId !== sessionId) {
                badParam(`Thread "${explicitId}" does not belong to session "${sessionId}"`);
            }
            targets = [explicitThread];
        } else {
            targets = orderMainEraThreads(sessions.listThreads(sessionId));
        }
        const collected: { readonly thread: Thread; readonly items: readonly StepItem[] }[] = [];
        for (const thread of targets) {
            const items =
                thread.backing.kind === "projected"
                    ? (
                          await sessions.readThreadTranscript(thread.id, {
                              limit: 1000,
                              signal: ctx.signal,
                          })
                      ).items
                    : (
                          store
                              .stmt(
                                  "SELECT payload_json FROM items WHERE thread_id = ? ORDER BY seq ASC",
                              )
                              .all(thread.id) as { payload_json: string }[]
                      ).map((r) => JSON.parse(r.payload_json) as StepItem);
            collected.push({ thread, items });
        }
        if (format === "jsonl") {
            return {
                format,
                filename: `harness-${session.id}.jsonl`,
                content: collected.flatMap((c) => c.items.map((i) => JSON.stringify(i))).join("\n"),
            };
        }
        const sections = [`# ${session.title}\n\nSession: \`${session.id}\``];
        for (const c of collected) {
            if (collected.length > 1)
                sections.push(`## Thread \`${c.thread.segment}\` (${c.thread.id})`);
            for (const item of c.items) sections.push(formatStepItemMd(item));
        }
        return {
            format: "md",
            filename: `harness-${session.id}.md`,
            content: sections.join("\n\n"),
        };
    });
}
