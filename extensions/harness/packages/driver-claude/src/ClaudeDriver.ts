import { tmpdir } from "node:os";

import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import * as WH from "./process/WarmHandle.js";
import * as CP from "./protocol/ControlProbe.js";
import * as SJ from "./protocol/StreamJson.js";
import { prepareUserPayload } from "./turn/AskUserAdapter.js";
import { ClaudeTurnRunner } from "./turn/TurnRunner.js";

export const CLAUDE_DRIVER_CAPABILITIES: C.DriverCapabilities = {
    streaming: true,
    thinking: true,
    resume: true,
    steer: true,
    followUp: true,
    fork: false,
    rollbackConversation: false,
    approvalInterception: true,
    mcpInjection: true,
    disableBuiltinTools: true,
    modelSelection: true,
    reasoningEffort: true,
    planMode: true,
    availableCommands: true,
    vision: true,
};

export interface ClaudeDriverOptions {
    spawner?: Core.ProcessSpawner;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
    tempDir?: string;
    abortGraceMs?: number;
    warmProcessIdleTtlMs?: number;
    hasManagedMcpConfig?: () => Promise<boolean>;
}

export class ClaudeCodeDriver implements Core.EngineDriver {
    readonly kind = "claude" as const;
    readonly capabilities: C.DriverCapabilities = CLAUDE_DRIVER_CAPABILITIES;

    private readonly spawner: Core.ProcessSpawner;
    private readonly baseEnv: Readonly<Record<string, string | undefined>>;
    private readonly probeTimeoutMs: number;
    private readonly tempDir: string;
    private readonly abortGraceMs: number;
    private readonly hasManagedMcp: () => Promise<boolean>;
    private readonly activeTurns = new Map<string, ClaudeTurnRunner>();
    private readonly warmPool: Core.WarmProcessPool<WH.WarmClaudeProcessHandle>;

    constructor(opts: ClaudeDriverOptions = {}) {
        this.spawner = opts.spawner ?? Core.defaultProcessSpawner;
        this.baseEnv = opts.baseEnv ?? process.env;
        this.probeTimeoutMs = opts.probeTimeoutMs ?? 15_000;
        this.tempDir = opts.tempDir ?? tmpdir();
        this.abortGraceMs = opts.abortGraceMs ?? 2_000;
        this.hasManagedMcp = opts.hasManagedMcpConfig ?? WH.hasClaudeManagedMcpConfig;
        this.warmPool = new Core.WarmProcessPool(
            Core.compactObj({ idleTtlMs: opts.warmProcessIdleTtlMs }),
        );
    }

    private controlProbe(
        inst: C.DriverInstanceConfig,
        includeUsage: boolean,
        signal?: AbortSignal,
    ) {
        return CP.runClaudeControlProbe({
            spawner: this.spawner,
            baseEnv: this.baseEnv,
            probeTimeoutMs: this.probeTimeoutMs,
            abortGraceMs: this.abortGraceMs,
            hasManagedMcp: this.hasManagedMcp,
            instance: inst,
            includeUsage,
            signal,
        });
    }

