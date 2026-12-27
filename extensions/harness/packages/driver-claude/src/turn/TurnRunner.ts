import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import { WarmClaudeProcessHandle, writableStdin } from "../process/WarmHandle.js";
import { CLAUDE_STRICT_WEB_TOOLS } from "../protocol/ControlProbe.js";
import { ClaudePlanTracker } from "../protocol/PlanTracker.js";
import * as SJ from "../protocol/StreamJson.js";
import * as AU from "./AskUserAdapter.js";

const STRICT_DISALLOWED = new Set(
    "Bash Edit Write Read MultiEdit NotebookEdit Glob Grep Agent Task".split(" "),
);
const STRICT_HELPERS = new Set(["Skill", "ToolSearch", "TodoWrite"]);
const STRICT_DENY_MSG =
    "Local filesystem/shell built-in tools are disabled in Full DevShell mode. Use mcp__devshell-harness__ds_* tools instead.";
const RATE_LIMIT_ERR_RE =
    /\b429\b|rate[\s_-]?limit|too many requests|overloaded|usage[\s_-]?limit|limit reached/iu;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/u;

export interface TurnRunnerConfig {
    handle: WarmClaudeProcessHandle;
    context: Core.DriverTurnContext;
    fingerprint: string;
    executionMode: C.ExecutionMode;
    approvalProfile: C.ApprovalProfile;
    mcpBridge?: Core.DriverMcpInjection;
    hasApiKey: boolean;
    abortGraceMs: number;
    activeTurns: Map<string, ClaudeTurnRunner>;
    warmPool: Core.WarmProcessPool<WarmClaudeProcessHandle>;
}

export class ClaudeTurnRunner {
    private extSid?: string;
    private text = "";
    private usage?: C.TokenUsage;
    private stepUsage?: C.TokenUsage;
    private rlReset?: string;
    private lastRlReset?: string;
    private resultErr?: string;
    private spawnErr?: Error;
    private gotResult = false;
    private settled = false;
    private aborted = false;
    private stdinClosed = false;
    private pendingSteers = 0;
    private abortTimer?: ReturnType<typeof setTimeout>;
    private seq = { assistant: 0, thinking: 0 };
    private itemId: { assistant?: string; thinking?: string } = {};
    private streamed = { assistant: false, thinking: false };
    private readonly emittedTools = new Set<string>();
    private readonly toolStarts = new Map<string, number>();
    private readonly progressText = new Map<string, string>();
    private readonly planTracker = new ClaudePlanTracker();
    private readonly rateLimits = new Map<string, C.UsageQuotaWindow>();
    private readonly pendingControls = new Set<Promise<void>>();
    private readonly approvalCtrl = new AbortController();
    private readonly interruptId: string;
    private readonly onAbort = () => this.abort();
    private resolveTurn!: (result: Core.DriverTurnResult) => void;

    constructor(private readonly cfg: TurnRunnerConfig) {
        this.extSid = cfg.context.thread.externalSessionId ?? cfg.handle.sessionId;
        this.interruptId = `interrupt-${cfg.context.turnId}`;
    }

    run(payload: {
        text: string;
        images: readonly SJ.ClaudeUserImageBlock[];
    }): Promise<Core.DriverTurnResult> {
        const { handle, context, activeTurns } = this.cfg;
        return new Promise((resolve) => {
            this.resolveTurn = resolve;
            activeTurns.set(context.thread.id, this);
            context.signal.addEventListener("abort", this.onAbort, { once: true });
            handle.attachTurn(
                (line) => this.handleLine(line),
                (code, sig, err) => {
                    if (err) this.spawnErr = err;
                    this.finish(code, sig, false);
                },
            );
            if (context.signal.aborted) {
                this.abort();
                return this.finish(null, null, false);
            }
            try {
                const stdin = writableStdin(handle.child);
                if (!stdin) throw new Error("Claude child process stdin is not writable");
                stdin.write(SJ.formatClaudeUserMessage(payload.text, payload.images));
            } catch (err) {
                this.spawnErr = err instanceof Error ? err : new Error(String(err));
                this.finish(null, null, false);
            }
        });
    }

    steer(message: string): boolean {
        if (this.aborted || this.settled) return false;
        this.pendingSteers += 1;
        if (this.writeStdin(SJ.formatClaudeUserMessage(message))) return true;
        this.pendingSteers = Math.max(0, this.pendingSteers - 1);
        return false;
    }

