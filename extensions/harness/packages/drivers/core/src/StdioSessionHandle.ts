import type {
    ApprovalProfile,
    DriverKind,
    ReasoningEffort,
    StepItem,
    TokenUsage,
} from "@portable-devshell/harness-contracts";

import { DriverError, normalizeDriverError } from "./Errors.js";
import type {
    DriverEventSink,
    DriverOpenOptions,
    HarnessHandle,
    NativeSubagentSnapshot,
    TurnDispatchInput,
    TurnOutcome,
} from "./HarnessHandle.js";
import {
    asString,
    attachStderrTail,
    isRecord,
    pickRecord,
    pickString,
    raceInteraction,
    toJsonValue,
    TurnTimingTracker,
} from "./Helpers.js";
import { normalizePlanSteps } from "./PlanNormalizer.js";
import { spawnProcessGroup, StdioJsonRpcClient, truncateOutputHeadTail } from "./ProcessGroup.js";
import {
    buildPromptBlocks,
    CANCEL_PERM_OUTCOME,
    EMPTY_STDIO_SESSION_STATE,
    extractSessionText,
    extractSessionToolIdentity,
    findSessionConfigOption,
    formatSessionToolOutput,
    normalizeSessionUsage,
    parseElicitationQuestions,
    parseSessionUsage,
    parseStdioSessionState,
    resolveConcreteModel,
    resolveDefaultSessionMode,
    sanitizeCompactSummary,
    selectPermOutcome,
    STDIO_SESSION_PROTOCOL_VERSION,
    type SessionPermOption,
    type StdioSessionState,
} from "./StdioSessionProtocol.js";

const MCP_SERVER_NAME = "devshell-harness";
const CANCEL_SETTLE_TIMEOUT_MS = 2_000;
const STRICT_HELPERS = new Set(["ask_question", "update_steps", "update_focus", "search_web"]);

export interface StdioSessionAuthMethod {
    readonly id: string;
    readonly type?: string;
}

export interface StdioSessionInitContext {
    readonly agentInfo?: Record<string, unknown>;
    readonly agentCapabilities: Record<string, unknown>;
    readonly mcpServers: readonly Record<string, unknown>[];
    readonly systemInstructions?: string;
}

export interface StdioSessionHooks {
    canSteer?(agentInfo?: Record<string, unknown>): boolean;
    preferResumeMethod?: boolean;
    selectAuthMethod?(methods: readonly StdioSessionAuthMethod[]): string | undefined;
    eagerAuthenticate?: boolean;
    buildSessionMeta?(ctx: StdioSessionInitContext): {
        readonly meta?: Record<string, unknown>;
        readonly systemPromptSentViaMeta?: boolean;
    };
    resolveMode?(profile: ApprovalProfile, availableModes: readonly string[]): string | undefined;
    readContextWindow?(sessionId?: string): number | undefined;
    collectToolOutputIds?(rawOutput: unknown, meta?: unknown): ReadonlySet<string> | undefined;
    onToolCall?(callId: string, toolName: string, rawInput: unknown): void;
    onToolResult?(callId: string, rawOutput: unknown, content: unknown): void;
    onTurnEnd?(): void;
    watchNativeSubagents?(
        getSessionId: () => string | undefined,
        onSnapshot: (nodes: readonly NativeSubagentSnapshot[]) => void,
    ): { stop(): void };
    readNativeSubagentTranscript?(
        externalId: string,
        opts: { readonly limit?: number; readonly signal?: AbortSignal },
    ): Promise<readonly StepItem[]>;
}

export interface StdioSessionSpawnOptions {
    readonly driverKind: DriverKind;
    readonly command: string;
    readonly args: readonly string[];
    readonly env: Record<string, string | undefined>;
    readonly openOptions: DriverOpenOptions;
    readonly hooks?: StdioSessionHooks;
}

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

export class StdioSessionHandle implements HarnessHandle {
    readonly driverKind: DriverKind;
    externalSessionId?: string;

    private readonly options: DriverOpenOptions;
    private readonly rpc: StdioJsonRpcClient;
    private readonly hooks: StdioSessionHooks;
    private canSteer = false;
    private supportsImagePrompt = false;
    private supportsFork = false;
    private systemPromptSentViaMeta = false;
    private firstTurnPending = true;
    private sessionState: StdioSessionState = EMPTY_STDIO_SESSION_STATE;
    private currentModeId?: string;
    private model?: string;
    private reasoningEffort?: ReasoningEffort;
    private approvalProfile: ApprovalProfile;
    private readonly getStderrTail: () => string;
    private activeTurn?: ActiveTurnContext;
    private closed = false;

