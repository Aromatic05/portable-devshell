import { StringDecoder } from "node:string_decoder";

import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import {
    buildConfigArgs,
    CODEX_PROFILE_POLICIES,
    resolveTurnRuntime,
    type CodexTurnRuntime,
} from "./policy/ApprovalPolicy.js";
import {
    asRec,
    buildTurnResult,
    CODEX_DEFAULT_SLASH_COMMANDS,
    CODEX_DRIVER_CAPABILITIES,
    CODEX_INIT_PARAMS,
    CODEX_MCP_TOKEN_ENV_VAR,
    CODEX_MCP_TOOL_PREFIX,
    CODEX_MODES,
    CODEX_REASONING_LEVELS,
    extractNestedId,
    WarmCodexProcessHandle,
} from "./process/WarmHandle.js";
import {
    buildCodexModelDescriptors,
    formatChatGptPlanLabel,
    formatPromptWithAttachments,
    parseCodexRateLimits,
    parseCodexRouting,
    parseCodexRpcModelList,
    parseCodexSkillsList,
} from "./protocol/ItemParsers.js";
import {
    applyExecJsonLine,
    handleCodexNotification,
    type CodexNotifState,
} from "./protocol/Notifications.js";
import { handleCodexRpcRequest } from "./protocol/RpcRequests.js";
const { asBoolean, asOptionalString, asString, asStringArray, compactObj, formatErrorMessage } =
    Core;
