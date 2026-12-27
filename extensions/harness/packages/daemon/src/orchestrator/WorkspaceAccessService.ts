import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { promisify } from "node:util";

import * as BS from "@portable-devshell/harness-bridge-devshell";
import { extractThreadActivityFromItems } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";
import { parseTaskInspectToolResult, type TaskInspectObservation } from "../kernel/TaskWatcher.js";
import { linkAbortController } from "../services/UsageQuotaManager.js";
import { validateGitRefName, validateVcsRelativePaths } from "../vcs/GitParsers.js";
import type { VcsService } from "../vcs/VcsService.js";
import * as Q from "./Queues.js";
import { fail, guardVcs, guardVcsAsync } from "./Queues.js";
const { compactObj, isPathWithinRoot, isRecord } = Core;
const { remoteStdout, shQuote } = Q;
const execFileAsync = promisify(execFile);
const INSTANCE_CACHE_TTL_MS = 15_000;
const DEVSHELL_TASKS_CACHE_TTL_MS = 3_000;
const MAX_TASK_CACHE_ENTRIES = 128;
const MAX_READ_BYTES = 256 * 1024;
const MAX_BFS = 20_000;
const IGNORED_DIRS = new Set([
    ".git",
    "node_modules",
    "dist",
    ".next",
    "target",
    ".harness-worktrees",
]);
type TargetCtx = { thread: C.ThreadRecord; workPath: string; locality: Q.ResolvedInstanceLocality };
type DiffFn = (
    id: string,
    base?: string,
    opts?: C.ThreadDiffQueryOptions,
) => Promise<C.DiffFileRecord[]>;
export class WorkspaceAccessService {
    readonly #rt: Q.OrchestratorRuntime;
    readonly #diffFn?: DiffFn;
    readonly #devShellTasksCache = new Map<
        string,
        { readonly tasks: readonly C.ThreadBackgroundItem[]; readonly expiresAt: number }
    >();
    readonly #devShellTasksInFlight = new Map<string, Promise<C.ThreadBackgroundItem[]>>();
    constructor(rt: Q.OrchestratorRuntime, diffFn?: DiffFn) {
        this.#rt = rt;
        this.#diffFn = diffFn;
    }
    listLocalProjectRoots(): string[] {
        const { instanceCache: ic, store } = this.#rt;
        const local = new Set([
            "",
            "local",
            ...(ic?.controlConnected
                ? ic.entries.filter((e) => e.kind === "local").map((e) => e.name)
                : []),
        ]);
        return store
            .listProjects()
            .filter((p) => local.has(p.target.instance.trim()) && p.target.path.trim())
            .map((p) => p.target.path);
    }
    async fetchControlInstances(
        force = false,
    ): Promise<{ entries: BS.ControlInstanceInfo[]; controlConnected: boolean }> {
        const rt = this.#rt;
        if (!force && rt.instanceCache && Date.now() < rt.instanceCache.expiresAt)
            return rt.instanceCache;
        const set = (entries: BS.ControlInstanceInfo[], controlConnected: boolean) =>
            (rt.instanceCache = {
                expiresAt: Date.now() + INSTANCE_CACHE_TTL_MS,
                entries,
                controlConnected,
            });
        const cc = rt.controlClient;
        if (cc) {
            if (!cc.isConnected()) await cc.reprobeIfDisconnected?.().catch(() => false);
            if (cc.isConnected()) {
                try {
                    return set([...(await cc.listInstances())], true);
                } catch (err) {
                    if (!BS.isControlOfflineError(err)) throw err;
                }
            }
        }
        return set([], false);
    }
    async resolveInstanceLocality(instanceName: string): Promise<Q.ResolvedInstanceLocality> {
        const name = instanceName.trim();
        let snap = await this.fetchControlInstances(false);
        if (snap.controlConnected) {
            if (!name || name === "local") {
                const local = snap.entries.find((e) => e.kind === "local");
                return {
                    isLocalHost: true,
                    resolvedName: local?.name ?? "local",
                    kind: "local",
                    homeDirectory: local?.homeDirectory ?? homedir(),
                };
            }
            let e = snap.entries.find((x) => x.name === name);
            if (!e) {
                snap = await this.fetchControlInstances(true);
                e = snap.entries.find((x) => x.name === name);
            }
            const isLocalHost = e?.kind === "local";
            return compactObj({
                isLocalHost,
                resolvedName: e?.name ?? name,
                kind: e?.kind,
                homeDirectory: e?.homeDirectory ?? (isLocalHost ? homedir() : undefined),
            }) as Q.ResolvedInstanceLocality;
        }
        return !name || name === "local"
            ? { isLocalHost: true, resolvedName: "local", kind: "local", homeDirectory: homedir() }
            : { isLocalHost: false, resolvedName: name };
    }
    #toStatuses(
        entries: readonly BS.ControlInstanceInfo[],
        connected: boolean,
    ): C.InstanceStatusEntry[] {
        return connected && entries.length
            ? entries.map(
                  (e) =>
                      compactObj({
                          name: e.name,
                          ready: e.ready,
                          kind: e.kind,
                          homeDirectory: e.homeDirectory,
                          remoteAllowed: e.remoteAllowed,
                      }) as C.InstanceStatusEntry,
              )
            : [{ name: "local", ready: true, kind: "local", homeDirectory: homedir() }];
    }
    refreshInstancesInBackground(): void {
        const rt = this.#rt;
        if (rt.closed || !rt.controlClient || rt.instancesInFlight) return;
        const task = this.getInstanceStatuses()
            .catch(() => this.#toStatuses([], false))
            .finally(() => {
                if (rt.instancesInFlight === task) rt.instancesInFlight = undefined;
            });
        rt.instancesInFlight = task;
    }
    getInstancesForSnapshot(): C.InstanceStatusEntry[] {
        const rt = this.#rt;
        if (!rt.controlClient) return this.#toStatuses([], false);
        if (rt.instanceCache) {
            if (Date.now() >= rt.instanceCache.expiresAt) this.refreshInstancesInBackground();
            return this.#toStatuses(rt.instanceCache.entries, rt.instanceCache.controlConnected);
        }
        const fallback = this.#toStatuses([], false);
        rt.lastBroadcastInstancesKey ??= JSON.stringify({
            controlConnected: false,
            statuses: fallback,
        });
        this.refreshInstancesInBackground();
        return fallback;
    }
    async getInstanceStatuses(): Promise<C.InstanceStatusEntry[]> {
        const rt = this.#rt;
        const { entries, controlConnected } = await this.fetchControlInstances(true);
        const statuses = this.#toStatuses(entries, controlConnected);
        const key = JSON.stringify({ controlConnected, statuses });
        if (
            !rt.closed &&
            rt.lastBroadcastInstancesKey !== undefined &&
            rt.lastBroadcastInstancesKey !== key
        )
            rt.emit({ type: "instances.updated", instances: statuses, controlConnected });
        rt.lastBroadcastInstancesKey = key;
        return statuses;
    }
    async resolveRemoteInstances(
        execMode: C.ExecutionMode,
        loc: Q.ResolvedInstanceLocality,
        primaryInstance: string,
        rawInstance: string,
        allowedInst?: readonly string[],
    ): Promise<string[] | undefined> {
        if (execMode === "devshell-disabled") return undefined;
        const snap = await this.fetchControlInstances(false);
        if (!snap.controlConnected || !snap.entries.length) return undefined;
        const allowed = allowedInst
            ? new Set(allowedInst.map((s) => s.trim()).filter(Boolean))
            : undefined;
        const primary = new Set([
            primaryInstance,
            rawInstance.trim(),
            ...(loc.isLocalHost ? ["local"] : []),
        ]);
        const remotes = [
            ...new Set(
                snap.entries
                    .filter((e) => {
                        const n = e.name.trim();
                        return (
                            n &&
                            e.ready &&
                            !primary.has(n) &&
                            !(loc.isLocalHost && e.kind === "local") &&
                            (!allowed || allowed.has(n))
                        );
                    })
                    .map((e) => e.name.trim()),
            ),
        ];
        return remotes.length ? remotes : undefined;
    }
    async withRemoteSession<T>(
        instance: string,
        workspace: string,
        fn: (s: BS.ControlBridgeSession) => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T> {
        const cc = this.#rt.controlClient;
        if (cc && !cc.isConnected()) await cc.reprobeIfDisconnected?.(signal).catch(() => false);
        if (!cc?.isConnected())
            fail(
                "control.offline",
                `DevShell Control is offline; cannot access remote instance "${instance}".`,
            );
        const session = await cc.openWorkspaceSession(
            compactObj({ instance, workspace, remoteManagement: false, signal }),
        );
        try {
            return await fn(session);
        } finally {
            await session.close().catch(() => undefined);
        }
    }
    async resolveThreadWorkspace(threadId: string): Promise<TargetCtx> {
        const thread = this.#rt.requireThread(threadId);
        const locality = await this.resolveInstanceLocality(thread.target.instance);
        const wt = thread.target.worktree?.path;
        const workPath =
            locality.isLocalHost && wt
                ? await stat(wt).then(
                      () => wt,
                      () => thread.target.path,
                  )
                : (wt ?? thread.target.path);
        if (!workPath?.trim())
            fail(
                "workspace.unavailable",
                `Thread "${threadId}" does not have a valid workspace path.`,
            );
        return { thread, workPath, locality };
    }
    async withTargetWorkspace<T>(
        threadId: string,
        localFn: (ctx: TargetCtx) => Promise<T>,
        remoteFn: (session: BS.ControlBridgeSession, ctx: TargetCtx) => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T> {
        const ctx = await this.resolveThreadWorkspace(threadId);
        return ctx.locality.isLocalHost
            ? localFn(ctx)
            : this.withRemoteSession(
                  ctx.locality.resolvedName,
                  ctx.workPath,
                  (s) => remoteFn(s, ctx),
                  signal,
              );
    }
    async resolveThreadLocalWorkPath(threadId: string) {
        const ctx = await this.resolveThreadWorkspace(threadId);
        if (!ctx.locality.isLocalHost)
            fail(
                "workspace.remote_unsupported",
                `Interactive PTY terminal is only available for local host instances (got "${ctx.locality.resolvedName}").`,
            );
        return ctx;
    }
    async listThreadFiles(
        threadId: string,
        query = "",
        limit = 100,
        options?: { includeDirs?: boolean },
    ): Promise<string[]> {
        const clamped = Math.min(Math.max(1, Number.isFinite(limit) ? limit : 100), 500);
        const q = query.trim().toLowerCase();
        const incDirs = options?.includeDirs === true;
        return this.withTargetWorkspace(
            threadId,
            ({ workPath }) => this.#listLocalFiles(resolve(workPath), q, clamped, incDirs),
            (s, { workPath }) => this.#listRemoteFiles(s, workPath, q, clamped, incDirs),
        );
    }
    async #listLocalFiles(
        root: string,
        q: string,
        limit: number,
        incDirs: boolean,
    ): Promise<string[]> {
        if (await this.#rt.vcs.isGitRepo(root)) {
            try {
                const { stdout } = await execFileAsync(
                    "git",
                    [
                        "-c",
                        "core.quotepath=false",
                        "ls-files",
                        "--cached",
                        "--others",
                        "--exclude-standard",
                        "-z",
                    ],
                    { cwd: root, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 },
                );
                const rawFiles = stdout
                    .split("\0")
                    .map((e) => e.replace(/\\/gu, "/"))
                    .filter(Boolean);
                const set = new Set(rawFiles);
                if (incDirs)
                    for (const f of rawFiles)
                        for (
                            let d = posix.dirname(f);
                            d && d !== "." && !set.has(`${d}/`);
                            d = posix.dirname(d)
                        )
                            set.add(`${d}/`);
                return [...set]
                    .sort((a, b) => a.localeCompare(b))
                    .filter((p) => !q || p.toLowerCase().includes(q))
                    .slice(0, limit);
            } catch {
                /* fallback to BFS */
            }
        }
        const results: string[] = [];
        const queue = [{ dir: root, depth: 0 }];
        for (let visited = 0; queue.length && visited < MAX_BFS && results.length < limit;) {
            const cur = queue.shift()!;
            if (cur.depth > 12) continue;
            const entries = await readdir(cur.dir, { withFileTypes: true }).catch(() => undefined);
            if (!entries) continue;
            for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
                if (visited >= MAX_BFS || results.length >= limit) break;
                visited += 1;
                if (e.isSymbolicLink()) continue;
                const full = join(cur.dir, e.name);
                if (e.isDirectory()) {
                    if (IGNORED_DIRS.has(e.name)) continue;
                    if (incDirs) {
                        const rel = `${relative(root, full).replace(/\\/gu, "/")}/`;
                        if (!q || rel.toLowerCase().includes(q)) results.push(rel);
                    }
                    queue.push({ dir: full, depth: cur.depth + 1 });
                } else if (e.isFile()) {
                    const rel = relative(root, full).replace(/\\/gu, "/");
                    if (!q || rel.toLowerCase().includes(q)) results.push(rel);
                }
            }
        }
        return results;
    }
    async #listRemoteFiles(
        session: BS.ControlBridgeSession,
        workPath: string,
        q: string,
        limit: number,
        incDirs: boolean,
    ): Promise<string[]> {
        const res = await session.callTool({
            toolName: "ds_file_glob",
            input: { patterns: ["**/*"] },
        });
        const raw: string[] = [];
        if (isRecord(res.structured)) {
            if (Array.isArray(res.structured.entries)) {
                for (const e of res.structured.entries) {
                    if (!isRecord(e) || typeof e.path !== "string") continue;
                    const isDir =
                        typeof e.type === "string" && e.type.toLowerCase() === "directory";
                    if (!isDir) raw.push(e.path);
                    else if (incDirs) raw.push(e.path.endsWith("/") ? e.path : `${e.path}/`);
                }
            } else {
                const list = res.structured.files ?? res.structured.matches ?? res.structured.paths;
                if (Array.isArray(list))
                    for (const x of list) if (typeof x === "string") raw.push(x);
            }
        }
        if (!raw.length && res.text.trim() && !res.isError)
            raw.push(
                ...res.text
                    .split(/\r?\n/u)
                    .map((l) => l.trim())
                    .filter(Boolean),
            );
        const prefix = workPath.endsWith("/") ? workPath : `${workPath}/`;
        return raw
            .map((p) => {
                let r = p.replace(/\\/gu, "/");
                if (r.startsWith(prefix)) r = r.slice(prefix.length);
                return r.startsWith("./") ? r.slice(2) : r;
            })
            .filter((r) => r && (!q || r.toLowerCase().includes(q)))
            .slice(0, limit);
    }
    async readThreadFile(
        threadId: string,
        relPath: string,
    ): Promise<{ path: string; content: string; truncated: boolean }> {
        let cleaned = relPath.trim();
        const hasScheme = /^file:\/\//iu.test(cleaned);
        if (hasScheme) cleaned = cleaned.replace(/^file:\/\/(?:localhost(?=\/))?/iu, "");
        if (hasScheme || /%[0-9a-f]{2}/iu.test(cleaned)) {
            try {
                cleaned = decodeURIComponent(cleaned);
            } catch {
                /* keep undecoded */
            }
        }
        cleaned = cleaned
            .replace(/#L?\d+(?:-L?\d+)?$/iu, "")
            .replace(/:\d+(?::\d+)?$/u, "")
            .trim();
        if (!cleaned) fail("invalid_request", "File path must not be empty.");
        const forbid = (): never =>
            fail("workspace.path_forbidden", `Path "${relPath}" escapes the thread workspace.`);
        const rawRel = cleaned.replace(/\\/gu, "/");
        const norm = posix.normalize(rawRel);
        const isAbs = posix.isAbsolute(norm);
        const relSuffix =
            !rawRel.startsWith("/") && !isAbs && !rawRel.split("/").includes("..")
                ? norm.replace(/^\.\//u, "").replace(/\/+$/u, "")
                : "";
        const resolveSuffix = async (listFn: (q: string) => Promise<string[]>) => {
            if (!relSuffix || relSuffix === "." || relSuffix === "..") return undefined;
            const hits = (await listFn(relSuffix.toLowerCase())).filter(
                (e) => e === relSuffix || e.endsWith(`/${relSuffix}`),
            );
            if (hits.length > 1)
                fail(
                    "workspace.file_ambiguous",
                    `Multiple files match "${relPath}": ${hits.slice(0, 5).join(", ")}${hits.length > 5 ? ` (+${hits.length - 5} more)` : ""}.`,
                );
            return hits[0];
        };
        const capResult = (path: string, buf: Buffer, totalBytes = buf.byteLength) => ({
            path,
            content: buf.subarray(0, Math.min(buf.byteLength, MAX_READ_BYTES)).toString("utf8"),
            truncated: totalBytes > MAX_READ_BYTES,
        });
        return this.withTargetWorkspace(
            threadId,
            async ({ workPath }) => {
                const root = resolve(workPath);
                let cand = resolve(root, cleaned);
                if (!isPathWithinRoot(root, cand)) forbid();
                let lst = await lstat(cand).catch(() => undefined);
                if (!lst) {
                    const hit = await resolveSuffix((q) =>
                        this.#listLocalFiles(root, q, 500, false),
                    );
                    if (hit) {
                        cand = resolve(root, hit);
                        if (!isPathWithinRoot(root, cand)) forbid();
                        lst = await lstat(cand).catch(() => undefined);
                    }
                }
                if (!lst) fail("workspace.file_not_found", `File "${relPath}" not found.`);
                if (lst.isSymbolicLink())
                    fail("workspace.symlink_forbidden", `Symlink "${relPath}" is not permitted.`);
                if (!lst.isFile())
                    fail("workspace.not_a_file", `Path "${relPath}" is not a regular file.`);
                const [rr, rc] = await Promise.all([realpath(root), realpath(cand)]);
                if (!isPathWithinRoot(rr, rc)) forbid();
                const bytes = Math.min(lst.size, MAX_READ_BYTES);
                const handle = await open(rc, "r");
                try {
                    const buf = Buffer.alloc(bytes);
                    const read = bytes > 0 ? (await handle.read(buf, 0, bytes, 0)).bytesRead : 0;
                    return capResult(
                        relative(root, cand).replace(/\\/gu, "/"),
                        buf.subarray(0, read),
                        lst.size,
                    );
                } finally {
                    await handle.close();
                }
            },
            async (session, { workPath }) => {
                let targetPath: string;
                if (isAbs) {
                    const remoteRoot = posix.normalize(workPath).replace(/\/+$/u, "") || "/";
                    if (
                        remoteRoot !== "/" &&
                        norm !== remoteRoot &&
                        !norm.startsWith(`${remoteRoot}/`)
                    )
                        forbid();
                    targetPath = posix.relative(remoteRoot, norm);
                    if (!targetPath || targetPath === ".." || targetPath.startsWith("../"))
                        forbid();
                } else {
                    if (norm === ".." || norm.startsWith("../")) forbid();
                    targetPath = norm.replace(/^\.\//u, "").replace(/\/+$/u, "");
                }
                const readRemote = async (p: string) => {
                    const res = await session.callTool({
                        toolName: "ds_file_read",
                        input: { files: [{ path: p, view: "raw" }] },
                    });
                    if (res.isError)
                        return {
                            ok: false as const,
                            error: res.text || `Failed to read remote file "${relPath}".`,
                        };
                    let raw = res.text;
                    if (isRecord(res.structured)) {
                        const f0 = Array.isArray(res.structured.files)
                            ? res.structured.files[0]
                            : undefined;
                        if (isRecord(f0)) {
                            if (typeof f0.error === "string" && f0.error)
                                return { ok: false as const, error: f0.error };
                            if (typeof f0.content === "string") raw = f0.content;
                        } else if (typeof res.structured.content === "string")
                            raw = res.structured.content;
                    }
                    return { ok: true as const, result: capResult(p, Buffer.from(raw, "utf8")) };
                };
                const first = await readRemote(targetPath);
                if (first.ok) return first.result;
                const hit = await resolveSuffix((q) =>
                    this.#listRemoteFiles(session, workPath, q, 500, false),
                );
                if (hit) {
                    const mn = posix.normalize(hit);
                    if (posix.isAbsolute(mn) || mn === ".." || mn.startsWith("../")) forbid();
                    const retry = await readRemote(mn);
                    if (retry.ok) return retry.result;
                }
                fail("workspace.file_not_found", first.error);
            },
        );
    }
    async execThreadCommand(
        threadId: string,
        command: string,
        signal?: AbortSignal,
    ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        const execSet = this.#rt.activeExecThreads;
        if (execSet.has(threadId))
            fail("exec.busy", `A command is already running on thread "${threadId}".`);
        execSet.add(threadId);
        try {
            return await this.withTargetWorkspace(
                threadId,
                ({ workPath }) => this.execLocalCommand(workPath, command, signal),
                async (session) => {
                    const res = await session.callTool(
                        compactObj({ toolName: "ds_bash_run", input: { command }, signal }),
                    );
                    const s = isRecord(res.structured) ? res.structured : undefined;
                    return {
                        stdout:
                            typeof s?.stdout === "string" ? s.stdout : res.isError ? "" : res.text,
                        stderr:
                            typeof s?.stderr === "string" ? s.stderr : res.isError ? res.text : "",
                        exitCode:
                            typeof s?.exitCode === "number"
                                ? s.exitCode
                                : typeof s?.exit_code === "number"
                                  ? s.exit_code
                                  : res.isError
                                    ? 1
                                    : 0,
                    };
                },
                signal,
            );
        } finally {
            execSet.delete(threadId);
        }
    }
    execLocalCommand = (cwd: string, command: string, signal?: AbortSignal) =>
        Core.execShellBounded(cwd, command, {
            timeoutMs: 30_000,
            maxBufferBytes: 2 * 1024 * 1024,
            ...compactObj({ signal }),
        });
    remoteVcs(session: BS.ControlBridgeSession, ensureDir = false): VcsService {
        return this.#rt.vcs.withExecutor(async (cwd, args) => {
            const quoted = args
                .map((a) => (/^[A-Za-z0-9._:=/-]+$/u.test(a) ? a : shQuote(a)))
                .join(" ");
            const command = ensureDir
                ? `mkdir -p ${shQuote(cwd)} && git -C ${shQuote(cwd)} ${quoted}`
                : `git ${quoted}`;
            const res = await session.callTool({ toolName: "ds_bash_run", input: { command } });
            if (res.isError) throw new Error(res.text || `Remote git failed: ${args[0] ?? "git"}`);
            return { stdout: remoteStdout(res), stderr: "" };
        });
    }
    withThreadVcs<T>(
        threadId: string,
        fn: (vcs: VcsService, workPath: string, thread: C.ThreadRecord) => Promise<T>,
    ): Promise<T> {
        return this.withTargetWorkspace(
            threadId,
            ({ thread, workPath }) => fn(this.#rt.vcs, workPath, thread),
            (s, { thread, workPath }) => fn(this.remoteVcs(s), workPath, thread),
        );
    }
    async getThreadDiff(
        threadId: string,
        baseRef?: string,
        options?: C.ThreadDiffQueryOptions,
    ): Promise<C.DiffFileRecord[]> {
        const effBase = baseRef ?? options?.baseRef;
        const ignoreWhitespace = options?.ignoreWhitespace === true;
        const safeBase = effBase?.trim()
            ? guardVcs("invalid_request", () => validateGitRefName("baseRef", effBase))
            : undefined;
        const files = await this.withThreadVcs(threadId, (vcs, wp) =>
            vcs.getWorkingDiff(wp, safeBase, { ignoreWhitespace }),
        ).catch(() => []);
        if (!safeBase && !ignoreWhitespace && !this.#rt.closed)
            this.#rt.diffCache.set(threadId, { diff: files, fetchedAt: Date.now() });
        return files;
    }
    refreshDiffInBackground(thread: C.ThreadRecord): void {
        const rt = this.#rt;
        if (rt.closed || rt.diffInFlight.has(thread.id)) return;
        const prev = JSON.stringify(rt.diffCache.get(thread.id)?.diff ?? []);
        const task = (this.#diffFn ? this.#diffFn(thread.id) : this.getThreadDiff(thread.id))
            .then((files) => {
                if (rt.closed) return files;
                rt.diffCache.set(thread.id, { diff: files, fetchedAt: Date.now() });
                if (JSON.stringify(files) !== prev) {
                    const latest = rt.store.getThread(thread.id);
                    if (latest) rt.emitDiff(latest, files);
                }
                return files;
            })
            .catch(() => [] as C.DiffFileRecord[])
            .finally(() => {
                if (rt.diffInFlight.get(thread.id) === task) rt.diffInFlight.delete(thread.id);
            });
        rt.diffInFlight.set(thread.id, task);
    }
    async #runVcsMutation(
        threadId: string,
        errCode: string,
        fn: (vcs: VcsService, workPath: string) => Promise<C.VcsMutationResult>,
    ): Promise<C.VcsMutationResult> {
        let threadRef!: C.ThreadRecord;
        const result = await this.withThreadVcs(threadId, (vcs, workPath, thread) => {
            threadRef = thread;
            return guardVcsAsync(errCode, () => fn(vcs, workPath));
        });
        this.#rt.emitDiff(threadRef, await this.getThreadDiff(threadRef.id).catch(() => []));
        return result;
    }
    #safeVcsPaths = (paths: readonly string[] | undefined, req: boolean): string[] | undefined =>
        !req && !paths?.length
            ? undefined
            : guardVcs("invalid_request", () => validateVcsRelativePaths(paths ?? [], req));
    stageThreadChanges = (id: string, paths?: readonly string[]) =>
        this.#runVcsMutation(id, "vcs.stage_failed", (v, wp) =>
            v.stageChanges(wp, this.#safeVcsPaths(paths, false)),
        );
    unstageThreadChanges = (id: string, paths?: readonly string[]) =>
        this.#runVcsMutation(id, "vcs.unstage_failed", (v, wp) =>
            v.unstageChanges(wp, this.#safeVcsPaths(paths, false)),
        );
    discardThreadChanges = (id: string, paths: readonly string[]) =>
        this.#runVcsMutation(id, "vcs.discard_failed", (v, wp) =>
            v.discardChanges(wp, this.#safeVcsPaths(paths, true)!),
        );
    commitThreadChanges = (id: string, message: string, stageAll?: boolean) => {
        const trimmed = typeof message === "string" ? message.trim() : "";
        if (!trimmed) fail("invalid_request", "Commit message must not be empty.");
        return this.#runVcsMutation(id, "vcs.commit_failed", (v, wp) =>
            v.commitChanges(wp, trimmed, stageAll),
        );
    };
    pushThreadChanges = (id: string) =>
        this.#runVcsMutation(id, "vcs.push_failed", (v, wp) => v.pushChanges(wp));
    async createThreadPullRequest(
        threadId: string,
        opts: {
            readonly title: string;
            readonly body?: string;
            readonly base?: string;
            readonly draft?: boolean;
        },
    ): Promise<C.VcsMutationResult> {
        const res = await this.#runVcsMutation(threadId, "vcs.pr_failed", (v, wp) =>
            v.createPullRequest(wp, opts),
        );
        if (res.ok && res.prUrl) this.#rt.patchThread(threadId, { linkedPrUrl: res.prUrl });
        return res;
    }
    getThreadVcsStatus = (threadId: string): Promise<C.VcsStatusResponse> =>
        this.withThreadVcs(threadId, (vcs, wp) => vcs.getStatus(wp)).catch(() => ({
            isGitRepo: false,
            branches: [],
        }));
    async #findThreadsSharingPath(
        workPath: string,
        excludeId?: string,
        activeOnly = false,
    ): Promise<C.ThreadRecord[]> {
        const rt = this.#rt;
        const targetReal = await realpath(workPath).catch(() => resolve(workPath));
        const matches: C.ThreadRecord[] = [];
        for (const t of rt.store.listThreads()) {
            if (t.id === excludeId || t.lifecycle !== "alive") continue;
            if (
                activeOnly &&
                !Q.ACTIVE_CHECKOUT_STATES.has(t.runState) &&
                !rt.activeTurnControllers.has(t.id) &&
                !rt.busyThreads.has(t.id)
            )
                continue;
            const p = t.target.worktree?.path ?? t.target.path;
            if (p && (await realpath(p).catch(() => resolve(p))) === targetReal) matches.push(t);
        }
        return matches;
    }
    async assertCheckoutIdle(workPath: string, excludeThreadId?: string): Promise<void> {
        const conflicts = await this.#findThreadsSharingPath(workPath, excludeThreadId, true);
        if (conflicts.length)
            fail(
                "vcs.checkout_busy",
                `Cannot switch branch while active threads share this checkout: ${conflicts.map((t) => t.title || t.path).join(", ")}`,
            );
    }
    async isCheckpointRestoreIsolated(thread: C.ThreadRecord): Promise<boolean> {
        const wt = thread.target.worktree?.path;
        return (
            Boolean(wt) && (await this.#findThreadsSharingPath(wt!, thread.id, false)).length === 0
        );
    }
    async handleVcsSwitchBranch(
        cmd: Extract<C.HarnessCommand, { type: "vcs.switch_branch" }>,
    ): Promise<C.JsonValue> {
        const [safeBranch, safeBase] = guardVcs(
            "invalid_command",
            () =>
                [
                    validateGitRefName("branch", cmd.branch),
                    cmd.baseRef?.trim() ? validateGitRefName("baseRef", cmd.baseRef) : undefined,
                ] as const,
        );
        let threadRef!: C.ThreadRecord;
        const result = await this.withThreadVcs(cmd.threadId, async (vcs, workPath, thread) => {
            threadRef = thread;
            if ((await this.resolveInstanceLocality(thread.target.instance)).isLocalHost)
                await this.assertCheckoutIdle(workPath, thread.id);
            return await guardVcsAsync("vcs.switch_failed", () =>
                vcs.switchBranch(
                    workPath,
                    safeBranch,
                    compactObj({ create: cmd.create, baseRef: safeBase }),
                ),
            );
        });
        this.#rt.emitDiff(threadRef, await this.getThreadDiff(threadRef.id).catch(() => []));
        return { threadId: threadRef.id, branch: result.branch, created: result.created };
    }
    async pollVcsAndPullRequests(
        settleThread: (threadId: string) => Promise<unknown>,
    ): Promise<{ fetched: number; settledPrs: string[] }> {
        const { store, vcs } = this.#rt;
        let fetched = 0;
        const settledPrs: string[] = [];
        const seen = new Set<string>();
        for (const t of store.listThreads()) {
            const wp =
                t.lifecycle === "alive" ? (t.target.worktree?.path ?? t.target.path) : undefined;
            if (
                !wp ||
                !(
                    await this.resolveInstanceLocality(t.target.instance).catch(() => ({
                        isLocalHost: false,
                    }))
                ).isLocalHost
            )
                continue;
            if (!seen.has(wp)) {
                seen.add(wp);
                if (await vcs.fetchQuiet(wp)) fetched += 1;
            }
            if (t.linkedPrUrl && (await vcs.checkPullRequestMerged(wp, t.linkedPrUrl)).merged) {
                await settleThread(t.id).catch(() => undefined);
                this.#rt.emitItem(t, {
                    kind: "system_notice",
                    id: `notice:pr-merged:${randomUUID()}`,
                    level: "info",
                    text: `Linked PR merged (${t.linkedPrUrl}); thread automatically settled.`,
                });
                settledPrs.push(t.id);
            }
        }
        return { fetched, settledPrs };
    }
    #isLocalBrowsePermitted(candidate: string, homePath: string): boolean {
        const home = resolve(homePath);
        const blocked = [
            resolve(home, ".ssh"),
            resolve(home, ".gnupg"),
            resolve(home, ".aws"),
            resolve(home, ".devshell", "control", "secrets"),
            resolve("/etc"),
            resolve("/proc"),
            resolve("/sys"),
            ...(process.env.PORTABLE_DEVSHELL_HOME?.trim()
                ? [resolve(process.env.PORTABLE_DEVSHELL_HOME.trim(), "control", "secrets")]
                : []),
        ];
        const allowed = [
            home,
            resolve(tmpdir()),
            resolve("/tmp"),
            resolve(this.#rt.dataDir),
            ...this.listLocalProjectRoots().map((r) => resolve(r)),
        ];
        const rc = resolve(candidate);
        return (
            !blocked.some((b) => isPathWithinRoot(b, rc)) &&
            allowed.some((a) => isPathWithinRoot(a, rc))
        );
    }
    async browseDirectory(
        input: { instance?: string; path?: string; includeHidden?: boolean } = {},
    ): Promise<C.DirectoryBrowseResponse> {
        const loc = await this.resolveInstanceLocality(input.instance ?? "");
        const homePath = loc.isLocalHost ? homedir() : (loc.homeDirectory ?? "/");
        const includeHidden = input.includeHidden === true;
        const makeRes = (
            path: string,
            entries: C.DirectoryEntry[],
            exists: boolean,
            parentPath?: string,
        ): C.DirectoryBrowseResponse => {
            entries.sort((a, b) =>
                a.kind !== b.kind
                    ? a.kind === "directory"
                        ? -1
                        : 1
                    : a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
            );
            return compactObj({
                instance: loc.resolvedName,
                path,
                homePath,
                entries,
                exists,
                parentPath,
            }) as C.DirectoryBrowseResponse;
        };
        if (loc.isLocalHost) {
            const targetPath = resolve(Q.expandTilde(input.path, homePath, false));
            if (!this.#isLocalBrowsePermitted(targetPath, homePath))
                fail(
                    "workspace.path_forbidden",
                    `Directory "${targetPath}" is outside permitted local browse boundaries.`,
                );
            const parent = dirname(targetPath);
            const parentPath =
                parent !== targetPath && this.#isLocalBrowsePermitted(parent, homePath)
                    ? parent
                    : undefined;
            if (!(await stat(targetPath).catch(() => undefined))?.isDirectory())
                return makeRes(targetPath, [], false, parentPath);
            if (
                !this.#isLocalBrowsePermitted(
                    await realpath(targetPath).catch(() => targetPath),
                    homePath,
                )
            )
                fail(
                    "workspace.path_forbidden",
                    `Directory "${targetPath}" resolves outside permitted local browse boundaries.`,
                );
            const entries: C.DirectoryEntry[] = [];
            for (const e of await readdir(targetPath, { withFileTypes: true }).catch(() => [])) {
                if (!includeHidden && e.name.startsWith(".")) continue;
                const full = join(targetPath, e.name);
                if (!this.#isLocalBrowsePermitted(full, homePath)) continue;
                let kind: "directory" | "file" | undefined = e.isDirectory()
                    ? "directory"
                    : e.isFile()
                      ? "file"
                      : undefined;
                if (!kind && e.isSymbolicLink()) {
                    const realE = await realpath(full).catch(() => undefined);
                    if (!realE || !this.#isLocalBrowsePermitted(realE, homePath)) continue;
                    const ts = await stat(realE).catch(() => undefined);
                    kind = ts?.isDirectory() ? "directory" : ts?.isFile() ? "file" : undefined;
                }
                if (kind) entries.push({ name: e.name, path: full, kind });
            }
            return makeRes(targetPath, entries, true, parentPath);
        }
        const targetPath = posix.resolve(homePath, Q.expandTilde(input.path, homePath, true));
        const parentPath =
            posix.dirname(targetPath) !== targetPath ? posix.dirname(targetPath) : undefined;
        return this.withRemoteSession(loc.resolvedName, homePath, async (session) => {
            const script = `TARGET=${shQuote(targetPath)}\nif [ ! -d "$TARGET" ]; then printf "MISSING\\n"; exit 0; fi\nprintf "EXISTS\\n"\nSHOW_HIDDEN=${includeHidden ? "1" : "0"}\nfor entry in "$TARGET"/* "$TARGET"/.[!.]* "$TARGET"/..?*; do\n [ -e "$entry" ] || continue\n base=$(basename "$entry")\n if [ "$SHOW_HIDDEN" = "0" ] && [ "\${base#.}" != "$base" ]; then continue; fi\n if [ -d "$entry" ]; then printf "D\\t%s\\n" "$base"; elif [ -f "$entry" ]; then printf "F\\t%s\\n" "$base"; fi\ndone`;
            const lines = remoteStdout(
                await session.callTool({ toolName: "ds_bash_run", input: { command: script } }),
            )
                .split(/\r?\n/u)
                .filter(Boolean);
            if (lines[0] !== "EXISTS") return makeRes(targetPath, [], false, parentPath);
            const entries: C.DirectoryEntry[] = [];
            for (const line of lines.slice(1)) {
                const tab = line.indexOf("\t");
                const name = line.slice(tab + 1);
                if (tab > 0 && name)
                    entries.push({
                        name,
                        path: posix.join(targetPath, name),
                        kind: line.slice(0, tab) === "D" ? "directory" : "file",
                    });
            }
            return makeRes(targetPath, entries, true, parentPath);
        });
    }
    async getThreadActivity(
        threadId: string,
        ports: readonly C.ListeningPortEntry[] = [],
        hasTerminal = false,
    ): Promise<C.ThreadActivitySnapshot> {
        const rt = this.#rt;
        const thread = rt.requireThread(threadId);
        const extracted = extractThreadActivityFromItems(rt.store.listActivityItems(threadId), {
            turns: rt.store.listTurns(threadId),
            threadRunState: thread.runState,
        });
        const bgMap = new Map<string, C.ThreadBackgroundItem>();
        const liveWaits = rt.eventKernel.listThreadWaits(threadId);
        for (const b of extracted.backgroundTasks)
            if (!(liveWaits.length > 0 && b.kind === "wait" && b.detail === "event_wait"))
                bgMap.set(b.id, b);
        for (const w of liveWaits) bgMap.set(w.id, w);
        if (rt.controlClient?.isConnected() && thread.executionMode !== "devshell-disabled")
            for (const t of await this.#listRunningDevShellTasks(thread)) bgMap.set(t.id, t);
        if (rt.activeExecThreads.has(threadId))
            bgMap.set(`exec:${threadId}`, {
                id: `exec:${threadId}`,
                kind: "task",
                status: "running",
                label: "Terminal command",
                detail: "exec",
            });
        if (hasTerminal)
            bgMap.set(`terminal:${threadId}`, {
                id: `terminal:${threadId}`,
                kind: "terminal",
                status: "running",
                label: "Interactive terminal",
                detail: "pty",
            });
        return {
            subagents: extracted.subagents,
            backgroundTasks: [...bgMap.values()],
            ports,
            totalToolCalls: extracted.totalToolCalls,
        };
    }
    async #listRunningDevShellTasks(thread: C.ThreadRecord): Promise<C.ThreadBackgroundItem[]> {
        const instance = thread.target.instance.trim() || "local";
        const workPath = thread.target.worktree?.path ?? thread.target.path;
        const cacheKey = `${thread.id}\0${instance}\0${workPath}`;
        const now = Date.now();
        const cached = this.#devShellTasksCache.get(cacheKey);
        if (cached && now < cached.expiresAt) return [...cached.tasks];
        const existing = this.#devShellTasksInFlight.get(cacheKey);
        if (existing) return [...(await existing)];
        const task = (async (): Promise<C.ThreadBackgroundItem[]> => {
            const h = linkAbortController(2_500, "DevShell task list timed out");
            try {
                const active = this.#rt.activeToolSurfaces.get(thread.id);
                const callArgs = {
                    toolName: "ds_task_manage",
                    input: { command: "list", state: "running" },
                    signal: h.controller.signal,
                };
                const res = active
                    ? await active.callTool(callArgs)
                    : await this.withRemoteSession(
                          instance,
                          workPath,
                          (s) => s.callTool(callArgs),
                          h.controller.signal,
                      );
                const rawTasks =
                    isRecord(res.structured) && Array.isArray(res.structured.tasks)
                        ? res.structured.tasks
                        : [];
                const out: C.ThreadBackgroundItem[] = [];
                for (const raw of rawTasks) {
                    if (!isRecord(raw)) continue;
                    const id = typeof raw.id === "string" ? raw.id.trim() : "";
                    if (!id) continue;
                    const cmd =
                        typeof raw.command === "string" && raw.command.trim()
                            ? raw.command.trim()
                            : id;
                    out.push({
                        id,
                        kind: "task",
                        status: "running",
                        label: cmd.length > 56 ? `${cmd.slice(0, 55)}…` : cmd,
                        detail: raw.pty === true ? "pty" : "devshell",
                        ...(typeof raw.createdAtMs === "number"
                            ? { startedAt: new Date(raw.createdAtMs).toISOString() }
                            : {}),
                    });
                }
                if (this.#devShellTasksCache.size >= MAX_TASK_CACHE_ENTRIES) {
                    const firstKey = this.#devShellTasksCache.keys().next().value;
                    if (firstKey !== undefined) this.#devShellTasksCache.delete(firstKey);
                }
                this.#devShellTasksCache.set(cacheKey, {
                    tasks: out,
                    expiresAt: Date.now() + DEVSHELL_TASKS_CACHE_TTL_MS,
                });
                return out;
            } catch {
                return [];
            } finally {
                h.cleanup();
            }
        })().finally(() => {
            if (this.#devShellTasksInFlight.get(cacheKey) === task) {
                this.#devShellTasksInFlight.delete(cacheKey);
            }
        });
        this.#devShellTasksInFlight.set(cacheKey, task);
        return [...(await task)];
    }
    async inspectTaskForThread(params: {
        readonly threadId: string;
        readonly taskId: string;
        readonly instance?: string;
        readonly signal: AbortSignal;
    }): Promise<TaskInspectObservation | undefined> {
        const rt = this.#rt;
        const input: C.JsonValue = compactObj({ task: params.taskId, instance: params.instance });
        const callWithFallback = async (
            call: (
                toolName: string,
            ) => Promise<{ text: string; structured?: C.JsonValue; isError?: boolean }>,
            canPipe: boolean,
        ) => {
            const res = await call("ds_task_inspect");
            return parseTaskInspectToolResult(
                res.isError && /\bpipe|not a pty|task_input\b/iu.test(res.text) && canPipe
                    ? await call("ds_task_input")
                    : res,
            );
        };
        const active = rt.activeToolSurfaces.get(params.threadId);
        if (active)
            return callWithFallback(
                (t) => active.callTool({ toolName: t, input, signal: params.signal }),
                active.tools.some((t) => t.name === "ds_task_input"),
            );
        if (!rt.controlClient?.isConnected()) return undefined;
        const thread = rt.store.getThread(params.threadId);
        return thread
            ? this.withRemoteSession(
                  params.instance?.trim() || thread.target.instance.trim() || "local",
                  thread.target.worktree?.path ?? thread.target.path,
                  (s) =>
                      callWithFallback(
                          (t) => s.callTool({ toolName: t, input, signal: params.signal }),
                          true,
                      ),
                  params.signal,
              ).catch(() => undefined)
            : undefined;
    }
}