    async probe(
        inst: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<Core.DriverHealthStatus> {
        const res = await this.controlProbe(inst, false, signal);
        const modelDescriptors = CP.buildModelDescriptors(
            res.ok ? res.init.models : [],
            inst.models,
        );
        const base = {
            modelDescriptors,
            modes: [...CP.CLAUDE_MODES],
            reasoningLevels: res.ok
                ? Core.collectReasoningLevels(modelDescriptors, CP.CLAUDE_REASONING_LEVELS)
                : [...CP.CLAUDE_REASONING_LEVELS],
            commands:
                res.ok && res.init.commands.length
                    ? res.init.commands
                    : [...CP.CLAUDE_DEFAULT_SLASH_COMMANDS],
        };
        if (!res.ok)
            return {
                available: false,
                installed: res.installed,
                status: "error",
                detail: res.error,
                ...base,
            };
        const baseUrl = Core.asOptionalString(
            WH.buildClaudeChildEnv(this.baseEnv, inst).ANTHROPIC_BASE_URL,
        );
        const auth = CP.resolveAuthStatus(res.init.account, baseUrl);
        const unauth = auth.status === "unauthenticated";
        return {
            available: !unauth,
            installed: true,
            status: unauth ? "error" : auth.status === "unknown" ? "warning" : "ready",
            ...Core.compactObj({
                detail: unauth
                    ? "Claude Code is not signed in. Run `claude auth login` or configure an API key."
                    : undefined,
                version: res.init.version,
            }),
            models: modelDescriptors.map((d) => d.id),
            auth,
            ...base,
        };
    }

    async refreshModels(
        inst: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly C.ModelDescriptor[]> {
        if (signal?.aborted) return CP.buildModelDescriptors([], inst.models);
        const res = await this.controlProbe(inst, false, signal);
        return CP.buildModelDescriptors(res.ok ? res.init.models : [], inst.models);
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
            ...Core.compactObj({ unsupported }),
        });
        if (signal?.aborted) return empty("Usage probe aborted");
        const baseUrl = Core.asOptionalString(
            WH.buildClaudeChildEnv(this.baseEnv, inst).ANTHROPIC_BASE_URL,
        );
        if (CP.isCustomAnthropicBaseUrl(baseUrl))
            return empty("Custom API endpoint does not report Claude subscription quota.", true);
        const res = await this.controlProbe(inst, true, signal);
        if (!res.ok) return empty(res.error);
        if (!res.usageResponse) return empty("Claude CLI did not return a usage response.", true);
        if (!res.usageResponse.ok) {
            const err = res.usageResponse.error;
            const isRl = /\b429\b|rate[\s_-]?limit|too many requests|overloaded/iu.test(err);
            return empty(err || "Claude CLI rejected get_usage request.", isRl ? undefined : true);
        }
        return CP.parseGetUsagePayload(
            res.usageResponse.payload,
            checkedAt,
            res.init.account?.email,
        );
    }

