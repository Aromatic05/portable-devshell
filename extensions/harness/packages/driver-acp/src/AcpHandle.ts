import type {
    ApprovalProfile,
    ReasoningEffort,
    StepItem,
    TokenUsage,
} from "@portable-devshell/harness-contracts";
import {
    asString,
    attachStderrTail,
    DriverError,
    isRecord,
    normalizeDriverError,
    normalizePlanSteps,
    pickRecord,
    pickString,
    raceInteraction,
    spawnProcessGroup,
    StdioJsonRpcClient,
    toJsonValue,
    truncateOutputHeadTail,
    TurnTimingTracker,
    type DriverEventSink,
    type DriverOpenOptions,
    type HarnessHandle,
    type NativeSubagentSnapshot,
    type TurnDispatchInput,
    type TurnOutcome,
} from "@portable-devshell/harness-driver-core";

import {
    ACP_PROTOCOL_VERSION,
    buildPromptBlocks,
    CANCEL_PERM_OUTCOME,
    cmpVer,
    collectConvIds,
    EMPTY_SESSION_STATE,
    ensureManagedAgyStrictAgent,
    extractAcpToolIdentity,
    extractText,
    findConfigOption,
    formatAcpToolOutput,
    getAgyPromptAppendFlag,
    isAgyCommand,
    normalizeUsage,
    parseAcpUsage,
    parseAntigravityVersion,
    parseElicitationQuestions,
    parseSessionState,
    resolveAcpMode,
    resolveConcreteModel,
    sanitizeCompactSummary,
    selectPermOutcome,
    type AcpPermOption,
    type AcpSessionState,
} from "./AcpProtocol.js";
import {
    queryAgySubagentsFromDb,
    readAgySessionContextWindow,
    readAgySubagentTranscript,
} from "./AgySubagents.js";

const MCP_SERVER_NAME = "devshell-harness";
const CANCEL_SETTLE_TIMEOUT_MS = 2_000;
const STRICT_HELPERS = new Set(["ask_question", "update_steps", "update_focus", "search_web"]);

interface ActiveTurnContext {
    readonly sink: DriverEventSink;
    readonly abortCtrl: AbortController;
    readonly timing: TurnTimingTracker;
    segmentIndex: number;
    promptInFlight: boolean;
    uncommittedSteers: number;
    steerBoundaryArmed: boolean;
    readonly activeTools: Map<string, string>;
    readonly deferredSteers: Array<readonly unknown[]>;
    readonly pendingSteers: Array<Promise<unknown>>;
    usage?: TokenUsage;
    contextWindow?: number;
}

export class AcpHandle implements HarnessHandle {
    readonly driverKind = "acp" as const;
    externalSessionId?: string;

    private readonly rpc: StdioJsonRpcClient;
    private readonly isAgy: boolean;
    private readonly homeDir?: string;
    private canSteer = false;
    private supportsImagePrompt = false;
    private supportsFork = false;
    private systemPromptSentViaMeta = false;
    private firstTurnPending = true;
    private sessionState: AcpSessionState = EMPTY_SESSION_STATE;
    private currentModeId?: string;
    private model?: string;
    private reasoningEffort?: ReasoningEffort;
    private approvalProfile: ApprovalProfile;
    private readonly getStderrTail: () => string;
    private activeTurn?: ActiveTurnContext;
    private readonly subagentWatchers = new Set<
        (nodes: readonly NativeSubagentSnapshot[]) => void
    >();
    private readonly watcherTimers = new Set<NodeJS.Timeout>();
    private readonly callIdByExternalId = new Map<string, string>();
    private readonly displayNameByExternalId = new Map<string, string>();
    private readonly pendingSubagentCalls = new Map<string, { readonly displayName?: string }>();
    private closed = false;

    private constructor(
        private readonly options: DriverOpenOptions,
        rpc: StdioJsonRpcClient,
        isAgy: boolean,
        env: Record<string, string>,
    ) {
        this.rpc = rpc;
        this.isAgy = isAgy;
        this.homeDir = env.HOME || process.env.HOME;
        this.model = options.model;
        this.reasoningEffort = options.reasoningEffort;
        this.approvalProfile = options.approvalProfile;
        this.externalSessionId = options.externalSessionId;
        this.getStderrTail = attachStderrTail(rpc.child.stderr);

        rpc.onNotification((frame) => {
            if (frame.method) this.handleNotification(frame.method, frame.params);
        });
        rpc.onRequest("session/request_permission", (params) =>
            this.handlePermissionRequest(params),
        );
        rpc.onRequest("elicitation/create", (params) => this.handleElicitationRequest(params));
        rpc.onClose(() => {
            if (this.activeTurn && !this.activeTurn.abortCtrl.signal.aborted) {
                this.activeTurn.abortCtrl.abort(new Error("ACP process closed"));
            }
        });
    }

