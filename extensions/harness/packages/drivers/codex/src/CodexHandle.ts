import type {
    ApprovalProfile,
    InteractMode,
    JsonValue,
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
    pickString,
    raceInteraction,
    spawnProcessGroup,
    StdioJsonRpcClient,
    toJsonValue,
    TurnTimingTracker,
    type DriverEventSink,
    type DriverOpenOptions,
    type HarnessHandle,
    type NativeSubagentSnapshot,
    type TurnDispatchInput,
    type TurnOutcome,
} from "@portable-devshell/harness-driver-core";

import {
    buildCodexConfigArgs,
    buildCodexInputBlocks,
    CODEX_INIT_PARAMS,
    CODEX_MCP_TOKEN_ENV_VAR,
    extractItemOutput,
    extractNestedId,
    extractToolInfoFromItem,
    formatCommandDisplay,
    isBridgeMcpPayload,
    mapApprovalProfile,
    mapDecisionToCodex,
    parseCodexThreadToItems,
    parseCodexTokenUsage,
    parseRequestUserInputQuestions,
    type CollabSubagentExtract,
} from "./CodexProtocol.js";

const APPROVAL_METHODS = [
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
    "item/permissions/requestApproval",
    "item/mcpToolCall/requestApproval",
    "applyPatchApproval",
    "execCommandApproval",
] as const;

interface ActiveTurn {
    readonly sink: DriverEventSink;
    readonly abortCtrl: AbortController;
    readonly timing: TurnTimingTracker;
    readonly resolve: (outcome: TurnOutcome) => void;
    readonly cleanupAbort: () => void;
    activeCodexTurnId?: string;
    segmentIndex: number;
    pendingSteerBoundary: boolean;
    readonly streamedItems: Set<string>;
    readonly startedTools: Map<string, string>;
    readonly turnStartBaselineUsage?: TokenUsage;
    accumulatedOutputTokens: number;
    usage?: TokenUsage;
    settled: boolean;
}

interface TrackedCollabSubagent {
    readonly externalId: string;
    callId?: string;
    displayName?: string;
    agentType?: string;
    status: NativeSubagentSnapshot["status"];
    activeTool?: string;
    model?: string;
    readonly createdAt: string;
    updatedAt: string;
}

export class CodexHandle implements HarnessHandle {
    readonly driverKind = "codex" as const;
    externalSessionId?: string;

    private readonly rpc: StdioJsonRpcClient;
    private model?: string;
    private resolvedThreadModel?: string;
    private reasoningEffort?: ReasoningEffort;
    private approvalProfile: ApprovalProfile;
    private baselineTotalUsage?: TokenUsage;
    private latestTotalUsage?: TokenUsage;
    private readonly getStderrTail: () => string;
    private activeTurn?: ActiveTurn;
    private closed = false;
    private readonly subagents = new Map<string, TrackedCollabSubagent>();
    private readonly subagentWatchers = new Set<
        (nodes: readonly NativeSubagentSnapshot[]) => void
    >();
    private readonly watcherTimers = new Set<NodeJS.Timeout>();
    private lastSubagentSig = "";

    private constructor(
        private readonly options: DriverOpenOptions,
        rpc: StdioJsonRpcClient,
    ) {
        this.rpc = rpc;
        this.model = options.model;
        this.reasoningEffort = options.reasoningEffort;
        this.approvalProfile = options.approvalProfile;
        this.externalSessionId = options.externalSessionId;
        this.getStderrTail = attachStderrTail(rpc.child.stderr);

        rpc.onNotification((frame) => {
            if (frame.method) this.handleNotification(frame.method, frame.params);
        });
        rpc.onRequest("item/tool/requestUserInput", (p) => this.handleRequestUserInput(p));
        rpc.onRequest("elicitation/create", (p) => this.handleElicitation(p, false));
        rpc.onRequest("mcpServer/elicitation/request", (p) => this.handleElicitation(p, true));
        rpc.onRequest("mcpServer/elicitation", (p) => this.handleElicitation(p, true));
        for (const method of APPROVAL_METHODS) {
            rpc.onRequest(method, (p) => this.handleApprovalRequest(method, p));
        }
        rpc.onClose((reason) => {
            const turn = this.activeTurn;
            if (!turn || turn.settled) return;
            if (turn.abortCtrl.signal.aborted) {
                this.finishTurn(turn, "aborted");
                return;
            }
            const stderr = this.getStderrTail().trim();
            const detail = stderr ? `${reason.message}: ${stderr.slice(-500)}` : reason.message;
            this.finishTurn(turn, "failed", detail);
        });
    }

