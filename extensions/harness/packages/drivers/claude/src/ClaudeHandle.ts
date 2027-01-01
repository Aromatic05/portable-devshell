import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { rm } from "node:fs/promises";

import type {
    ApprovalProfile,
    JsonValue,
    ReasoningEffort,
    StepItem,
    TokenUsage,
} from "@portable-devshell/harness-contracts";
import {
    attachStderrTail,
    DriverError,
    isRecord,
    killProcessGroup,
    pickString,
    raceInteraction,
    spawnProcessGroup,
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
    BASE_STREAM_ARGS,
    buildProbeEnv,
    CLAUDE_STRICT_DISALLOWED,
    CLAUDE_STRICT_TOOLS,
    ClaudePlanTracker,
    createTempMcpConfig,
    extractAskUserQuestions,
    formatClaudeControlRequest,
    formatClaudeControlResponse,
    formatClaudeUserMessage,
    hasClaudeManagedMcpConfig,
    mapPermissionMode,
    parseClaudeStreamLine,
    prepareUserPayload,
    PROBE_ARGS,
    type ClaudeControlRequest,
} from "./ClaudeProtocol.js";
import { ClaudeSubagentTracker, readClaudeSubagentTranscript } from "./ClaudeSubagents.js";

const STRICT_DENY_MSG =
    "Local filesystem/shell built-in tools are disabled in devshell-strict mode. Use mcp__devshell-harness__ds_* tools instead.";

interface ActiveTurn {
    readonly sink: DriverEventSink;
    readonly abortCtrl: AbortController;
    readonly timing: TurnTimingTracker;
    readonly resolve: (outcome: TurnOutcome) => void;
    readonly cleanupAbort: () => void;
    segmentIndex: number;
    pendingSteerBoundary: boolean;
    streamedText: boolean;
    streamedThinking: boolean;
    emittedAnyText: boolean;
    readonly activeTools: Map<string, string>;
    readonly planTracker: ClaudePlanTracker;
    usage?: TokenUsage;
    stepUsage?: TokenUsage;
    settled: boolean;
    interruptReqId?: string;
}

export class ClaudeHandle implements HarnessHandle {
    readonly driverKind = "claude" as const;
    externalSessionId?: string;

    private readonly child: ChildProcessWithoutNullStreams;
    private readonly env: Record<string, string>;
    private readonly mcpDir?: string;
    private readonly subagents = new ClaudeSubagentTracker();
    private model?: string;
    private reasoningEffort?: ReasoningEffort;
    private approvalProfile: ApprovalProfile;
    private stdoutBuf = "";
    private readonly getStderrTail: () => string;
    private exited = false;
    private closed = false;
    private activeTurn?: ActiveTurn;
    private activeCompact?: {
        readonly onLine: (line: string) => void;
        readonly onExit: () => void;
    };
    private controlSeq = 1;

    private constructor(
        private readonly options: DriverOpenOptions,
        child: ChildProcessWithoutNullStreams,
        env: Record<string, string>,
        mcpDir?: string,
    ) {
        this.child = child;
        this.env = env;
        this.mcpDir = mcpDir;
        this.model = options.model;
        this.reasoningEffort = options.reasoningEffort;
        this.approvalProfile = options.approvalProfile;
        this.externalSessionId = options.externalSessionId;

        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => this.onStdoutData(chunk));
        this.getStderrTail = attachStderrTail(child.stderr);