const STEER_WARN = "Steer message may not have been delivered before turn ended.";
const ACCT_LABELS: Record<string, string> = {
    apiKey: "OpenAI API Key",
    amazonBedrock: "Amazon Bedrock",
    gcp: "Google Cloud Vertex AI",
};
export interface CodexDriverOptions {
    spawner?: Core.ProcessSpawner;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
    rpcTimeoutMs?: number;
    refreshTimeoutMs?: number;
    abortGraceMs?: number;
    warmProcessIdleTtlMs?: number;
    workspaceCwd?: string;
}
export class CodexDriver implements Core.EngineDriver {
    readonly kind = "codex" as const;
    readonly capabilities: C.DriverCapabilities = CODEX_DRIVER_CAPABILITIES;
    private readonly spawner: Core.ProcessSpawner;
    private readonly baseEnv: Readonly<Record<string, string | undefined>>;
    private readonly probeTimeoutMs: number;
    private readonly rpcTimeoutMs: number;
    private readonly refreshTimeoutMs: number;
    private readonly abortGraceMs: number;
    private readonly workspaceCwd?: string;
    private readonly activeTurns = new Map<
        string,
        { abort: () => Promise<void>; steer?: (m: string) => Promise<boolean> }
    >();
    private readonly warmPool: Core.WarmProcessPool<WarmCodexProcessHandle>;
    private readonly warmFp = new Map<string, string>();
    constructor(opts: CodexDriverOptions = {}) {
        this.spawner = opts.spawner ?? Core.defaultProcessSpawner;
        this.baseEnv = opts.baseEnv ?? process.env;
        this.probeTimeoutMs = opts.probeTimeoutMs ?? 15_000;
        this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 30_000;
        this.refreshTimeoutMs = opts.refreshTimeoutMs ?? 10_000;
        this.abortGraceMs = opts.abortGraceMs ?? 2_000;
        this.workspaceCwd = opts.workspaceCwd;
        this.warmPool = new Core.WarmProcessPool({ idleTtlMs: opts.warmProcessIdleTtlMs });
    }
    async probe(
        inst: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<Core.DriverHealthStatus> {
        if (signal?.aborted)
            return { available: false, installed: true, status: "error", detail: "Probe aborted" };
        const base = {
            modes: [...CODEX_MODES],
            reasoningLevels: [...CODEX_REASONING_LEVELS],
            commands: [...CODEX_DEFAULT_SLASH_COMMANDS],
        };
        const ms = this.probeTimeoutMs;
        const session = await this.withAppServerSession(inst, ms, signal, async (rpc, initRes) => {
            const ua = asString(asRec(initRes)?.userAgent);
            const version = ua ? /\/([^\s]+)/u.exec(ua)?.[1]?.trim() || undefined : undefined;
            const { acct, reqAuth } = await this.readAccount(rpc, ms);
            if (acct === null && reqAuth) return { unauth: true as const, version };
            const cwd = this.workspaceCwd;
            const [models, cfg, reqs, rawSkills] = await Promise.all([
                this.fetchAllModels(rpc, ms).catch(() => []),
                this.readConfig(rpc, ms),
                rpc.request("configRequirements/read", {}, ms).catch(() => undefined),
                rpc.request("skills/list", cwd ? { cwds: [cwd] } : {}, ms).catch(() => undefined),
            ]);
            return {
                unauth: false as const,
                version,
                acct,
                models,
                cfg,
                reqs,
                skills: parseCodexSkillsList(rawSkills, cwd),
            };
        });
        const fail = (
            detail: string,
            installed: boolean,
            extra: Partial<Core.DriverHealthStatus>,
        ) => ({
            available: false,
            installed,
            status: "error" as const,
            detail,
            ...base,
            ...extra,
        });
        if (!session.ok)
            return fail(session.error, session.installed, {
                modelDescriptors: buildCodexModelDescriptors([], inst.models),
            });
        const d = session.value;
        if (d.unauth)
            return fail(
                "Codex is not signed in. Run `codex login` or configure an API key.",
                true,
                {
                    ...compactObj({ version: d.version }),
                    models: [],
                    modelDescriptors: [],
                    auth: { status: "unauthenticated", label: "Codex" },
                },
            );
        const routing = parseCodexRouting(d.cfg);
        const descriptors = buildCodexModelDescriptors(
            d.models,
            inst.models,
            routing.configuredModel,
        );
        const acctType = asString(d.acct?.type);
        const label = d.acct
            ? acctType === "chatgpt"
                ? formatChatGptPlanLabel(asString(d.acct.planType))
                : (ACCT_LABELS[acctType ?? ""] ?? "Codex")
            : routing.providerName ||
              (routing.providerId !== "openai" ? routing.providerId : undefined) ||
              (routing.customEndpoint ? "Custom API endpoint" : "Codex");
        const allowed = new Set(
            asStringArray(asRec(asRec(d.reqs)?.requirements)?.allowedSandboxModes) ?? [],
        );
        const modes = allowed.size
            ? CODEX_MODES.filter((m) => allowed.has(CODEX_PROFILE_POLICIES[m].sandboxMode))
            : [];
        const email = acctType === "chatgpt" ? asOptionalString(d.acct?.email) : undefined;
        return {
            available: true,
            installed: true,
            status: "ready",
            ...compactObj({ version: d.version, skills: d.skills.length ? d.skills : undefined }),
            models: descriptors.map((m) => m.id),
            modelDescriptors: descriptors,
            modes: modes.length ? modes : [...CODEX_MODES],
            reasoningLevels: Core.collectReasoningLevels(descriptors, CODEX_REASONING_LEVELS),
            commands: [...CODEX_DEFAULT_SLASH_COMMANDS],
            auth: {
                status: "authenticated",
                label,
                ...compactObj({ email, endpoint: routing.customEndpoint }),
            },
        };
    }
    async refreshModels(
        inst: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly C.ModelDescriptor[]> {
        if (signal?.aborted) return buildCodexModelDescriptors([], inst.models);
        const ms = Math.min(this.rpcTimeoutMs, this.refreshTimeoutMs);
        const res = await this.withAppServerSession(inst, ms, signal, async (rpc) => {
            const [models, cfg] = await Promise.all([
                this.fetchAllModels(rpc, ms),
                this.readConfig(rpc, ms),
            ]);
            return { models, configuredModel: parseCodexRouting(cfg).configuredModel };
        });
        return res.ok
            ? buildCodexModelDescriptors(res.value.models, inst.models, res.value.configuredModel)
            : buildCodexModelDescriptors([], inst.models);
    }
    async probeUsage(
        inst: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<C.DriverUsageLimits> {
        const checkedAt = new Date().toISOString();
        const empty = (message: string, unsupported?: boolean): C.DriverUsageLimits => ({
            checkedAt,
            windows: [],
            source: "active_probe",
            message,
            ...compactObj({ unsupported }),
        });
        if (signal?.aborted) return empty("Usage probe aborted");
        const ms = Math.min(this.rpcTimeoutMs, this.refreshTimeoutMs);
        const res = await this.withAppServerSession(inst, ms, signal, async (rpc) => {
            const [{ acct, reqAuth }, cfg] = await Promise.all([
                this.readAccount(rpc, ms),
                this.readConfig(rpc, ms),
            ]);
            if (acct === null && reqAuth) return empty("Codex is not signed in.");
            if (
                acct?.type === "apiKey" ||
                !reqAuth ||
                (cfg !== undefined && !parseCodexRouting(cfg).isNativeOpenai)
            )
                return empty(
                    "Custom Codex provider does not report OpenAI subscription quota.",
                    true,
                );
            try {
                const parsed = parseCodexRateLimits(
                    await rpc.request("account/rateLimits/read", {}, ms),
                    "active_probe",
                );
                if (!parsed)
                    return empty("Codex app-server did not return rate limit windows.", true);
                const email = acct?.type === "chatgpt" ? asOptionalString(acct.email) : undefined;
                return { ...parsed, ...compactObj({ accountEmail: parsed.accountEmail ?? email }) };
            } catch (error) {
                const msg = formatErrorMessage(error);
                const unsup =
                    (error instanceof Core.JsonRpcError && error.code === -32601) ||
                    /method not found|unknown variant|unsupported|not supported/iu.test(msg);
                return empty(msg, unsup ? true : undefined);
            }
        });
        return res.ok ? res.value : empty(res.error);
    }
    async runTurn(
        inst: C.DriverInstanceConfig,
        ctx: Core.DriverTurnContext,
    ): Promise<Core.DriverTurnResult> {
        if (ctx.signal.aborted) return { status: "aborted" };
        const rt = resolveTurnRuntime(inst, ctx);
        const command = inst.command ?? "codex";
        const env = this.childEnv(inst);
        if (rt.mcp) env[CODEX_MCP_TOKEN_ENV_VAR] = rt.mcp.bearerToken;
        const cwd = ctx.thread.target.worktree?.path ?? ctx.thread.target.path;
        const cfgArgs = buildConfigArgs(inst, rt, ctx.strictKeepWebSearch);
        if (inst.args?.[0] === "exec") {
            await this.warmPool.evict(ctx.thread.id);
            return this.runExecTurn(command, inst, ctx, cfgArgs, env, cwd);
        }
        return this.runAppServerTurn(command, inst, ctx, rt, cfgArgs, env, cwd);
    }
    async steer(threadId: string, message: string): Promise<boolean> {
        return (await this.activeTurns.get(threadId)?.steer?.(message)) ?? false;
    }
    async compactConversation(
        inst: C.DriverInstanceConfig,
        thread: C.ThreadRecord,
        signal?: AbortSignal,
    ) {
        const sid = thread.externalSessionId;
        const res =
            sid && !signal?.aborted
                ? await this.withCodexRpc(inst, thread, "thread/compact/start", sid, signal)
                : undefined;
        return { compacted: res !== undefined };
    }
    async forkSession(
        inst: C.DriverInstanceConfig,
        src: C.ThreadRecord,
        _target: C.ThreadRecord,
        fromTurnId?: string,
    ) {
        const sid = src.externalSessionId;
        const res =
            sid && !fromTurnId ? await this.withCodexRpc(inst, src, "thread/fork", sid) : undefined;
        const ext = extractNestedId(res, "thread", "threadId");
        return ext && ext !== sid ? { forked: true, externalSessionId: ext } : { forked: false };
    }
    async abort(threadId: string): Promise<void> {
        await this.activeTurns.get(threadId)?.abort();
        this.warmFp.delete(threadId);
        await this.warmPool.evict(threadId);
    }
    async dispose(): Promise<void> {
        this.warmFp.clear();
        await Promise.allSettled([
            this.warmPool.disposeAll(),
            ...[...this.activeTurns.values()].map((a) => a.abort()),
        ]);
    }
    private async withCodexRpc(
        inst: C.DriverInstanceConfig,
        thread: C.ThreadRecord,
        method: string,
        sid: string,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const call = (rpc: Core.StdioJsonRpcClient) =>
            rpc.request(method, { threadId: sid }, this.rpcTimeoutMs).then((v) => v ?? true);
        const fp = this.warmFp.get(thread.id);
        const warm = fp ? this.warmPool.take(thread.id, fp) : undefined;
        if (warm?.isAlive() && warm.codexThreadId === sid) {
            try {
                return await call(warm.rpc);
            } catch {
                return undefined;
            } finally {
                if (warm.isAlive()) this.warmPool.release(thread.id, fp!, warm);
                else {
                    this.warmFp.delete(thread.id);
                    warm.close();
                }
            }
        }
        if (warm) {
            this.warmFp.delete(thread.id);
            warm.close();
        }
        const r = await this.withAppServerSession(inst, this.rpcTimeoutMs, signal, call);
        return r.ok ? r.value : undefined;
    }
    private childEnv = (i: C.DriverInstanceConfig) =>
        Core.buildChildEnv(this.baseEnv, i.envKeys, i.extraEnv);
    private registerActiveTurn(
        threadId: string,
        signal: AbortSignal,
        turn: { abort: () => Promise<void>; steer?: (m: string) => Promise<boolean> },
    ): () => void {
        this.activeTurns.set(threadId, turn);
        const onAbort = () => void turn.abort();
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) void turn.abort();
        return () => {
            signal.removeEventListener("abort", onAbort);
            if (this.activeTurns.get(threadId) === turn) this.activeTurns.delete(threadId);
        };
    }
    private async readAccount(rpc: Core.StdioJsonRpcClient, ms: number) {
        const res = asRec(await rpc.request("account/read", {}, ms));
        return {
            acct: asRec(res?.account) ?? null,
            reqAuth: asBoolean(res?.requiresOpenaiAuth) ?? false,
        };
    }
    private readConfig = (rpc: Core.StdioJsonRpcClient, ms: number) =>
        rpc.request("config/read", { includeLayers: false }, ms).then(
            (r) => (Core.isRecord(r) && Core.isRecord(r.config) ? r.config : r),
            () => undefined,
        );
    private async fetchAllModels(
        rpc: Core.StdioJsonRpcClient,
        ms: number,
    ): Promise<C.ModelDescriptor[]> {
        const models: C.ModelDescriptor[] = [];
        const seen = new Set<string>();
        for (let page = 0, cursor: string | undefined; page < 20; page += 1) {
            const res = await rpc.request("model/list", cursor ? { cursor } : {}, ms);
            for (const d of parseCodexRpcModelList(res))
                if (!seen.has(d.id)) {
                    seen.add(d.id);
                    models.push(d);
                }
            if (!(cursor = asOptionalString(asRec(res)?.nextCursor))) break;
        }
        return models;
    }
    private spawnAppServer(
        command: string,
        args: readonly string[],
        env: Record<string, string>,
        rpcMs: number,
        cwd?: string,
        stderrLimit = 16_384,
    ) {
        let child: Core.ManagedChildProcess;
        try {
            child = this.spawner(command, args, {
                cwd: cwd || undefined,
                env,
                stdio: ["pipe", "pipe", "pipe"],
            });
        } catch (error) {
            return {
                ok: false as const,
                installed: (error as NodeJS.ErrnoException).code !== "ENOENT",
                error: formatErrorMessage(error),
            };
        }
        if (!child.stdin || !child.stdout) {
            Core.terminateChildProcess(child, this.abortGraceMs);
            return {
                ok: false as const,
                installed: true,
                error: "Codex app-server stdio streams are unavailable",
            };
        }
        return {
            ok: true as const,
            handle: new WarmCodexProcessHandle(
                child,
                new Core.StdioJsonRpcClient(child.stdin, child.stdout, rpcMs),
                this.abortGraceMs,
                stderrLimit,
            ),
        };
    }
    private async withAppServerSession<T>(
        inst: C.DriverInstanceConfig,
        ms: number,
        signal: AbortSignal | undefined,
        run: (rpc: Core.StdioJsonRpcClient, initResponse: unknown) => Promise<T>,
    ): Promise<{ ok: true; value: T } | { ok: false; installed: boolean; error: string }> {
        if (signal?.aborted) return { ok: false, installed: true, error: "Operation aborted" };
        const sp = this.spawnAppServer(
            inst.command ?? "codex",
            ["app-server"],
            this.childEnv(inst),
            ms,
            undefined,
            8_192,
        );
        if (!sp.ok) return sp;
        const { handle } = sp;
        const onAbort = () => {
            handle.rpc.close(new Error("Operation aborted"));
            handle.close();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
            const initRes = await handle.rpc.request("initialize", CODEX_INIT_PARAMS, ms);
            handle.rpc.notify("initialized", {});
            return { ok: true, value: await run(handle.rpc, initRes) };
        } catch (error) {
            return {
                ok: false,
                installed: handle.spawnErrCode !== "ENOENT",
                error: formatErrorMessage(error),
            };
        } finally {
            signal?.removeEventListener("abort", onAbort);
            handle.close();
        }
    }
    private async runAppServerTurn(
        command: string,
        inst: C.DriverInstanceConfig,
        ctx: Core.DriverTurnContext,
        rt: CodexTurnRuntime,
        cfgArgs: readonly string[],
        env: Record<string, string>,
        cwd: string,
    ): Promise<Core.DriverTurnResult> {
        const args = [...cfgArgs, "app-server", ...(inst.args ?? [])];
        const devInstr = Core.buildDriverDevShellContext(ctx, {
            executionMode: rt.mode,
            exposureMode: rt.mcp?.exposureMode,
            mcpToolPrefix: CODEX_MCP_TOOL_PREFIX,
            driverKind: "codex",
        });
        const warmKey = ctx.thread.id;
        const warmFp = JSON.stringify([inst.id, command, args, cwd, rt, devInstr]);
        const cand = this.warmPool.take(warmKey, warmFp);
        const reused = Boolean(
            cand?.isAlive() &&
            ctx.thread.externalSessionId !== undefined &&
            cand.codexThreadId === ctx.thread.externalSessionId,
        );
        if (cand && !reused) cand.close();
        let handle = reused ? cand : undefined;
        if (!handle) {
            ctx.emit({ type: "startup_phase", phase: "spawning_codex" });
            const sp = this.spawnAppServer(command, args, env, this.rpcTimeoutMs, cwd);
            if (!sp.ok) return { status: "failed", error: sp.error };
            handle = sp.handle;
        }
        const { child, rpc } = handle;
        handle.resetStderr();
        const appCtrl = new AbortController();
        let extId = reused ? handle.codexThreadId : ctx.thread.externalSessionId;
        let lastInt: string | null | undefined;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let finalRes: Core.DriverTurnResult | undefined;
        let settled = false;
        let resolveTurn!: (r: Core.DriverTurnResult) => void;
        const turnDone = new Promise<Core.DriverTurnResult>((res) => {
            resolveTurn = (r) => {
                if (settled) return;
                settled = true;
                res(r);
            };
        });
        const finish = (status: Core.DriverTurnResult["status"], error?: string) => {
            if (state.pendingSteers.splice(0).length)
                ctx.emit({ type: "notice", level: "warning", text: STEER_WARN });
            return buildTurnResult(status, {
                error,
                assistantText: state.assistantText,
                externalSessionId: extId,
                tokenUsage: state.tokenUsage,
                rateLimitResetAt: state.rateLimitResetAt,
            });
        };
        const state: CodexNotifState = {
            context: ctx,
            mcpBridge: rt.mcp,
            assistantText: "",
            baselineTotalUsage: reused ? handle.lastTotalUsage : undefined,
            aborted: false,
            pendingSteers: [],
            streamedItems: new Set(),
            startedTools: new Set(),
            toolStartTimes: new Map(),
            emittedPlanSigs: new Map(),
            resolveTurn: (status, error) => resolveTurn(finish(status, error)),
        };
        handle.onProcessExit = (ev) => {
            if (killTimer) clearTimeout(killTimer);
            killTimer = undefined;
            if (!appCtrl.signal.aborted) appCtrl.abort();
            state.resolveTurn(
                state.aborted ? "aborted" : "failed",
                state.aborted ? undefined : (ev.error?.message ?? ev.detail ?? "Codex exited"),
            );
        };
        rpc.setNotificationHandler((m, p) => handleCodexNotification(state, m, p));
        rpc.setRequestHandler((m, p) =>
            handleCodexRpcRequest(m, p, {
                context: ctx,
                rt,
                approvalSignal: appCtrl.signal,
                isInactive: () => state.aborted || handle.exited || appCtrl.signal.aborted,
            }),
        );
        const sendInterrupt = async () => {
            const key = state.activeCodexTurnId ?? null;
            if (handle.exited || settled || !extId || lastInt === key) return;
            lastInt = key;
            await rpc
                .request(
                    "turn/interrupt",
                    { threadId: extId, ...compactObj({ turnId: state.activeCodexTurnId }) },
                    Math.min(this.abortGraceMs, 3_000),
                )
                .catch(() => undefined);
        };
        const unregister = this.registerActiveTurn(ctx.thread.id, ctx.signal, {
            abort: async () => {
                const first = !state.aborted;
                state.aborted = true;
                if (!appCtrl.signal.aborted) appCtrl.abort(ctx.signal.reason);
                if (first && !handle.exited && !settled && !killTimer) {
                    killTimer = setTimeout(
                        () =>
                            !handle.exited && Core.terminateChildProcess(child, this.abortGraceMs),
                        this.abortGraceMs,
                    );
                    killTimer.unref?.();
                }
                await sendInterrupt();
            },
            steer: async (message) => {
                const tid = state.activeCodexTurnId;
                if (state.aborted || handle.exited || settled || !extId || !tid) return false;
                const text = message.trim();
                state.pendingSteers.push(text);
                return rpc
                    .request(
                        "turn/steer",
                        {
                            threadId: extId,
                            expectedTurnId: tid,
                            input: [{ type: "text", text: message }],
                        },
                        this.rpcTimeoutMs,
                    )
                    .then(
                        () => true,
                        () => {
                            const i = state.pendingSteers.lastIndexOf(text);
                            if (i >= 0) state.pendingSteers.splice(i, 1);
                            return false;
                        },
                    );
            },
        });
        try {
            if (!reused) {
                ctx.emit({ type: "startup_phase", phase: "initializing_codex" });
                await rpc.request("initialize", CODEX_INIT_PARAMS);
                rpc.notify("initialized", {});
                const prevId = ctx.thread.externalSessionId;
                const tRes = await rpc.request(
                    prevId ? "thread/resume" : "thread/start",
                    compactObj({
                        threadId: prevId,
                        cwd: cwd || undefined,
                        model: rt.model,
                        sandbox: rt.sandbox,
                        approvalPolicy: rt.policy.approvalPolicy,
                        developerInstructions: devInstr,
                    }),
                );
                const resolvedId = extractNestedId(tRes, "thread", "threadId") ?? extId;
                if (resolvedId) {
                    extId = handle.codexThreadId = resolvedId;
                    ctx.emit({ type: "external_session", externalSessionId: resolvedId });
                }
                handle.resolvedThreadModel =
                    asString(asRec(tRes)?.model) ?? asString(asRec(asRec(tRes)?.thread)?.model);
            } else if (extId) ctx.emit({ type: "external_session", externalSessionId: extId });
            if (state.aborted)
                return (finalRes = buildTurnResult("aborted", { externalSessionId: extId }));
            const effModel = rt.model ?? handle.resolvedThreadModel;
            const collabMode = effModel
                ? {
                      mode: rt.policy.interactionMode,
                      settings: { model: effModel, ...compactObj({ reasoning_effort: rt.effort }) },
                  }
                : undefined;
            const media = (ctx.attachments ?? []).flatMap<Record<string, string>>((a) => {
                if (!a.mimeType.toLowerCase().startsWith("image/")) return [];
                const url = a.previewDataUrl ?? a.url;
                return a.path
                    ? [{ type: "localImage", path: a.path }]
                    : url
                      ? [{ type: "image", url }]
                      : [];
            });
            const text = formatPromptWithAttachments(ctx.inputText, ctx.attachments);
            const turnRes = await rpc.request("turn/start", {
                threadId: extId,
                input: [{ type: "text", text }, ...media],
                summary: "auto",
                approvalPolicy: rt.policy.approvalPolicy,
                sandboxPolicy: rt.policy.sandboxPolicy,
                ...compactObj({
                    collaborationMode: collabMode,
                    cwd: cwd || undefined,
                    model: effModel,
                    effort: rt.effort,
                }),
            });
            state.activeCodexTurnId =
                extractNestedId(turnRes, "turn", "turnId") ?? state.activeCodexTurnId;
            if (state.aborted && !settled) await sendInterrupt();
            return (finalRes = await turnDone);
        } catch (error) {
            return (finalRes =
                state.aborted || ctx.signal.aborted
                    ? finish("aborted")
                    : finish("failed", formatErrorMessage(error)));
        } finally {
            unregister();
            if (killTimer) clearTimeout(killTimer);
            if (!appCtrl.signal.aborted) appCtrl.abort();
            if (state.baselineTotalUsage) handle.lastTotalUsage = state.baselineTotalUsage;
            const keep =
                finalRes?.status === "completed" &&
                !state.aborted &&
                !ctx.signal.aborted &&
                handle.isAlive() &&
                handle.codexThreadId;
            if (keep) {
                handle.detachTurnHandlers();
                this.warmPool.release(warmKey, warmFp, handle);
                this.warmFp.set(warmKey, warmFp);
            } else {
                this.warmFp.delete(warmKey);
                handle.close();
            }
        }
    }
    private runExecTurn(
        command: string,
        inst: C.DriverInstanceConfig,
        ctx: Core.DriverTurnContext,
        cfgArgs: readonly string[],
        env: Record<string, string>,
        cwd: string,
    ): Promise<Core.DriverTurnResult> {
        const model = ctx.thread.model ?? inst.model;
        const args = [
            ...cfgArgs,
            "exec",
            "--json",
            ...(model ? ["-m", model] : []),
            ...(inst.args ?? []).slice(1).filter((a) => a !== "--json"),
            "--",
            formatPromptWithAttachments(ctx.inputText, ctx.attachments),
        ];
        ctx.emit({ type: "startup_phase", phase: "spawning_codex_exec" });
        return new Promise((resolve) => {
            let child: Core.ManagedChildProcess;
            try {
                child = this.spawner(command, args, {
                    cwd: cwd || undefined,
                    env,
                    stdio: ["ignore", "pipe", "pipe"],
                });
            } catch (error) {
                return resolve({ status: "failed", error: formatErrorMessage(error) });
            }
            const dec = new StringDecoder("utf8");
            const stderr = Core.createStderrRing(child.stderr);
            const st = {
                externalSessionId: ctx.thread.externalSessionId,
                assistantText: "",
                tokenUsage: undefined as C.TokenUsage | undefined,
                turnError: undefined as string | undefined,
            };
            let buf = "";
            let aborted = false;
            let exited = false;
            let settled = false;
            const unregister = this.registerActiveTurn(ctx.thread.id, ctx.signal, {
                abort: async () => {
                    if (aborted) return;
                    aborted = true;
                    if (!exited) Core.terminateChildProcess(child, this.abortGraceMs);
                },
            });
            const drain = (chunk: string, flush = false) => {
                buf += chunk;
                const parts = buf.split("\n");
                buf = flush ? "" : (parts.pop() ?? "");
                for (const line of parts) applyExecJsonLine(line, ctx, st);
            };
            const finalize = (code: number | null, sig: NodeJS.Signals | null) => {
                if (settled) return;
                settled = exited = true;
                unregister();
                const errText = stderr.flush();
                drain(dec.end(), true);
                const status =
                    aborted || ctx.signal.aborted
                        ? "aborted"
                        : st.turnError || code !== 0
                          ? "failed"
                          : "completed";
                const error =
                    status === "failed"
                        ? (st.turnError ?? Core.formatChildExit("Codex exec", errText, code, sig))
                        : undefined;
                resolve(buildTurnResult(status, { ...st, error }));
            };
            child.stdout?.on("data", (c: Buffer | string) =>
                drain(typeof c === "string" ? c : dec.write(c)),
            );
            child.once("error", (e) => {
                st.turnError = e.message;
                finalize(null, null);
            });
            child.once("close", (code, sig) => finalize(code, sig));
        });
    }
}