    static async open(options: DriverOpenOptions): Promise<CodexHandle> {
        const command = options.instanceConfig.command?.trim() || "codex";
        const env: Record<string, string | undefined> = {
            ...options.instanceConfig.env,
            ...options.env,
        };
        if (options.mcpToken) env[CODEX_MCP_TOKEN_ENV_VAR] = options.mcpToken;
        const args = buildCodexConfigArgs({
            executionMode: options.executionMode,
            approvalProfile: options.approvalProfile,
            reasoningEffort: options.reasoningEffort,
            mcpBridgeUrl: options.mcpBridgeUrl,
            hasMcpToken: Boolean(options.mcpToken),
            extraArgs: options.instanceConfig.args,
        });

        const child = await (options.spawnProcess ?? spawnProcessGroup)({
            command,
            args,
            cwd: options.cwd || process.cwd(),
            env,
            signal: options.signal,
        });
        const rpc = new StdioJsonRpcClient(child, 30_000);
        const handle = new CodexHandle(options, rpc);
        try {
            await handle.initializeThread(options.signal);
            return handle;
        } catch (err) {
            await handle.close();
            throw err;
        }
    }

    private async initializeThread(signal?: AbortSignal): Promise<void> {
        await this.rpc.request("initialize", CODEX_INIT_PARAMS, { signal });
        this.rpc.sendNotification("initialized", {});
        const policy = mapApprovalProfile(this.approvalProfile, this.options.executionMode);
        const prevId = this.options.externalSessionId;
        const res = await this.rpc.request(
            prevId ? "thread/resume" : "thread/start",
            {
                ...(prevId ? { threadId: prevId } : {}),
                cwd: this.options.cwd || process.cwd(),
                ...(this.model ? { model: this.model } : {}),
                sandbox: policy.sandboxMode,
                approvalPolicy: policy.approvalPolicy,
                ...(this.options.systemInstructions?.trim()
                    ? { developerInstructions: this.options.systemInstructions.trim() }
                    : {}),
            },
            { signal },
        );
        const resolvedId = extractNestedId(res, "thread", "threadId") ?? prevId;
        if (resolvedId) this.externalSessionId = resolvedId;
        if (isRecord(res)) {
            this.resolvedThreadModel =
                asString(res.model) ??
                (isRecord(res.thread) ? asString(res.thread.model) : undefined);
        }
    }

    async setConfig(patch: {
        readonly model?: string;
        readonly reasoningEffort?: ReasoningEffort;
        readonly approvalProfile?: ApprovalProfile;
    }): Promise<void> {
        if (patch.model !== undefined) this.model = patch.model;
        if (patch.reasoningEffort !== undefined) this.reasoningEffort = patch.reasoningEffort;
        if (patch.approvalProfile !== undefined) this.approvalProfile = patch.approvalProfile;
    }