    static async open(options: DriverOpenOptions): Promise<AcpHandle> {
        const command = options.instanceConfig.command?.trim() || "agy";
        const isAgy =
            isAgyCommand(command) ||
            /antigravity|\bagy\b/iu.test(
                `${options.instanceConfig.id} ${options.instanceConfig.name}`,
            );
        const isStrict = options.executionMode === "devshell-strict";
        if (isStrict && !isAgy) {
            throw new DriverError(
                "driver.unsupported_mode",
                'ACP driver only supports "devshell-strict" mode with Antigravity ("agy")',
            );
        }
        const env: Record<string, string> = { ...options.instanceConfig.env, ...options.env };
        const rawArgs = [...(options.instanceConfig.args ?? [])];
        const args = isAgy && !rawArgs.includes("acp") ? ["acp", ...rawArgs] : [...rawArgs];
        if (
            !isStrict &&
            isAgy &&
            options.approvalProfile === "auto" &&
            !args.includes("--dangerously-skip-permissions")
        ) {
            args.push("--dangerously-skip-permissions");
        }
        if (isStrict && isAgy) {
            const agentName = await ensureManagedAgyStrictAgent(true, env.HOME || process.env.HOME);
            if (!rawArgs.some((a) => a === "--agent" || a.startsWith("--agent="))) {
                args.push("--agent", agentName);
            }
        }

        const child = spawnProcessGroup({ command, args, cwd: options.cwd || process.cwd(), env });
        const rpc = new StdioJsonRpcClient(child, 30_000);
        const handle = new AcpHandle(options, rpc, isAgy, env);
        try {
            await handle.initializeSession(options.signal);
            return handle;
        } catch (err) {
            await handle.close();
            throw err;
        }
    }