    abort(): void {
        if (this.aborted) return;
        this.aborted = true;
        if (!this.approvalCtrl.signal.aborted)
            this.approvalCtrl.abort(this.cfg.context.signal.reason);
        if (this.settled || this.cfg.handle.hasExited) return;
        const after = (fn: () => void) => {
            clearTimeout(this.abortTimer);
            this.abortTimer = setTimeout(fn, this.cfg.abortGraceMs);
            this.abortTimer.unref?.();
        };
        const escalate = () => {
            if (this.settled || this.cfg.handle.hasExited) return;
            try {
                this.cfg.handle.child.kill("SIGINT");
            } catch {}
            after(() => {
                if (!this.settled && !this.cfg.handle.hasExited)
                    Core.terminateChildProcess(this.cfg.handle.child, this.cfg.abortGraceMs);
            });
        };
        if (
            !this.writeStdin(
                SJ.formatClaudeControlRequest(this.interruptId, { subtype: "interrupt" }),
            )
        )
            return escalate();
        after(escalate);
    }

    private isInactive = () =>
        this.aborted ||
        this.settled ||
        this.cfg.handle.hasExited ||
        this.approvalCtrl.signal.aborted;

    private writeStdin = (payload: string): boolean => {
        const stdin = !this.stdinClosed ? writableStdin(this.cfg.handle.child) : undefined;
        if (!stdin) return false;
        try {
            stdin.write(payload);
            return true;
        } catch {
            return false;
        }
    };

    private closeStdin(): void {
        this.stdinClosed = true;
        try {
            writableStdin(this.cfg.handle.child)?.end();
        } catch {}
    }

    private finish(code: number | null, signal: NodeJS.Signals | null, tryPool: boolean): void {
        if (this.settled || (tryPool && !this.aborted && this.pendingSteers > 0)) return;
        const { handle, context, fingerprint, warmPool, activeTurns } = this.cfg;
        const canPool =
            tryPool &&
            !this.aborted &&
            !context.signal.aborted &&
            !this.resultErr &&
            !this.spawnErr &&
            handle.isAlive();
        this.settled = true;
        if (!canPool) this.stdinClosed = true;
        clearTimeout(this.abortTimer);
        this.abortTimer = undefined;
        if (!this.approvalCtrl.signal.aborted) this.approvalCtrl.abort();
        context.signal.removeEventListener("abort", this.onAbort);
        if (activeTurns.get(context.thread.id) === this) activeTurns.delete(context.thread.id);
        handle.detachTurn();

        const base = {
            assistantText: this.text || undefined,
            externalSessionId: this.extSid,
            tokenUsage: this.usage,
            ...Core.compactObj({ rateLimitResetAt: this.rlReset }),
        };
        if (canPool) {
            warmPool.release(context.thread.id, fingerprint, handle);
            return this.resolveTurn({ status: "completed", ...base });
        }
        const errMsg =
            this.spawnErr?.message ??
            this.resultErr ??
            (!this.gotResult && ((code !== null && code !== 0) || (code === null && signal))
                ? Core.formatChildExit("Claude process", handle.lastStderr, code, signal)
                : undefined);
        const result: Core.DriverTurnResult =
            this.aborted || context.signal.aborted
                ? { status: "aborted", ...base }
                : errMsg
                  ? { status: "failed", error: errMsg, ...base }
                  : { status: "completed", ...base };
        void handle.close().finally(() => this.resolveTurn(result));
    }

    private syncSessionId(sid?: string): void {
        if (!sid) return;
        this.cfg.handle.sessionId = sid;
        if (sid !== this.extSid) {
            this.extSid = sid;
            this.cfg.context.emit({ type: "external_session", externalSessionId: sid });
        }
    }

    private emitDelta(kind: "assistant" | "thinking", delta: string): void {
        if (kind === "assistant")
            this.text = AU.appendSegment(this.text, delta, !this.itemId.assistant);
        const itemId = (this.itemId[kind] ??=
            `${this.cfg.context.turnId}:${kind}:${++this.seq[kind]}`);
        this.cfg.context.emit({
            type: kind === "assistant" ? "assistant_delta" : "thinking_delta",
            itemId,
            delta,
        });
    }