    async send(
        input: TurnDispatchInput,
        sink: DriverEventSink,
        signal: AbortSignal,
    ): Promise<TurnOutcome> {
        const turnStartMs = Date.now();
        if (signal.aborted || this.closed || this.rpc.isClosed() || !this.externalSessionId) {
            return { status: "aborted", externalSessionId: this.externalSessionId };
        }
        sink.onExternalSessionId?.(this.externalSessionId);

        if (
            input.model !== undefined ||
            input.reasoningEffort !== undefined ||
            input.approvalProfile !== undefined
        ) {
            await this.setConfig(input);
        }
        // P0 guard: re-check abort after async setConfig
        if (signal.aborted || this.closed || this.rpc.isClosed()) {
            return { status: "aborted", externalSessionId: this.externalSessionId };
        }

        const abortCtrl = new AbortController();
        return new Promise<TurnOutcome>((resolve) => {
            const onAbort = () => {
                if (!abortCtrl.signal.aborted) abortCtrl.abort(signal.reason);
                void this.interrupt();
            };
            signal.addEventListener("abort", onAbort, { once: true });

            const turn: ActiveTurn = {
                sink,
                abortCtrl,
                timing: new TurnTimingTracker(Date.now() - turnStartMs),
                resolve,
                cleanupAbort: () => signal.removeEventListener("abort", onAbort),
                segmentIndex: 0,
                pendingSteerBoundary: false,
                streamedItems: new Set(),
                startedTools: new Map(),
                turnStartBaselineUsage: this.baselineTotalUsage,
                accumulatedOutputTokens: 0,
                settled: false,
            };
            this.activeTurn = turn;

            // P2-7: respect per-turn input.systemInstructions when provided
            const parts: string[] = [];
            if (input.systemInstructions?.trim()) parts.push(input.systemInstructions.trim());
            if (input.turnContext?.trim()) parts.push(input.turnContext.trim());
            if (input.handoff?.summary) parts.push(`[Context Handoff]\n${input.handoff.summary}`);
            parts.push(input.prompt);

            const policy = mapApprovalProfile(this.approvalProfile, this.options.executionMode);
            const effModel = this.model ?? this.resolvedThreadModel;
            const collabMode = effModel
                ? {
                      mode: policy.interactionMode,
                      settings: {
                          model: effModel,
                          ...(this.reasoningEffort
                              ? { reasoning_effort: this.reasoningEffort }
                              : {}),
                      },
                  }
                : undefined;

            sink.onStartupPhase?.("waiting_model");
            this.rpc
                .request(
                    "turn/start",
                    {
                        threadId: this.externalSessionId,
                        input: buildCodexInputBlocks(
                            parts.filter(Boolean).join("\n\n"),
                            input.attachments,
                        ),
                        summary: "auto",
                        approvalPolicy: policy.approvalPolicy,
                        sandboxPolicy: policy.sandboxPolicy,
                        cwd: input.cwd || this.options.cwd || process.cwd(),
                        ...(collabMode ? { collaborationMode: collabMode } : {}),
                        ...(effModel ? { model: effModel } : {}),
                        ...(this.reasoningEffort ? { effort: this.reasoningEffort } : {}),
                    },
                    { signal: abortCtrl.signal },
                )
                .then(
                    (turnRes) => {
                        turn.activeCodexTurnId =
                            extractNestedId(turnRes, "turn", "turnId") ?? turn.activeCodexTurnId;
                        if (abortCtrl.signal.aborted && !turn.settled) void this.interrupt();
                    },
                    (err: unknown) => {
                        const norm = normalizeDriverError(err);
                        const aborted =
                            abortCtrl.signal.aborted ||
                            signal.aborted ||
                            norm.code === "driver.aborted";
                        this.finishTurn(
                            turn,
                            aborted ? "aborted" : "failed",
                            aborted ? undefined : norm.message,
                        );
                    },
                );
        });
    }

    async steer(input: TurnDispatchInput): Promise<{ accepted: boolean }> {
        // R05: Codex turn/steer cannot deliver images -> return { accepted: false } so LiveThread queues losslessly
        if (input.attachments && input.attachments.length > 0) return { accepted: false };
        const turn = this.activeTurn;
        const text = input.prompt.trim();
        if (
            !turn ||
            turn.settled ||
            turn.abortCtrl.signal.aborted ||
            !text ||
            !this.externalSessionId ||
            !turn.activeCodexTurnId ||
            this.rpc.isClosed()
        ) {
            return { accepted: false };
        }
        try {
            await this.rpc.request("turn/steer", {
                threadId: this.externalSessionId,
                expectedTurnId: turn.activeCodexTurnId,
                input: [{ type: "text", text }],
            });
            turn.pendingSteerBoundary = true;
            return { accepted: true };
        } catch {
            return { accepted: false };
        }
    }

    async interrupt(): Promise<void> {
        const turn = this.activeTurn;
        if (turn && !turn.abortCtrl.signal.aborted) turn.abortCtrl.abort(new Error("Interrupted"));
        if (this.externalSessionId && !this.rpc.isClosed()) {
            await this.rpc
                .request(
                    "turn/interrupt",
                    {
                        threadId: this.externalSessionId,
                        ...(turn?.activeCodexTurnId ? { turnId: turn.activeCodexTurnId } : {}),
                    },
                    { timeoutMs: 3_000 },
                )
                .catch(() => undefined);
        }
        if (turn && !turn.settled) {
            const timer = setTimeout(() => this.finishTurn(turn, "aborted"), 2_500);
            timer.unref?.();
        }
    }

    async compact(signal: AbortSignal): Promise<{ summary?: string; resetSession?: boolean }> {
        if (!this.externalSessionId || this.closed || this.rpc.isClosed() || signal.aborted)
            return {};
        await this.rpc.request(
            "thread/compact/start",
            { threadId: this.externalSessionId },
            { timeoutMs: 60_000, signal },
        );
        return {};
    }