    private async initializeSession(signal?: AbortSignal): Promise<void> {
        const initRes = await this.rpc.request(
            "initialize",
            {
                protocolVersion: ACP_PROTOCOL_VERSION,
                clientCapabilities: {},
                clientInfo: { name: "portable-devshell-harness", version: "0.2.0" },
            },
            { signal },
        );
        const initRec = isRecord(initRes) ? initRes : {};
        const info = pickRecord(initRec, "agentInfo");
        const isAgySession =
            this.isAgy || /antigravity|^agy(?:\b|_|-)/iu.test(asString(info?.name) ?? "");
        const ver = parseAntigravityVersion(asString(info?.version));
        this.canSteer = isAgySession && (ver === undefined || cmpVer(ver, [1, 5, 0]) >= 0);

        const caps = pickRecord(initRec, "agentCapabilities") ?? {};
        const canLoad = caps.loadSession === true || caps.load_session === true;
        const sCaps = pickRecord(caps, "sessionCapabilities", "session_capabilities");
        const canResume =
            (sCaps?.resume != null && sCaps.resume !== false) ||
            caps.resumeSession === true ||
            caps.resume_session === true;
        this.supportsFork = Boolean(sCaps?.fork);
        this.supportsImagePrompt =
            pickRecord(caps, "promptCapabilities", "prompt_capabilities")?.image === true;

        const auths = (Array.isArray(initRec.authMethods) ? initRec.authMethods : []).flatMap(
            (m) => {
                const id = isRecord(m) ? asString(m.id) : undefined;
                return isRecord(m) && id ? [{ id, type: asString(m.type) }] : [];
            },
        );
        let authed = false;
        const tryAuth = async (ignoreMissing: boolean): Promise<boolean> => {
            const methodId =
                (isAgySession ? auths.find((m) => m.id === "oauth-personal")?.id : undefined) ??
                auths.find((m) => !m.type || m.type === "agent")?.id ??
                (isAgySession ? "oauth-personal" : undefined);
            if (!methodId) return false;
            try {
                await this.rpc.request("authenticate", { methodId }, { signal });
                return (authed = true);
            } catch (err) {
                if (ignoreMissing && err instanceof DriverError && err.code === "rpc.-32601")
                    return false;
                throw err;
            }
        };
        if (isAgySession && auths.length > 0) await tryAuth(true);

        // Allow HTTP MCP even if mcpCapabilities.http is omitted
        const mcpServers = this.options.mcpBridgeUrl
            ? [
                  {
                      type: "http" as const,
                      name: MCP_SERVER_NAME,
                      url: this.options.mcpBridgeUrl,
                      headers: this.options.mcpToken
                          ? [{ name: "Authorization", value: `Bearer ${this.options.mcpToken}` }]
                          : [],
                  },
              ]
            : [];

        let sessionMeta: Record<string, unknown> | undefined;
        if (isAgySession) {
            const agy: Record<string, unknown> = {};
            if (mcpServers.length > 0 && (ver === undefined || cmpVer(ver, [1, 5, 26]) >= 0)) {
                agy.eagerMcpServers = [MCP_SERVER_NAME];
            }
            if (this.options.systemInstructions?.trim() && getAgyPromptAppendFlag(caps) !== false) {
                agy.systemPrompt = { append: this.options.systemInstructions.trim() };
                this.systemPromptSentViaMeta = true;
            }
            if (Object.keys(agy).length > 0) sessionMeta = { antigravity: agy };
        }

        const baseParams = {
            cwd: this.options.cwd || process.cwd(),
            mcpServers,
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
        };

        const openSession = async (): Promise<unknown> => {
            const existing = this.options.externalSessionId;
            if (existing && (canResume || canLoad)) {
                const primary =
                    isAgySession && canResume
                        ? "session/resume"
                        : canLoad
                          ? "session/load"
                          : "session/resume";
                try {
                    const res = await this.rpc.request(
                        primary,
                        { sessionId: existing, ...baseParams },
                        { signal },
                    );
                    this.externalSessionId =
                        (isRecord(res) ? asString(res.sessionId) : undefined) ?? existing;
                    this.firstTurnPending = false;
                    return res;
                } catch (err) {
                    if (
                        primary === "session/resume" &&
                        canLoad &&
                        err instanceof DriverError &&
                        err.code === "rpc.-32601"
                    ) {
                        const res = await this.rpc.request(
                            "session/load",
                            { sessionId: existing, ...baseParams },
                            { signal },
                        );
                        this.externalSessionId =
                            (isRecord(res) ? asString(res.sessionId) : undefined) ?? existing;
                        this.firstTurnPending = false;
                        return res;
                    }
                    throw err;
                }
            }
            const created = await this.rpc.request("session/new", baseParams, { signal });
            const cid = isRecord(created) ? asString(created.sessionId) : undefined;
            if (!cid) {
                throw new DriverError(
                    "driver.protocol_error",
                    "ACP session/new response did not include sessionId",
                );
            }
            this.externalSessionId = cid;
            return created;
        };

        let sessionRes: unknown;
        try {
            sessionRes = await openSession();
        } catch (err) {
            if (
                !authed &&
                err instanceof DriverError &&
                err.code === "rpc.-32000" &&
                (await tryAuth(false))
            ) {
                sessionRes = await openSession();
            } else {
                throw err;
            }
        }

        this.sessionState = parseSessionState(sessionRes);
        this.currentModeId = this.sessionState.currentModeId;
        await this.applyConfig({
            model: this.model,
            reasoningEffort: this.reasoningEffort,
            approvalProfile: this.approvalProfile,
        });
    }

    async setConfig(patch: {
        readonly model?: string;
        readonly reasoningEffort?: ReasoningEffort;
        readonly approvalProfile?: ApprovalProfile;
    }): Promise<void> {
        if (this.closed || this.rpc.isClosed()) return;
        if (patch.model !== undefined) this.model = patch.model;
        if (patch.reasoningEffort !== undefined) this.reasoningEffort = patch.reasoningEffort;
        if (patch.approvalProfile !== undefined) this.approvalProfile = patch.approvalProfile;
        await this.applyConfig(patch);
    }