        child.stdin.on("error", () => undefined);
        child.once("error", (err) => this.onProcessExit(null, null, err));
        child.once("close", (code, sig) => this.onProcessExit(code, sig));
    }

    static async open(options: DriverOpenOptions): Promise<ClaudeHandle> {
        const command = options.instanceConfig.command?.trim() || "claude";
        const env: Record<string, string> = { ...options.instanceConfig.env, ...options.env };
        const managedMcp = await hasClaudeManagedMcpConfig();
        let mcpDir: string | undefined;
        let mcpFile: string | undefined;
        if (options.mcpBridgeUrl) {
            const tmp = await createTempMcpConfig(options.mcpBridgeUrl, options.mcpToken);
            mcpDir = tmp.dirPath;
            mcpFile = tmp.filePath;
        }

        const instArgs = options.instanceConfig.args ?? [];
        const hasFlag = (flag: string) =>
            instArgs.some((a) => a === flag || a.startsWith(`${flag}=`));
        const args: string[] = [...BASE_STREAM_ARGS, "--include-partial-messages"];
        if (!hasFlag("--permission-prompt-tool")) args.push("--permission-prompt-tool", "stdio");
        const pMode = mapPermissionMode(options.approvalProfile, options.executionMode);
        if (pMode && !hasFlag("--permission-mode")) {
            args.push("--permission-mode", pMode);
            if (pMode === "bypassPermissions" && !hasFlag("--allow-dangerously-skip-permissions")) {
                args.push("--allow-dangerously-skip-permissions");
            }
        }
        if (options.reasoningEffort && !hasFlag("--effort"))
            args.push("--effort", options.reasoningEffort);
        if (options.systemInstructions?.trim() && !hasFlag("--append-system-prompt")) {
            args.push("--append-system-prompt", options.systemInstructions.trim());
        }
        if (options.externalSessionId) args.push("--resume", options.externalSessionId);
        if (options.model) args.push("--model", options.model);
        if (mcpFile) args.push("--mcp-config", mcpFile);
        if (options.executionMode === "devshell-strict") {
            if (!hasFlag("--tools")) args.push("--tools", CLAUDE_STRICT_TOOLS.join(","));
            if (!managedMcp && !hasFlag("--strict-mcp-config")) args.push("--strict-mcp-config");
        }
        args.push(...instArgs);

        try {
            const child = spawnProcessGroup({
                command,
                args,
                cwd: options.cwd || process.cwd(),
                env,
            });
            return new ClaudeHandle(options, child, env, mcpDir);
        } catch (err) {
            if (mcpDir) await rm(mcpDir, { recursive: true, force: true }).catch(() => undefined);
            throw new DriverError(
                "driver.spawn_failed",
                err instanceof Error ? err.message : String(err),
            );
        }
    }

    async send(
        input: TurnDispatchInput,
        sink: DriverEventSink,
        signal: AbortSignal,
    ): Promise<TurnOutcome> {
        const turnStartMs = Date.now();
        if (signal.aborted || this.closed || this.exited) {
            return { status: "aborted", externalSessionId: this.externalSessionId };
        }
        if (this.externalSessionId) sink.onExternalSessionId?.(this.externalSessionId);

        if (
            input.model !== undefined ||
            input.reasoningEffort !== undefined ||
            input.approvalProfile !== undefined
        ) {
            await this.setConfig(input);
        }
        if (signal.aborted || this.closed || this.exited) {
            return { status: "aborted", externalSessionId: this.externalSessionId };
        }

        // P2-7: respect per-turn input.systemInstructions when provided
        const promptParts: string[] = [];
        if (input.systemInstructions?.trim()) promptParts.push(input.systemInstructions.trim());
        if (input.handoff?.summary) promptParts.push(`[Context Handoff]\n${input.handoff.summary}`);
        promptParts.push(input.prompt);
        const payload = prepareUserPayload(
            promptParts.filter(Boolean).join("\n\n"),
            input.attachments,
        );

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
                streamedText: false,
                streamedThinking: false,
                emittedAnyText: false,
                activeTools: new Map(),
                planTracker: new ClaudePlanTracker(),
                settled: false,
            };
            this.activeTurn = turn;

            sink.onStartupPhase?.("waiting_model");
            if (!this.writeStdin(formatClaudeUserMessage(payload.text, payload.images))) {
                this.finishTurn(turn, "failed", "Claude stdin is not writable");
            }
        });
    }

    async steer(input: TurnDispatchInput): Promise<{ accepted: boolean }> {
        if (input.attachments && input.attachments.length > 0) return { accepted: false };
        const turn = this.activeTurn;
        const text = input.prompt.trim();
        if (!turn || turn.settled || turn.abortCtrl.signal.aborted || !text || this.exited) {
            return { accepted: false };
        }
        // Defer onSteerApplied until the next post-steer assistant message/block begins
        if (!this.writeStdin(formatClaudeUserMessage(text))) {
            return { accepted: false };
        }
        turn.pendingSteerBoundary = true;
        return { accepted: true };
    }

    async interrupt(): Promise<void> {
        const turn = this.activeTurn;
        if (turn && !turn.abortCtrl.signal.aborted) {
            turn.abortCtrl.abort(new Error("Interrupted"));
        }
        if (this.exited || this.closed) return;
        const reqId = `interrupt-${this.controlSeq++}`;
        if (turn) turn.interruptReqId = reqId;
        this.writeStdin(formatClaudeControlRequest(reqId, { subtype: "interrupt" }));
        if (turn && !turn.settled) {
            const timer = setTimeout(() => this.finishTurn(turn, "aborted"), 2_500);
            timer.unref?.();
        }
    }

    async setConfig(patch: {
        readonly model?: string;
        readonly reasoningEffort?: ReasoningEffort;
        readonly approvalProfile?: ApprovalProfile;
    }): Promise<void> {
        if (this.closed || this.exited) return;
        if (patch.model !== undefined && patch.model !== this.model) {
            this.model = patch.model;
            this.writeStdin(
                formatClaudeControlRequest(`cfg-${this.controlSeq++}`, {
                    subtype: "set_model",
                    model: patch.model,
                }),
            );
        }
        if (patch.reasoningEffort !== undefined) this.reasoningEffort = patch.reasoningEffort;
        if (patch.approvalProfile !== undefined && patch.approvalProfile !== this.approvalProfile) {
            this.approvalProfile = patch.approvalProfile;
            const pMode = mapPermissionMode(patch.approvalProfile, this.options.executionMode);
            if (pMode) {
                this.writeStdin(
                    formatClaudeControlRequest(`cfg-${this.controlSeq++}`, {
                        subtype: "set_permission_mode",
                        mode: pMode,
                    }),
                );
            }
        }
    }

    async compact(signal: AbortSignal): Promise<{ summary?: string; resetSession?: boolean }> {
        if (this.closed || this.exited || this.activeTurn || signal.aborted) return {};
        return new Promise((resolve) => {
            let text = "";
            let streamed = false;
            let done = false;
            const finish = (summary?: string) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                signal.removeEventListener("abort", onAbort);
                this.activeCompact = undefined;
                resolve(summary ? { summary } : {});
            };
            const onAbort = () => finish(undefined);
            const timer = setTimeout(() => finish(undefined), 90_000);
            timer.unref?.();
            signal.addEventListener("abort", onAbort, { once: true });

            // P2-1: register onExit hook so process exit resolves compact immediately
            this.activeCompact = {
                onExit: () => finish(undefined),
                onLine: (line) => {
                    const ev = parseClaudeStreamLine(line, this.model);
                    if (!ev) return;
                    if (ev.kind === "stream_delta" && ev.deltaType === "text") {
                        streamed = true;
                        text += ev.delta;
                    } else if (ev.kind === "assistant" && !streamed) {
                        text += ev.blocks.map((b) => (b.kind === "text" ? b.text : "")).join("");
                    } else if (ev.kind === "result") {
                        finish(
                            ev.isError ? undefined : (text || ev.resultText)?.trim() || undefined,
                        );
                    }
                },
            };
            if (!this.writeStdin(formatClaudeUserMessage("/compact"))) finish(undefined);
        });
    }

    async fork(): Promise<{ externalSessionId: string } | undefined> {
        const sid = this.externalSessionId;
        if (!sid || this.closed) return undefined;
        const command = this.options.instanceConfig.command?.trim() || "claude";
        const managed = await hasClaudeManagedMcpConfig();
        const child = spawnProcessGroup({
            command,
            args: [
                ...PROBE_ARGS,
                "--resume",
                sid,
                "--fork-session",
                ...(managed ? [] : ["--strict-mcp-config"]),
            ],
            cwd: this.options.cwd || process.cwd(),
            env: buildProbeEnv(this.env),
        });
        return new Promise((resolve) => {
            let buf = "";
            let settled = false;
            const done = (nextId?: string) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                void killProcessGroup(child);
                resolve(nextId && nextId !== sid ? { externalSessionId: nextId } : undefined);
            };
            const timer = setTimeout(() => done(undefined), 15_000);
            timer.unref?.();
            child.stdout.setEncoding("utf8");
            child.stdout.on("data", (chunk: string) => {
                buf += chunk;
                let idx = buf.indexOf("\n");
                while (idx !== -1) {
                    const ev = parseClaudeStreamLine(buf.slice(0, idx), this.model);
                    buf = buf.slice(idx + 1);
                    if (ev?.kind === "init" && ev.sessionId && ev.sessionId !== sid)
                        return done(ev.sessionId);
                    if (ev?.kind === "control_response" && ev.requestId === "fork-init-1") {
                        const next = ev.response
                            ? pickString(ev.response, "session_id", "sessionId")
                            : undefined;
                        if (next && next !== sid) return done(next);
                        if (ev.subtype === "error") return done(undefined);
                        child.stdin.end();
                    }
                    if (ev?.kind === "result") return done(ev.isError ? undefined : ev.sessionId);
                    idx = buf.indexOf("\n");
                }
            });
            child.once("error", () => done(undefined));
            child.once("close", () => done(undefined));
            try {
                child.stdin.write(
                    formatClaudeControlRequest("fork-init-1", { subtype: "initialize" }),
                );
            } catch {
                done(undefined);
            }
        });
    }

    watchNativeSubagents(onSnapshot: (nodes: readonly NativeSubagentSnapshot[]) => void): {
        stop(): void;
    } {
        return this.subagents.subscribe(onSnapshot);
    }

    async readNativeSubagentTranscript(
        externalId: string,
        opts: { readonly limit?: number; readonly signal?: AbortSignal },
    ): Promise<readonly StepItem[]> {
        return readClaudeSubagentTranscript({
            externalId,
            cwd: this.options.cwd || process.cwd(),
            externalSessionId: this.externalSessionId,
            claudeConfigDir: this.env.CLAUDE_CONFIG_DIR,
            limit: opts.limit,
            signal: opts.signal,
        });
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.activeCompact?.onExit();
        if (this.activeTurn) this.finishTurn(this.activeTurn, "aborted");
        try {
            this.child.stdin.end();
        } catch {
            // ignore
        }
        await killProcessGroup(this.child);
        if (this.mcpDir)
            await rm(this.mcpDir, { recursive: true, force: true }).catch(() => undefined);
    }

    private finishTurn(turn: ActiveTurn, status: TurnOutcome["status"], error?: string): void {
        if (turn.settled) return;
        turn.settled = true;
        turn.cleanupAbort();
        if (!turn.abortCtrl.signal.aborted) turn.abortCtrl.abort();
        if (this.activeTurn === turn) this.activeTurn = undefined;
        turn.resolve({
            status,
            externalSessionId: this.externalSessionId,
            ...(turn.usage ? { usage: turn.usage } : {}),
            timing: turn.timing.finish(),
            ...(error ? { error } : {}),
        });
    }

    private writeStdin(payload: string): boolean {
        if (
            this.closed ||
            this.exited ||
            this.child.stdin.destroyed ||
            !this.child.stdin.writable
        ) {
            return false;
        }
        try {
            this.child.stdin.write(payload);
            return true;
        } catch {
            return false;
        }
    }

    private onStdoutData(chunk: string): void {
        this.stdoutBuf += chunk;
        let idx = this.stdoutBuf.indexOf("\n");
        while (idx !== -1) {
            const line = this.stdoutBuf.slice(0, idx);
            this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
            if (line.trim().length > 0) this.handleLine(line);
            idx = this.stdoutBuf.indexOf("\n");
        }
    }

    private onProcessExit(code: number | null, sig: NodeJS.Signals | null, err?: Error): void {
        this.exited = true;
        this.activeCompact?.onExit();
        const turn = this.activeTurn;
        if (!turn || turn.settled) return;
        if (turn.abortCtrl.signal.aborted) {
            this.finishTurn(turn, "aborted");
            return;
        }
        const stderr = this.getStderrTail().trim();
        const detail =
            err?.message ??
            (stderr
                ? `Claude exited (code=${code ?? "null"}, signal=${sig ?? "null"}): ${stderr.slice(-500)}`
                : `Claude exited (code=${code ?? "null"}, signal=${sig ?? "null"})`);
        this.finishTurn(turn, "failed", detail);
    }

    private flushSteerBoundary(turn: ActiveTurn): void {
        if (!turn.pendingSteerBoundary) return;
        turn.pendingSteerBoundary = false;
        turn.segmentIndex += 1;
        turn.sink.onSteerApplied?.(turn.segmentIndex);
    }

    private handleLine(line: string): void {
        this.subagents.observeLine(line);
        if (this.activeCompact) {
            this.activeCompact.onLine(line);
            return;
        }
        const ev = parseClaudeStreamLine(line, this.model);
        const turn = this.activeTurn;
        if (!ev || !turn || turn.settled) return;

        if (ev.kind === "init") {
            if (ev.model) this.model = ev.model;
            if (ev.sessionId && ev.sessionId !== this.externalSessionId) {
                this.externalSessionId = ev.sessionId;
                turn.sink.onExternalSessionId?.(ev.sessionId);
            }
            return;
        }

        if (ev.kind === "stream_delta") {
            if (!turn.streamedText && !turn.streamedThinking) this.flushSteerBoundary(turn);
            turn.timing.onDelta();
            if (ev.deltaType === "text") {
                turn.streamedText = true;
                turn.emittedAnyText = true;
                turn.sink.onTextDelta(ev.delta, turn.segmentIndex);
            } else {
                turn.streamedThinking = true;
                turn.sink.onReasoningDelta?.(ev.delta);
            }
            return;
        }

        if (ev.kind === "stream_usage") {
            if (ev.phase === "message_start") this.flushSteerBoundary(turn);
            const prev = turn.stepUsage;
            const cached = ev.hasInputTokens ? ev.usage.cachedTokens : prev?.cachedTokens;
            turn.stepUsage =
                ev.phase === "message_start"
                    ? ev.usage
                    : {
                          inputTokens: ev.hasInputTokens
                              ? ev.usage.inputTokens
                              : (prev?.inputTokens ?? ev.usage.inputTokens),
                          outputTokens: ev.usage.outputTokens,
                          ...(cached !== undefined ? { cachedTokens: cached } : {}),
                      };
            turn.usage = turn.stepUsage;
            turn.sink.onUsage?.(turn.usage);
            return;
        }

        if (ev.kind === "assistant") {
            if (!turn.streamedText && !turn.streamedThinking) this.flushSteerBoundary(turn);
            for (const b of ev.blocks) {
                if (b.kind === "tool_use") {
                    if (turn.activeTools.size === 0) turn.timing.onToolStart();
                    turn.activeTools.set(b.id, b.name);
                    this.subagents.registerAgentToolCall(b.id, b.name, b.input);
                    turn.sink.onToolCall({
                        callId: b.id,
                        toolName: b.name,
                        input: b.input,
                        status: "running",
                    });
                    const steps = turn.planTracker.applyToolUse(b);
                    if (steps) turn.sink.onPlanUpdate?.(steps);
                } else if (b.kind === "thinking" && !turn.streamedThinking && b.thinking) {
                    turn.sink.onReasoningDelta?.(b.thinking);
                } else if (b.kind === "text" && !turn.streamedText && b.text) {
                    turn.emittedAnyText = true;
                    turn.sink.onTextDelta(b.text, turn.segmentIndex);
                }
            }
            turn.streamedText = false;
            turn.streamedThinking = false;
            return;
        }

        if (ev.kind === "user") {
            for (const tr of ev.toolResults) {
                const toolName = turn.activeTools.get(tr.toolUseId) ?? "tool";
                turn.activeTools.delete(tr.toolUseId);
                if (turn.activeTools.size === 0) turn.timing.onToolEnd();
                const steps = turn.planTracker.applyToolResult(
                    tr.toolUseId,
                    tr.content,
                    tr.isError,
                );
                if (steps) turn.sink.onPlanUpdate?.(steps);
                this.subagents.markAgentToolEnded(tr.toolUseId, tr.isError, tr.content);
                const trunc = truncateOutputHeadTail(tr.content, 16_000);
                turn.sink.onToolResult({
                    callId: tr.toolUseId,
                    toolName,
                    output: trunc.text,
                    ...(trunc.truncated ? { truncated: true } : {}),
                    ...(trunc.artifactPath ? { artifactPath: trunc.artifactPath } : {}),
                    ...(tr.isError ? { isError: true } : {}),
                });
            }
            return;
        }

        if (ev.kind === "control_request") {
            void this.handleControlRequest(turn, ev);
            return;
        }

        if (ev.kind === "control_response") {
            if (
                turn.interruptReqId &&
                ev.requestId === turn.interruptReqId &&
                turn.abortCtrl.signal.aborted
            ) {
                this.finishTurn(turn, "aborted");
            }
            return;
        }

        if (ev.kind === "result") {
            if (ev.sessionId && ev.sessionId !== this.externalSessionId) {
                this.externalSessionId = ev.sessionId;
                turn.sink.onExternalSessionId?.(ev.sessionId);
            }
            if (ev.usage) {
                turn.usage = ev.contextWindow
                    ? { ...ev.usage, contextWindow: ev.contextWindow }
                    : ev.usage;
                turn.sink.onUsage?.(turn.usage);
            }
            if (!ev.isError && !turn.emittedAnyText && ev.resultText) {
                turn.sink.onTextDelta(ev.resultText, turn.segmentIndex);
            }
            // P1-2: always resolve cleanly on `result` (Claude emits one `result` when absorbing mid-turn steers)
            const status = turn.abortCtrl.signal.aborted
                ? "aborted"
                : ev.isError
                  ? "failed"
                  : "completed";
            this.finishTurn(turn, status, ev.isError ? ev.errorMessage : undefined);
        }
    }

    private async handleControlRequest(turn: ActiveTurn, req: ClaudeControlRequest): Promise<void> {
        if (turn.settled || turn.abortCtrl.signal.aborted) return;
        const reply = (
            decision: "allow" | "deny" | "allow_session" | "allow_project",
            updatedInput: JsonValue = req.input,
            denyMsg?: string,
        ) => {
            if (turn.settled || turn.abortCtrl.signal.aborted) return;
            this.writeStdin(
                formatClaudeControlResponse(
                    req.requestId,
                    decision,
                    updatedInput,
                    req.permissionSuggestions,
                    denyMsg,
                ),
            );
        };

        if (
            this.options.executionMode === "devshell-strict" &&
            CLAUDE_STRICT_DISALLOWED.has(req.toolName)
        ) {
            return reply("deny", req.input, STRICT_DENY_MSG);
        }

        if (req.toolName === "AskUserQuestion") {
            const questions = extractAskUserQuestions(req.input, req.summary);
            const res = await raceInteraction(
                turn.sink.requestInteraction,
                { kind: "question", title: req.summary, questions },
                turn.abortCtrl.signal,
            );
            if (!res || res.decision === "deny")
                return reply("deny", req.input, "User cancelled interactive question.");
            const answers: Record<string, string> = {};
            for (const q of questions) {
                const rawAns = res.answers?.[q.id] ?? res.answers?.[q.question];
                const joined = Array.isArray(rawAns)
                    ? rawAns.join(", ")
                    : typeof rawAns === "string"
                      ? rawAns
                      : undefined;
                const val = joined || res.text || "";
                if (val) answers[q.question] = val;
            }
            const base = isRecord(req.input) ? req.input : {};
            return reply("allow", toJsonValue({ ...base, answers }) ?? {});
        }

        const isBridge = req.toolName.startsWith("mcp__devshell-harness__");
        if (
            isBridge ||
            (this.approvalProfile === "auto" &&
                (this.options.executionMode !== "devshell-strict" ||
                    (CLAUDE_STRICT_TOOLS as readonly string[]).includes(req.toolName)))
        ) {
            return reply("allow");
        }

        const res = await raceInteraction(
            turn.sink.requestInteraction,
            { kind: "approval", toolName: req.toolName, toolInput: req.input, title: req.summary },
            turn.abortCtrl.signal,
        );
        reply(res?.decision ?? "deny");
    }
}