    private handleControlRequest(parsed: SJ.ClaudeControlRequestEvent): void {
        if (this.isInactive()) return;
        const { executionMode, approvalProfile, mcpBridge, context } = this.cfg;
        const { requestId, toolName, input, summary, permissionSuggestions } = parsed;
        const reply = (
            dec: C.ApprovalDecision,
            upd: C.JsonValue = input,
            deny?: string,
            sugg?: readonly C.JsonValue[],
        ) => this.writeStdin(SJ.formatClaudeControlResponse(requestId, dec, upd, sugg, deny));
        const track = (task: Promise<void>) => {
            this.pendingControls.add(task);
            void task.finally(() => this.pendingControls.delete(task));
        };

        if (executionMode === "devshell-strict" && STRICT_DISALLOWED.has(toolName))
            return void reply("deny", input, STRICT_DENY_MSG);
        if (toolName === "AskUserQuestion") {
            if (!context.requestUserInput) return void reply("deny", input, AU.ASK_CANCELLED_MSG);
            return track(
                AU.runAskUserQuestions(parsed, context.requestUserInput, this.isInactive, reply),
            );
        }
        const isMcp =
            toolName.startsWith("mcp__devshell-harness__") ||
            Boolean(mcpBridge && toolName.startsWith(`mcp__${mcpBridge.serverName}__`));
        const isHelper =
            STRICT_HELPERS.has(toolName) ||
            (CLAUDE_STRICT_WEB_TOOLS.includes(toolName) &&
                (executionMode !== "devshell-strict" || context.strictKeepWebSearch !== false));
        if (isMcp || (approvalProfile === "full-auto" && isHelper)) return void reply("approve");

        track(
            context
                .requestApproval({
                    source: "driver",
                    toolName,
                    summary,
                    input,
                    signal: this.approvalCtrl.signal,
                })
                .catch((): C.ApprovalDecision => "deny")
                .then((d) => {
                    if (!this.isInactive()) reply(d, input, undefined, permissionSuggestions);
                }),
        );
    }