    // Intentionally omit `fork()`: Codex app-server holds an exclusive per-process
    // writer lock on threads created by `thread/fork`, so a second CodexHandle
    // process cannot `thread/resume` the forked id while the parent handle is open.
    // SessionDomain falls back to a fresh Codex thread with ContextHandoff.

    async rollback(numTurns: number): Promise<boolean> {
        if (
            !this.externalSessionId ||
            this.closed ||
            this.rpc.isClosed() ||
            this.activeTurn ||
            !Number.isInteger(numTurns) ||
            numTurns <= 0
        ) {
            return false;
        }
        try {
            await this.rpc.request(
                "thread/rollback",
                { threadId: this.externalSessionId, numTurns },
                { timeoutMs: 15_000 },
            );
            return true;
        } catch {
            return false;
        }
    }

    watchNativeSubagents(onSnapshot: (nodes: readonly NativeSubagentSnapshot[]) => void): {
        stop(): void;
    } {
        this.subagentWatchers.add(onSnapshot);
        onSnapshot(this.snapshotSubagents());

        const timer = setInterval(() => {
            if (this.closed || this.rpc.isClosed()) return;
            for (const child of this.subagents.values()) {
                if (child.status !== "running") continue;
                void this.rpc
                    .request(
                        "thread/read",
                        { threadId: child.externalId, includeTurns: true },
                        { timeoutMs: 5_000 },
                    )
                    .then((raw) => {
                        const parsed = parseCodexThreadToItems(raw, child.externalId, 20);
                        child.status = parsed.status;
                        child.activeTool = parsed.activeTool;
                        child.updatedAt = new Date().toISOString();
                        this.emitSubagents();
                    })
                    .catch(() => undefined);
            }
        }, 1_500);
        timer.unref?.();
        this.watcherTimers.add(timer);

        return {
            stop: () => {
                clearInterval(timer);
                this.watcherTimers.delete(timer);
                this.subagentWatchers.delete(onSnapshot);
            },
        };
    }

    async readNativeSubagentTranscript(
        externalId: string,
        opts: { readonly limit?: number; readonly signal?: AbortSignal },
    ): Promise<readonly StepItem[]> {
        if (this.closed || this.rpc.isClosed() || opts.signal?.aborted) return [];
        const raw = await this.rpc
            .request(
                "thread/read",
                { threadId: externalId, includeTurns: true },
                { timeoutMs: 8_000, signal: opts.signal },
            )
            .catch(() => undefined);
        return raw ? parseCodexThreadToItems(raw, externalId, opts.limit ?? 80).items : [];
    }

    async interactNativeSubagent(
        externalId: string,
        input: { readonly message: string; readonly mode: InteractMode },
    ): Promise<void> {
        if (this.closed || this.rpc.isClosed()) {
            throw new DriverError("driver.transport_closed", "Codex handle is closed");
        }
        const activeTurnId = await this.readActiveChildTurnId(externalId);
        if (activeTurnId && input.mode === "steer") {
            await this.rpc.request("turn/steer", {
                threadId: externalId,
                expectedTurnId: activeTurnId,
                input: [{ type: "text", text: input.message }],
            });
            return;
        }
        await this.rpc.request("turn/start", {
            threadId: externalId,
            input: [{ type: "text", text: input.message }],
        });
        const tracked = this.subagents.get(externalId);
        if (tracked) {
            tracked.status = "running";
            tracked.updatedAt = new Date().toISOString();
            this.emitSubagents();
        }
    }

    async interruptNativeSubagent(externalId: string): Promise<void> {
        if (this.closed || this.rpc.isClosed()) return;
        const activeTurnId = await this.readActiveChildTurnId(externalId);
        await this.rpc
            .request(
                "turn/interrupt",
                { threadId: externalId, ...(activeTurnId ? { turnId: activeTurnId } : {}) },
                { timeoutMs: 5_000 },
            )
            .catch(() => undefined);
        const tracked = this.subagents.get(externalId);
        if (tracked) {
            tracked.status = "idle";
            tracked.activeTool = undefined;
            tracked.updatedAt = new Date().toISOString();
            this.emitSubagents();
        }
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        // P2-3: clear all watcher timers on close
        for (const t of this.watcherTimers) clearInterval(t);
        this.watcherTimers.clear();
        this.subagentWatchers.clear();
        if (this.activeTurn) this.finishTurn(this.activeTurn, "aborted");
        await this.rpc.close();
    }