    private constructor(
        driverKind: DriverKind,
        options: DriverOpenOptions,
        rpc: StdioJsonRpcClient,
        hooks: StdioSessionHooks,
    ) {
        this.driverKind = driverKind;
        this.options = options;
        this.rpc = rpc;
        this.hooks = hooks;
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
                this.activeTurn.abortCtrl.abort(new Error(`${this.driverKind} process closed`));
            }
        });
    }

    static async open(spawnOpts: StdioSessionSpawnOptions): Promise<StdioSessionHandle> {
        const { driverKind, command, args, env, openOptions, hooks = {} } = spawnOpts;
        const child = await (openOptions.spawnProcess ?? spawnProcessGroup)({
            command,
            args: [...args],
            cwd: openOptions.cwd || process.cwd(),
            env,
            signal: openOptions.signal,
        });
        const rpc = new StdioJsonRpcClient(child, 30_000);
        const handle = new StdioSessionHandle(driverKind, openOptions, rpc, hooks);
        try {
            await handle.initializeSession(openOptions.signal);
            return handle;
        } catch (err) {
            await handle.close().catch(() => undefined);
            throw err;
        }
    }

    private async initializeSession(signal?: AbortSignal): Promise<void> {
        const initRes = await this.rpc.request(
            "initialize",
            {
                protocolVersion: STDIO_SESSION_PROTOCOL_VERSION,
                clientCapabilities: {},
                clientInfo: { name: "portable-devshell-harness", version: "0.2.0" },
            },
            { signal },
        );
        const initRec = isRecord(initRes) ? initRes : {};
        const info = pickRecord(initRec, "agentInfo");
        this.canSteer = this.hooks.canSteer?.(info) ?? false;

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

        const auths: StdioSessionAuthMethod[] = (
            Array.isArray(initRec.authMethods) ? initRec.authMethods : []
        ).flatMap((m) => {
            const id = isRecord(m) ? asString(m.id) : undefined;
            return isRecord(m) && id ? [{ id, type: asString(m.type) }] : [];
        });
        let authed = false;
        const tryAuth = async (ignoreMissing: boolean): Promise<boolean> => {
            const methodId =
                this.hooks.selectAuthMethod?.(auths) ??
                auths.find((m) => !m.type || m.type === "agent")?.id;
            if (!methodId) return false;
            try {
                await this.rpc.request("authenticate", { methodId }, { signal });
                return (authed = true);
            } catch (err) {
                if (ignoreMissing && err instanceof DriverError && err.code === "rpc.-32601") {
                    return false;
                }
                throw err;
            }
        };
        if (this.hooks.eagerAuthenticate && auths.length > 0) await tryAuth(true);

        const mcpServers = this.buildMcpServers();

        const metaRes = this.hooks.buildSessionMeta?.({
            agentInfo: info,
            agentCapabilities: caps,
            mcpServers,
            systemInstructions: this.options.systemInstructions,
        });
        if (metaRes?.systemPromptSentViaMeta) this.systemPromptSentViaMeta = true;
        const sessionMeta = metaRes?.meta;

        const baseParams = {
            cwd: this.options.cwd || process.cwd(),
            mcpServers,
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
        };

        const openSession = async (): Promise<unknown> => {
            const existing = this.options.externalSessionId;
            if (existing && (canResume || canLoad)) {
                const primary =
                    this.hooks.preferResumeMethod && canResume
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
                    `${this.driverKind} session/new response did not include sessionId`,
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

        this.sessionState = parseStdioSessionState(sessionRes);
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
            const modelCfg = findSessionConfigOption(this.sessionState.configOptions, "model");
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
                const effCfg = findSessionConfigOption(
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
                : findSessionConfigOption(this.sessionState.configOptions, "mode");
            const ids = useModes
                ? this.sessionState.availableModes
                : (modeCfg?.options.map((c) => c.id) ?? []);
            const target = this.hooks.resolveMode
                ? this.hooks.resolveMode(patch.approvalProfile, ids)
                : resolveDefaultSessionMode(patch.approvalProfile, ids);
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
            if (signal.aborted || abortCtrl.signal.aborted || this.closed || this.rpc.isClosed()) {
                return { status: "aborted", externalSessionId: this.externalSessionId };
            }

            const parts: string[] = [];
            const staticSys = this.options.systemInstructions?.trim();
            const extraSys = input.systemInstructions?.trim();
            const turnCtx = input.turnContext?.trim();
            if (this.firstTurnPending && !this.systemPromptSentViaMeta && staticSys) {
                parts.push(staticSys);
            }
            if (extraSys && extraSys !== staticSys) {
                parts.push(extraSys);
            }
            if (turnCtx && turnCtx !== staticSys && turnCtx !== extraSys) {
                parts.push(turnCtx);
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
                        reject(
                            new DriverError(
                                "driver.aborted",
                                `${this.driverKind} session/cancel timed out`,
                            ),
                        );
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
                this.applyParsedUsage(turn, parseSessionUsage(res));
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
            this.hooks.onTurnEnd?.();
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
                rawText += extractSessionText(upd.content);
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

    private buildMcpServers() {
        return this.options.mcpBridgeUrl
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
    }

    async fork(): Promise<{ externalSessionId: string } | undefined> {
        if (!this.supportsFork || !this.externalSessionId || this.closed || this.rpc.isClosed()) {
            return undefined;
        }
        try {
            const res = await this.rpc.request("session/fork", {
                sessionId: this.externalSessionId,
                cwd: this.options.cwd || process.cwd(),
                mcpServers: this.buildMcpServers(),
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
        if (!this.hooks.watchNativeSubagents) return { stop() {} };
        return this.hooks.watchNativeSubagents(() => this.externalSessionId, onSnapshot);
    }

    async readNativeSubagentTranscript(
        externalId: string,
        opts: { readonly limit?: number; readonly signal?: AbortSignal },
    ): Promise<readonly StepItem[]> {
        if (!this.hooks.readNativeSubagentTranscript) return [];
        return this.hooks.readNativeSubagentTranscript(externalId, opts);
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        await this.interrupt().catch(() => undefined);
        await this.rpc.close();
    }

    private applyParsedUsage(
        turn: ActiveTurnContext,
        parsed: ReturnType<typeof parseSessionUsage>,
    ): void {
        if (!parsed) return;
        const cw =
            this.hooks.readContextWindow?.(this.externalSessionId) ??
            parsed.contextWindow ??
            turn.contextWindow;
        if (cw) turn.contextWindow = cw;
        const norm = normalizeSessionUsage(parsed, turn.usage?.inputTokens ?? 0);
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
            const parsed = parseStdioSessionState({ configOptions: list });
            if (parsed.configOptions.length > 0) {
                this.sessionState = { ...this.sessionState, configOptions: parsed.configOptions };
            }
            return;
        }

        const turn = this.activeTurn;
        if (!turn || turn.abortCtrl.signal.aborted) return;

        const parsedUsage =
            parseSessionUsage(upd, kind === "usage_update") ??
            parseSessionUsage(params, kind === "usage_update");
        if (parsedUsage) this.applyParsedUsage(turn, parsedUsage);
        if (parsedUsage || kind === "usage_update") {
            if (turn.uncommittedSteers > 0 && turn.activeTools.size === 0) {
                turn.steerBoundaryArmed = true;
            }
            if (kind === "usage_update") return;
        }

        if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
            const delta = extractSessionText(upd.content);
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
        const identity = extractSessionToolIdentity(upd, MCP_SERVER_NAME);

        if (kind === "tool_call" || !turn.activeTools.has(callId)) {
            this.flushArmedSteerBoundary(turn);
            if (turn.activeTools.size === 0) turn.timing.onToolStart();
            turn.activeTools.set(callId, identity.toolName);
            this.hooks.onToolCall?.(callId, identity.toolName, upd.rawInput);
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
            const extraIds = this.hooks.collectToolOutputIds?.(upd.rawOutput, upd._meta ?? upd);
            const rawOut = formatSessionToolOutput(upd.rawOutput, upd.content, extraIds);
            this.hooks.onToolResult?.(callId, upd.rawOutput, upd.content);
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
        if (!res || res.decision === "deny") return { action: "cancel" };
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
        const identity = extractSessionToolIdentity(tc, MCP_SERVER_NAME, "permission");
        const opts: SessionPermOption[] = (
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
            if (!res || res.decision === "deny") return CANCEL_PERM_OUTCOME;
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
                : undefined;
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
        // Harness MCP bridge tools (mcp__devshell-harness__*) are authoritatively gated by
        // McpGateway.evaluatePolicy(...) with capability boundaries, approvalProfile, and
        // permission_rules — pass them through ACP so we never double-prompt or bypass rules.
        if (this.approvalProfile === "auto" || identity.isBridge) {
            return selectPermOutcome("allow", opts);
        }

        const res = await raceInteraction(
            turn.sink.requestInteraction,
            {
                kind: "approval",
                toolName: identity.toolName,
                toolInput: toJsonValue(tc.rawInput),
                title: identity.summary,
                description: asString(tc.title),
            },
            turn.abortCtrl.signal,
        );
        return selectPermOutcome(res?.decision ?? "deny", opts);
    }
}