    async runTurn(
        inst: C.DriverInstanceConfig,
        ctx: Core.DriverTurnContext,
    ): Promise<Core.DriverTurnResult> {
        if (ctx.signal.aborted) return { status: "aborted" };
        const { thread } = ctx;
        const command = inst.command ?? "claude";
        const env = WH.buildClaudeChildEnv(this.baseEnv, inst);
        const cwd = thread.target.worktree?.path ?? thread.target.path;
        const modes = [thread.executionMode, ctx.capabilityBoundary?.executionMode];
        const executionMode: C.ExecutionMode = modes.includes("devshell-strict")
            ? "devshell-strict"
            : modes.includes("devshell-disabled")
              ? "devshell-disabled"
              : thread.executionMode;
        const mcpBridge = executionMode === "devshell-disabled" ? undefined : ctx.mcpBridge;
        const approvalProfile =
            ctx.approvalProfile ??
            thread.approvalProfile ??
            inst.defaultApprovalProfile ??
            "supervised";
        const model = thread.model ?? inst.model;
        const effort = ctx.reasoningEffort ?? thread.reasoningEffort ?? inst.defaultReasoningEffort;
        const sysPrompt = Core.buildDriverDevShellContext(ctx, {
            mcpToolPrefix: "mcp__devshell-harness__",
            executionMode,
            exposureMode: mcpBridge?.exposureMode,
            driverKind: "claude",
        });

        let mcpDir: string | undefined;
        let handle: WH.WarmClaudeProcessHandle | undefined;
        try {
            ctx.emit({ type: "startup_phase", phase: "preparing_claude" });
            const [managedMcp, userPayload] = await Promise.all([
                this.hasManagedMcp(),
                prepareUserPayload(ctx.inputText, ctx.attachments),
            ]);
            if (ctx.signal.aborted) return { status: "aborted" };

            const mcpHeaders = Object.entries(mcpBridge?.headers ?? {})
                .filter(([k]) => k.toLowerCase() !== "authorization")
                .sort(([a], [b]) => a.localeCompare(b));
            const fingerprint = JSON.stringify([
                inst.id,
                command,
                cwd || "",
                executionMode,
                approvalProfile,
                model,
                effort,
                sysPrompt,
                inst.args,
                mcpBridge && [
                    mcpBridge.endpointUrl,
                    mcpBridge.bearerToken,
                    mcpBridge.serverName,
                    mcpBridge.exposureMode,
                    mcpHeaders,
                ],
                executionMode === "devshell-strict"
                    ? [ctx.strictKeepWebSearch !== false, managedMcp]
                    : null,
            ]);

            const warm = this.warmPool.take(thread.id, fingerprint);
            if (warm) {
                if (
                    warm.isAlive() &&
                    (!warm.sessionId || warm.sessionId === thread.externalSessionId)
                )
                    handle = warm;
                else await warm.close();
            }

            if (!handle) {
                const mcp = mcpBridge
                    ? await WH.createTempMcpConfig(this.tempDir, mcpBridge)
                    : undefined;
                mcpDir = mcp?.dirPath;
                if (ctx.signal.aborted) {
                    await WH.rmDirQuiet(mcpDir);
                    return { status: "aborted" };
                }
                const args = [...CP.BASE_STREAM_ARGS, "--include-partial-messages"];
                const add = (flag: string, ...vals: string[]) => {
                    if (!inst.args?.some((a) => a === flag || a.startsWith(`${flag}=`)))
                        args.push(flag, ...vals);
                };
                add("--permission-prompt-tool", "stdio");
                const pMode =
                    approvalProfile === "plan"
                        ? "plan"
                        : approvalProfile === "workspace-auto" ||
                            (approvalProfile === "full-auto" && executionMode === "devshell-strict")
                          ? "acceptEdits"
                          : approvalProfile === "full-auto"
                            ? "bypassPermissions"
                            : undefined;
                if (pMode) add("--permission-mode", pMode);
                if (pMode === "bypassPermissions") add("--allow-dangerously-skip-permissions");
                if (effort && effort !== "none") add("--effort", effort);
                if (sysPrompt) add("--append-system-prompt", sysPrompt);
                if (thread.externalSessionId) args.push("--resume", thread.externalSessionId);
                if (model) args.push("--model", model);
                if (mcp?.filePath) args.push("--mcp-config", mcp.filePath);
                if (executionMode === "devshell-strict") {
                    add("--tools", CP.buildClaudeStrictToolsWhitelist(ctx.strictKeepWebSearch));
                    if (!managedMcp) add("--strict-mcp-config");
                }
                if (inst.args?.length) args.push(...inst.args);

                ctx.emit({ type: "startup_phase", phase: "spawning_claude" });
                const child = this.spawner(command, args, {
                    cwd: cwd || undefined,
                    env,
                    stdio: ["pipe", "pipe", "pipe"],
                });
                handle = new WH.WarmClaudeProcessHandle(
                    child,
                    this.abortGraceMs,
                    mcpDir,
                    thread.externalSessionId,
                    model,
                );
                mcpDir = undefined;
            }

            return await new ClaudeTurnRunner({
                handle,
                context: ctx,
                fingerprint,
                executionMode,
                approvalProfile,
                mcpBridge,
                hasApiKey: Boolean(env.ANTHROPIC_API_KEY),
                abortGraceMs: this.abortGraceMs,
                activeTurns: this.activeTurns,
                warmPool: this.warmPool,
            }).run(userPayload);
        } catch (err) {
            await WH.rmDirQuiet(mcpDir);
            if (handle) await handle.close();
            return ctx.signal.aborted
                ? { status: "aborted" }
                : { status: "failed", error: Core.formatErrorMessage(err) };
        }
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        return this.activeTurns.get(threadId)?.steer(message) ?? false;
    }

    async generateText(
        inst: C.DriverInstanceConfig,
        prompt: string,
        systemPrompt?: string,
        signal?: AbortSignal,
    ): Promise<string | undefined> {
        if (signal?.aborted) throw new Error("Aborted");
        if (!prompt.trim()) return undefined;
        const [model, sys] = [inst.model?.trim(), systemPrompt?.trim()];
        const args = [
            "-p",
            "--output-format",
            "text",
            "--no-session-persistence",
            "--max-turns",
            "1",
            ...(model ? ["--model", model] : []),
            ...(sys ? ["--system-prompt", sys] : []),
        ];
        const cap = await Core.runCliCapture(
            this.spawner,
            inst.command ?? "claude",
            args,
            WH.buildClaudeChildEnv(this.baseEnv, inst, true),
            {
                timeoutMs: this.probeTimeoutMs,
                graceMs: this.abortGraceMs,
                signal,
                stdinText: prompt,
            },
        );
        if (!cap.ok) throw new Error(cap.error ?? "Claude generateText failed");
        return cap.stdout.trim() || undefined;
    }