    private finishTurn(
        turn: ActiveTurn,
        status: TurnOutcome["status"],
        error?: string,
        usageLimitResetAt?: string,
    ): void {
        if (turn.settled) return;
        turn.settled = true;
        turn.cleanupAbort();
        if (!turn.abortCtrl.signal.aborted) turn.abortCtrl.abort();
        if (this.latestTotalUsage) this.baselineTotalUsage = this.latestTotalUsage;
        if (this.activeTurn === turn) this.activeTurn = undefined;
        turn.resolve({
            status,
            externalSessionId: this.externalSessionId,
            ...(turn.usage ? { usage: turn.usage } : {}),
            timing: turn.timing.finish(),
            ...(error ? { error } : {}),
            ...(usageLimitResetAt ? { usageLimitResetAt } : {}),
        });
    }

    private async readActiveChildTurnId(childId: string): Promise<string | undefined> {
        const raw = await this.rpc
            .request("thread/read", { threadId: childId, includeTurns: true }, { timeoutMs: 5_000 })
            .catch(() => undefined);
        return raw ? parseCodexThreadToItems(raw, childId, 10).activeTurnId : undefined;
    }

    private trackCollabSubagents(callId: string, entries: readonly CollabSubagentExtract[]): void {
        const now = new Date().toISOString();
        for (const e of entries) {
            const existing = this.subagents.get(e.childId);
            if (!existing) {
                this.subagents.set(e.childId, {
                    externalId: e.childId,
                    callId,
                    displayName: e.displayName,
                    agentType: e.agentType,
                    status: e.status ?? "running",
                    model: e.model,
                    createdAt: now,
                    updatedAt: now,
                });
            } else {
                existing.displayName ??= e.displayName;
                existing.agentType ??= e.agentType;
                existing.model ??= e.model;
                if (e.status) existing.status = e.status;
                if (existing.status !== "running") existing.activeTool = undefined;
                existing.updatedAt = now;
            }
        }
        this.emitSubagents();
    }

    private snapshotSubagents(): NativeSubagentSnapshot[] {
        return [...this.subagents.values()].map((s) => ({
            externalId: s.externalId,
            ...(this.externalSessionId ? { parentExternalId: this.externalSessionId } : {}),
            ...(s.callId ? { callId: s.callId } : {}),
            ...(s.displayName ? { displayName: s.displayName } : {}),
            ...(s.agentType ? { agentType: s.agentType } : {}),
            status: s.status,
            ...(s.activeTool ? { activeTool: s.activeTool } : {}),
            ...(s.model ? { model: s.model } : {}),
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
        }));
    }

    private emitSubagents(): void {
        if (this.subagentWatchers.size === 0) return;
        const snap = this.snapshotSubagents();
        const sig = JSON.stringify(snap);
        if (sig === this.lastSubagentSig) return;
        this.lastSubagentSig = sig;
        for (const fn of this.subagentWatchers) {
            try {
                fn(snap);
            } catch {
                // isolate listener
            }
        }
    }

