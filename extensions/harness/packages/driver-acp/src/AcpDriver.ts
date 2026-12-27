import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import {
    AGY_DEFAULT_MODES,
    cleanupManagedAgyStrictAgents,
    cmpVer,
    ensureManagedAgyStrictAgent,
    getAgyPromptAppendFlag,
    inferAgyModelContextWindow,
    isAgyCmd,
    parseAgyModelsOutput,
    parseAgyUsageJsonOutput,
    parseAgyUsageOutput,
    parseAntigravityVersion,
    readAgySessionContextWindow,
    resolveAntigravitySessionMode,
    syncAgyContextWindow,
    usageRes,
} from "./agy/AntigravityCompat.js";
import {
    ACP_DRIVER_CAPABILITIES,
    ACP_PROTOCOL_VERSION,
    emitNotice,
    findCfg,
    pickRec,
    PROFILE_MODES,
    TurnState,
    WarmAcpProcessHandle,
} from "./process/WarmHandle.js";
import { onNotification } from "./protocol/Notifications.js";
import { onRequest } from "./protocol/Requests.js";
import {
    buildAcpMcpServers,
    buildPromptBlocks,
    emitDiscoveredMeta,
    emitUsage,
    parseAcpPlanSteps,
    parseSessionState,
    parseUsage,
    resolveConcreteModel,
} from "./protocol/SessionParsers.js";
import { extractAcpToolIdentity } from "./protocol/ToolIdentity.js";

export {
    ACP_DRIVER_CAPABILITIES,
    ACP_PROTOCOL_VERSION,
    buildAcpMcpServers,
    cleanupManagedAgyStrictAgents,
    ensureManagedAgyStrictAgent,
    extractAcpToolIdentity,
    inferAgyModelContextWindow,
    parseAcpPlanSteps,
    parseAgyModelsOutput,
    parseAgyUsageJsonOutput,
    parseAgyUsageOutput,
    parseAntigravityVersion,
    readAgySessionContextWindow,
    resolveAntigravitySessionMode,
};

export interface AcpDriverOptions {
    spawner?: Core.ProcessSpawner;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
    modelsRefreshTimeoutMs?: number;
    usageProbeTimeoutMs?: number;
    rpcTimeoutMs?: number;
    promptIdleTimeoutMs?: number;
    promptMaxTimeoutMs?: number;
    abortGraceMs?: number;
    warmProcessIdleTtlMs?: number;
}

const buildEnv = (
    base: Readonly<Record<string, string | undefined>>,
    inst: C.DriverInstanceConfig,
): Record<string, string> => Core.buildChildEnv(base, inst.envKeys, inst.extraEnv);

export class AcpDriver implements Core.EngineDriver {
    readonly kind = "acp" as const;
    readonly capabilities: C.DriverCapabilities = ACP_DRIVER_CAPABILITIES;

    private readonly opts: AcpDriverOptions;
    private readonly spawner: Core.ProcessSpawner;
    private readonly baseEnv: Readonly<Record<string, string | undefined>>;
    private readonly abortGraceMs: number;
    private readonly activeTurns = new Map<
        string,
        { abort: () => void; steer?: (m: string) => Promise<boolean> }
    >();
    readonly #warmPool: Core.WarmProcessPool<WarmAcpProcessHandle>;
    readonly #warmFp = new Map<string, string>();