    async compactConversation(
        inst: C.DriverInstanceConfig,
        thread: C.ThreadRecord,
        signal?: AbortSignal,
    ) {
        const sid = thread.externalSessionId;
        if (!sid || signal?.aborted) return { compacted: false };
        await this.warmPool.evict(thread.id);
        const model = thread.model ?? inst.model;
        let [text, streamed] = ["", false];
        return this.runResumeCmd<{ readonly compacted: boolean; readonly summary?: string }>(
            inst,
            thread,
            { compacted: false },
            {
                args: [
                    ...CP.BASE_STREAM_ARGS,
                    "--resume",
                    sid,
                    ...(model ? ["--model", model] : []),
                    ...(inst.args ?? []),
                ],
                stdin: SJ.formatClaudeUserMessage("/compact"),
                timeoutMs: this.probeTimeoutMs * 4,
                signal,
                model,
            },
            (p, done) => {
                if (p.kind === "stream_delta" && p.deltaType === "text") {
                    streamed = true;
                    text += p.delta;
                } else if (p.kind === "assistant" && !streamed)
                    text += p.blocks.map((b) => (b.kind === "text" ? b.text : "")).join("");
                else if (p.kind === "result")
                    done(
                        p.isError
                            ? { compacted: false }
                            : {
                                  compacted: true,
                                  ...Core.compactObj({
                                      summary: (text || p.resultText)?.trim() || undefined,
                                  }),
                              },
                    );
            },
        );
    }

    async forkSession(
        inst: C.DriverInstanceConfig,
        sourceThread: C.ThreadRecord,
        _targetThread: C.ThreadRecord,
        fromTurnId?: string,
    ) {
        const sid = sourceThread.externalSessionId;
        if (!sid || fromTurnId) return { forked: false };
        const mcp = (await this.hasManagedMcp()) ? [] : ["--strict-mcp-config"];
        return this.runResumeCmd<{ readonly forked: boolean; readonly externalSessionId?: string }>(
            inst,
            sourceThread,
            { forked: false },
            {
                args: [...CP.PROBE_ARGS, "--resume", sid, "--fork-session", ...mcp],
                stdin: SJ.formatClaudeControlRequest("fork-init-1", { subtype: "initialize" }),
                forProbe: true,
                timeoutMs: this.probeTimeoutMs,
            },
            (p, done, child) => {
                const accept = (next?: string) => {
                    if (!next || next === sid) return false;
                    done({ forked: true, externalSessionId: next });
                    return true;
                };
                if (p.kind === "init") accept(p.sessionId);
                else if (p.kind === "control_response" && p.requestId === "fork-init-1") {
                    if (p.subtype === "error") done({ forked: false });
                    else if (!accept(Core.pickString(p.response, "session_id", "sessionId")))
                        WH.writableStdin(child)?.end();
                } else if (p.kind === "result" && (p.isError || !accept(p.sessionId)))
                    done({ forked: false });
            },
        );
    }

    private runResumeCmd<T>(
        inst: C.DriverInstanceConfig,
        thread: C.ThreadRecord,
        fallback: T,
        cfg: {
            args: readonly string[];
            stdin: string;
            forProbe?: boolean;
            timeoutMs: number;
            signal?: AbortSignal;
            model?: string;
        },
        onEvent: (
            p: SJ.ParsedClaudeEvent,
            done: (r: T) => void,
            child: Core.ManagedChildProcess,
        ) => void,
    ): Promise<T> {
        return WH.runOneShotStream<T>({
            spawner: this.spawner,
            command: inst.command ?? "claude",
            args: cfg.args,
            cwd: (thread.target.worktree?.path ?? thread.target.path) || undefined,
            env: WH.buildClaudeChildEnv(this.baseEnv, inst, cfg.forProbe),
            stdin: cfg.stdin,
            timeoutMs: cfg.timeoutMs,
            abortGraceMs: this.abortGraceMs,
            signal: cfg.signal,
            onFail: () => fallback,
            onLine: (line, child, done) => {
                const p = SJ.parseClaudeStreamLine(line, cfg.model);
                if (p) onEvent(p, done, child);
            },
        });
    }

    async abort(threadId: string): Promise<void> {
        this.activeTurns.get(threadId)?.abort();
        await this.warmPool.evict(threadId);
    }

    async dispose(): Promise<void> {
        for (const active of this.activeTurns.values()) active.abort();
        await this.warmPool.disposeAll();
    }
}