    private async applyConfig(patch: {
        readonly model?: string;
        readonly reasoningEffort?: ReasoningEffort;
        readonly approvalProfile?: ApprovalProfile;
    }): Promise<void> {
        const sid = this.externalSessionId;
        if (!sid || this.rpc.isClosed()) return;

        if (patch.model !== undefined || patch.reasoningEffort !== undefined) {
            const modelCfg = findConfigOption(this.sessionState.configOptions, "model");
            if (modelCfg && this.model) {
                const value = resolveConcreteModel(
                    this.model,
                    this.reasoningEffort,
                    modelCfg.options.map((c) => c.id),
                );
                await this.rpc
                    .request("session/set_config_option", {
                        sessionId: sid,
                        configId: modelCfg.id,
                        value,
                    })
                    .catch(() => undefined);
            } else if (this.sessionState.hasModelsField && this.model) {
                const modelId = resolveConcreteModel(
                    this.model,
                    this.reasoningEffort,
                    this.sessionState.availableModels.map((m) => m.id),
                );
                await this.rpc
                    .request("session/set_model", { sessionId: sid, modelId })
                    .catch(() => undefined);
            }
            if (this.reasoningEffort) {
                const effCfg = findConfigOption(
                    this.sessionState.configOptions,
                    "thought_level",
                    "reasoning_effort",
                    "reasoningEffort",
                );
                const matched = effCfg?.options.find(
                    (c) => c.id.toLowerCase() === this.reasoningEffort!.toLowerCase(),
                );
                if (effCfg && matched) {
                    await this.rpc
                        .request("session/set_config_option", {
                            sessionId: sid,
                            configId: effCfg.id,
                            value: matched.id,
                        })
                        .catch(() => undefined);
                }
            }
        }

        if (patch.approvalProfile !== undefined) {
            const useModes = this.sessionState.availableModes.length > 0;
            const modeCfg = useModes
                ? undefined
                : findConfigOption(this.sessionState.configOptions, "mode");
            const ids = useModes
                ? this.sessionState.availableModes
                : (modeCfg?.options.map((c) => c.id) ?? []);
            const target = resolveAcpMode(patch.approvalProfile, ids, this.isAgy);
            if (target && target !== this.currentModeId) {
                const prev = this.currentModeId;
                this.currentModeId = target;
                try {
                    await this.rpc.request(
                        useModes ? "session/set_mode" : "session/set_config_option",
                        useModes
                            ? { sessionId: sid, modeId: target }
                            : { sessionId: sid, configId: modeCfg!.id, value: target },
                    );
                } catch {
                    this.currentModeId = prev;
                }
            }
        }
    }