    private handleNotification(method: string, params: unknown): void {
        const p = isRecord(params) ? params : {};
        const notifTid =
            asString(p.threadId) ??
            asString(p.thread_id) ??
            (isRecord(p.thread) ? asString(p.thread.id) : undefined);

        if (notifTid && this.externalSessionId && notifTid !== this.externalSessionId) {
            const child = this.subagents.get(notifTid);
            if (!child) return;
            if (method === "turn/started") {
                child.status = "running";
            } else if (method === "turn/completed") {
                const t = isRecord(p.turn) ? p.turn : p;
                child.status = asString(t.status)?.toLowerCase() === "failed" ? "failed" : "idle";
                child.activeTool = undefined;
            } else if (method === "item/started" && isRecord(p.item)) {
                const info = extractToolInfoFromItem(p.item);
                if (!info) return;
                child.status = "running";
                child.activeTool = info.toolName;
            } else {
                return;
            }
            child.updatedAt = new Date().toISOString();
            this.emitSubagents();
            return;
        }

        const turn = this.activeTurn;
        if (!turn || turn.settled) return;

        const notifTurnId =
            asString(p.turnId) ??
            asString(p.turn_id) ??
            (isRecord(p.turn) ? asString(p.turn.id) : undefined);

        if (method === "turn/started") {
            turn.activeCodexTurnId ??= extractNestedId(p, "turn", "turnId");
            return;
        }
        if (turn.activeCodexTurnId && notifTurnId && notifTurnId !== turn.activeCodexTurnId) {
            return;
        }

        if (
            method === "item/agentMessage/delta" ||
            method === "item/reasoning/summaryTextDelta" ||
            method === "item/reasoning/textDelta"
        ) {
            const delta =
                typeof p.delta === "string" ? p.delta : typeof p.text === "string" ? p.text : "";
            if (!delta) return;
            turn.timing.onDelta();
            const itemId = asString(p.itemId) ?? asString(p.id);
            if (method === "item/agentMessage/delta") {
                if (itemId) turn.streamedItems.add(itemId);
                turn.sink.onTextDelta(delta, turn.segmentIndex);
            } else {
                turn.sink.onReasoningDelta?.(delta);
            }
            return;
        }

        if (/^(?:turn\/plan\/updated?|codex\/event\/plan_updated?)$/u.test(method)) {
            const steps = normalizePlanSteps(p.plan ?? p.steps ?? p.entries ?? p.items);
            if (steps.length > 0) turn.sink.onPlanUpdate?.(steps);
            return;
        }

        if (method === "item/started" || method === "item/completed") {
            if (method === "item/started" && turn.pendingSteerBoundary) {
                turn.pendingSteerBoundary = false;
                turn.segmentIndex += 1;
                turn.sink.onSteerApplied?.(turn.segmentIndex);
            }
            const item = isRecord(p.item) ? p.item : undefined;
            if (!item) return;
            if (item.type === "todo_list" || item.type === "todoList") {
                const steps = normalizePlanSteps(item.items ?? item.todos ?? item.steps);
                if (steps.length > 0) turn.sink.onPlanUpdate?.(steps);
                return;
            }
            const isDone = method === "item/completed";
            if (isDone && (item.type === "agentMessage" || item.type === "agent_message")) {
                const itemId = asString(item.id) ?? "agentMessage";
                const text = typeof item.text === "string" ? item.text : "";
                if (text && !turn.streamedItems.has(itemId)) {
                    turn.streamedItems.add(itemId);
                    turn.sink.onTextDelta(text, turn.segmentIndex);
                }
                return;
            }
            const info = extractToolInfoFromItem(item);
            if (!info) return;
            if (info.collabSubagents?.length)
                this.trackCollabSubagents(info.callId, info.collabSubagents);
            if (!turn.startedTools.has(info.callId)) {
                if (turn.startedTools.size === 0) turn.timing.onToolStart();
                turn.startedTools.set(info.callId, info.toolName);
                turn.sink.onToolCall({
                    callId: info.callId,
                    toolName: info.toolName,
                    input: info.input,
                    status: "running",
                });
            }
            if (isDone) {
                const toolName = turn.startedTools.get(info.callId) ?? info.toolName;
                turn.startedTools.delete(info.callId);
                if (turn.startedTools.size === 0) turn.timing.onToolEnd();
                const out = extractItemOutput(item);
                turn.sink.onToolResult({
                    callId: info.callId,
                    toolName,
                    ...(out.output !== undefined ? { output: out.output } : {}),
                    ...(out.isError ? { isError: true } : {}),
                    ...(out.truncated ? { truncated: true } : {}),
                    ...(out.artifactPath ? { artifactPath: out.artifactPath } : {}),
                });
            }
            return;
        }

        if (method === "thread/tokenUsage/updated" || method === "turn/tokenUsage") {
            this.recordUsage(turn, p);
            return;
        }

        if (method === "turn/completed") {
            const t = isRecord(p.turn) ? p.turn : p;
            this.recordUsage(turn, parseCodexTokenUsage(t) ? t : p);
            const status = asString(t.status)?.toLowerCase() ?? "completed";
            if (
                status === "interrupted" ||
                status === "cancelled" ||
                turn.abortCtrl.signal.aborted
            ) {
                this.finishTurn(turn, "aborted");
            } else if (status === "failed") {
                const errRec = isRecord(t.error) ? t.error : undefined;
                const msg =
                    (errRec ? asString(errRec.message) : asString(t.error)) ?? "Codex turn failed";
                const rawReset = errRec?.resetsAt ?? errRec?.resets_at;
                const resetAt =
                    typeof rawReset === "string"
                        ? rawReset
                        : typeof rawReset === "number" && Number.isFinite(rawReset)
                          ? new Date(rawReset > 1e12 ? rawReset : rawReset * 1000).toISOString()
                          : undefined;
                this.finishTurn(turn, "failed", msg, resetAt);
            } else {
                this.finishTurn(turn, "completed");
            }
        }
    }

