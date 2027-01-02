import { createInterface } from "node:readline";

import type {
    ApprovalProfile,
    ReasoningEffort,
    TokenUsage,
} from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asNumber,
    asString,
    attachStderrTail,
    DriverError,
    isRecord,
    killProcessGroup,
    type ManagedProcess,
    normalizeDriverError,
    pickRecord,
    pickString,
    spawnProcessGroup,
    toJsonValue,
    truncateOutputHeadTail,
    TurnTimingTracker,
    type DriverEventSink,
    type DriverOpenOptions,
    type HarnessHandle,
    type TurnDispatchInput,
    type TurnOutcome,
} from "@portable-devshell/harness-driver-core";

import {
    buildPiImages,
    formatPiToolResult,
    parsePiMessageUsage,
    splitPiModelId,
} from "./PiProtocol.js";

interface PendingRpc {
    readonly command: string;
    readonly resolve: (data: unknown) => void;
    readonly reject: (err: Error) => void;
    readonly timer?: NodeJS.Timeout;
}

interface ActiveTurn {
    readonly sink: DriverEventSink;
    readonly abortCtrl: AbortController;
    readonly timing: TurnTimingTracker;
    readonly resolveDone: (outcome: { aborted: boolean; error?: string }) => void;
    readonly activeTools: Map<string, string>;
    segmentIndex: number;
    usage?: TokenUsage;
    lastAssistantError?: string;
    settled: boolean;
}

const ABORT_SETTLE_TIMEOUT_MS = 3_000;

export class PiHandle implements HarnessHandle {
    readonly driverKind = "pi" as const;
    externalSessionId?: string;

    private readonly child: ManagedProcess;
    private readonly getStderrTail: () => string;
    private readonly pending = new Map<string, PendingRpc>();
    private nextReqId = 1;
    private contextWindow?: number;
    private model?: string;
    private reasoningEffort?: ReasoningEffort;
    private activeTurn?: ActiveTurn;
    private closed = false;

    private constructor(
        private readonly options: DriverOpenOptions,
        child: ManagedProcess,
    ) {
        this.child = child;
        this.model = options.model;
        this.reasoningEffort = options.reasoningEffort;
        this.externalSessionId = options.externalSessionId;
        this.getStderrTail = attachStderrTail(child.stderr);

        const rl = createInterface({ input: child.stdout });
        rl.on("line", (line) => this.handleLine(line));
        child.on("exit", (code, sig) => {
            const msg = `pi exited (${code !== null ? `code ${code}` : `signal ${sig ?? "unknown"}`})`;
            const err = new DriverError("driver.process_exited", msg);
            for (const p of this.pending.values()) {
                if (p.timer) clearTimeout(p.timer);
                p.reject(err);
            }
            this.pending.clear();
            if (this.activeTurn && !this.activeTurn.settled) {
                this.activeTurn.settled = true;
                this.activeTurn.resolveDone({
                    aborted: this.activeTurn.abortCtrl.signal.aborted,
                    error: msg,
                });
            }
        });
    }

    static async open(options: DriverOpenOptions): Promise<PiHandle> {
        const command = options.instanceConfig.command?.trim() || "pi";
        const env: Record<string, string | undefined> = {
            ...options.instanceConfig.env,
            ...options.env,
        };
        const args: string[] = ["--mode", "rpc", ...(options.instanceConfig.args ?? [])];

        if (options.externalSessionId) {
            args.push("--session", options.externalSessionId);
        }
        if (options.model?.trim()) {
            args.push("--model", options.model.trim());
        }
        if (options.reasoningEffort) {
            args.push("--thinking", options.reasoningEffort);
        }
        if (options.systemInstructions?.trim()) {
            args.push("--append-system-prompt", options.systemInstructions.trim());
        }
        if (options.executionMode === "devshell-strict") {
            args.push("--no-builtin-tools");
        }
        if (options.executionMode === "local-only") {
            args.push("--no-mcp");
        }

        const child = await (options.spawnProcess ?? spawnProcessGroup)({
            command,
            args,
            cwd: options.cwd || process.cwd(),
            env,
            signal: options.signal,
        });
        const handle = new PiHandle(options, child);
        try {
            const state = await handle.sendCommand("get_state", {}, 20_000, options.signal);
            if (isRecord(state)) {
                const sid = asString(state.sessionId);
                if (sid) handle.externalSessionId = sid;
                const modelObj = pickRecord(state, "model");
                const cw = modelObj ? asNumber(modelObj.contextWindow) : undefined;
                if (cw && cw > 0) handle.contextWindow = Math.floor(cw);
            }
            return handle;
        } catch (err) {
            await handle.close().catch(() => undefined);
            throw err;
        }
    }