    async send(
        input: TurnDispatchInput,
        sink: DriverEventSink,
        signal: AbortSignal,
    ): Promise<TurnOutcome> {
        const turnStartMs = Date.now();
        if (signal.aborted || this.closed || this.rpc.isClosed()) {
            return { status: "aborted", externalSessionId: this.externalSessionId };
        }
        if (this.externalSessionId) sink.onExternalSessionId?.(this.externalSessionId);

        // P0 fix: register abort handler BEFORE any async RPC (setConfig) so aborting never hangs session/prompt (R11)
        const abortCtrl = new AbortController();
        const onSignalAbort = () => {
            if (!abortCtrl.signal.aborted) abortCtrl.abort(signal.reason);
            if (this.externalSessionId && !this.rpc.isClosed()) {
                this.rpc.sendNotification("session/cancel", { sessionId: this.externalSessionId });
            }
        };
        signal.addEventListener("abort", onSignalAbort, { once: true });

        let turn: ActiveTurnContext | undefined;
        let cancelSettleTimer: NodeJS.Timeout | undefined;
        let cancelTimedOut = false;
        try {
            turn = {
                sink,
                abortCtrl,
                timing: new TurnTimingTracker(Date.now() - turnStartMs),
                segmentIndex: 0,
                promptInFlight: false,
                uncommittedSteers: 0,
                steerBoundaryArmed: false,
                activeTools: new Map(),
                deferredSteers: [],
                pendingSteers: [],
            };
            this.activeTurn = turn;

            if (
                input.model !== undefined ||
                input.reasoningEffort !== undefined ||
                input.approvalProfile !== undefined
            ) {
                await this.setConfig(input);
            }
            // Re-check abort after async setConfig before starting session/prompt
            if (signal.aborted || abortCtrl.signal.aborted || this.closed || this.rpc.isClosed()) {
                return { status: "aborted", externalSessionId: this.externalSessionId };
            }

            const parts: string[] = [];
            if (
                this.firstTurnPending &&
                !this.systemPromptSentViaMeta &&
                (input.systemInstructions || this.options.systemInstructions)
            ) {
                parts.push((input.systemInstructions ?? this.options.systemInstructions)!.trim());
            } else if (!this.firstTurnPending && input.systemInstructions?.trim()) {
                parts.push(input.systemInstructions.trim());
            }
            if (input.handoff?.summary) parts.push(`[Context Handoff]\n${input.handoff.summary}`);
            parts.push(input.prompt);
            this.firstTurnPending = false;

            const blocks = buildPromptBlocks(
                parts.filter(Boolean).join("\n\n"),
                input.attachments,
                this.supportsImagePrompt,
            );
            sink.onStartupPhase?.("waiting_model");

            // Send without immediate client-side abort rejection so session/cancel settles cleanly on wire.
            const primaryReq = this.rpc.request(
                "session/prompt",
                { sessionId: this.externalSessionId, prompt: blocks },
                { timeoutMs: 0 },
            );
            primaryReq.catch(() => undefined);
            turn.promptInFlight = true;
            for (const steerBlocks of turn.deferredSteers.splice(0)) {
                turn.pendingSteers.push(
                    this.rpc
                        .request(
                            "session/prompt",
                            { sessionId: this.externalSessionId, prompt: steerBlocks },
                            { timeoutMs: 0 },
                        )
                        .catch(() => undefined),
                );
            }

            const cancelGuard = new Promise<never>((_, reject) => {
                const startTimer = () => {
                    if (cancelSettleTimer) return;
                    cancelSettleTimer = setTimeout(() => {
                        cancelTimedOut = true;
                        reject(new DriverError("driver.aborted", "ACP session/cancel timed out"));
                    }, CANCEL_SETTLE_TIMEOUT_MS);
                    cancelSettleTimer.unref?.();
                };
                if (abortCtrl.signal.aborted) startTimer();
                else abortCtrl.signal.addEventListener("abort", startTimer, { once: true });
            });
            cancelGuard.catch(() => undefined);

            const primaryRes = await Promise.race([primaryReq, cancelGuard]);

            const allResults: unknown[] = [primaryRes];
            while (
                turn.pendingSteers.length > 0 &&
                !abortCtrl.signal.aborted &&
                !this.rpc.isClosed()
            ) {
                for (const s of await Promise.allSettled(turn.pendingSteers.splice(0))) {
                    if (s.status === "fulfilled" && s.value !== undefined) allResults.push(s.value);
                }
            }

            for (const res of allResults) {
                this.applyParsedUsage(turn, parseAcpUsage(res));
            }

            const lastStopReason = [...allResults]
                .reverse()
                .map((r) => (isRecord(r) ? asString(r.stopReason) : undefined))
                .find(Boolean);

            const status =
                abortCtrl.signal.aborted || signal.aborted || lastStopReason === "cancelled"
                    ? "aborted"
                    : "completed";
            return {
                status,
                externalSessionId: this.externalSessionId,
                ...(turn.usage ? { usage: turn.usage } : {}),
                timing: turn.timing.finish(),
            };
        } catch (err) {
            const norm = normalizeDriverError(err);
            const isAborted =
                abortCtrl.signal.aborted || signal.aborted || norm.code === "driver.aborted";
            const stderr = this.getStderrTail().trim();
            const errMsg =
                stderr && norm.code === "driver.process_exited"
                    ? `${norm.message}: ${stderr.slice(-500)}`
                    : norm.message;
            return {
                status: isAborted ? "aborted" : "failed",
                externalSessionId: this.externalSessionId,
                ...(turn?.usage ? { usage: turn.usage } : {}),
                ...(turn ? { timing: turn.timing.finish() } : {}),
                ...(!isAborted ? { error: errMsg } : {}),
                ...(norm.usageLimitResetAt ? { usageLimitResetAt: norm.usageLimitResetAt } : {}),
            };
        } finally {
            if (cancelSettleTimer) clearTimeout(cancelSettleTimer);
            signal.removeEventListener("abort", onSignalAbort);
            if (!abortCtrl.signal.aborted) abortCtrl.abort();
            if (turn && this.activeTurn === turn) this.activeTurn = undefined;
            if (cancelTimedOut) await this.close().catch(() => undefined);
            this.flushSubagentWatchers();
        }
    }

    async steer(input: TurnDispatchInput): Promise<{ accepted: boolean }> {
        const turn = this.activeTurn;
        const text = input.prompt.trim();
        const hasAtts = Boolean(input.attachments && input.attachments.length > 0);
        if (hasAtts && !this.supportsImagePrompt) return { accepted: false };
        if (
            !turn ||
            (!text && !hasAtts) ||
            !this.externalSessionId ||
            !this.canSteer ||
            turn.abortCtrl.signal.aborted ||
            this.rpc.isClosed()
        ) {
            return { accepted: false };
        }
        const blocks = buildPromptBlocks(text, input.attachments, this.supportsImagePrompt);
        if (blocks.length === 0) return { accepted: false };
        if (!turn.promptInFlight) {
            turn.deferredSteers.push(blocks);
            turn.uncommittedSteers += 1;
            return { accepted: true };
        }
        try {
            const req = this.rpc.request(
                "session/prompt",
                { sessionId: this.externalSessionId, prompt: blocks },
                { timeoutMs: 0 },
            );
            turn.pendingSteers.push(req.catch(() => undefined));
            turn.uncommittedSteers += 1;
            return { accepted: true };
        } catch {
            return { accepted: false };
        }
    }