    private recordUsage(turn: ActiveTurn, payload: unknown): void {
        const parsed = parseCodexTokenUsage(payload);
        if (!parsed) return;
        const turnBaseline = turn.turnStartBaselineUsage;
        if (parsed.total) this.latestTotalUsage = parsed.total;

        let inputTokens: number | undefined;
        let outputTokens: number | undefined;
        let cachedTokens: number | undefined;

        if (parsed.last) {
            inputTokens = parsed.last.inputTokens;
            cachedTokens = parsed.last.cachedTokens;
            if (!parsed.total) {
                turn.accumulatedOutputTokens += parsed.last.outputTokens;
                outputTokens = turn.accumulatedOutputTokens;
            }
        }
        if (parsed.total) {
            const baseOut = turnBaseline?.outputTokens ?? 0;
            outputTokens =
                parsed.total.outputTokens >= baseOut
                    ? parsed.total.outputTokens - baseOut
                    : parsed.total.outputTokens;
            if (inputTokens === undefined) {
                const baseIn = turnBaseline?.inputTokens ?? 0;
                inputTokens =
                    parsed.total.inputTokens >= baseIn
                        ? parsed.total.inputTokens - baseIn
                        : parsed.total.inputTokens;
            }
            if (cachedTokens === undefined && parsed.total.cachedTokens !== undefined) {
                const baseCached = turnBaseline?.cachedTokens ?? 0;
                cachedTokens = Math.max(0, parsed.total.cachedTokens - baseCached);
            }
        }
        if (inputTokens === undefined && outputTokens === undefined) return;
        const latest: TokenUsage = {
            inputTokens: inputTokens ?? 0,
            outputTokens: outputTokens ?? 0,
            ...(cachedTokens !== undefined ? { cachedTokens } : {}),
        };
        turn.usage = parsed.contextWindow
            ? { ...latest, contextWindow: parsed.contextWindow }
            : latest;
        turn.sink.onUsage?.(turn.usage);
    }

    private async handleRequestUserInput(params: unknown): Promise<{
        readonly answers: Record<string, { readonly answers: string[] }>;
    }> {
        const turn = this.activeTurn;
        if (!turn || turn.settled) return { answers: {} };
        const questions = parseRequestUserInputQuestions(isRecord(params) ? params : {});
        if (questions.length === 0) return { answers: {} };

        const res = await raceInteraction(
            turn.sink.requestInteraction,
            { kind: "question", title: questions[0]?.header ?? "Codex question", questions },
            turn.abortCtrl.signal,
        );
        if (!res || res.decision === "deny") return { answers: {} };

        const answers: Record<string, { readonly answers: string[] }> = {};
        const attachSuffix = res.attachments?.length
            ? `[Attachments: ${res.attachments.map((a) => `${a.name}${a.url ? ` (${a.url})` : ""}`).join(", ")}]`
            : undefined;
        for (const q of questions) {
            const rawAns = res.answers?.[q.id] ?? res.answers?.[q.question];
            const list = Array.isArray(rawAns)
                ? [...rawAns]
                : typeof rawAns === "string" && rawAns.trim()
                  ? [rawAns.trim()]
                  : [];
            if (res.text?.trim() && !list.includes(res.text.trim())) list.push(res.text.trim());
            if (attachSuffix) list.push(attachSuffix);
            answers[q.id] = { answers: list };
        }
        return { answers };
    }