    private sendCommand(
        type: string,
        payload: Record<string, unknown> = {},
        timeoutMs = 20_000,
        signal?: AbortSignal,
    ): Promise<unknown> {
        if (this.closed || this.child.exitCode !== null || !this.child.stdin.writable) {
            return Promise.reject(new DriverError("driver.process_exited", "pi process is closed"));
        }
        const id = `pi_${this.nextReqId++}`;
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                this.pending.delete(id);
                if (timer) clearTimeout(timer);
                reject(new DriverError("driver.aborted", `pi command "${type}" aborted`));
            };
            if (signal?.aborted) {
                onAbort();
                return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
            const timer =
                timeoutMs > 0
                    ? setTimeout(() => {
                          signal?.removeEventListener("abort", onAbort);
                          this.pending.delete(id);
                          reject(
                              new DriverError(
                                  "driver.timeout",
                                  `pi command "${type}" timed out after ${timeoutMs}ms`,
                              ),
                          );
                      }, timeoutMs)
                    : undefined;
            timer?.unref?.();
            this.pending.set(id, {
                command: type,
                resolve: (data) => {
                    signal?.removeEventListener("abort", onAbort);
                    if (timer) clearTimeout(timer);
                    resolve(data);
                },
                reject: (err) => {
                    signal?.removeEventListener("abort", onAbort);
                    if (timer) clearTimeout(timer);
                    reject(err);
                },
                timer,
            });
            try {
                this.child.stdin.write(`${JSON.stringify({ id, type, ...payload })}\n`);
            } catch (err) {
                this.pending.delete(id);
                signal?.removeEventListener("abort", onAbort);
                if (timer) clearTimeout(timer);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    private handleLine(line: string): void {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        let msg: unknown;
        try {
            msg = JSON.parse(trimmed);
        } catch {
            return;
        }
        if (!isRecord(msg)) return;
        const type = asString(msg.type);
        if (!type) return;

        if (type === "response") {
            const id = asString(msg.id);
            const pending = id ? this.pending.get(id) : undefined;
            if (!pending || !id) return;
            this.pending.delete(id);
            if (msg.success === true) {
                pending.resolve(msg.data);
            } else {
                const errText = asString(msg.error) ?? `pi command "${pending.command}" failed`;
                pending.reject(new DriverError("driver.protocol_error", errText));
            }
            return;
        }

        const turn = this.activeTurn;
        if (!turn || turn.settled) return;

        if (type === "message_update") {
            const ev = pickRecord(msg, "assistantMessageEvent");
            const evType = ev ? asString(ev.type) : undefined;
            if (evType === "text_delta") {
                const delta = asString(ev?.delta);
                if (delta) {
                    turn.timing.onDelta();
                    turn.sink.onTextDelta(delta, turn.segmentIndex);
                }
            } else if (evType === "thinking_delta") {
                const delta = asString(ev?.delta);
                if (delta) {
                    turn.timing.onDelta();
                    turn.sink.onReasoningDelta?.(delta);
                }
            }
            return;
        }

        if (type === "tool_execution_start") {
            const callId = asString(msg.toolCallId);
            const toolName = asString(msg.toolName) ?? "tool";
            if (!callId) return;
            if (turn.activeTools.size === 0) turn.timing.onToolStart();
            turn.activeTools.set(callId, toolName);
            turn.sink.onToolCall({
                callId,
                toolName,
                input: toJsonValue(msg.args) ?? {},
                status: "running",
            });
            return;
        }

        if (type === "tool_execution_end") {
            const callId = asString(msg.toolCallId);
            if (!callId) return;
            const toolName = turn.activeTools.get(callId) ?? asString(msg.toolName) ?? "tool";
            turn.activeTools.delete(callId);
            if (turn.activeTools.size === 0) turn.timing.onToolEnd();
            const rawOut = formatPiToolResult(msg.result);
            const trunc = rawOut !== undefined ? truncateOutputHeadTail(rawOut, 16_000) : undefined;
            turn.sink.onToolResult({
                callId,
                toolName,
                ...(trunc ? { output: trunc.text } : {}),
                ...(trunc?.truncated ? { truncated: true } : {}),
                ...(trunc?.artifactPath ? { artifactPath: trunc.artifactPath } : {}),
                ...(msg.isError === true ? { isError: true } : {}),
            });
            return;
        }

        if (type === "message_end") {
            const message = pickRecord(msg, "message");
            if (message && asString(message.role) === "assistant") {
                const usage = parsePiMessageUsage(message, this.contextWindow);
                if (usage) {
                    turn.usage = usage;
                    turn.sink.onUsage?.(usage);
                }
                const errText = asString(message.errorMessage);
                if (errText) turn.lastAssistantError = errText;
            }
            return;
        }

        if (type === "compaction_start") {
            turn.sink.onCompacting?.(true);
            return;
        }
        if (type === "compaction_end") {
            turn.sink.onCompacting?.(false);
            return;
        }

        if (type === "agent_settled") {
            turn.settled = true;
            turn.resolveDone({
                aborted: asBoolean(msg.aborted) ?? turn.abortCtrl.signal.aborted,
                error: turn.lastAssistantError,
            });
            return;
        }

        if (type === "agent_end" && msg.willRetry !== true) {
            // Pi emits agent_end right before agent_settled; settle if agent_settled isn't emitted.
            if (!turn.settled) {
                turn.settled = true;
                turn.resolveDone({
                    aborted: turn.abortCtrl.signal.aborted,
                    error: turn.lastAssistantError,
                });
            }
        }
    }

    async setConfig(patch: {
        readonly model?: string;
        readonly reasoningEffort?: ReasoningEffort;
        readonly approvalProfile?: ApprovalProfile;
    }): Promise<void> {
        if (this.closed || this.child.exitCode !== null) return;
        if (patch.model !== undefined && patch.model !== this.model) {
            this.model = patch.model;
            const { provider, modelId } = splitPiModelId(patch.model);
            if (provider) {
                const res = await this.sendCommand("set_model", { provider, modelId }).catch(
                    () => undefined,
                );
                if (isRecord(res)) {
                    const cw = asNumber(res.contextWindow);
                    if (cw && cw > 0) this.contextWindow = Math.floor(cw);
                }
            }
        }
        if (patch.reasoningEffort !== undefined && patch.reasoningEffort !== this.reasoningEffort) {
            this.reasoningEffort = patch.reasoningEffort;
            await this.sendCommand("set_thinking_level", { level: patch.reasoningEffort }).catch(
                () => undefined,
            );
        }
    }

    async send(
        input: TurnDispatchInput,
        sink: DriverEventSink,
        signal: AbortSignal,
    ): Promise<TurnOutcome> {
        const turnStartMs = Date.now();
        if (signal.aborted || this.closed || this.child.exitCode !== null) {
            return { status: "aborted", externalSessionId: this.externalSessionId };
        }
        if (this.externalSessionId) sink.onExternalSessionId?.(this.externalSessionId);

        const abortCtrl = new AbortController();
        let abortTimer: NodeJS.Timeout | undefined;
        let resolveDone!: (outcome: { aborted: boolean; error?: string }) => void;
        const donePromise = new Promise<{ aborted: boolean; error?: string }>((resolve) => {
            resolveDone = resolve;
        });

        const turn: ActiveTurn = {
            sink,
            abortCtrl,
            timing: new TurnTimingTracker(Date.now() - turnStartMs),
            resolveDone,
            activeTools: new Map(),
            segmentIndex: 0,
            settled: false,
        };
        this.activeTurn = turn;

        const onSignalAbort = () => {
            if (!abortCtrl.signal.aborted) abortCtrl.abort(signal.reason);
            void this.sendCommand("abort").catch(() => undefined);
            if (!abortTimer) {
                abortTimer = setTimeout(() => {
                    if (!turn.settled) {
                        turn.settled = true;
                        turn.resolveDone({ aborted: true });
                    }
                }, ABORT_SETTLE_TIMEOUT_MS);
                abortTimer.unref?.();
            }
        };
        signal.addEventListener("abort", onSignalAbort, { once: true });

        try {
            if (input.model !== undefined || input.reasoningEffort !== undefined) {
                await this.setConfig(input);
            }
            if (signal.aborted || abortCtrl.signal.aborted) {
                return { status: "aborted", externalSessionId: this.externalSessionId };
            }

            const { images, extraNotes } = buildPiImages(input.attachments);
            const parts: string[] = [];
            if (input.handoff?.summary) parts.push(`[Context Handoff]\n${input.handoff.summary}`);
            parts.push(input.prompt);
            if (extraNotes.length > 0) parts.push(extraNotes.join("\n"));

            sink.onStartupPhase?.("waiting_model");
            await this.sendCommand(
                "prompt",
                {
                    message: parts.filter(Boolean).join("\n\n"),
                    ...(images.length > 0 ? { images } : {}),
                },
                30_000,
                abortCtrl.signal,
            );

            const done = await donePromise;
            if (done.aborted || signal.aborted) {
                return {
                    status: "aborted",
                    externalSessionId: this.externalSessionId,
                    ...(turn.usage ? { usage: turn.usage } : {}),
                    timing: turn.timing.finish(),
                };
            }
            if (done.error) {
                return {
                    status: "failed",
                    externalSessionId: this.externalSessionId,
                    ...(turn.usage ? { usage: turn.usage } : {}),
                    timing: turn.timing.finish(),
                    error: done.error,
                };
            }
            return {
                status: "completed",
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
                ...(turn.usage ? { usage: turn.usage } : {}),
                timing: turn.timing.finish(),
                ...(!isAborted ? { error: errMsg } : {}),
            };
        } finally {
            if (abortTimer) clearTimeout(abortTimer);
            signal.removeEventListener("abort", onSignalAbort);
            if (this.activeTurn === turn) this.activeTurn = undefined;
        }
    }

    async steer(input: TurnDispatchInput): Promise<{ accepted: boolean }> {
        const turn = this.activeTurn;
        const text = input.prompt.trim();
        if (!turn || turn.settled || !text || this.closed || this.child.exitCode !== null) {
            return { accepted: false };
        }
        try {
            const { images } = buildPiImages(input.attachments);
            await this.sendCommand("steer", {
                message: text,
                ...(images.length > 0 ? { images } : {}),
            });
            turn.segmentIndex += 1;
            turn.sink.onSteerApplied?.(turn.segmentIndex);
            return { accepted: true };
        } catch {
            return { accepted: false };
        }
    }

    async interrupt(): Promise<void> {
        if (this.activeTurn && !this.activeTurn.abortCtrl.signal.aborted) {
            this.activeTurn.abortCtrl.abort(new Error("Interrupted"));
        }
        if (!this.closed && this.child.exitCode === null) {
            await this.sendCommand("abort", {}, 5_000).catch(() => undefined);
        }
    }

    async compact(signal: AbortSignal): Promise<{ summary?: string; resetSession?: boolean }> {
        if (this.activeTurn || this.closed || this.child.exitCode !== null || signal.aborted) {
            return {};
        }
        const res = await this.sendCommand("compact", {}, 90_000, signal).catch(() => undefined);
        const summary = isRecord(res) ? pickString(res, "summary") : undefined;
        return summary ? { summary } : {};
    }

    async fork(): Promise<{ externalSessionId: string } | undefined> {
        if (this.closed || this.child.exitCode !== null) return undefined;
        try {
            const res = await this.sendCommand("clone", {}, 15_000);
            if (isRecord(res) && res.cancelled === true) return undefined;
            const state = await this.sendCommand("get_state", {}, 10_000);
            const nextId = isRecord(state) ? asString(state.sessionId) : undefined;
            return nextId && nextId !== this.externalSessionId
                ? { externalSessionId: nextId }
                : undefined;
        } catch {
            return undefined;
        }
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        await this.interrupt().catch(() => undefined);
        try {
            this.child.stdin.end();
        } catch {
            // ignore
        }
        await killProcessGroup(this.child);
    }
}