    async interrupt(): Promise<void> {
        if (this.activeTurn && !this.activeTurn.abortCtrl.signal.aborted) {
            this.activeTurn.abortCtrl.abort(new Error("Interrupted"));
        }
        if (this.externalSessionId && !this.rpc.isClosed()) {
            this.rpc.sendNotification("session/cancel", { sessionId: this.externalSessionId });
        }
    }

    async compact(signal: AbortSignal): Promise<{ summary?: string; resetSession?: boolean }> {
        // P2-2: never run compact while an active turn is in flight
        if (
            this.activeTurn ||
            !this.externalSessionId ||
            this.closed ||
            this.rpc.isClosed() ||
            signal.aborted
        ) {
            return {};
        }
        let rawText = "";
        const unsub = this.rpc.onNotification((frame) => {
            if (frame.method !== "session/update" || !isRecord(frame.params)) return;
            const upd = pickRecord(frame.params, "update") ?? frame.params;
            if (pickString(upd, "sessionUpdate", "session_update") === "agent_message_chunk") {
                rawText += extractText(upd.content);
            }
        });
        const onAbort = () => {
            if (this.externalSessionId && !this.rpc.isClosed()) {
                this.rpc.sendNotification("session/cancel", { sessionId: this.externalSessionId });
            }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
            const res = await this.rpc.request(
                "session/prompt",
                { sessionId: this.externalSessionId, prompt: [{ type: "text", text: "/compact" }] },
                { timeoutMs: 90_000, signal },
            );
            if (isRecord(res) && asString(res.stopReason) === "cancelled") return {};
            const summary = sanitizeCompactSummary(rawText);
            return summary ? { summary } : {};
        } finally {
            signal.removeEventListener("abort", onAbort);
            unsub();
        }
    }

    async fork(): Promise<{ externalSessionId: string } | undefined> {
        if (!this.supportsFork || !this.externalSessionId || this.closed || this.rpc.isClosed()) {
            return undefined;
        }
        try {
            const res = await this.rpc.request("session/fork", {
                sessionId: this.externalSessionId,
                cwd: this.options.cwd || process.cwd(),
                mcpServers: [],
            });
            const nextId = isRecord(res) ? pickString(res, "sessionId", "session_id") : undefined;
            return nextId && nextId !== this.externalSessionId
                ? { externalSessionId: nextId }
                : undefined;
        } catch {
            return undefined;
        }
    }

    watchNativeSubagents(onSnapshot: (nodes: readonly NativeSubagentSnapshot[]) => void): {
        stop(): void;
    } {
        if (!this.isAgy) return { stop() {} };
        let lastSig = "";
        const emitIfChanged = (nodes: readonly NativeSubagentSnapshot[]) => {
            const sig = JSON.stringify(nodes);
            if (sig !== lastSig) {
                lastSig = sig;
                onSnapshot(nodes);
            }
        };
        this.subagentWatchers.add(emitIfChanged);

        const poll = () => {
            if (this.closed || !this.externalSessionId) return;
            emitIfChanged(this.querySubagents());
        };
        poll();
        const timer = setInterval(poll, 750);
        timer.unref?.();
        this.watcherTimers.add(timer);

        return {
            stop: () => {
                clearInterval(timer);
                this.watcherTimers.delete(timer);
                this.subagentWatchers.delete(emitIfChanged);
            },
        };
    }

    async readNativeSubagentTranscript(
        externalId: string,
        opts: { readonly limit?: number; readonly signal?: AbortSignal },
    ): Promise<readonly StepItem[]> {
        return readAgySubagentTranscript({
            conversationId: externalId,
            args: this.options.instanceConfig.args,
            homeDir: this.homeDir,
            limit: opts.limit,
            signal: opts.signal,
        });
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        // P2-3: clear all watcher timers on close
        for (const t of this.watcherTimers) clearInterval(t);
        this.watcherTimers.clear();
        this.subagentWatchers.clear();
        await this.interrupt().catch(() => undefined);
        await this.rpc.close();
    }

    private querySubagents(): NativeSubagentSnapshot[] {
        if (!this.externalSessionId) return [];
        return queryAgySubagentsFromDb({
            parentSessionId: this.externalSessionId,
            args: this.options.instanceConfig.args,
            homeDir: this.homeDir,
            callIdByExternalId: this.callIdByExternalId,
            displayNameByExternalId: this.displayNameByExternalId,
        });
    }

    private flushSubagentWatchers(): void {
        if (!this.isAgy || this.subagentWatchers.size === 0 || !this.externalSessionId) return;
        const nodes = this.querySubagents();
        for (const fn of this.subagentWatchers) {
            try {
                fn(nodes);
            } catch {
                // isolate listener
            }
        }
    }

