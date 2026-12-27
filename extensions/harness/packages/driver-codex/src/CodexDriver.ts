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

const STEER_UNCONFIRMED_WARN = "Steer message may not have been delivered before turn ended.";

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

    constructor(options: CodexDriverOptions = {}) {
        this.spawner = options.spawner ?? Core.defaultProcessSpawner;
        this.baseEnv = options.baseEnv ?? process.env;
        this.probeTimeoutMs = options.probeTimeoutMs ?? 15_000;
        this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
        this.refreshTimeoutMs = options.refreshTimeoutMs ?? 10_000;
        this.abortGraceMs = options.abortGraceMs ?? 2_000;
        this.workspaceCwd = options.workspaceCwd;
        this.warmPool = new Core.WarmProcessPool<WarmCodexProcessHandle>({
            idleTtlMs: options.warmProcessIdleTtlMs,
        });
    }

    async probe(
        instance: C.DriverInstanceConfig,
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
        const session = await this.withAppServerSession(
            instance,
            ms,
            signal,
            async (rpc, initRes) => {
                const ua = Core.asString(asRec(initRes)?.userAgent);
                const version = ua ? /\/([^\s]+)/u.exec(ua)?.[1]?.trim() || undefined : undefined;
                const { accountObj: acct, requiresOpenaiAuth: reqAuth } = await this.readAccount(
                    rpc,
                    ms,
                );
                if (acct === null && reqAuth) return { unauthenticated: true as const, version };
                const cwd = this.workspaceCwd;
                const [models, cfg, reqs, rawSkills] = await Promise.all([
                    this.fetchAllModels(rpc, ms).catch(() => []),
                    this.readConfig(rpc, ms),
                    rpc.request("configRequirements/read", {}, ms).catch(() => undefined),
                    rpc
                        .request("skills/list", cwd ? { cwds: [cwd] } : {}, ms)
                        .catch(() => undefined),
                ]);
                return {
                    unauthenticated: false as const,
                    version,
                    acct,
                    models,
                    cfg,
                    reqs,
                    skills: parseCodexSkillsList(rawSkills, cwd),
                };
            },
        );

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
                modelDescriptors: buildCodexModelDescriptors([], instance.models),
            });
        const d = session.value;
        if (d.unauthenticated)
            return fail(
                "Codex is not signed in. Run `codex login` or configure an API key.",
                true,
                {
                    ...Core.compactObj({ version: d.version }),
                    models: [],
                    modelDescriptors: [],
                    auth: { status: "unauthenticated", label: "Codex" },
                },
            );

        const routing = parseCodexRouting(d.cfg);
        const descriptors = buildCodexModelDescriptors(
            d.models,
            instance.models,
            routing.configuredModel,
        );
        const acctLabels: Record<string, string> = {
            apiKey: "OpenAI API Key",
            amazonBedrock: "Amazon Bedrock",
            gcp: "Google Cloud Vertex AI",
        };
        const acctType = Core.asString(d.acct?.type);
        const label = d.acct
            ? acctType === "chatgpt"
                ? formatChatGptPlanLabel(Core.asString(d.acct.planType))
                : (acctLabels[acctType ?? ""] ?? "Codex")
            : routing.providerName ||
              (routing.providerId !== "openai" ? routing.providerId : undefined) ||
              (routing.customEndpoint ? "Custom API endpoint" : "Codex");
        const allowed = new Set(
            Core.asStringArray(asRec(asRec(d.reqs)?.requirements)?.allowedSandboxModes) ?? [],
        );
        const modes = allowed.size
            ? CODEX_MODES.filter((m) => allowed.has(CODEX_PROFILE_POLICIES[m].sandboxMode))
            : [];
        const email = acctType === "chatgpt" ? Core.asOptionalString(d.acct?.email) : undefined;
        return {
            available: true,
            installed: true,
            status: "ready",
            ...Core.compactObj({
                version: d.version,
                skills: d.skills.length ? d.skills : undefined,
            }),
            models: descriptors.map((m) => m.id),
            modelDescriptors: descriptors,
            modes: modes.length ? modes : [...CODEX_MODES],
            reasoningLevels: Core.collectReasoningLevels(descriptors, CODEX_REASONING_LEVELS),
            commands: [...CODEX_DEFAULT_SLASH_COMMANDS],
            auth: {
                status: "authenticated",
                label,
                ...Core.compactObj({ email, endpoint: routing.customEndpoint }),
            },
        };
    }

    async refreshModels(
        instance: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly C.ModelDescriptor[]> {
        if (signal?.aborted) return buildCodexModelDescriptors([], instance.models);
        const ms = Math.min(this.rpcTimeoutMs, this.refreshTimeoutMs);
        const res = await this.withAppServerSession(instance, ms, signal, async (rpc) => {
            const [models, cfg] = await Promise.all([
                this.fetchAllModels(rpc, ms),
                this.readConfig(rpc, ms),
            ]);
            return { models, configuredModel: parseCodexRouting(cfg).configuredModel };
        });
        return res.ok
            ? buildCodexModelDescriptors(
                  res.value.models,
                  instance.models,
                  res.value.configuredModel,
              )
            : buildCodexModelDescriptors([], instance.models);
    }

    async probeUsage(
        instance: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<C.DriverUsageLimits> {
        const checkedAt = new Date().toISOString();
        const empty = (message: string, unsupported?: boolean): C.DriverUsageLimits => ({
            checkedAt,
            windows: [],
            source: "active_probe",
            message,
            ...Core.compactObj({ unsupported }),
        });
        if (signal?.aborted) return empty("Usage probe aborted");
        const ms = Math.min(this.rpcTimeoutMs, this.refreshTimeoutMs);
        const res = await this.withAppServerSession(instance, ms, signal, async (rpc) => {
            const [{ accountObj: acct, requiresOpenaiAuth: reqAuth }, cfg] = await Promise.all([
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
                const raw = await rpc.request("account/rateLimits/read", {}, ms);
                const parsed = parseCodexRateLimits(raw, "active_probe");
                if (!parsed)
                    return empty("Codex app-server did not return rate limit windows.", true);
                const email =
                    acct?.type === "chatgpt" ? Core.asOptionalString(acct.email) : undefined;
                return {
                    ...parsed,
                    ...Core.compactObj({ accountEmail: parsed.accountEmail ?? email }),
                };
            } catch (error) {
                const msg = Core.formatErrorMessage(error);
                const isUnsup =
                    (error instanceof Core.JsonRpcError && error.code === -32601) ||
                    /method not found|unknown variant|unsupported|not supported/iu.test(msg);
                return empty(msg, isUnsup ? true : undefined);
            }
        });
        return res.ok ? res.value : empty(res.error);
    }

    async runTurn(
        instance: C.DriverInstanceConfig,
        context: Core.DriverTurnContext,
    ): Promise<Core.DriverTurnResult> {
        if (context.signal.aborted) return { status: "aborted" };
        const rt = resolveTurnRuntime(instance, context);
        const command = instance.command ?? "codex";
        const env = this.childEnv(instance);
        if (rt.mcp) env[CODEX_MCP_TOKEN_ENV_VAR] = rt.mcp.bearerToken;
        const cwd = context.thread.target.worktree?.path ?? context.thread.target.path;
        const configArgs = buildConfigArgs(instance, rt, context.strictKeepWebSearch);
        if (instance.args?.[0] === "exec") {
            await this.warmPool.evict(context.thread.id);
            return this.runExecTurn(command, instance, context, configArgs, env, cwd);
        }
        return this.runAppServerTurn(command, instance, context, rt, configArgs, env, cwd);
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        return (await this.activeTurns.get(threadId)?.steer?.(message)) ?? false;
    }

    async compactConversation(
        instance: C.DriverInstanceConfig,
        thread: C.ThreadRecord,
        signal?: AbortSignal,
    ) {
        const sid = thread.externalSessionId;
        const res =
            sid && !signal?.aborted
                ? await this.withCodexRpc(instance, thread, "thread/compact/start", sid, signal)
                : undefined;
        return { compacted: res !== undefined };
    }

    async forkSession(
        instance: C.DriverInstanceConfig,
        sourceThread: C.ThreadRecord,
        _targetThread: C.ThreadRecord,
        fromTurnId?: string,
    ) {
        const sid = sourceThread.externalSessionId;
        const res =
            sid && !fromTurnId
                ? await this.withCodexRpc(instance, sourceThread, "thread/fork", sid)
                : undefined;
        const externalSessionId = extractNestedId(res, "thread", "threadId");
        return externalSessionId && externalSessionId !== sid
            ? { forked: true, externalSessionId }
            : { forked: false };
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
            ...[...this.activeTurns.values()].map(async (a) => a.abort()),
        ]);
    }

    private async withCodexRpc(
        instance: C.DriverInstanceConfig,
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
        const r = await this.withAppServerSession(instance, this.rpcTimeoutMs, signal, (rpc) =>
            call(rpc),
        );
        return r.ok ? r.value : undefined;
    }

    private childEnv(inst: C.DriverInstanceConfig): Record<string, string> {
        return Core.buildChildEnv(this.baseEnv, inst.envKeys, inst.extraEnv);
    }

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
            accountObj: asRec(res?.account) ?? null,
            requiresOpenaiAuth: Core.asBoolean(res?.requiresOpenaiAuth) ?? false,
        };
    }

    private readConfig(rpc: Core.StdioJsonRpcClient, ms: number): Promise<unknown> {
        return rpc.request("config/read", { includeLayers: false }, ms).then(
            (r) => (Core.isRecord(r) && Core.isRecord(r.config) ? r.config : r),
            () => undefined,
        );
    }

    private async fetchAllModels(
        rpc: Core.StdioJsonRpcClient,
        ms: number,
    ): Promise<C.ModelDescriptor[]> {
        const models: C.ModelDescriptor[] = [];
        const seen = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < 20; page += 1) {
            const res = await rpc.request("model/list", cursor ? { cursor } : {}, ms);
            for (const d of parseCodexRpcModelList(res))
                if (!seen.has(d.id)) {
                    seen.add(d.id);
                    models.push(d);
                }
            cursor = Core.asOptionalString(asRec(res)?.nextCursor);
            if (!cursor) break;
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
                error: Core.formatErrorMessage(error),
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
        instance: C.DriverInstanceConfig,
        ms: number,
        signal: AbortSignal | undefined,
        run: (rpc: Core.StdioJsonRpcClient, initResponse: unknown) => Promise<T>,
    ): Promise<{ ok: true; value: T } | { ok: false; installed: boolean; error: string }> {
        if (signal?.aborted) return { ok: false, installed: true, error: "Operation aborted" };
        const spawned = this.spawnAppServer(
            instance.command ?? "codex",
            ["app-server"],
            this.childEnv(instance),
            ms,
            undefined,
            8_192,
        );
        if (!spawned.ok) return spawned;
        const { handle } = spawned;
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
                error: Core.formatErrorMessage(error),
            };
        } finally {
            signal?.removeEventListener("abort", onAbort);
            handle.close();
        }
    }

    private async runAppServerTurn(
        command: string,
        instance: C.DriverInstanceConfig,
        context: Core.DriverTurnContext,
        rt: CodexTurnRuntime,
        configArgs: readonly string[],
        env: Record<string, string>,
        cwd: string,
    ): Promise<Core.DriverTurnResult> {
        const args = [...configArgs, "app-server", ...(instance.args ?? [])];
        const devInstr = Core.buildDriverDevShellContext(context, {
            executionMode: rt.mode,
            exposureMode: rt.mcp?.exposureMode,
            mcpToolPrefix: CODEX_MCP_TOOL_PREFIX,
            driverKind: "codex",
        });

        const warmKey = context.thread.id;
        const warmFp = JSON.stringify([instance.id, command, args, cwd, rt, devInstr]);
        const cand = this.warmPool.take(warmKey, warmFp);
        const reusedWarm = Boolean(
            cand?.isAlive() &&
            context.thread.externalSessionId !== undefined &&
            cand.codexThreadId === context.thread.externalSessionId,
        );
        if (cand && !reusedWarm) cand.close();
        let handle = reusedWarm ? cand : undefined;
        if (!handle) {
            context.emit({ type: "startup_phase", phase: "spawning_codex" });
            const spawned = this.spawnAppServer(command, args, env, this.rpcTimeoutMs, cwd);
            if (!spawned.ok) return { status: "failed", error: spawned.error };
            handle = spawned.handle;
        }

        const { child, rpc } = handle;
        handle.resetStderr();
        const appCtrl = new AbortController();
        let extId = reusedWarm ? handle.codexThreadId : context.thread.externalSessionId;
        let lastInterrupted: string | null | undefined;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let finalResult: Core.DriverTurnResult | undefined;
        let settled = false;
        let resolveTurn!: (r: Core.DriverTurnResult) => void;
        const turnDone = new Promise<Core.DriverTurnResult>((resolve) => {
            resolveTurn = (r) => {
                if (settled) return;
                settled = true;
                resolve(r);
            };
        });

        const finish = (status: Core.DriverTurnResult["status"], error?: string) => {
            if (state.pendingSteers.splice(0).length)
                context.emit({ type: "notice", level: "warning", text: STEER_UNCONFIRMED_WARN });
            return buildTurnResult(status, {
                error,
                assistantText: state.assistantText,
                externalSessionId: extId,
                tokenUsage: state.tokenUsage,
                rateLimitResetAt: state.rateLimitResetAt,
            });
        };

        const state: CodexNotifState = {
            context,
            mcpBridge: rt.mcp,
            assistantText: "",
            baselineTotalUsage: reusedWarm ? handle.lastTotalUsage : undefined,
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
                context,
                rt,
                approvalSignal: appCtrl.signal,
                isInactive: () => state.aborted || handle.exited || appCtrl.signal.aborted,
            }),
        );

        const sendInterrupt = async () => {
            const key = state.activeCodexTurnId ?? null;
            if (handle.exited || settled || !extId || lastInterrupted === key) return;
            lastInterrupted = key;
            await rpc
                .request(
                    "turn/interrupt",
                    { threadId: extId, ...Core.compactObj({ turnId: state.activeCodexTurnId }) },
                    Math.min(this.abortGraceMs, 3_000),
                )
                .catch(() => undefined);
        };

        const performAbort = async () => {
            const first = !state.aborted;
            state.aborted = true;
            if (!appCtrl.signal.aborted) appCtrl.abort(context.signal.reason);
            if (first && !handle.exited && !settled && !killTimer) {
                killTimer = setTimeout(
                    () => !handle.exited && Core.terminateChildProcess(child, this.abortGraceMs),
                    this.abortGraceMs,
                );
                killTimer.unref?.();
            }
            await sendInterrupt();
        };

        const unregister = this.registerActiveTurn(context.thread.id, context.signal, {
            abort: performAbort,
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
            if (!reusedWarm) {
                context.emit({ type: "startup_phase", phase: "initializing_codex" });
                await rpc.request("initialize", CODEX_INIT_PARAMS);
                rpc.notify("initialized", {});
                const prevId = context.thread.externalSessionId;
                const threadRes = await rpc.request(
                    prevId ? "thread/resume" : "thread/start",
                    Core.compactObj({
                        threadId: prevId,
                        cwd: cwd || undefined,
                        model: rt.model,
                        sandbox: rt.sandbox,
                        approvalPolicy: rt.policy.approvalPolicy,
                        developerInstructions: devInstr,
                    }),
                );
                const resolvedId = extractNestedId(threadRes, "thread", "threadId") ?? extId;
                if (resolvedId) {
                    extId = handle.codexThreadId = resolvedId;
                    context.emit({ type: "external_session", externalSessionId: resolvedId });
                }
                handle.resolvedThreadModel =
                    Core.asString(asRec(threadRes)?.model) ??
                    Core.asString(asRec(asRec(threadRes)?.thread)?.model);
            } else if (extId) {
                context.emit({ type: "external_session", externalSessionId: extId });
            }
            if (state.aborted)
                return (finalResult = buildTurnResult("aborted", { externalSessionId: extId }));

            const effModel = rt.model ?? handle.resolvedThreadModel;
            const collabMode = effModel
                ? {
                      mode: rt.policy.interactionMode,
                      settings: {
                          model: effModel,
                          ...Core.compactObj({ reasoning_effort: rt.effort }),
                      },
                  }
                : undefined;
            const media = (context.attachments ?? []).flatMap<Record<string, string>>((a) => {
                if (!a.mimeType.toLowerCase().startsWith("image/")) return [];
                const url = a.previewDataUrl ?? a.url;
                return a.path
                    ? [{ type: "localImage", path: a.path }]
                    : url
                      ? [{ type: "image", url }]
                      : [];
            });
            const text = formatPromptWithAttachments(context.inputText, context.attachments);
            const turnRes = await rpc.request("turn/start", {
                threadId: extId,
                input: [{ type: "text", text }, ...media],
                summary: "auto",
                approvalPolicy: rt.policy.approvalPolicy,
                sandboxPolicy: rt.policy.sandboxPolicy,
                ...Core.compactObj({
                    collaborationMode: collabMode,
                    cwd: cwd || undefined,
                    model: effModel,
                    effort: rt.effort,
                }),
            });
            state.activeCodexTurnId =
                extractNestedId(turnRes, "turn", "turnId") ?? state.activeCodexTurnId;
            if (state.aborted && !settled) await sendInterrupt();
            return (finalResult = await turnDone);
        } catch (error) {
            return (finalResult =
                state.aborted || context.signal.aborted
                    ? finish("aborted")
                    : finish("failed", Core.formatErrorMessage(error)));
        } finally {
            unregister();
            if (killTimer) clearTimeout(killTimer);
            if (!appCtrl.signal.aborted) appCtrl.abort();
            if (state.baselineTotalUsage) handle.lastTotalUsage = state.baselineTotalUsage;
            const keep =
                finalResult?.status === "completed" &&
                !state.aborted &&
                !context.signal.aborted &&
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
        instance: C.DriverInstanceConfig,
        context: Core.DriverTurnContext,
        configArgs: readonly string[],
        env: Record<string, string>,
        cwd: string,
    ): Promise<Core.DriverTurnResult> {
        const model = context.thread.model ?? instance.model;
        const args = [
            ...configArgs,
            "exec",
            "--json",
            ...(model ? ["-m", model] : []),
            ...(instance.args ?? []).slice(1).filter((a) => a !== "--json"),
            "--",
            formatPromptWithAttachments(context.inputText, context.attachments),
        ];
        context.emit({ type: "startup_phase", phase: "spawning_codex_exec" });
        return new Promise<Core.DriverTurnResult>((resolve) => {
            let child: Core.ManagedChildProcess;
            try {
                child = this.spawner(command, args, {
                    cwd: cwd || undefined,
                    env,
                    stdio: ["ignore", "pipe", "pipe"],
                });
            } catch (error) {
                return resolve({ status: "failed", error: Core.formatErrorMessage(error) });
            }
            const stdoutDec = new StringDecoder("utf8");
            const stderr = Core.createStderrRing(child.stderr);
            const st = {
                externalSessionId: context.thread.externalSessionId,
                assistantText: "",
                tokenUsage: undefined as C.TokenUsage | undefined,
                turnError: undefined as string | undefined,
            };
            let stdoutBuf = "";
            let aborted = false;
            let exited = false;
            let settled = false;

            const unregister = this.registerActiveTurn(context.thread.id, context.signal, {
                abort: async () => {
                    if (aborted) return;
                    aborted = true;
                    if (!exited) Core.terminateChildProcess(child, this.abortGraceMs);
                },
            });
            const drain = (chunk: string, flush = false) => {
                stdoutBuf += chunk;
                const parts = stdoutBuf.split("\n");
                stdoutBuf = flush ? "" : (parts.pop() ?? "");
                for (const line of parts) applyExecJsonLine(line, context, st);
            };
            const finalize = (code: number | null, sig: NodeJS.Signals | null) => {
                if (settled) return;
                settled = exited = true;
                unregister();
                const errText = stderr.flush();
                drain(stdoutDec.end(), true);
                const status =
                    aborted || context.signal.aborted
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
                drain(typeof c === "string" ? c : stdoutDec.write(c)),
            );
            child.once("error", (e) => {
                st.turnError = e.message;
                finalize(null, null);
            });
            child.once("close", finalize);
        });
    }
}