    constructor(options: AcpDriverOptions = {}) {
        this.opts = options;
        this.spawner = options.spawner ?? Core.defaultProcessSpawner;
        this.baseEnv = options.baseEnv ?? process.env;
        this.abortGraceMs = options.abortGraceMs ?? 2_000;
        this.#warmPool = new Core.WarmProcessPool<WarmAcpProcessHandle>({
            idleTtlMs: options.warmProcessIdleTtlMs,
            ...(options.warmProcessIdleTtlMs === 0 ? { maxSize: 0 } : {}),
        });
    }

    private capCli(
        cmd: string,
        args: readonly string[],
        env: Record<string, string>,
        timeoutMs: number,
        signal?: AbortSignal,
    ) {
        return Core.runCliCapture(this.spawner, cmd, args, env, {
            timeoutMs,
            signal,
            graceMs: this.abortGraceMs,
        });
    }

    async probe(
        instance: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<Core.DriverHealthStatus> {
        if (!instance.command)
            return {
                available: false,
                installed: false,
                status: "error",
                detail: "ACP driver instance requires command",
            };
        const health = await Core.probeCliBinary(
            this.spawner,
            instance.command,
            buildEnv(this.baseEnv, instance),
            {
                timeoutMs: this.opts.probeTimeoutMs ?? 5_000,
                signal,
                models: instance.models,
                graceMs: this.abortGraceMs,
            },
        );
        if (!health.available) return { ...health, installed: false, status: "error" };
        const { models, modelDescriptors } = Core.mergeModelDescriptors([], instance.models);
        const agy = isAgyCmd(instance.command)
            ? { modes: [...AGY_DEFAULT_MODES], reasoningLevels: [...Core.REASONING_EFFORT_ORDER] }
            : {};
        return {
            ...health,
            installed: true,
            status: "ready",
            ...agy,
            ...Core.compactObj({
                models: models.length > 0 ? models : undefined,
                modelDescriptors: modelDescriptors.length > 0 ? modelDescriptors : undefined,
            }),
        };
    }

    async refreshModels(
        instance: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly C.ModelDescriptor[]> {
        if (!instance.command || !isAgyCmd(instance.command))
            return Core.mergeModelDescriptors([], instance.models).modelDescriptors;
        const cap = await this.capCli(
            instance.command,
            ["models"],
            buildEnv(this.baseEnv, instance),
            this.opts.modelsRefreshTimeoutMs ?? 30_000,
            signal,
        );
        return Core.mergeModelDescriptors(
            cap.ok ? parseAgyModelsOutput(cap.stdout) : [],
            instance.models,
        ).modelDescriptors;
    }

    async probeUsage(
        instance: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<C.DriverUsageLimits> {
        const at = new Date().toISOString();
        if (!instance.command || !isAgyCmd(instance.command))
            return usageRes(at, {
                unsupported: true,
                message: "ACP agent does not expose CLI usage quota probing.",
            });
        const env = buildEnv(this.baseEnv, instance);
        const ms = this.opts.usageProbeTimeoutMs ?? 15_000;
        let cap = await this.capCli(instance.command, ["usage", "--json"], env, ms, signal);
        if (cap.ok)
            return parseAgyUsageJsonOutput(cap.stdout, at) ?? parseAgyUsageOutput(cap.stdout, at);

        const noJsonRe =
            /unknown flag[^\n]*--json|unexpected argument[^\n]*--json|flag provided but not defined[^\n]*json|unrecognized option[^\n]*--json/iu;
        if (noJsonRe.test(`${cap.stderr}\n${cap.error ?? ""}`)) {
            cap = await this.capCli(instance.command, ["usage"], env, ms, signal);
            if (cap.ok) return parseAgyUsageOutput(cap.stdout, at);
        }

        const combined = `${cap.stderr}\n${cap.error ?? ""}`.trim();
        const detail = cap.stderr.trim() || cap.error?.trim() || "Failed to probe agy usage";
        const unsup: readonly [RegExp, string][] = [
            [
                /please sign in|not signed in|unauthenticated/iu,
                "Sign in with Google to see Antigravity limits.",
            ],
            [
                /unexpected argument "usage"|unknown command "usage"/iu,
                "Update Antigravity to 1.5.22 or newer to see limits.",
            ],
        ];
        const hit = unsup.find(([re]) => re.test(combined));
        if (hit) return usageRes(at, { unsupported: true, message: hit[1] });
        if (
            /\b429\b|too many requests|rate[- ]?limit|resource_exhausted|quota exceeded/iu.test(
                combined,
            )
        ) {
            const secs = Number.parseInt(
                /retry[- ]?after\s*[:=]\s*(\d+)/iu.exec(combined)?.[1] ?? "",
                10,
            );
            const retryMs =
                Number.isFinite(secs) && secs > 0 ? Math.min(secs * 1_000, 3_600_000) : 300_000;
            const t = Date.parse(at);
            return usageRes(at, {
                backoffUntil: Number.isFinite(t) ? new Date(t + retryMs).toISOString() : undefined,
                message: detail,
            });
        }
        return usageRes(at, { message: detail });
    }

    private async mutate(
        ts: TurnState,
        method: string,
        params: Record<string, unknown>,
        desc: string,
    ): Promise<boolean> {
        try {
            await ts.handle.rpc.request(method, params);
            return true;
        } catch (err) {
            if (ts.aborted || ts.ctx.signal.aborted || ts.handle.exited) throw err;
            const unsup = err instanceof Core.JsonRpcError && err.code === -32601;
            emitNotice(
                ts.ctx,
                "warning",
                unsup
                    ? `ACP agent does not support ${method} (${desc}); continuing with agent defaults.`
                    : `Failed to apply ${desc} via ${method}: ${Core.formatErrorMessage(err)}`,
            );
            return false;
        }
    }

    private async syncMode(ts: TurnState): Promise<void> {
        const { handle, profile } = ts;
        if (!profile || !handle.sessionId) return;
        const useModes = handle.sessionState.availableModes.length > 0;
        const cfg = useModes ? undefined : findCfg(handle.sessionState.configOptions, "mode");
        const ids = useModes
            ? handle.sessionState.availableModes
            : (cfg?.options.map((c) => c.id) ?? []);
        if (ids.length === 0) return;

        const cs = PROFILE_MODES[profile];
        const matched = handle.isAgySession
            ? resolveAntigravitySessionMode(profile, ids)
            : (cs.find((c) => ids.includes(c)) ??
              cs.map((c) => ids.find((id) => id.toLowerCase() === c.toLowerCase())).find(Boolean));
        const cur = useModes ? handle.currentModeId : (handle.currentModeId ?? cfg?.currentValue);
        if (!matched || !ids.includes(matched) || matched === cur) return;
        const ok = await this.mutate(
            ts,
            useModes ? "session/set_mode" : "session/set_config_option",
            useModes
                ? { sessionId: handle.sessionId, modeId: matched }
                : { sessionId: handle.sessionId, configId: cfg!.id, value: matched },
            `mode "${matched}" for approval profile "${profile}"`,
        );
        if (ok) handle.currentModeId = matched;
    }

    private async initColdSession(ts: TurnState): Promise<string | undefined> {
        const { handle, ctx, mcp } = ts;
        const { rpc } = handle;
        ctx.emit({ type: "startup_phase", phase: "initializing_acp" });

        const initRes = await rpc.request("initialize", {
            protocolVersion: ACP_PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: { name: "portable-devshell-harness", version: "0.1.0" },
        });
        const info = pickRec(initRes, "agentInfo");
        if (/antigravity|^agy(?:\b|_|-)/iu.test(Core.asString(info?.name)?.trim() ?? ""))
            handle.isAgySession = true;
        const ver = parseAntigravityVersion(Core.asString(info?.version));
        handle.canSteer = handle.isAgySession && ver !== undefined && cmpVer(ver, [1, 5, 0]) >= 0;

        const caps = pickRec(initRes, "agentCapabilities") ?? {};
        handle.agentCapabilities = caps;
        const canLoad = caps.loadSession === true || caps.load_session === true;
        const sessCaps = pickRec(caps, "sessionCapabilities", "session_capabilities");
        const canResume =
            (sessCaps?.resume != null && sessCaps.resume !== false) ||
            caps.resumeSession === true ||
            caps.resume_session === true;
        const mcpCaps = pickRec(caps, "mcpCapabilities", "mcp_capabilities");
        handle.supportsImagePrompt =
            pickRec(caps, "promptCapabilities", "prompt_capabilities")?.image === true;

        let mcpServers: ReturnType<typeof buildAcpMcpServers> = [];
        if (mcp) {
            if (mcpCaps?.http === true || handle.isAgySession) mcpServers = buildAcpMcpServers(mcp);
            else
                emitNotice(
                    ctx,
                    "warning",
                    "ACP agent does not advertise HTTP MCP support (agentCapabilities.mcpCapabilities.http); omitting DevShell HTTP MCP bridge.",
                );
        }

        const exposureMode = mcp ? (mcp.exposureMode ?? "deferred-proxy") : undefined;
        const sysAppend = Core.buildDriverDevShellContext(ctx, {
            executionMode: ts.execMode,
            exposureMode,
            mcpToolPrefix: "",
            strictKeepWebSearch: ctx.strictKeepWebSearch !== false,
            driverKind: "acp",
        });

        let sessionMeta: Record<string, unknown> | undefined;
        let sysSentViaMeta = false;
        if (handle.isAgySession) {
            const agy: Record<string, unknown> = {};
            const eagerOk =
                exposureMode === "eager" ||
                exposureMode === "deferred-proxy" ||
                ts.execMode === "devshell-strict";
            if (
                mcp &&
                mcpServers.length > 0 &&
                eagerOk &&
                (ver === undefined || cmpVer(ver, [1, 5, 26]) >= 0)
            )
                agy.eagerMcpServers = [mcp.serverName || "devshell-harness"];
            if (sysAppend !== undefined && getAgyPromptAppendFlag(caps) !== false) {
                agy.systemPrompt = { append: sysAppend };
                sysSentViaMeta = true;
            }
            if (Object.keys(agy).length > 0) sessionMeta = { antigravity: agy };
        }

        const auths: Array<{ id: string; type?: string }> = [];
        const rawAuth =
            Core.isRecord(initRes) && Array.isArray(initRes.authMethods) ? initRes.authMethods : [];
        for (const m of rawAuth) {
            const id = Core.isRecord(m) ? Core.asOptionalString(m.id) : undefined;
            if (Core.isRecord(m) && id) auths.push({ id, type: Core.asOptionalString(m.type) });
        }
        let authed = false;
        const tryAuth = async (ignore404: boolean): Promise<boolean> => {
            const methodId =
                (handle.isAgySession
                    ? auths.find((m) => m.id === "oauth-personal")?.id
                    : undefined) ??
                auths.find((m) => !m.type || m.type === "agent")?.id ??
                (handle.isAgySession ? "oauth-personal" : undefined);
            if (!methodId) return false;
            try {
                await rpc.request("authenticate", { methodId });
                authed = true;
                return true;
            } catch (e) {
                if (ignore404 && e instanceof Core.JsonRpcError && e.code === -32601) return false;
                throw e;
            }
        };
        if (handle.isAgySession && auths.length > 0) await tryAuth(true);

        let isNew = false;
        const openSession = async (): Promise<unknown> => {
            const existingId = ctx.thread.externalSessionId;
            const base = {
                cwd: ts.cwd,
                mcpServers,
                ...(sessionMeta ? { _meta: sessionMeta } : {}),
            };
            const open = async (m: "session/resume" | "session/load"): Promise<unknown> => {
                if (m === "session/load") ts.suppress = true;
                try {
                    const r = await rpc.request(m, { sessionId: existingId, ...base });
                    handle.sessionId =
                        (Core.isRecord(r) && Core.asString(r.sessionId)) || existingId;
                    return r;
                } finally {
                    ts.suppress = false;
                }
            };
            if (existingId) {
                if (handle.isAgySession && canResume) {
                    try {
                        return await open("session/resume");
                    } catch (e) {
                        if (e instanceof Core.JsonRpcError && e.code === -32601 && canLoad)
                            return open("session/load");
                        throw e;
                    }
                }
                if (canLoad) return open("session/load");
                if (canResume) return open("session/resume");
            }
            isNew = true;
            const created = await rpc.request("session/new", base);
            const cid = Core.isRecord(created) ? Core.asString(created.sessionId) : undefined;
            if (!cid) throw new Error("ACP session/new response did not include sessionId");
            handle.sessionId = cid;
            return created;
        };

        let sessionRes: unknown;
        try {
            sessionRes = await openSession();
        } catch (e) {
            if (
                !authed &&
                e instanceof Core.JsonRpcError &&
                e.code === -32000 &&
                (await tryAuth(false))
            ) {
                isNew = false;
                sessionRes = await openSession();
            } else throw e;
        }

        handle.sessionState = parseSessionState(sessionRes);
        handle.currentModeId ??= handle.sessionState.currentModeId;
        emitDiscoveredMeta(ctx, handle.sessionState);
        if (handle.sessionId)
            ctx.emit({ type: "external_session", externalSessionId: handle.sessionId });
        if (!isNew) syncAgyContextWindow(ts);
        if (ts.aborted || !handle.sessionId) return undefined;

        const sid = handle.sessionId;
        const desiredModel = ctx.thread.model ?? ts.inst.model;
        const desiredEffort =
            ctx.reasoningEffort ?? ctx.thread.reasoningEffort ?? ts.inst.defaultReasoningEffort;
        const setCfg = (configId: string, value: string, desc: string) =>
            this.mutate(ts, "session/set_config_option", { sessionId: sid, configId, value }, desc);
        const modelCfg = findCfg(handle.sessionState.configOptions, "model");
        if (modelCfg) {
            const target =
                desiredModel ?? (handle.isAgySession ? modelCfg.currentValue : undefined);
            if (target) {
                const val = resolveConcreteModel(
                    target,
                    desiredEffort,
                    modelCfg.options.map((c) => c.id),
                );
                if (handle.isAgySession || val !== modelCfg.currentValue)
                    await setCfg(modelCfg.id, val, `model "${val}"`);
            }
        } else if (handle.sessionState.hasModelsField && desiredModel) {
            const val = resolveConcreteModel(
                desiredModel,
                desiredEffort,
                handle.sessionState.availableModels.map((m) => m.id),
            );
            if (handle.isAgySession || val !== handle.sessionState.currentModelId)
                await this.mutate(
                    ts,
                    "session/set_model",
                    { sessionId: sid, modelId: val },
                    `model "${val}"`,
                );
        }

        await this.syncMode(ts);

        if (desiredEffort) {
            const effCfg = findCfg(
                handle.sessionState.configOptions,
                "thought_level",
                "reasoning_effort",
                "reasoningEffort",
            );
            const matched = effCfg?.options.find(
                (c) => c.id.toLowerCase() === desiredEffort.toLowerCase(),
            );
            if (effCfg && matched && matched.id !== effCfg.currentValue)
                await setCfg(effCfg.id, matched.id, `reasoning effort "${matched.id}"`);
        }
        const sent = sysSentViaMeta && getAgyPromptAppendFlag(caps) === true;
        return isNew && sysAppend !== undefined && !sent ? sysAppend : undefined;
    }

    private async awaitPrompt(
        ts: TurnState,
        promptBlocks: readonly C.JsonObject[],
    ): Promise<unknown> {
        const { handle } = ts;
        const idleMs = this.opts.promptIdleTimeoutMs ?? 300_000;
        const maxMs = this.opts.promptMaxTimeoutMs ?? 3_600_000;
        const graceMs = this.abortGraceMs;
        ts.promptInFlight = true;
        let idleT: ReturnType<typeof setTimeout> | undefined;
        let maxT: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;

        const clear = () => {
            clearTimeout(idleT);
            clearTimeout(maxT);
            idleT = maxT = ts.idle = undefined;
        };
        const timeout = new Promise<never>((_r, reject) => {
            const fail = (label: string, ms: number) => {
                if (timedOut) return;
                timedOut = true;
                clear();
                reject(new Error(`ACP session/prompt ${label} timed out after ${ms}ms`));
                if (!handle.exited && handle.sessionId)
                    handle.rpc.notify("session/cancel", { sessionId: handle.sessionId });
                if (!handle.exited) Core.terminateChildProcess(handle.child, graceMs);
            };
            const arm = () => {
                clearTimeout(idleT);
                idleT = undefined;
                if (idleMs > 0 && !ts.hasActiveWork) {
                    idleT = setTimeout(() => fail("idle", idleMs), idleMs);
                    idleT.unref?.();
                }
            };
            ts.idle = (pause?: boolean) => {
                if (timedOut) return;
                if (pause === true || ts.hasActiveWork) {
                    clearTimeout(idleT);
                    idleT = undefined;
                } else arm();
            };
            arm();
            if (maxMs > 0) {
                maxT = setTimeout(() => fail("max", maxMs), maxMs);
                maxT.unref?.();
            }
        });

        const primary = handle.rpc.request(
            "session/prompt",
            { sessionId: handle.sessionId, prompt: promptBlocks },
            0,
        );
        primary.catch(() => undefined);
        try {
            const res = await Promise.race([primary, timeout]);
            while (ts.steers.length > 0 && !ts.aborted && !handle.exited && !timedOut)
                await Promise.race([Promise.allSettled(ts.steers.splice(0)), timeout]);
            return res;
        } finally {
            ts.promptInFlight = false;
            clear();
        }
    }

    async runTurn(
        instance: C.DriverInstanceConfig,
        context: Core.DriverTurnContext,
    ): Promise<Core.DriverTurnResult> {
        if (context.signal.aborted) return { status: "aborted" };
        if (!instance.command)
            return { status: "failed", error: "ACP driver instance requires command" };

        const { thread } = context;
        const cb = context.capabilityBoundary ?? thread.capabilityBoundary;
        const isStrict = [
            thread.executionMode,
            context.capabilityBoundary?.executionMode,
            thread.capabilityBoundary?.executionMode,
        ].includes("devshell-strict");
        const execMode = isStrict ? "devshell-strict" : (cb?.executionMode ?? thread.executionMode);
        const mcp = execMode === "devshell-disabled" ? undefined : context.mcpBridge;
        const keepWeb = context.strictKeepWebSearch !== false;
        const agyCmd = isAgyCmd(instance.command);
        if (isStrict && !agyCmd)
            return {
                status: "failed",
                error: 'Driver "acp" only supports "devshell-strict" mode with Antigravity ("agy")',
            };

        const env = buildEnv(this.baseEnv, instance);
        const rawCwd = thread.target.worktree?.path ?? thread.target.path;
        const cwd = rawCwd || process.cwd();
        const rawArgs = [...(instance.args ?? [])];
        const args = agyCmd && !rawArgs.includes("acp") ? ["acp", ...rawArgs] : [...rawArgs];
        if (isStrict && agyCmd) {
            try {
                const name = await ensureManagedAgyStrictAgent(
                    keepWeb,
                    env.HOME || this.baseEnv.HOME || undefined,
                );
                if (!rawArgs.some((a) => a === "--agent" || a.startsWith("--agent=")))
                    args.push("--agent", name);
            } catch (e) {
                return {
                    status: "failed",
                    error: `Failed to prepare managed Antigravity strict agent: ${Core.formatErrorMessage(e)}`,
                };
            }
        }

        const profile =
            context.approvalProfile ?? thread.approvalProfile ?? instance.defaultApprovalProfile;
        const effort =
            context.reasoningEffort ?? thread.reasoningEffort ?? instance.defaultReasoningEffort;
        const model = thread.model ?? instance.model;
        const hdrs = mcp?.headers
            ? Object.entries(mcp.headers).sort(([a], [b]) => a.localeCompare(b))
            : null;
        const fp = JSON.stringify([
            instance.id,
            instance.command,
            args,
            cwd,
            execMode,
            profile ?? "",
            mcp
                ? [mcp.endpointUrl, mcp.bearerToken, mcp.exposureMode ?? "", mcp.serverName, hdrs]
                : null,
            model ?? "",
            effort ?? "",
            isStrict ? keepWeb : true,
        ]);

        const warm = this.#warmPool.take(thread.id, fp);
        const isWarm =
            warm !== undefined &&
            warm.isAlive() &&
            thread.externalSessionId !== undefined &&
            warm.sessionId === thread.externalSessionId;
        if (warm && !isWarm) warm.close();

        let handle: WarmAcpProcessHandle;
        if (isWarm && warm) {
            handle = warm;
            handle.resetStderr();
            context.emit({ type: "startup_phase", phase: "reusing_acp" });
        } else {
            context.emit({ type: "startup_phase", phase: "spawning_acp" });
            let child: Core.ManagedChildProcess;
            try {
                child = this.spawner(instance.command, args, {
                    cwd: rawCwd || undefined,
                    env,
                    stdio: ["pipe", "pipe", "pipe"],
                });
            } catch (e) {
                return { status: "failed", error: Core.formatErrorMessage(e) };
            }
            if (!child.stdin || !child.stdout) {
                Core.terminateChildProcess(child, this.abortGraceMs);
                return { status: "failed", error: "ACP stdio streams are unavailable" };
            }
            const rpc = new Core.StdioJsonRpcClient(
                child.stdin,
                child.stdout,
                this.opts.rpcTimeoutMs ?? 30_000,
            );
            handle = new WarmAcpProcessHandle(child, rpc, agyCmd, this.abortGraceMs);
            handle.sessionId = thread.externalSessionId;
        }

        const ts = new TurnState(
            handle,
            context,
            instance,
            cwd,
            execMode,
            mcp,
            profile,
            env.HOME || this.baseEnv.HOME || undefined,
        );
        let released = false;
        let killT: ReturnType<typeof setTimeout> | undefined;
        const done = (
            status: Core.DriverTurnResult["status"],
            error?: string,
        ): Core.DriverTurnResult => ({
            status,
            ...Core.compactObj({
                error,
                assistantText: ts.assistantText || undefined,
                externalSessionId: handle.sessionId,
                tokenUsage: ts.turnUsage ?? ts.tokenUsage,
            }),
        });

        handle.onProcessExit = () => {
            clearTimeout(killT);
            killT = undefined;
            if (!ts.abortCtrl.signal.aborted) ts.abortCtrl.abort();
        };
        handle.rpc.setNotificationHandler((m, p) => onNotification(ts, m, p));
        handle.rpc.setRequestHandler((m, p) => onRequest(ts, m, p));

        const performAbort = () => {
            if (ts.aborted) return;
            ts.aborted = true;
            if (!ts.abortCtrl.signal.aborted) ts.abortCtrl.abort(context.signal.reason);
            if (!handle.exited && handle.sessionId)
                handle.rpc.notify("session/cancel", { sessionId: handle.sessionId });
            if (!handle.exited) {
                killT = setTimeout(() => {
                    if (!handle.exited) Core.terminateChildProcess(handle.child, this.abortGraceMs);
                }, this.abortGraceMs);
                killT.unref?.();
            }
        };

        const activeTurn = {
            abort: performAbort,
            steer: async (msg: string): Promise<boolean> => {
                const text = msg.trim();
                const sid = handle.sessionId;
                if (
                    !text ||
                    !sid ||
                    !handle.canSteer ||
                    !ts.promptInFlight ||
                    ts.aborted ||
                    handle.exited
                )
                    return false;
                ts.idle?.();
                try {
                    const req = handle.rpc.request(
                        "session/prompt",
                        { sessionId: sid, prompt: [{ type: "text", text }] },
                        0,
                    );
                    ts.steers.push(req.catch(() => undefined));
                    return true;
                } catch {
                    return false;
                }
            },
        };
        this.activeTurns.set(thread.id, activeTurn);
        context.signal.addEventListener("abort", performAbort, { once: true });
        if (context.signal.aborted) performAbort();

        try {
            let promptPrefix: string | undefined;
            if (!isWarm) promptPrefix = await this.initColdSession(ts);
            else {
                if (handle.sessionId)
                    context.emit({ type: "external_session", externalSessionId: handle.sessionId });
                if (!ts.aborted) await this.syncMode(ts);
            }
            if (ts.aborted) return done("aborted");

            const promptText = promptPrefix
                ? `${promptPrefix}\n\n${context.inputText}`
                : context.inputText;
            const blocks = await buildPromptBlocks(
                promptText,
                context.attachments,
                handle.supportsImagePrompt,
            );
            const res = await this.awaitPrompt(ts, blocks);
            emitUsage(ts, parseUsage(res), true);
            syncAgyContextWindow(ts);
            if (ts.aborted || (Core.isRecord(res) && Core.asString(res.stopReason) === "cancelled"))
                return done("aborted");

            const canPool = () =>
                !ts.aborted && !context.signal.aborted && !handle.exited && handle.isAlive();
            if (handle.sessionId && canPool()) {
                await handle.rpc.drainServerRequests();
                if (canPool()) {
                    handle.onProcessExit = undefined;
                    handle.rpc.setNotificationHandler(() => undefined);
                    handle.rpc.setRequestHandler(async (m) => {
                        throw new Core.JsonRpcError(
                            -32601,
                            `No active turn to handle request: ${m}`,
                        );
                    });
                    this.#warmPool.release(thread.id, fp, handle);
                    this.#warmFp.set(thread.id, fp);
                    released = true;
                }
            }
            return done("completed");
        } catch (err) {
            return ts.aborted || context.signal.aborted
                ? done("aborted")
                : done("failed", Core.formatErrorMessage(err));
        } finally {
            context.signal.removeEventListener("abort", performAbort);
            if (this.activeTurns.get(thread.id) === activeTurn) this.activeTurns.delete(thread.id);
            clearTimeout(killT);
            killT = undefined;
            if (!ts.abortCtrl.signal.aborted) ts.abortCtrl.abort();
            if (!released) handle.close();
        }
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        const active = this.activeTurns.get(threadId);
        return active?.steer ? await active.steer(message) : false;
    }

    async forkSession(
        _instance: C.DriverInstanceConfig,
        sourceThread: C.ThreadRecord,
        _targetThread: C.ThreadRecord,
        fromTurnId?: string,
    ) {
        const sid = sourceThread.externalSessionId;
        const fp = sid && !fromTurnId ? this.#warmFp.get(sourceThread.id) : undefined;
        const warm = fp ? this.#warmPool.take(sourceThread.id, fp) : undefined;
        if (!warm) return { forked: false };
        try {
            const caps = pickRec(
                warm.agentCapabilities,
                "sessionCapabilities",
                "session_capabilities",
            );
            if (!warm.isAlive() || !caps?.fork) return { forked: false };
            const cwd = sourceThread.target.worktree?.path ?? sourceThread.target.path;
            const res = await warm.rpc.request("session/fork", {
                sessionId: sid,
                ...Core.compactObj({ cwd: cwd || undefined }),
                mcpServers: [],
            });
            const next = Core.isRecord(res)
                ? Core.pickString(res, "sessionId", "session_id")
                : undefined;
            return next && next !== sid
                ? { forked: true, externalSessionId: next }
                : { forked: false };
        } catch {
            return { forked: false };
        } finally {
            if (warm.isAlive()) this.#warmPool.release(sourceThread.id, fp!, warm);
            else {
                this.#warmFp.delete(sourceThread.id);
                warm.close();
            }
        }
    }

    async abort(threadId: string): Promise<void> {
        this.activeTurns.get(threadId)?.abort();
        this.#warmFp.delete(threadId);
        await this.#warmPool.evict(threadId);
    }

    async dispose(): Promise<void> {
        for (const active of this.activeTurns.values()) active.abort();
        this.#warmFp.clear();
        await this.#warmPool.disposeAll();
    }
}