    private applyParsedUsage(
        turn: ActiveTurnContext,
        parsed: ReturnType<typeof parseAcpUsage>,
    ): void {
        if (!parsed) return;
        const cw =
            (this.isAgy
                ? readAgySessionContextWindow(
                      this.externalSessionId,
                      this.options.instanceConfig.args,
                      this.homeDir,
                  )
                : undefined) ??
            parsed.contextWindow ??
            turn.contextWindow;
        if (cw) turn.contextWindow = cw;
        const norm = normalizeUsage(parsed, turn.usage?.inputTokens ?? 0);
        turn.usage = cw ? { ...norm, contextWindow: cw } : norm;
        turn.sink.onUsage?.(turn.usage);
    }

    private flushArmedSteerBoundary(turn: ActiveTurnContext): void {
        if (!turn.steerBoundaryArmed) return;
        turn.steerBoundaryArmed = false;
        turn.uncommittedSteers = 0;
        turn.segmentIndex += 1;
        turn.sink.onSteerApplied?.(turn.segmentIndex);
    }

    private handleNotification(method: string, params: unknown): void {
        if (method !== "session/update" || !isRecord(params)) return;
        const upd = pickRecord(params, "update") ?? params;
        const kind = pickString(upd, "sessionUpdate", "session_update");

        if (kind === "current_mode_update") {
            const next = pickString(upd, "currentModeId", "current_mode_id", "modeId", "mode_id");
            if (next) this.currentModeId = next;
            return;
        }
        if (kind === "config_option_update" || kind === "config_options_update") {
            const opts = upd.configOptions ?? upd.config_options;
            const list = Array.isArray(opts)
                ? opts
                : [isRecord(upd.configOption) ? upd.configOption : upd];
            const parsed = parseSessionState({ configOptions: list });
            if (parsed.configOptions.length > 0) {
                this.sessionState = { ...this.sessionState, configOptions: parsed.configOptions };
            }
            return;
        }

        const turn = this.activeTurn;
        if (!turn || turn.abortCtrl.signal.aborted) return;

        const parsedUsage =
            parseAcpUsage(upd, kind === "usage_update") ??
            parseAcpUsage(params, kind === "usage_update");
        if (parsedUsage) this.applyParsedUsage(turn, parsedUsage);
        if (parsedUsage || kind === "usage_update") {
            if (turn.uncommittedSteers > 0 && turn.activeTools.size === 0) {
                turn.steerBoundaryArmed = true;
            }
            if (kind === "usage_update") return;
        }

        if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
            const delta = extractText(upd.content);
            if (!delta) return;
            this.flushArmedSteerBoundary(turn);
            turn.timing.onDelta();
            if (kind === "agent_message_chunk") turn.sink.onTextDelta(delta, turn.segmentIndex);
            else turn.sink.onReasoningDelta?.(delta);
            return;
        }

        if (kind === "plan") {
            const steps = normalizePlanSteps(upd.entries ?? upd.steps ?? upd.plan);
            if (steps.length > 0) turn.sink.onPlanUpdate?.(steps);
            return;
        }

        if (kind !== "tool_call" && kind !== "tool_call_update") return;
        const callId = asString(upd.toolCallId);
        if (!callId) return;
        const identity = extractAcpToolIdentity(upd, MCP_SERVER_NAME);

        if (kind === "tool_call" || !turn.activeTools.has(callId)) {
            this.flushArmedSteerBoundary(turn);
            if (turn.activeTools.size === 0) turn.timing.onToolStart();
            turn.activeTools.set(callId, identity.toolName);
            if (identity.toolName === "invoke_subagent" && isRecord(upd.rawInput)) {
                this.pendingSubagentCalls.set(callId, {
                    displayName: pickString(upd.rawInput, "Role", "role", "TypeName", "typeName"),
                });
            }
            turn.sink.onToolCall({
                callId,
                toolName: identity.toolName,
                input: toJsonValue(upd.rawInput) ?? {},
                status: "running",
            });
            if (kind === "tool_call") return;
        }

