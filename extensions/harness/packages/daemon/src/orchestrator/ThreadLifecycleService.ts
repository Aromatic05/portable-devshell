import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";

import * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";
import * as Ops from "../services/HarnessOps.js";
import { orderDriverConfigs } from "../storage/Schema.js";
import { validateGitCloneUrl } from "../vcs/GitParsers.js";
import type { VcsService } from "../vcs/VcsService.js";
import { buildPortableHandoff, evaluateCacheExpiryHandoff } from "./ContextLifecycle.js";
import {
    emitPerms,
    getEffectivePermissionPolicy,
    resolveEffectiveAllowedInstances,
} from "./PermissionPolicy.js";
import * as Q from "./Queues.js";
import { fail, guardVcs, guardVcsAsync } from "./Queues.js";
import type { WorkspaceAccessService } from "./WorkspaceAccessService.js";
const { compactObj } = Core;
const { pickNullable, threadScope, upsertStamp } = Q;

export class ThreadLifecycleService {
    readonly #rt: Q.OrchestratorRuntime;
    readonly #ws: WorkspaceAccessService;
    constructor(rt: Q.OrchestratorRuntime, ws: WorkspaceAccessService) {
        this.#rt = rt;
        this.#ws = ws;
    }
    pickBestDriver(
        candidates: readonly C.DriverInstanceConfig[],
    ): C.DriverInstanceConfig | undefined {
        const byId = new Map(this.#rt.providerStatus.getStatuses().map((e) => [e.config.id, e]));
        return (
            candidates.find(
                (c) => byId.get(c.id)?.available && byId.get(c.id)?.status === "ready",
            ) ??
            candidates.find((c) => byId.get(c.id)?.available) ??
            candidates[0]
        );
    }
    resolveDriverConfig(driverInstanceId?: string): C.DriverInstanceConfig {
        const { store } = this.#rt;
        if (driverInstanceId) {
            const c =
                store.getDriverConfig(driverInstanceId) ??
                fail("driver.not_found", `Driver instance "${driverInstanceId}" not found.`);
            if (!c.enabled) fail("driver.disabled", `Driver instance "${c.id}" is disabled.`);
            return c;
        }
        const enabled = orderDriverConfigs(store.listDriverConfigs()).filter((c) => c.enabled);
        return enabled.length
            ? this.pickBestDriver(enabled)!
            : fail("driver.none_configured", "No enabled driver instances configured.");
    }
    buildHandoff(
        thread: C.ThreadRecord,
        items: readonly C.StepItem[],
        opts?: { sourceThreadId?: string; sourceLabel?: string; priorSummary?: string },
    ): string {
        const { store } = this.#rt;
        return buildPortableHandoff(items, {
            tokenCap: store.getGlobalSettings().handoffTokenCap,
            priorSummary: opts?.priorSummary,
            diffComments: store.listDiffComments(opts?.sourceThreadId ?? thread.id),
            sourceLabel: opts?.sourceLabel ?? thread.title,
        });
    }
    #invalidateCompact(id: string): void {
        this.#rt.bgCompaction.invalidate(id);
        this.#rt.clearTimer(`idle-compact:${id}`);
    }
    #resetCommands(t: C.ThreadRecord): void {
        this.#rt.threadAvailableCommands.delete(t.id);
        this.#rt.threadToolSurfaceStats.delete(t.id);
        this.#rt.emit(
            { type: "thread.commands_updated", threadId: t.id, commands: [] },
            threadScope(t),
        );
    }
    setPendingHandoff(
        thread: C.ThreadRecord,
        reason: C.HandoffReason,
        items: readonly C.StepItem[],
        extra: Partial<C.ThreadRecord> = {},
        keepExternal = false,
    ): C.ThreadRecord {
        const now = new Date().toISOString();
        const prev = thread.pendingHandoff;
        const pendingHandoff: C.ThreadPendingHandoff =
            reason === "driver_switch" && prev && prev.reason !== "manual"
                ? prev
                : (compactObj({
                      reason,
                      fromDriverInstanceId: prev?.fromDriverInstanceId ?? thread.driverInstanceId,
                      fromDriverKind: prev?.fromDriverKind ?? thread.driverKind,
                      fromModel: prev ? prev.fromModel : thread.model,
                      sourceSeq: prev?.sourceSeq ?? items.at(-1)?.seq ?? 0,
                      createdAt: now,
                  }) as C.ThreadPendingHandoff);
        this.#invalidateCompact(thread.id);
        return this.#rt.patchThread(thread, {
            ...extra,
            ...(keepExternal
                ? {}
                : { externalSessionId: undefined, promptCacheExpiresAt: undefined }),
            pendingHandoff,
            updatedAt: extra.updatedAt ?? now,
        })!;
    }
    consumePendingHandoff(
        thread: C.ThreadRecord,
        targetDrvCfg: C.DriverInstanceConfig,
        targetModel?: string,
    ): { thread: C.ThreadRecord; bootstrap?: Q.TurnHandoffBootstrap } {
        const rt = this.#rt;
        const items = rt.store.listItems(thread.id);
        const gs = rt.store.getGlobalSettings();
        const pending =
            thread.pendingHandoff ??
            evaluateCacheExpiryHandoff(
                thread,
                rt.store.listTurns(thread.id),
                items,
                gs,
                Date.now(),
            );
        if (!pending) return { thread };
        const packet = buildPortableHandoff(items, {
            tokenCap: gs.handoffTokenCap,
            priorSummary: thread.compactionSummary,
            diffComments: rt.store.listDiffComments(thread.id),
            sourceLabel: thread.title,
        });
        const now = new Date().toISOString();
        const updated = rt.patchThread(thread, {
            externalSessionId: undefined,
            promptCacheExpiresAt: undefined,
            pendingHandoff: undefined,
            updatedAt: now,
        })!;
        if (!packet) return { thread: updated };
        const handoff = compactObj({
            reason: pending.reason,
            fromDriverInstanceId: pending.fromDriverInstanceId,
            fromDriverKind: pending.fromDriverKind,
            fromModel: pending.fromModel,
            toDriverInstanceId: targetDrvCfg.id,
            toDriverKind: targetDrvCfg.driver,
            toModel: targetModel ?? updated.model ?? targetDrvCfg.model,
            sourceSeq: pending.sourceSeq,
        }) as C.HandoffNoticeMeta;
        rt.emitItem(
            updated,
            {
                kind: "system_notice",
                id: `notice:handoff:${randomUUID()}`,
                level: "info",
                text: packet,
                handoff,
            },
            now,
        );
        return { thread: updated, bootstrap: { packet, sourceSeq: pending.sourceSeq } };
    }
    handleProjectUpsert(
        cmd: Extract<C.HarnessCommand, { type: "project.create" | "project.update" }>,
    ): C.JsonValue {
        const rt = this.#rt;
        const ex = cmd.type === "project.update" ? rt.requireProject(cmd.projectId) : undefined;
        const rec: Record<string, unknown> = {
            ...upsertStamp(ex),
            name: cmd.name !== undefined ? cmd.name.trim() : ex!.name,
            target: cmd.target ?? ex!.target,
            gitWorktreeDefault: cmd.gitWorktreeDefault ?? ex?.gitWorktreeDefault,
        };
        const nullableKeys =
            "defaultDriverInstanceId instructions defaultModel defaultExecutionMode defaultApprovalProfile defaultReasoningEffort worktreeBaseRef worktreeSubmodules worktreeSparsePatternsPath worktreeRetentionLimit textGenDriverInstanceId textGenModel".split(
                " ",
            );
        const cmdRec = cmd as Record<string, unknown>;
        const exRec = ex as Record<string, unknown> | undefined;
        for (const k of nullableKeys) rec[k] = pickNullable(cmdRec[k], exRec?.[k]);
        const ai = pickNullable(cmd.allowedInstances, ex?.allowedInstances);
        const ae = pickNullable(cmd.attachedEnvironments, ex?.attachedEnvironments);
        const ar = pickNullable(cmd.approvalRules, ex?.approvalRules);
        const sc = pickNullable(cmd.scripts, ex?.scripts);
        rec.allowedInstances = ai ? [...ai] : undefined;
        rec.attachedEnvironments = ae?.map((e) => ({ ...e }));
        rec.approvalRules = ar ? [...ar] : undefined;
        rec.scripts = sc ? [...sc] : undefined;
        const project = compactObj(rec) as unknown as C.ProjectRecord;
        rt.emit({ type: "project.upserted", project }, { projectId: project.id });
        rt.skillScanner.invalidateCache();
        return { projectId: project.id };
    }
    async handleProjectOpenScratch(instance?: string): Promise<C.JsonValue> {
        const rt = this.#rt;
        const loc = await this.#ws.resolveInstanceLocality(instance ?? "");
        const existing = rt.store
            .listProjects()
            .find(
                (p) =>
                    p.isScratch &&
                    (p.target.instance === loc.resolvedName ||
                        (loc.isLocalHost && (!p.target.instance || p.target.instance === "local"))),
            );
        if (existing) {
            if (loc.isLocalHost) await mkdir(existing.target.path, { recursive: true });
            return { projectId: existing.id, path: existing.target.path, created: false };
        }
        let scratchPath: string;
        if (loc.isLocalHost) {
            scratchPath = resolve(rt.dataDir, "scratch");
            await mkdir(scratchPath, { recursive: true });
        } else {
            const remoteHome = loc.homeDirectory ?? "/tmp";
            scratchPath = posix.join(remoteHome, ".devshell-harness-scratch");
            await this.#ws
                .withRemoteSession(loc.resolvedName, remoteHome, (s) =>
                    s.callTool({
                        toolName: "ds_bash_run",
                        input: { command: `mkdir -p ${Q.shQuote(scratchPath)}` },
                    }),
                )
                .catch(() => undefined);
        }
        const now = new Date().toISOString();
        const project: C.ProjectRecord = {
            id: randomUUID(),
            name: loc.isLocalHost ? "Scratch" : `Scratch (${loc.resolvedName})`,
            isScratch: true,
            target: { instance: loc.resolvedName, path: scratchPath },
            createdAt: now,
            updatedAt: now,
        };
        rt.emit({ type: "project.upserted", project }, { projectId: project.id });
        return { projectId: project.id, path: scratchPath, created: true };
    }
    async createGitProject(
        rawName: string | undefined,
        instance: string | undefined,
        parentDir: string | undefined,
        cloneUrl?: string,
    ): Promise<C.JsonValue> {
        const safeUrl =
            cloneUrl !== undefined
                ? guardVcs("invalid_command", () => validateGitCloneUrl(cloneUrl))
                : undefined;
        const name = rawName?.trim() || (safeUrl ? Q.repoNameFromUrl(safeUrl) : "");
        if (!Q.isSafeRepoDir(name))
            fail("invalid_command", `Invalid repository directory name "${rawName ?? name}".`);
        const loc = await this.#ws.resolveInstanceLocality(instance ?? "");
        const home = loc.isLocalHost ? homedir() : (loc.homeDirectory ?? "/");
        const targetDir = loc.isLocalHost
            ? resolve(Q.expandTilde(parentDir, home, false), name)
            : posix.join(posix.resolve(home, Q.expandTilde(parentDir, home, true)), name);
        const runOp = (vcs: VcsService) =>
            safeUrl ? vcs.cloneRepo(safeUrl, targetDir) : vcs.initRepo(targetDir);
        if (loc.isLocalHost) await runOp(this.#rt.vcs);
        else
            await this.#ws.withRemoteSession(loc.resolvedName, home, (s) =>
                guardVcsAsync<unknown>(safeUrl ? "vcs.clone_failed" : "vcs.init_failed", () =>
                    runOp(this.#ws.remoteVcs(s, true)),
                ),
            );
        const created = this.handleProjectUpsert({
            type: "project.create",
            name,
            target: { instance: loc.resolvedName, path: targetDir },
        }) as { projectId: string };
        return compactObj({ projectId: created.projectId, path: targetDir, url: safeUrl });
    }
    #removeWorktreeQuiet(t: C.ThreadRecord): Promise<unknown> {
        return t.target.worktree
            ? this.#rt.vcs
                  .removeWorktree(
                      t.target.path,
                      t.target.worktree.path,
                      t.target.worktree.branch,
                      join(this.#rt.dataDir, "worktrees"),
                  )
                  .catch(() => undefined)
            : Promise.resolve();
    }
    async cleanupThreadResources(thread: C.ThreadRecord): Promise<void> {
        const rt = this.#rt;
        await this.handleThreadAbort(thread.id).catch(() => undefined);
        rt.clearThreadTimers(thread.id);
        rt.bgCompaction.invalidate(thread.id);
        rt.bridge.revokeThreadScopes(thread.id);
        rt.approvals.clearThreadSessionApprovals(thread.id);
        rt.questions.cancelThreadQuestions(thread.id);
        for (const m of [
            rt.autoWakeupCounts,
            rt.abortEpochs,
            rt.threadAvailableCommands,
            rt.threadToolSurfaceStats,
            rt.diffCache,
        ])
            m.delete(thread.id);
        if (
            thread.target.worktree &&
            (await this.#ws.resolveInstanceLocality(thread.target.instance)).isLocalHost
        )
            await this.#removeWorktreeQuiet(thread);
    }
    async handleThreadCreate(
        cmd: Extract<C.HarnessCommand, { type: "thread.create" }>,
    ): Promise<C.JsonValue> {
        const rt = this.#rt;
        const { store, vcs } = rt;
        const project = rt.requireProject(cmd.projectId);
        const drvCfg = this.resolveDriverConfig(
            cmd.driverInstanceId ?? project.defaultDriverInstanceId,
        );
        const now = new Date().toISOString();
        let sid: string;
        let path: string;
        let parentThreadId: string | undefined;
        let parentPath: string | undefined;
        if (cmd.parentThreadId) {
            const parent =
                store.getThread(cmd.parentThreadId) ??
                fail("thread.parent_not_found", `Parent thread "${cmd.parentThreadId}" not found.`);
            sid = parent.sid;
            parentThreadId = parent.id;
            parentPath = parent.path;
            path = C.createChildAgentPath(
                parent.path,
                cmd.name?.trim() || `agent-${randomUUID().slice(0, 6)}`,
            );
        } else {
            sid = cmd.sid ?? C.generateSessionId(8);
            if (!store.getSession(sid))
                rt.emit(
                    {
                        type: "session.created",
                        session: {
                            sid,
                            projectId: project.id,
                            title: cmd.title?.trim() || `${project.name} session`,
                            createdAt: now,
                            updatedAt: now,
                            archived: false,
                        },
                    },
                    { projectId: project.id, sid },
                );
            const mainPath = C.createMainAgentPath(sid);
            const main = store.resolveActiveThreadByPath(mainPath);
            if (!main) path = mainPath;
            else {
                path = C.createChildAgentPath(
                    mainPath,
                    cmd.name?.trim() || `branch-${randomUUID().slice(0, 6)}`,
                );
                parentThreadId = main.id;
                parentPath = main.path;
            }
        }
        if (store.resolveActiveThreadByPath(path))
            fail("thread.path_exists", `An active thread already exists at "${path}".`);
        let target = { ...(cmd.target ?? project.target) };
        const loc = await this.#ws.resolveInstanceLocality(target.instance);
        if (
            cmd.target?.worktree &&
            loc.isLocalHost &&
            !Core.isPathWithinRoot(
                resolve(rt.dataDir, "worktrees"),
                resolve(cmd.target.worktree.path),
            )
        )
            fail(
                "workspace.path_forbidden",
                `Caller-supplied worktree path "${cmd.target.worktree.path}" must reside inside managed worktrees directory.`,
            );
        const gs = store.getGlobalSettings();
        let createdWorktree = false;
        let repoCfg: Ops.RepoHarnessConfig | undefined;
        if (
            (cmd.worktree ?? project.gitWorktreeDefault ?? gs.defaultWorktree) === true &&
            !target.worktree &&
            loc.isLocalHost &&
            (await vcs.isGitRepo(target.path))
        ) {
            repoCfg = await Ops.loadRepoConfig(target.path);
            const safe = Q.sanitizeWtName(C.parseAgentPath(path).name);
            const suf = randomUUID().slice(0, 8);
            target = {
                ...target,
                worktree: await vcs.createWorktree(
                    target.path,
                    `harness/${sid}/${safe}-${suf}`,
                    join(rt.dataDir, "worktrees", project.id, `${sid}-${safe}-${suf}`),
                    project.worktreeBaseRef,
                    compactObj({
                        submodules: project.worktreeSubmodules ?? repoCfg?.worktreeSubmodules,
                        sparsePatternsPath:
                            project.worktreeSparsePatternsPath ??
                            repoCfg?.worktreeSparsePatternsPath,
                    }),
                ),
            };
            createdWorktree = true;
        }
        const drv = rt.registry.get(drvCfg.driver);
        const executionMode: C.ExecutionMode =
            cmd.executionMode ??
            project.defaultExecutionMode ??
            repoCfg?.defaultThreadEnvMode ??
            (!loc.isLocalHost && drv?.capabilities.disableBuiltinTools
                ? "devshell-strict"
                : (drvCfg.defaultExecutionMode ?? gs.defaultExecutionMode));
        const approvalProfile: C.ApprovalProfile =
            cmd.approvalProfile ??
            project.defaultApprovalProfile ??
            drvCfg.defaultApprovalProfile ??
            gs.defaultApprovalProfile;
        const depth = Math.max(0, C.parseAgentPath(path).segments.length - 1);
        const cb = cmd.capabilityBoundary;
        const capabilityBoundary = cb
            ? (compactObj({
                  executionMode: cb.executionMode ?? executionMode,
                  workspaceScope:
                      cb.workspaceScope ?? (target.worktree ? "worktree-only" : "project-root"),
                  canSpawn: cb.canSpawn ?? depth < rt.maxAgentDepth,
                  maxDepth: cb.maxDepth ?? Math.max(0, rt.maxAgentDepth - depth),
                  maxAutoWakeups: cb.maxAutoWakeups ?? rt.maxAutoWakeups,
                  allowedInstances: resolveEffectiveAllowedInstances(
                      project,
                      target.instance,
                      cb.allowedInstances,
                  ),
                  allowedDrivers: cb.allowedDrivers,
              }) as C.CapabilityBoundary)
            : undefined;
        const thread = compactObj({
            id: randomUUID(),
            sid,
            projectId: project.id,
            path,
            parentThreadId,
            parentPath,
            origin: cmd.origin ?? "user",
            lifecycle: "alive",
            runState: "idle",
            driverInstanceId: drvCfg.id,
            driverKind: drvCfg.driver,
            model:
                cmd.model ??
                (drvCfg.id === project.defaultDriverInstanceId
                    ? project.defaultModel
                    : undefined) ??
                drvCfg.model,
            executionMode,
            approvalProfile,
            reasoningEffort:
                cmd.reasoningEffort ??
                project.defaultReasoningEffort ??
                drvCfg.defaultReasoningEffort,
            capabilityBoundary,
            target,
            title: cmd.title?.trim() || C.parseAgentPath(path).name,
            pendingApprovalCount: 0,
            isSideChat: cmd.isSideChat === true ? (true as const) : undefined,
            groupId: cmd.groupId,
            groupName: cmd.groupName,
            isBot: cmd.isBot === true ? (true as const) : undefined,
            botPersona: cmd.botPersona,
            createdAt: now,
            updatedAt: now,
        }) as C.ThreadRecord;
        rt.emitThread(thread, "thread.created");
        if (createdWorktree && target.worktree)
            this.#enqueueLifecycleScripts(
                thread,
                target.worktree.path,
                "runOnWorktreeCreate",
                project,
                repoCfg,
            );
        return { threadId: thread.id, sid: thread.sid, path: thread.path };
    }
    #enqueueLifecycleScripts(
        thread: C.ThreadRecord,
        workPath: string,
        flag: "runOnWorktreeCreate" | "runOnSettle",
        project?: C.ProjectRecord,
        repoCfg?: Ops.RepoHarnessConfig,
    ): void {
        const seen = new Set<string>();
        const scripts = [...(project?.scripts ?? []), ...(repoCfg?.scripts ?? [])].filter(
            (s) =>
                s[flag] && s.command.trim() && !seen.has(s.command) && (seen.add(s.command), true),
        );
        if (!scripts.length) return;
        void this.#rt.effects
            .enqueue("vcs", thread.id, async () => {
                for (const s of scripts)
                    await this.#ws.execLocalCommand(workPath, s.command).catch(() => undefined);
            })
            .catch(() => undefined);
    }
    scheduleSnoozeWake(thread: C.ThreadRecord): void {
        const key = `snooze:${thread.id}`;
        this.#rt.clearTimer(key);
        const wakeMs = thread.snoozedUntil ? Date.parse(thread.snoozedUntil) : NaN;
        if (!Number.isFinite(wakeMs)) return;
        this.#rt.setTimer(key, Math.max(0, wakeMs - Date.now()), () => {
            const cur = this.#rt.store.getThread(thread.id);
            if (cur?.snoozedUntil)
                this.#rt.patchThread(cur, { snoozedUntil: undefined, unread: true });
        });
    }
    handleThreadUpdate(cmd: Extract<C.HarnessCommand, { type: "thread.update" }>): C.JsonValue {
        const rt = this.#rt;
        const ex = rt.requireThread(cmd.threadId);
        const now = new Date().toISOString();
        const curPolicy = getEffectivePermissionPolicy(rt, ex);
        const nextBoundary: C.CapabilityBoundary | undefined =
            cmd.capabilityBoundary !== undefined || cmd.executionMode !== undefined
                ? {
                      ...curPolicy.boundary,
                      ...(cmd.capabilityBoundary ?? {}),
                      executionMode:
                          cmd.capabilityBoundary?.executionMode ??
                          cmd.executionMode ??
                          curPolicy.boundary.executionMode,
                  }
                : ex.capabilityBoundary;
        const nextLifecycle: C.ThreadLifecycle =
            cmd.archived !== undefined
                ? cmd.archived
                    ? "archived"
                    : ex.lifecycle === "archived"
                      ? "alive"
                      : ex.lifecycle
                : cmd.settled !== undefined
                  ? cmd.settled
                      ? "settled"
                      : ex.lifecycle === "settled"
                        ? "alive"
                        : ex.lifecycle
                  : ex.lifecycle;
        const updated = rt.patchThread(ex, {
            lifecycle: nextLifecycle,
            executionMode: cmd.executionMode ?? ex.executionMode,
            updatedAt: now,
            title: cmd.title !== undefined ? cmd.title.trim() || ex.title : ex.title,
            pinned: cmd.pinned ?? ex.pinned,
            unread: cmd.unread ?? ex.unread,
            snoozedUntil: pickNullable(cmd.snoozedUntil, ex.snoozedUntil),
            groupId: pickNullable(cmd.groupId, ex.groupId),
            groupName: pickNullable(cmd.groupName, ex.groupName),
            usageLimitAutoResume: cmd.usageLimitAutoResume ?? ex.usageLimitAutoResume,
            approvalProfile: cmd.approvalProfile ?? ex.approvalProfile,
            reasoningEffort: cmd.reasoningEffort ?? ex.reasoningEffort,
            capabilityBoundary: nextBoundary,
            isBot: (cmd.isBot ?? ex.isBot) === true ? (true as const) : undefined,
            botPersona: cmd.botPersona === null ? undefined : (cmd.botPersona ?? ex.botPersona),
        })!;
        if (cmd.title !== undefined && cmd.title.trim() && cmd.title.trim() !== ex.title)
            rt.autoTitledThreads.delete(ex.id);
        if (cmd.snoozedUntil !== undefined) this.scheduleSnoozeWake(updated);
        if (cmd.usageLimitAutoResume === false) rt.clearTimer(`limit-resume:${updated.id}`);
        if (cmd.archived === true)
            for (const c of rt.store.listChildThreads(updated.id))
                if (c.isSideChat && c.lifecycle !== "archived")
                    rt.patchThread(c, { lifecycle: "archived", updatedAt: now });
        const permsChanged =
            cmd.approvalProfile !== undefined ||
            cmd.executionMode !== undefined ||
            cmd.capabilityBoundary !== undefined;
        const updatedPolicy = getEffectivePermissionPolicy(rt, updated);
        if (permsChanged) {
            rt.threadToolSurfaceStats.delete(updated.id);
            emitPerms(rt, updated, updatedPolicy);
        }
        const propagatedThreadIds: string[] = [];
        if (cmd.propagateToChildren && permsChanged) {
            for (const c of rt.store.listSessionThreads(updated.sid)) {
                if (
                    c.id === updated.id ||
                    c.lifecycle !== "alive" ||
                    !C.isDescendantPath(c.path, updated.path)
                )
                    continue;
                const cp = getEffectivePermissionPolicy(rt, c);
                const att = C.attenuatePermissionPolicy(updatedPolicy, {
                    approvalProfile: cp.approvalProfile,
                    boundary: cp.boundary,
                });
                const nextChild: C.ThreadRecord = {
                    ...c,
                    executionMode: att.boundary.executionMode,
                    approvalProfile: att.approvalProfile,
                    capabilityBoundary: att.boundary,
                    updatedAt: now,
                };
                rt.emitThread(nextChild);
                emitPerms(rt, nextChild, {
                    approvalProfile: att.approvalProfile,
                    boundary: att.boundary,
                });
                propagatedThreadIds.push(nextChild.id);
                rt.threadToolSurfaceStats.delete(nextChild.id);
            }
        }
        return {
            threadId: updated.id,
            ...(propagatedThreadIds.length ? { propagatedThreadIds } : {}),
        };
    }
    #collectDescendantsDeepestFirst(root: C.ThreadRecord): C.ThreadRecord[] {
        const { store } = this.#rt;
        const visited = new Set([root.id]);
        const order: C.ThreadRecord[] = [];
        const queue = [root];
        while (queue.length)
            for (const c of store.listChildThreads(queue.shift()!.id))
                if (!visited.has(c.id)) {
                    visited.add(c.id);
                    order.push(c);
                    queue.push(c);
                }
        for (const c of store.listSessionThreads(root.sid))
            if (!visited.has(c.id) && C.isDescendantPath(c.path, root.path)) {
                visited.add(c.id);
                order.push(c);
            }
        return order.reverse();
    }
    async #teardownSubtree(
        root: C.ThreadRecord,
        filter: (c: C.ThreadRecord) => boolean,
        onEach: (t: C.ThreadRecord) => void,
    ): Promise<C.ThreadRecord[]> {
        const desc = this.#collectDescendantsDeepestFirst(root).filter(filter);
        for (const t of [...desc, root]) {
            await this.cleanupThreadResources(t);
            onEach(t);
        }
        return desc;
    }
    async handleThreadDelete(threadId: string): Promise<C.JsonValue> {
        const thread = this.#rt.requireThread(threadId);
        const desc = await this.#teardownSubtree(
            thread,
            () => true,
            (t) => this.#rt.emit({ type: "thread.deleted", threadId: t.id }, threadScope(t)),
        );
        return {
            threadId: thread.id,
            deleted: true,
            ...(desc.length ? { deletedDescendantIds: desc.map((d) => d.id) } : {}),
        };
    }
    transitionThreadDriver(
        th: C.ThreadRecord,
        opts: {
            driverInstanceId?: string;
            resolveModel: (
                cfg: C.DriverInstanceConfig,
                kindChanged: boolean,
                instChanged: boolean,
            ) => string | undefined;
            manual?: boolean;
            resetCommands?: "always" | "on_inst_switch";
            invalidateAlways?: boolean;
            extraPatch?: Partial<C.ThreadRecord>;
        },
    ): C.ThreadRecord {
        const cfg = this.resolveDriverConfig(opts.driverInstanceId ?? th.driverInstanceId);
        const kindChanged = cfg.driver !== th.driverKind;
        const instChanged = cfg.id !== th.driverInstanceId;
        const patch: Partial<C.ThreadRecord> = {
            ...opts.extraPatch,
            driverInstanceId: cfg.id,
            driverKind: cfg.driver,
            model: opts.resolveModel(cfg, kindChanged, instChanged),
        };
        const items =
            opts.manual || instChanged || kindChanged ? this.#rt.store.listItems(th.id) : [];
        let updated: C.ThreadRecord;
        if (opts.manual) {
            updated = this.setPendingHandoff(th, "manual", items, patch, true);
        } else if (items.length) {
            updated = this.setPendingHandoff(th, "driver_switch", items, patch);
        } else {
            if (opts.invalidateAlways) this.#invalidateCompact(th.id);
            updated = this.#rt.patchThread(th, {
                ...patch,
                ...(kindChanged
                    ? { externalSessionId: undefined, promptCacheExpiresAt: undefined }
                    : {}),
            })!;
        }
        if (
            opts.resetCommands === "always" ||
            (opts.resetCommands === "on_inst_switch" && instChanged)
        )
            this.#resetCommands(updated);
        return updated;
    }
    handleThreadSwitchDriver(
        cmd: Extract<C.HarnessCommand, { type: "thread.switch_driver" }>,
    ): C.JsonValue {
        const th = this.#rt.requireThread(cmd.threadId);
        const updated = this.transitionThreadDriver(th, {
            driverInstanceId: cmd.driverInstanceId,
            resolveModel: (cfg, kindChanged) =>
                cmd.model ?? cfg.model ?? (kindChanged ? undefined : th.model),
            resetCommands: "always",
            invalidateAlways: true,
        });
        return {
            threadId: updated.id,
            driverInstanceId: updated.driverInstanceId,
            driverKind: updated.driverKind,
        };
    }
    handleThreadHandoff(cmd: Extract<C.HarnessCommand, { type: "thread.handoff" }>): C.JsonValue {
        const th = this.#rt.requireThread(cmd.threadId);
        if (cmd.cancel === true) {
            const pending = th.pendingHandoff;
            if (pending?.reason === "manual") {
                const instChanged = pending.fromDriverInstanceId !== th.driverInstanceId;
                const restored = this.#rt.patchThread(th, {
                    driverInstanceId: pending.fromDriverInstanceId,
                    driverKind: pending.fromDriverKind,
                    model: pending.fromModel,
                    pendingHandoff: undefined,
                })!;
                if (instChanged) this.#resetCommands(restored);
                return compactObj({
                    threadId: restored.id,
                    cancelled: true,
                    driverInstanceId: restored.driverInstanceId,
                    driverKind: restored.driverKind,
                    model: restored.model,
                }) as unknown as C.JsonValue;
            }
            this.#rt.patchThread(th, { pendingHandoff: undefined });
            return { threadId: th.id, cancelled: true };
        }
        const updated = this.transitionThreadDriver(th, {
            driverInstanceId: cmd.targetDriverInstanceId,
            resolveModel: (cfg, _k, instChanged) =>
                cmd.targetModel ?? (instChanged ? cfg.model : th.model) ?? cfg.model,
            manual: true,
            resetCommands: "on_inst_switch",
        });
        return compactObj({
            threadId: updated.id,
            driverInstanceId: updated.driverInstanceId,
            driverKind: updated.driverKind,
            model: updated.model,
            pendingHandoff: updated.pendingHandoff,
        }) as unknown as C.JsonValue;
    }
    async handleThreadFork(
        cmd: Extract<C.HarnessCommand, { type: "thread.fork" }>,
    ): Promise<C.JsonValue> {
        const rt = this.#rt;
        const { store } = rt;
        const src = rt.requireThread(cmd.threadId);
        const now = new Date().toISOString();
        let srcItems = store.listItems(src.id);
        if (cmd.fromTurnId) {
            const turns = store.listTurns(src.id);
            const idx = turns.findIndex((t) => t.id === cmd.fromTurnId);
            if (idx === -1)
                fail("turn.not_found", `Turn "${cmd.fromTurnId}" not found on thread "${src.id}".`);
            const removed = new Set(turns.slice(idx + 1).map((t) => t.id));
            const kept = new Set(turns.slice(0, idx + 1).map((t) => t.id));
            const cutoff = srcItems.reduce(
                (m, i) => (i.turnId && kept.has(i.turnId) ? Math.max(m, i.seq) : m),
                0,
            );
            srcItems = srcItems.filter(
                (i) => (!i.turnId || !removed.has(i.turnId)) && (cutoff === 0 || i.seq <= cutoff),
            );
        }
        const isSideChat = cmd.sideChat === true;
        const targetDrvCfg = this.resolveDriverConfig(cmd.driverInstanceId ?? src.driverInstanceId);
        const sameDriverInst = targetDrvCfg.id === src.driverInstanceId;
        let groupId = cmd.groupId ?? src.groupId;
        let groupName = cmd.groupName ?? src.groupName;
        if (!isSideChat && !groupId) {
            groupId = randomUUID();
            groupName ??= src.title;
            rt.patchThread(src, { groupId, groupName, updatedAt: now });
        }
        const created = (await this.handleThreadCreate(
            compactObj({
                type: "thread.create" as const,
                projectId: src.projectId,
                parentThreadId: isSideChat ? src.id : undefined,
                name: isSideChat ? `side-${randomUUID().slice(0, 6)}` : undefined,
                title: cmd.title?.trim() || `${src.title} (${isSideChat ? "side chat" : "fork"})`,
                origin: src.origin,
                driverInstanceId: targetDrvCfg.id,
                executionMode: src.executionMode,
                target:
                    isSideChat && !cmd.worktree && src.target.worktree
                        ? { ...src.target, worktree: { ...src.target.worktree } }
                        : { instance: src.target.instance, path: src.target.path },
                worktree: cmd.worktree === true,
                model: cmd.model ?? (sameDriverInst ? src.model : targetDrvCfg.model),
                reasoningEffort: src.reasoningEffort,
                approvalProfile: src.approvalProfile,
                capabilityBoundary: src.capabilityBoundary,
                isSideChat: isSideChat ? true : undefined,
                groupId: isSideChat ? undefined : groupId,
                groupName: isSideChat ? undefined : groupName,
            }),
        )) as { threadId: string; sid: string; path: string };
        const forked = rt.patchThread(rt.requireThread(created.threadId), {
            forkedFromThreadId: src.id,
            forkedFromTurnId: cmd.fromTurnId,
            updatedAt: now,
        })!;
        const cloned: C.StepItem[] = [];
        for (const item of srcItems) {
            if (item.kind === "approval") continue;
            const next: C.StepItem = {
                ...item,
                id: `fork:${randomUUID()}`,
                threadId: forked.id,
                seq: store.nextItemSeq(forked.id),
                createdAt: now,
            };
            cloned.push(next);
            rt.emit({ type: "item.appended", item: next }, threadScope(forked));
        }
        const drv = rt.registry.get(targetDrvCfg.driver);
        const nativeRes =
            sameDriverInst &&
            !cmd.fromTurnId &&
            !src.pendingHandoff &&
            drv?.capabilities.fork &&
            drv.forkSession
                ? await drv.forkSession(targetDrvCfg, src, forked).catch(() => undefined)
                : undefined;
        if (nativeRes?.forked && nativeRes.externalSessionId) {
            rt.patchThread(forked.id, {
                externalSessionId: nativeRes.externalSessionId,
                updatedAt: now,
            });
        } else if (cloned.length || src.compactionSummary?.trim()) {
            rt.patchThread(forked.id, {
                pendingHandoff: compactObj({
                    reason: "fork" as const,
                    fromDriverInstanceId: src.driverInstanceId,
                    fromDriverKind: src.driverKind,
                    fromModel: src.model,
                    sourceSeq: cloned.at(-1)?.seq ?? 0,
                    createdAt: now,
                }) as C.ThreadPendingHandoff,
                updatedAt: now,
            });
        }
        return compactObj({
            threadId: forked.id,
            sid: forked.sid,
            path: forked.path,
            sourceThreadId: src.id,
            forkedFromTurnId: cmd.fromTurnId,
            isSideChat: isSideChat ? true : undefined,
            groupId: isSideChat ? undefined : groupId,
        });
    }
    async handleThreadSettle(threadId: string, unsettle: boolean): Promise<C.JsonValue> {
        const rt = this.#rt;
        const th = rt.requireThread(threadId);
        if (unsettle) {
            const next = rt.patchThread(th, {
                lifecycle: th.lifecycle === "settled" ? "alive" : th.lifecycle,
            })!;
            return { threadId: th.id, lifecycle: next.lifecycle };
        }
        await this.drainActiveForMutation(threadId);
        rt.clearThreadTimers(threadId);
        rt.bgCompaction.invalidate(threadId);
        const updated = rt.patchThread(th, { lifecycle: "settled" })!;
        const project = rt.store.getProject(th.projectId);
        if ((await this.#ws.resolveInstanceLocality(th.target.instance)).isLocalHost) {
            const repoCfg = await Ops.loadRepoConfig(th.target.path);
            const workPath = th.target.worktree?.path ?? th.target.path;
            if (workPath)
                this.#enqueueLifecycleScripts(updated, workPath, "runOnSettle", project, repoCfg);
            const limit = project?.worktreeRetentionLimit ?? repoCfg?.worktreeRetentionLimit;
            if (project && limit && limit > 0) {
                const settledWithWt = rt.store
                    .listThreads({ projectId: project.id })
                    .filter((t) => t.lifecycle === "settled" && Boolean(t.target.worktree))
                    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
                for (const old of settledWithWt.slice(0, Math.max(0, settledWithWt.length - limit)))
                    await this.#removeWorktreeQuiet(old);
            }
        }
        return { threadId: th.id, lifecycle: "settled" };
    }
    async generateTextForThread(
        thread: C.ThreadRecord,
        kind: Ops.LightweightTextKind,
        text: string,
        instructions?: string,
    ): Promise<string> {
        const { store, registry } = this.#rt;
        const gs = store.getGlobalSettings();
        const project = store.getProject(thread.projectId);
        const explicitId = project?.textGenDriverInstanceId ?? gs.textGenDriverInstanceId;
        const explicitModel = project?.textGenModel ?? gs.textGenModel;
        const rank: Record<C.DriverKind, number> = { native: 0, claude: 1, codex: 2, acp: 3 };
        const seen = new Set<string>();
        const candidates: Array<{
            cfg: C.DriverInstanceConfig;
            gen: NonNullable<Core.EngineDriver["generateText"]>;
            model?: string;
        }> = [];
        const add = (cfg: C.DriverInstanceConfig | undefined, modelOverride?: string) => {
            if (!cfg?.enabled || seen.has(cfg.id)) return;
            const drv = registry.get(cfg.driver);
            if (!drv?.generateText) return;
            seen.add(cfg.id);
            candidates.push({
                cfg,
                gen: drv.generateText.bind(drv),
                model: modelOverride ?? cfg.model,
            });
        };
        if (explicitId) add(store.getDriverConfig(explicitId), explicitModel);
        add(store.getDriverConfig(thread.driverInstanceId));
        for (const c of store
            .listDriverConfigs()
            .filter((x) => x.enabled && !seen.has(x.id))
            .sort((a, b) => (rank[a.driver] ?? 9) - (rank[b.driver] ?? 9)))
            add(c);
        return await Ops.generateLightweightText(
            kind,
            compactObj({ text, instructions }) as { text: string; instructions?: string },
            candidates.length
                ? async (p, s) => {
                      for (const { cfg, gen, model } of candidates) {
                          try {
                              const out = await gen(model ? { ...cfg, model } : cfg, p, s);
                              if (out?.trim()) return out;
                          } catch {
                              /* try next */
                          }
                      }
                      return undefined;
                  }
                : undefined,
        );
    }
    async handleRegenerateTitle(threadId: string): Promise<C.JsonValue> {
        const rt = this.#rt;
        const th = rt.requireThread(threadId);
        const items = rt.store.listItems(threadId);
        const firstUser = items.find(
            (i): i is C.UserMessageStepItem => i.kind === "user_message" && Boolean(i.text.trim()),
        );
        const firstAsst = items.find(
            (i): i is C.AssistantMessageStepItem =>
                i.kind === "assistant_message" && Boolean(i.text.trim()),
        );
        const src = [firstUser?.text, firstAsst?.text?.slice(0, 400)].filter(Boolean).join("\n\n");
        const title = await this.generateTextForThread(
            th,
            "thread_title",
            src || th.title,
            rt.store.getGlobalSettings().titleInstructions,
        );
        rt.patchThread(threadId, { title });
        rt.autoTitledThreads.add(threadId);
        return { threadId, title };
    }
    async drainActiveForMutation(threadId: string): Promise<void> {
        const rt = this.#rt;
        if (
            rt.busyThreads.has(threadId) ||
            rt.activeTurnControllers.has(threadId) ||
            (rt.queuedTurnsByThread.get(threadId)?.length ?? 0) > 0
        ) {
            await this.handleThreadAbort(threadId);
            await rt.effects.drain("driver", threadId);
        }
    }
    async handleThreadClear(threadId: string): Promise<C.JsonValue> {
        const rt = this.#rt;
        const thread = rt.requireThread(threadId);
        await this.drainActiveForMutation(threadId);
        const removedTurnIds = [
            ...rt.store.listTurns(threadId).map((t) => t.id),
            ...rt.store.listQueuedTurns(threadId).map((t) => t.id),
        ];
        const removedItemIds = rt.store.listItems(threadId).map((i) => i.id);
        rt.emit(
            {
                type: "thread.rolled_back",
                threadId,
                targetTurnId: "",
                removedTurnIds,
                removedItemIds,
            },
            threadScope(thread),
        );
        rt.approvals.clearThreadSessionApprovals(threadId);
        this.#invalidateCompact(threadId);
        rt.clearTimer(`limit-resume:${threadId}`);
        const cleared = Object.fromEntries(
            "externalSessionId totalTokens latestInputTokens latestCachedTokens latestOutputTokens lastTurnId compactionSummary compactedUpToSeq pendingHandoff promptCacheExpiresAt usageLimitResetAt restartNote"
                .split(" ")
                .map((k) => [k, undefined]),
        );
        rt.patchThread(rt.store.getThread(threadId) ?? thread, { ...cleared, runState: "idle" });
        return { threadId, cleared: true, removedTurnIds, removedItemIds };
    }
    async handleThreadCompact(threadId: string, isIdle = false): Promise<C.JsonValue> {
        const rt = this.#rt;
        const { store } = rt;
        const thread = rt.requireThread(threadId);
        const drvCfg = this.resolveDriverConfig(thread.driverInstanceId);
        const drv = rt.registry.get(drvCfg.driver);
        const turns = store.listTurns(threadId);
        const allItems = store.listItems(threadId);
        const recent = allItems.filter(
            (i) =>
                i.seq > (thread.compactedUpToSeq ?? 0) &&
                !(i.kind === "system_notice" && i.id.startsWith("notice:compact:")),
        );
        const prepared = rt.bgCompaction.takeIfValid(thread);
        let driverCompacted = false;
        let driverSummary: string | undefined;
        if (
            drv?.compactConversation &&
            (!thread.pendingHandoff ||
                thread.pendingHandoff.fromDriverInstanceId === thread.driverInstanceId) &&
            (drvCfg.driver !== "native" || !prepared)
        ) {
            const raw = await drv
                .compactConversation(drvCfg, thread, undefined, recent)
                .catch(() => false as const);
            if (typeof raw === "boolean") driverCompacted = raw;
            else if (raw && typeof raw === "object") {
                driverCompacted = raw.compacted;
                driverSummary = raw.summary?.trim() || undefined;
            }
        }
        const summaryText =
            (driverCompacted && driverSummary) ||
            prepared?.summary ||
            Q.summarizeItems(recent, thread.compactionSummary, {
                header: `Context compacted (${turns.length} turns, ${allItems.length} items, ${recent.filter((i) => i.kind === "tool_call").length} recent tool calls)${driverCompacted ? " [driver compacted]" : ""}.`,
                userLabel: "Recent user goals",
                userCount: 3,
                userChars: 160,
                asstCount: 1,
                asstChars: 600,
                priorChars: 600,
                joiner: "\n",
            });
        const seq = store.nextItemSeq(thread.id);
        const now = new Date().toISOString();
        const noticeId = `notice:compact:${randomUUID()}`;
        this.#invalidateCompact(thread.id);
        let compactTurnId = thread.lastTurnId;
        if (isIdle) {
            compactTurnId = randomUUID();
            const cTurn: C.TurnRecord = {
                id: compactTurnId,
                threadId: thread.id,
                state: "completed",
                inputText: "[idle compaction]",
                mode: "followUp",
                isCompaction: true,
                startedAt: now,
                finishedAt: now,
            };
            rt.emit({ type: "turn.started", turn: cTurn }, threadScope(thread));
            rt.emit({ type: "turn.completed", turn: cTurn }, threadScope(thread));
        }
        const curThread =
            rt.patchThread(thread.id, {
                compactionSummary: summaryText,
                compactedUpToSeq: seq,
                updatedAt: now,
            }) ?? thread;
        rt.emitItem(
            curThread,
            compactObj({
                kind: "system_notice",
                id: noticeId,
                seq,
                level: "info",
                text: summaryText,
                turnId: compactTurnId,
            }),
            now,
        );
        return {
            threadId: thread.id,
            noticeId,
            summary: summaryText,
            compactedUpToSeq: seq,
            driverCompacted,
            ...(prepared ? { usedPreparedCompaction: true } : {}),
        };
    }
    async handleThreadAbort(threadId: string): Promise<C.JsonValue> {
        const rt = this.#rt;
        const th = rt.requireThread(threadId);
        rt.bumpAbortEpoch(threadId);
        const queue = rt.queuedTurnsByThread.get(threadId);
        if (queue?.length) {
            rt.queuedTurnsByThread.delete(threadId);
            for (const e of queue)
                rt.emit(
                    { type: "turn.dequeued", threadId, turnId: e.turn.id, reason: "cancelled" },
                    threadScope(th),
                );
        }
        rt.activeTurnControllers.get(threadId)?.abort();
        await rt.registry
            .get(th.driverKind)
            ?.abort?.(threadId)
            .catch(() => undefined);
        return { threadId, aborted: true };
    }
    async handleThreadTerminate(threadId: string, reason?: string): Promise<C.JsonValue> {
        const th = this.#rt.requireThread(threadId);
        const desc = await this.#teardownSubtree(
            th,
            (c) => c.lifecycle !== "terminated",
            (t) =>
                this.#rt.emit(
                    compactObj({
                        type: "thread.terminated" as const,
                        threadId: t.id,
                        path: t.path,
                        reason,
                    }),
                    threadScope(t),
                ),
        );
        return {
            threadId,
            terminated: true,
            ...(desc.length ? { terminatedDescendantIds: desc.map((d) => d.id) } : {}),
        };
    }
    async handleThreadRollback(
        threadId: string,
        turnId: string,
        restoreFiles?: boolean,
    ): Promise<C.JsonValue> {
        const rt = this.#rt;
        const { store, vcs } = rt;
        const th = rt.requireThread(threadId);
        const drvCfg = this.resolveDriverConfig(th.driverInstanceId);
        const drv = rt.registry.require(drvCfg.driver);
        if (restoreFiles === undefined) Core.assertCapabilities(drv, ["rollbackConversation"]);
        const isolated = await this.#ws.isCheckpointRestoreIsolated(th);
        if (restoreFiles === true && !isolated)
            fail(
                "vcs.rollback_not_isolated",
                "File restore requires an isolated worktree. Use conversation-only rewind instead.",
            );
        await this.drainActiveForMutation(threadId);
        await rt.effects.drain("vcs", threadId);
        const targetTurn = store.getTurn(turnId);
        if (!targetTurn || targetTurn.threadId !== threadId)
            fail("turn.not_found", `Turn "${turnId}" not found on thread "${threadId}".`);
        const isSoftRewind = restoreFiles === false || !drv.capabilities.rollbackConversation;
        if (drv.capabilities.rollbackConversation && drv.rollbackConversation) {
            const rolledBack = await drv
                .rollbackConversation(drvCfg, th, turnId)
                .catch(() => false);
            if (!rolledBack && !isSoftRewind && restoreFiles === undefined)
                throw new Core.DriverCapabilityError(drv.kind, ["rollbackConversation"]);
        }
        const loc = await this.#ws.resolveInstanceLocality(th.target.instance);
        const workPath = th.target.worktree?.path ?? th.target.path;
        let vcsRestored = false;
        if (
            restoreFiles !== false &&
            isolated &&
            targetTurn.checkpointRef &&
            workPath &&
            loc.isLocalHost
        ) {
            if (th.target.worktree)
                await vcs.restoreMissingWorktree(th.target.path, th.target.worktree);
            vcsRestored = await vcs.restoreCheckpoint(workPath, targetTurn.checkpointRef);
        }
        const { removedTurnIds, removedItemIds } = store.computeRollbackDelta(threadId, turnId);
        rt.emit(
            {
                type: "thread.rolled_back",
                threadId,
                targetTurnId: turnId,
                removedTurnIds,
                removedItemIds,
                restoredFiles: vcsRestored,
            },
            threadScope(th),
        );
        rt.approvals.clearThreadSessionApprovals(threadId);
        this.#invalidateCompact(threadId);
        const refreshed = store.getThread(threadId);
        if (refreshed) {
            const remaining = store.listItems(threadId);
            const latestCompact = [...remaining]
                .reverse()
                .find(
                    (i): i is C.SystemNoticeStepItem =>
                        i.kind === "system_notice" && i.id.startsWith("notice:compact:"),
                );
            const hasCrossProviderPending =
                refreshed.pendingHandoff !== undefined &&
                refreshed.pendingHandoff.fromDriverInstanceId !== refreshed.driverInstanceId;
            const rollbackReset: Partial<C.ThreadRecord> = {
                compactionSummary: latestCompact?.text,
                compactedUpToSeq: latestCompact?.seq,
                pendingHandoff: undefined,
                ...(hasCrossProviderPending
                    ? { externalSessionId: undefined, promptCacheExpiresAt: undefined }
                    : {}),
            };
            if (isSoftRewind) {
                const cleaned = compactObj({
                    ...refreshed,
                    ...rollbackReset,
                }) as C.ThreadRecord;
                if (remaining.length)
                    this.setPendingHandoff(cleaned, "manual", remaining, rollbackReset);
                else
                    rt.patchThread(refreshed, {
                        ...rollbackReset,
                        externalSessionId: undefined,
                        promptCacheExpiresAt: undefined,
                    });
            } else {
                rt.patchThread(refreshed, rollbackReset);
            }
        }
        if (workPath) rt.emitDiff(th, await this.#ws.getThreadDiff(threadId).catch(() => []));
        rt.emitItem(th, {
            kind: "system_notice",
            id: `notice:rollback:${randomUUID()}`,
            turnId,
            level: "info",
            text: `Rolled back thread to turn ${turnId}${vcsRestored ? " (VCS checkpoint restored)" : isSoftRewind ? " (conversation-only rewind)" : ""}.`,
        });
        return { threadId, turnId, vcsRestored, removedTurnIds, removedItemIds };
    }
}