    private handleLine(line: string): void {
        const { context, mcpBridge, handle } = this.cfg;
        const p = SJ.parseClaudeStreamLine(line, handle.activeModel);
        if (!p) return;
        const { emit } = context;
        const emitUsage = (u: C.TokenUsage, emitStep = true) => {
            const ttl = this.cfg.hasApiKey ? 300_000 : 3_600_000;
            const exp =
                (u.cacheCreationTokens ?? 0) > 0 ||
                (context.refreshPromptCacheTtlOnRead === true && (u.cachedTokens ?? 0) > 0)
                    ? new Date(Date.now() + ttl).toISOString()
                    : undefined;
            this.usage = { ...u, ...Core.compactObj({ promptCacheExpiresAt: exp }) };
            if (emitStep) emit({ type: "token_usage", ...this.usage });
        };
        const resetMsg = () => {
            this.streamed = { assistant: false, thinking: false };
            this.itemId = {};
        };

        if (p.kind === "init") {
            if (p.model) handle.activeModel = p.model;
            this.syncSessionId(p.sessionId);
            if (p.slashCommands?.length)
                emit({ type: "available_commands", commands: p.slashCommands });
        } else if (p.kind === "stream_delta") {
            const k = p.deltaType === "text" ? "assistant" : "thinking";
            this.streamed[k] = true;
            this.emitDelta(k, p.delta);
        } else if (p.kind === "stream_usage") {
            const { usage: u, hasInputTokens: hi } = p;
            const prev = this.stepUsage;
            this.stepUsage =
                p.phase === "message_start"
                    ? u
                    : {
                          inputTokens: hi ? u.inputTokens : (prev?.inputTokens ?? u.inputTokens),
                          outputTokens: u.outputTokens,
                          ...Core.compactObj({
                              cachedTokens: (hi ? u.cachedTokens : undefined) ?? prev?.cachedTokens,
                              cacheCreationTokens:
                                  (hi ? u.cacheCreationTokens : undefined) ??
                                  prev?.cacheCreationTokens,
                          }),
                      };
            emitUsage(this.stepUsage);
        } else if (p.kind === "assistant") {
            for (const b of p.blocks) {
                if (b.kind === "tool_use" && !this.emittedTools.has(b.id)) {
                    this.emittedTools.add(b.id);
                    this.toolStarts.set(b.id, Date.now());
                    emit({
                        type: "tool_start",
                        callId: b.id,
                        ...AU.formatClaudeToolStart(b, mcpBridge),
                    });
                    const steps = this.planTracker.applyToolUse(b);
                    if (steps) emit({ type: "plan_updated", steps });
                } else if (b.kind === "thinking" && !this.streamed.thinking && b.thinking)
                    this.emitDelta("thinking", b.thinking);
                else if (b.kind === "text" && !this.streamed.assistant && b.text)
                    this.emitDelta("assistant", b.text);
            }
            resetMsg();
        } else if (p.kind === "tool_progress") {
            const prev = this.progressText.get(p.toolUseId) ?? "";
            if (p.isCumulative && prev && (p.chunk === prev || prev.startsWith(p.chunk))) return;
            const isExt = Boolean(p.isCumulative && prev && p.chunk.startsWith(prev));
            this.progressText.set(p.toolUseId, isExt ? p.chunk : prev + p.chunk);
            emit({
                type: "tool_progress",
                callId: p.toolUseId,
                chunk: isExt ? p.chunk.slice(prev.length) : p.chunk,
            });
        } else if (p.kind === "user") {
            for (const tr of p.toolResults) {
                this.progressText.delete(tr.toolUseId);
                const steps = this.planTracker.applyToolResult(
                    tr.toolUseId,
                    tr.content,
                    tr.isError,
                );
                if (steps) emit({ type: "plan_updated", steps });
                const started = this.toolStarts.get(tr.toolUseId);
                this.toolStarts.delete(tr.toolUseId);
                emit({
                    type: "tool_end",
                    callId: tr.toolUseId,
                    durationMs:
                        started !== undefined ? Math.max(0, Date.now() - started) : undefined,
                    ...(tr.isError
                        ? { error: tr.content || "Tool execution failed" }
                        : { output: tr.content }),
                });
            }
        } else if (p.kind === "rate_limit_event") {
            this.rateLimits.set(p.window.id, p.window);
            if (p.window.resetsAt) {
                this.lastRlReset = p.window.resetsAt;
                if (p.status === "rejected" || p.window.usedPercent >= 100)
                    this.rlReset = p.window.resetsAt;
            }
            emit({
                type: "rate_limit_update",
                limits: {
                    checkedAt: new Date().toISOString(),
                    windows: [...this.rateLimits.values()],
                    source: "passive_stream",
                    ...Core.compactObj({
                        message:
                            p.status && p.status !== "allowed"
                                ? `Rate limit status: ${p.status}`
                                : undefined,
                    }),
                },
            });
        } else if (p.kind === "control_response") {
            if (p.requestId === this.interruptId && this.aborted) this.closeStdin();
        } else if (p.kind === "result") {
            this.gotResult = true;
            this.syncSessionId(p.sessionId);
            if (p.contextWindow !== undefined)
                emit({ type: "driver_metadata_discovered", contextWindow: p.contextWindow });
            if (p.usage) emitUsage(p.usage, !this.stepUsage);
            if (p.isError) {
                this.resultErr = p.errorMessage ?? "Claude turn failed";
                if (RATE_LIMIT_ERR_RE.test(this.resultErr))
                    this.rlReset ??= ISO_TS_RE.exec(this.resultErr)?.[0] ?? this.lastRlReset;
            } else if (!this.text && p.resultText) this.emitDelta("assistant", p.resultText);
            if (!this.aborted && this.pendingSteers > 0) {
                this.pendingSteers -= 1;
                resetMsg();
            } else if (this.aborted) {
                this.closeStdin();
                this.finish(null, null, false);
            } else if (!this.pendingControls.size || handle.hasExited) {
                queueMicrotask(() => this.finish(null, null, true));
            } else {
                const abortP = new Promise<void>((r) =>
                    this.approvalCtrl.signal.aborted
                        ? r()
                        : this.approvalCtrl.signal.addEventListener("abort", () => r(), {
                              once: true,
                          }),
                );
                void Promise.race([Promise.allSettled([...this.pendingControls]), abortP]).then(
                    () => this.finish(null, null, true),
                );
            }
        } else if (p.kind === "control_request") this.handleControlRequest(p);
        else if (p.kind === "thread_title_updated")
            emit({ type: "thread_title_updated", title: p.title });
    }
}