        const status = asString(upd.status);
        if (status === "completed" || status === "failed" || status === "cancelled") {
            const toolName = turn.activeTools.get(callId) ?? identity.toolName;
            turn.activeTools.delete(callId);
            if (turn.activeTools.size === 0) turn.timing.onToolEnd();
            const rawOut = formatAcpToolOutput(upd.rawOutput, upd.content, upd._meta ?? upd);
            const subMeta = this.pendingSubagentCalls.get(callId);
            if (subMeta) {
                this.pendingSubagentCalls.delete(callId);
                for (const cid of collectConvIds(upd.rawOutput, 0, collectConvIds(upd.content))) {
                    this.callIdByExternalId.set(cid, callId);
                    if (subMeta.displayName)
                        this.displayNameByExternalId.set(cid, subMeta.displayName);
                }
                this.flushSubagentWatchers();
            }
            const trunc = rawOut !== undefined ? truncateOutputHeadTail(rawOut, 16_000) : undefined;
            turn.sink.onToolResult({
                callId,
                toolName,
                ...(trunc ? { output: trunc.text } : {}),
                ...(trunc?.truncated ? { truncated: true } : {}),
                ...(trunc?.artifactPath ? { artifactPath: trunc.artifactPath } : {}),
                ...(status !== "completed" ? { isError: true } : {}),
            });
        }
    }

    private async handleElicitationRequest(params: unknown): Promise<unknown> {
        const turn = this.activeTurn;
        if (!turn) return { action: "cancel" };
        const parsed = parseElicitationQuestions(params);
        const res = await raceInteraction(
            turn.sink.requestInteraction,
            { kind: "question", title: parsed.title, questions: parsed.questions },
            turn.abortCtrl.signal,
        );
        if (!res) return { action: "cancel" };
        const answer =
            res.text ??
            (res.answers
                ? Object.values(res.answers)
                      .map((v) => (Array.isArray(v) ? v.join(", ") : v))
                      .join("\n")
                : "");
        return { action: "accept", content: { answer } };
    }

    private async handlePermissionRequest(params: unknown): Promise<unknown> {
        const turn = this.activeTurn;
        if (!turn || turn.abortCtrl.signal.aborted) return CANCEL_PERM_OUTCOME;
        const payload = isRecord(params) ? params : {};
        const tc = pickRecord(payload, "toolCall") ?? {};
        const identity = extractAcpToolIdentity(tc, MCP_SERVER_NAME, "permission");
        const opts: AcpPermOption[] = (
            Array.isArray(payload.options) ? payload.options : []
        ).flatMap((o) => {
            const optionId = isRecord(o) ? asString(o.optionId) : undefined;
            return isRecord(o) && optionId
                ? [{ optionId, name: asString(o.name), kind: asString(o.kind) }]
                : [];
        });

        if (
            (asString(tc.toolCallId) ?? "").startsWith("interaction_") ||
            identity.toolName === "ask_question"
        ) {
            const questionText = asString(tc.title) ?? identity.summary;
            const res = await raceInteraction(
                turn.sink.requestInteraction,
                {
                    kind: "question",
                    title: questionText,
                    questions: [
                        {
                            id: "choice",
                            question: questionText,
                            options: opts.map((o) => ({
                                label: o.name ?? o.optionId,
                                value: o.optionId,
                            })),
                            allowFreeText: true,
                        },
                    ],
                },
                turn.abortCtrl.signal,
            );
            if (!res) return CANCEL_PERM_OUTCOME;
            const choice = res.answers?.choice;
            const rawAnswer =
                res.text ??
                (Array.isArray(choice)
                    ? choice[0]
                    : typeof choice === "string"
                      ? choice
                      : undefined);
            const matched = rawAnswer
                ? opts.find(
                      (o) =>
                          o.optionId === rawAnswer ||
                          o.name?.toLowerCase() === rawAnswer.toLowerCase(),
                  )?.optionId
                : opts[0]?.optionId;
            return matched
                ? { outcome: { outcome: "selected", optionId: matched } }
                : CANCEL_PERM_OUTCOME;
        }

        if (
            this.options.executionMode === "devshell-strict" &&
            !identity.isBridge &&
            !STRICT_HELPERS.has(identity.toolName)
        ) {
            turn.sink.onStatusNote?.(
                `Blocked non-DevShell tool "${identity.toolName}" in devshell-strict mode.`,
                "warning",
            );
            return selectPermOutcome("deny", opts);
        }
        if (
            this.approvalProfile === "auto" ||
            (this.approvalProfile === "workspace-auto" && identity.isBridge)
        ) {
            return selectPermOutcome("allow", opts);
        }

        const res = await raceInteraction(
            turn.sink.requestInteraction,
            {
                kind: "approval",
                toolName: identity.toolName,
                toolInput: toJsonValue(tc.rawInput !== undefined ? tc.rawInput : tc),
                title: identity.summary,
            },
            turn.abortCtrl.signal,
        );
        return selectPermOutcome(res?.decision ?? "deny", opts);
    }
}