    private async handleElicitation(params: unknown, includeMeta: boolean): Promise<unknown> {
        const turn = this.activeTurn;
        const reply = (action: string, content: Record<string, JsonValue> | null = null) =>
            includeMeta
                ? { action, content, _meta: null }
                : content
                  ? { action, content }
                  : { action };
        if (!turn || turn.settled || turn.abortCtrl.signal.aborted) return reply("cancel");

        const payload = isRecord(params) ? params : {};
        const schema = isRecord(payload.requestedSchema)
            ? payload.requestedSchema
            : isRecord(payload.requested_schema)
              ? payload.requested_schema
              : undefined;
        const formProps =
            isRecord(schema?.properties) && Object.keys(schema.properties).length > 0
                ? schema.properties
                : undefined;
        const autoAllow =
            this.options.executionMode !== "devshell-strict" && this.approvalProfile === "auto";
        if (includeMeta && !formProps && (isBridgeMcpPayload(payload) || autoAllow))
            return reply("accept", {});

        if (formProps) {
            const baseMsg = asString(payload.message) ?? "Provide input";
            const questions = Object.entries(formProps)
                .filter(([, v]) => isRecord(v))
                .map(([key, rawProp]) => {
                    const prop = rawProp as Record<string, unknown>;
                    const rawEnum = Array.isArray(prop.enum) ? prop.enum : undefined;
                    return {
                        id: key,
                        ...(asString(prop.title) ? { header: asString(prop.title) } : {}),
                        question: asString(prop.description) ?? asString(prop.title) ?? baseMsg,
                        ...(rawEnum?.length
                            ? {
                                  options: rawEnum.map((v) => ({
                                      label: String(v),
                                      value: String(v),
                                  })),
                              }
                            : {}),
                        multiSelect: prop.type === "array",
                        allowFreeText: true,
                    };
                });
            const res = await raceInteraction(
                turn.sink.requestInteraction,
                { kind: "question", title: baseMsg, questions },
                turn.abortCtrl.signal,
            );
            if (!res || res.decision === "deny") return reply("cancel");
            const content: Record<string, JsonValue> = {};
            for (const q of questions) {
                const rawAns = res.answers?.[q.id];
                if (rawAns !== undefined)
                    content[q.id] = Array.isArray(rawAns) ? [...rawAns] : rawAns;
                else if (res.text) content[q.id] = res.text;
            }
            return reply("accept", content);
        }

        if (includeMeta) {
            if (this.options.executionMode === "devshell-strict") return reply("decline");
            const srv = pickString(payload, "serverName", "server") ?? "mcp";
            const res = await raceInteraction(
                turn.sink.requestInteraction,
                {
                    kind: "approval",
                    toolName: srv,
                    toolInput: toJsonValue(payload),
                    title: asString(payload.message) ?? `Approve MCP request for ${srv}`,
                },
                turn.abortCtrl.signal,
            );
            return res && res.decision !== "deny" ? reply("accept", {}) : reply("decline");
        }

        const prompt = asString(payload.message) ?? "Provide input";
        const res = await raceInteraction(
            turn.sink.requestInteraction,
            {
                kind: "question",
                title: prompt,
                questions: [{ id: "value", question: prompt, allowFreeText: true }],
            },
            turn.abortCtrl.signal,
        );
        if (!res || res.decision === "deny") return reply("cancel");
        const val = res.text ?? (typeof res.answers?.value === "string" ? res.answers.value : "");
        return reply("accept", { value: val });
    }

    private async handleApprovalRequest(method: string, params: unknown): Promise<unknown> {
        const turn = this.activeTurn;
        const payload = isRecord(params) ? params : {};
        const isLegacy = method === "applyPatchApproval" || method === "execCommandApproval";
        const isPerms = method === "item/permissions/requestApproval";
        const isStrict = this.options.executionMode === "devshell-strict";
        const autoAllow = !isStrict && this.approvalProfile === "auto";
        const formatDeny = (reason: string) =>
            isLegacy
                ? { decision: { denied: { rejection: reason } } }
                : isPerms
                  ? { permissions: {}, scope: "turn" }
                  : { decision: "decline" };
        const formatAllow = (sessionScoped: boolean) =>
            isLegacy
                ? { decision: sessionScoped ? "approved_for_session" : "approved" }
                : isPerms
                  ? {
                        permissions: isRecord(payload.permissions) ? payload.permissions : {},
                        scope: sessionScoped ? "session" : "turn",
                    }
                  : { decision: mapDecisionToCodex(sessionScoped ? "allow_session" : "allow") };

        if (!turn || turn.settled || turn.abortCtrl.signal.aborted)
            return formatDeny("Turn inactive");
        if (!isLegacy && !isPerms && isBridgeMcpPayload(payload)) return formatAllow(false);
        if (isStrict)
            return formatDeny("Native file/command execution is disabled in devshell-strict mode");
        if (autoAllow) return formatAllow(true);

        const isCmd = method === "execCommandApproval" || method.includes("commandExecution");
        const toolName = isCmd
            ? "commandExecution"
            : method === "applyPatchApproval" || method.includes("fileChange")
              ? "fileChange"
              : method;
        const cmd = isCmd ? formatCommandDisplay(payload.command) : undefined;
        const res = await raceInteraction(
            turn.sink.requestInteraction,
            {
                kind: "approval",
                toolName,
                toolInput: toJsonValue(payload),
                title:
                    asString(payload.reason) ??
                    (cmd ? `Execute command: ${cmd}` : `Approve Codex ${toolName}`),
            },
            turn.abortCtrl.signal,
        );
        const decision = res?.decision ?? "deny";
        if (decision === "deny") return formatDeny("Denied by user");
        return formatAllow(decision === "allow_session" || decision === "allow_project");
    }
}
