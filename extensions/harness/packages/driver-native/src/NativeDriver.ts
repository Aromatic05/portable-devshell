import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import * as E from "./ModelErrors.js";
import { AnthropicMessagesChannel } from "./channel/AnthropicChannel.js";
import { GoogleGeminiChannel } from "./channel/GoogleGeminiChannel.js";
import { OpenAiResponsesChannel } from "./channel/OpenAiChannel.js";
import type { CompiledMessage, FetchLike, ModelChannel } from "./channel/Types.js";
import {
    compileContext,
    deserializeReplayMetadata,
    serializeReplayMetadata,
    type AssistantStepReplayMetadata,
} from "./context/ContextCompiler.js";
import { buildNativeSystemPrompt } from "./context/SystemPrompt.js";
import { ASK_USER_TOOL_DESCRIPTOR, ASK_USER_TOOL_NAME } from "./loop/AskUserTool.js";
import {
    runCompaction,
    truncateLargestToolResults,
    type CompactConversationOptions,
    type CompactConversationResult,
} from "./loop/Compaction.js";
import {
    buildNativeModelDescriptors,
    defaultModelForInstance,
    findKnownContextWindow,
    isLocalBaseUrl,
    NATIVE_DRIVER_CAPABILITIES,
    NATIVE_MODES,
    NATIVE_REASONING_LEVELS,
    parseModelsResponse,
    resolveApiKey,
} from "./loop/ModelCatalog.js";
import {
    addStep,
    emitWarn,
    PLAN_MODE_READ_ONLY_TOOLS,
    READ_ONLY_TOOL_ACTIONS,
    runStepTools,
    snapUsage,
    streamStep,
    upsertCurrentUserMessage,
    type TurnState,
} from "./loop/StepRunner.js";
export interface NativeDriverOptions {
    channelFactory?: (instance: C.DriverInstanceConfig) => ModelChannel;
    env?: Readonly<Record<string, string | undefined>>;
    fetchImpl?: FetchLike;
    refreshTimeoutMs?: number;
    maxSteps?: number;
    maxCharBudget?: number;
    maxRetries?: number;
    retryBaseDelayMs?: number;
    idleTimeoutMs?: number;
    systemPrompt?: string;
    enableProgrammaticToolCalling?: boolean;
    requireApprovalForTools?: readonly string[] | ((tool: Core.DriverToolDescriptor) => boolean);
}
export class NativeDriver implements Core.EngineDriver {
    readonly kind = "native" as const;
    readonly capabilities: C.DriverCapabilities = NATIVE_DRIVER_CAPABILITIES;
    private readonly options: NativeDriverOptions;
    private readonly env: Readonly<Record<string, string | undefined>>;
    private readonly fetchImpl: FetchLike;
    private readonly refreshTimeoutMs: number;
    private readonly activeRuns = new Map<
        string,
        { steerQueue: string[]; abortController: AbortController }
    >();
    private readonly lastSeenHistory = new Map<string, readonly C.StepItem[]>();
    private readonly threadCompactions = new Map<
        string,
        { readonly summary: string; readonly compactedUpToSeq: number }
    >();
    private readonly threadReplayMeta = new Map<string, Map<string, AssistantStepReplayMetadata>>();
    constructor(options: NativeDriverOptions = {}) {
        this.options = options;
        this.env = options.env ?? process.env;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.refreshTimeoutMs = options.refreshTimeoutMs ?? 8_000;
    }
    async probe(instance: C.DriverInstanceConfig): Promise<Core.DriverHealthStatus> {
        const proto = instance.apiProtocol ?? "openai-responses";
        const descs = buildNativeModelDescriptors(instance);
        const apiKey = resolveApiKey(instance, this.env);
        const ep = instance.apiBaseUrl;
        const local = Boolean(ep && isLocalBaseUrl(ep));
        const [available, status, detail, auth]: [
            boolean,
            Core.DriverHealthStatus["status"],
            string,
            Core.DriverHealthStatus["auth"],
        ] = this.options.channelFactory
            ? [true, "ready", "Native custom model channel ready", undefined]
            : !apiKey && !ep
              ? [
                    false,
                    "error",
                    `Missing API credentials for native protocol "${proto}"`,
                    { status: "unauthenticated", label: proto },
                ]
              : !apiKey && ep
                ? [
                      true,
                      local ? "ready" : "warning",
                      `Native ${proto} ${local ? "local endpoint configured" : "endpoint configured without API key"}`,
                      {
                          status: local ? "unknown" : "unauthenticated",
                          label: proto,
                          endpoint: ep,
                      },
                  ]
                : [
                      true,
                      "ready",
                      `Native ${proto} channel configured`,
                      {
                          status: "authenticated",
                          label: proto,
                          ...Core.compactObj({ endpoint: ep }),
                      },
                  ];
        return {
            installed: true,
            available,
            status,
            detail,
            models: descs.map((d) => d.id),
            modelDescriptors: descs,
            modes: NATIVE_MODES,
            reasoningLevels: NATIVE_REASONING_LEVELS,
            commands: [],
            ...Core.compactObj({ auth }),
        };
    }
    async refreshModels(
        instance: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly C.ModelDescriptor[]> {
        const proto = instance.apiProtocol ?? "openai-responses";
        const fallback = buildNativeModelDescriptors(instance);
        if (signal?.aborted) return fallback;
        const clean = (
            instance.apiBaseUrl?.trim() ||
            (proto === "anthropic-messages"
                ? "https://api.anthropic.com"
                : proto === "google-gemini"
                  ? "https://generativelanguage.googleapis.com"
                  : "https://api.openai.com/v1")
        ).replace(/\/+$/u, "");
        const endpoints = !clean
            ? []
            : clean.endsWith("/models")
              ? [clean]
              : proto === "google-gemini"
                ? [`${clean}/v1beta/models`, `${clean}/v1/models`]
                : clean.endsWith("/v1")
                  ? [`${clean}/models`]
                  : [`${clean}/v1/models`, `${clean}/models`];
        const apiKey = resolveApiKey(instance, this.env);
        const headers: Record<string, string> = {
            accept: "application/json",
            ...(proto === "anthropic-messages"
                ? { "anthropic-version": "2023-06-01", ...(apiKey ? { "x-api-key": apiKey } : {}) }
                : proto === "google-gemini"
                  ? apiKey
                      ? { "x-goog-api-key": apiKey }
                      : {}
                  : apiKey
                    ? { authorization: `Bearer ${apiKey}` }
                    : {}),
        };
        for (const ep of endpoints) {
            if (signal?.aborted) return fallback;
            const timeout = AbortSignal.timeout(this.refreshTimeoutMs);
            const reqSig = signal ? AbortSignal.any([signal, timeout]) : timeout;
            try {
                const res = await this.fetchImpl(ep, { method: "GET", headers, signal: reqSig });
                if (!res.ok) {
                    void res.body?.cancel().catch(() => {});
                    continue;
                }
                const descs = parseModelsResponse(await res.json());
                if (descs.length) return descs;
            } catch {
                // Try next candidate.
            }
        }
        return fallback;
    }
    compactConversation(
        instance: C.DriverInstanceConfig,
        thread: C.ThreadRecord,
        signal?: AbortSignal,
        history?: readonly C.StepItem[],
    ): Promise<{ readonly compacted: boolean; readonly summary?: string }>;
    compactConversation(
        instance: C.DriverInstanceConfig,
        options: CompactConversationOptions,
    ): Promise<CompactConversationResult>;
    async compactConversation(
        instance: C.DriverInstanceConfig,
        optionsOrThread: CompactConversationOptions | C.ThreadRecord,
        signal?: AbortSignal,
        history?: readonly C.StepItem[],
    ): Promise<
        CompactConversationResult | { readonly compacted: boolean; readonly summary?: string }
    > {
        const deps = {
            hasChannelFactory: Boolean(this.options.channelFactory),
            env: this.env,
            resolveChannel: (inst: C.DriverInstanceConfig) => this.resolveChannel(inst),
        };
        if ("history" in optionsOrThread)
            return await runCompaction(instance, optionsOrThread, deps);
        const thread = optionsOrThread;
        const source = history ?? this.lastSeenHistory.get(thread.id);
        if (!source?.length) return { compacted: false };
        const existing = this.threadCompactions.get(thread.id);
        const cutoff = thread.compactedUpToSeq ?? existing?.compactedUpToSeq ?? 0;
        const uncompacted = cutoff > 0 ? source.filter((i) => i.seq > cutoff) : source;
        const previousSummary = thread.compactionSummary ?? existing?.summary;
        if (!uncompacted.length)
            return { compacted: true, ...Core.compactObj({ summary: previousSummary }) };
        const compacted = await runCompaction(
            instance,
            {
                history: uncompacted,
                model: thread.model,
                threadId: thread.id,
                previousSummary,
                signal,
            },
            deps,
        );
        this.threadCompactions.set(thread.id, {
            summary: compacted.summary,
            compactedUpToSeq: uncompacted[uncompacted.length - 1].seq,
        });
        return { compacted: true, summary: compacted.summary };
    }
    async generateText(
        instance: C.DriverInstanceConfig,
        prompt: string,
        systemPrompt?: string,
        signal?: AbortSignal,
    ) {
        const model = defaultModelForInstance(instance);
        if (
            signal?.aborted ||
            !model ||
            (!this.options.channelFactory &&
                !resolveApiKey(instance, this.env) &&
                !instance.apiBaseUrl)
        )
            return undefined;
        const sys = systemPrompt?.trim();
        const messages: CompiledMessage[] = [
            ...(sys ? [{ role: "system" as const, content: sys }] : []),
            { role: "user", content: prompt },
        ];
        try {
            let text = "";
            for await (const c of this.resolveChannel(instance).stream({
                model,
                messages,
                tools: [],
                reasoningEffort: "none",
                maxTokens: 256,
                signal: signal ?? new AbortController().signal,
            }))
                if (c.type === "text_delta") text += c.delta;
            return text.trim() || undefined;
        } catch {
            return undefined;
        }
    }
    async steer(threadId: string, message: string): Promise<boolean> {
        const active = this.activeRuns.get(threadId);
        const trimmed = message.trim();
        if (!active || !trimmed) return false;
        active.steerQueue.push(trimmed);
        return true;
    }
    async abort(threadId: string): Promise<void> {
        this.activeRuns.get(threadId)?.abortController.abort();
    }
    async rollbackConversation(
        _instance: C.DriverInstanceConfig,
        thread: C.ThreadRecord,
        _targetTurnId: string,
    ): Promise<boolean> {
        await this.abort(thread.id);
        this.threadCompactions.delete(thread.id);
        this.lastSeenHistory.delete(thread.id);
        this.threadReplayMeta.delete(thread.id);
        return true;
    }
    async dispose(): Promise<void> {
        this.activeRuns.forEach((a) => a.abortController.abort());
        this.activeRuns.clear();
        this.threadCompactions.clear();
        this.lastSeenHistory.clear();
        this.threadReplayMeta.clear();
    }
    async runTurn(
        instance: C.DriverInstanceConfig,
        ctx: Core.DriverTurnContext,
    ): Promise<Core.DriverTurnResult> {
        if (ctx.signal.aborted) return { status: "aborted" };
        const model = ctx.thread.model?.trim() || defaultModelForInstance(instance);
        if (!model) {
            return {
                status: "failed",
                error: `No model configured for native provider "${instance.name}" (${instance.id}). Select a model or configure one in provider settings.`,
            };
        }
        const runCtrl = new AbortController();
        const onAbort = () => runCtrl.abort(ctx.signal.reason);
        if (ctx.signal.aborted) runCtrl.abort(ctx.signal.reason);
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
        this.activeRuns.get(ctx.thread.id)?.abortController.abort();
        const activeRun = { steerQueue: [] as string[], abortController: runCtrl };
        this.activeRuns.set(ctx.thread.id, activeRun);
        const maxSteps = this.options.maxSteps ?? 64;
        const ctxWin = ctx.thread.contextWindow ?? findKnownContextWindow(model);
        const { approvalProfile: profile, reasoningEffort: effort } = Core.resolveTurnOptions(
            instance,
            ctx,
        );
        const t: TurnState = {
            opts: this.options,
            ctx,
            channel: this.resolveChannel(instance),
            isAnthropic: instance.apiProtocol === "anthropic-messages",
            steerQueue: activeRun.steerQueue,
            signal: runCtrl.signal,
            model,
            profile,
            effort,
            history: [...ctx.history],
            nextSeq: ctx.history.length ? ctx.history[ctx.history.length - 1].seq + 1 : 1,
            tools: [],
            toolMap: new Map(),
            meta: new Map(),
            usage: { has: false, inTok: 0, totalInTok: 0, outTok: 0 },
            doom: { callSig: "", calls: 0, errSig: "", errs: 0, recentSigs: [], guardTriggers: 0 },
        };
        const cachedMeta = this.threadReplayMeta.get(ctx.thread.id);
        if (cachedMeta) {
            for (const [k, v] of cachedMeta) t.meta.set(k, v);
        }
        const asstIdxByTurn = new Map<string, number>();
        const thinkIdxByTurn = new Map<string, number>();
        for (const item of ctx.history) {
            if (item.kind === "assistant_message") {
                const asstIdx = asstIdxByTurn.get(item.turnId) ?? 0;
                asstIdxByTurn.set(item.turnId, asstIdx + 1);
                if (cachedMeta && !t.meta.has(item.id)) {
                    const byTurnAsst = cachedMeta.get(`asst:${item.turnId}:${asstIdx}`);
                    if (byTurnAsst) t.meta.set(item.id, byTurnAsst);
                }
                continue;
            }
            if (item.kind === "thinking") {
                const thinkIdx = item.text.length > 0 ? (thinkIdxByTurn.get(item.turnId) ?? 0) : -1;
                if (thinkIdx >= 0) thinkIdxByTurn.set(item.turnId, thinkIdx + 1);
                if (item.replayMeta) {
                    const hydrated = deserializeReplayMetadata(item.replayMeta);
                    if (hydrated) t.meta.set(item.id, hydrated);
                } else if (thinkIdx >= 0 && cachedMeta && !t.meta.has(item.id)) {
                    const byTurnThink = cachedMeta.get(`think:${item.turnId}:${thinkIdx}`);
                    if (byTurnThink) t.meta.set(item.id, byTurnThink);
                }
                continue;
            }
            if (item.kind === "tool_call") {
                if (item.replayMeta) {
                    const hydrated = deserializeReplayMetadata(item.replayMeta);
                    if (hydrated) t.meta.set(item.id, hydrated);
                } else if (cachedMeta && !t.meta.has(item.id)) {
                    const byCallId = cachedMeta.get(`toolCall:${item.callId}`);
                    if (byCallId) t.meta.set(item.id, byCallId);
                }
            }
        }
        let finalText = "";
        const finish = (
            status: Core.DriverTurnResult["status"],
            extra?: { text?: string; error?: string },
        ) => ({
            status,
            ...Core.compactObj({
                assistantText:
                    status === "completed" ? finalText : (extra?.text ?? finalText) || undefined,
                error: extra?.error,
                tokenUsage: snapUsage(t.usage),
            }),
        });
        const loadTools = async () => {
            const raw = ctx.toolExecutor ? await ctx.toolExecutor.listTools() : [];
            const all =
                ctx.requestUserInput && !raw.some((x) => x.name === ASK_USER_TOOL_NAME)
                    ? [...raw, ASK_USER_TOOL_DESCRIPTOR]
                    : raw;
            t.tools =
                profile === "plan"
                    ? all.filter(
                          (x) =>
                              PLAN_MODE_READ_ONLY_TOOLS.has(x.name) ||
                              x.name in READ_ONLY_TOOL_ACTIONS ||
                              x.name === "tool_call",
                      )
                    : all;
            t.toolMap = new Map(all.map((x) => [x.name, x]));
        };
        try {
            if (t.signal.aborted) return { status: "aborted" };
            ctx.emit({ type: "startup_phase", phase: "initializing" });
            await loadTools();
            const driverPromptConfig = ctx.driverPromptConfig ?? instance.promptConfig;
            const systemPrompt = await buildNativeSystemPrompt({
                baseSystemPrompt: this.options.systemPrompt,
                thread: ctx.thread,
                tools: t.tools,
                attachedEnvironments: ctx.attachedEnvironments,
                availableRemoteInstances: ctx.availableRemoteInstances,
                primaryInstance: ctx.thread.target.instance,
                enableProgrammaticToolCalling:
                    ctx.enableProgrammaticToolCalling ??
                    this.options.enableProgrammaticToolCalling ??
                    false,
                driverPromptConfig,
            });
            const stored = this.threadCompactions.get(ctx.thread.id);
            const thSeq = ctx.thread.compactedUpToSeq ?? 0;
            const thSum = ctx.thread.compactionSummary?.trim() || undefined;
            const useStored = Boolean(stored && stored.compactedUpToSeq > thSeq);
            let activeSummary = useStored ? stored!.summary : (thSum ?? stored?.summary);
            let compactedUpToSeq = useStored
                ? stored!.compactedUpToSeq
                : thSum
                  ? thSeq
                  : (stored?.compactedUpToSeq ?? 0);
            if (activeSummary) {
                const pfx = `compacted:${ctx.thread.id}:`;
                t.history = t.history.filter(
                    (i) =>
                        i.kind !== "system_notice" ||
                        (!i.id.startsWith(pfx) && !i.id.startsWith("notice:compact:")),
                );
            }
            upsertCurrentUserMessage(t);
            let prefixIdx =
                compactedUpToSeq > 0 ? t.history.findIndex((i) => i.seq > compactedUpToSeq) : 0;
            if (prefixIdx === -1) prefixIdx = t.history.length;
            let budgetOverride = this.options.maxCharBudget;
            let overflowCount = 0;
            for (let step = 0; step < maxSteps; step += 1) {
                if (t.signal.aborted) return finish("aborted");
                t.steerQueue.splice(0).forEach((text, i) =>
                    addStep(t, {
                        kind: "user_message",
                        id: `${ctx.turnId}:steer:${step}:${i}`,
                        text,
                    }),
                );
                const compiled = compileContext(
                    prefixIdx > 0 ? t.history.slice(prefixIdx) : t.history,
                    {
                        systemPrompt,
                        globalPrompt: ctx.globalPrompt,
                        driverPromptAppendix: driverPromptConfig?.appendix,
                        promptSections: driverPromptConfig?.sections,
                        projectInstructions: ctx.projectInstructions,
                        approvalProfile: profile,
                        memorySnippets: ctx.memorySnippets,
                        compactionSummary: activeSummary,
                        contextWindow: ctxWin,
                        tools: t.tools,
                        ...Core.compactObj({ maxCharBudget: budgetOverride }),
                        stepMetadataByItemId: t.meta,
                    },
                );
                ctx.emit({
                    type: "startup_phase",
                    phase: step === 0 ? "streaming" : `step_${step + 1}`,
                });
                const out = await streamStep(t, compiled.messages, step, overflowCount < 2);
                if (out.aborted) return finish("aborted", { text: finalText || out.asstText });
                if (out.overflowError) {
                    overflowCount += 1;
                    const rem = t.history.length - prefixIdx;
                    const split =
                        rem > 2 ? Math.max(1, Math.floor(rem * 0.65)) : Math.max(0, rem - 1);
                    if (overflowCount >= 2 || split === 0) {
                        const truncated = truncateLargestToolResults(t.history, prefixIdx);
                        emitWarn(
                            ctx,
                            truncated > 0
                                ? `Context window exceeded; truncated ${truncated} oversized tool result(s) and retrying step.`
                                : "Context window exceeded; reducing context budget and retrying step.",
                        );
                    } else {
                        emitWarn(
                            ctx,
                            "Context window exceeded; compacting earlier conversation history and retrying step.",
                        );
                    }
                    if (split > 0) {
                        const slice = t.history.slice(prefixIdx, prefixIdx + split);
                        activeSummary = (
                            await this.compactConversation(instance, {
                                history: slice,
                                model,
                                threadId: ctx.thread.id,
                                previousSummary: activeSummary,
                                signal: t.signal,
                            })
                        ).summary;
                        prefixIdx += split;
                        const upTo = slice[slice.length - 1]?.seq;
                        if (upTo !== undefined) {
                            compactedUpToSeq = Math.max(compactedUpToSeq, upTo);
                            this.threadCompactions.set(ctx.thread.id, {
                                summary: activeSummary,
                                compactedUpToSeq,
                            });
                            ctx.emit({
                                type: "compaction_applied",
                                summary: activeSummary,
                                compactedUpToSeq,
                            });
                        }
                    }
                    budgetOverride = Math.max(
                        overflowCount >= 2 ? 4_000 : 8_000,
                        Math.floor(
                            (budgetOverride ?? compiled.estimatedChars) *
                                (overflowCount >= 2 ? 0.5 : 0.6),
                        ),
                    );
                    step -= 1;
                    continue;
                }
                if (out.incomplete !== undefined)
                    emitWarn(ctx, `Model response stopped early (${out.incomplete}).`);
                const groupKey = `${ctx.turnId}:step:${step}`;
                if (out.thinkBlocks.length || out.thinkText) {
                    const thinkMeta: AssistantStepReplayMetadata = {
                        groupKey,
                        ...Core.compactObj({
                            thinkingBlocks: out.thinkBlocks.length ? out.thinkBlocks : undefined,
                            reasoningContent: out.thinkText || undefined,
                        }),
                    };
                    addStep(t, {
                        kind: "thinking",
                        id: out.thinkId,
                        text: out.thinkText,
                        ...Core.compactObj({ replayMeta: serializeReplayMetadata(thinkMeta) }),
                    });
                    t.meta.set(out.thinkId, thinkMeta);
                }
                if (out.asstText) {
                    finalText = out.asstText;
                    addStep(t, { kind: "assistant_message", id: out.asstId, text: out.asstText });
                    t.meta.set(out.asstId, {
                        groupKey,
                        ...Core.compactObj({
                            thinkingBlocks: out.thinkBlocks.length ? out.thinkBlocks : undefined,
                            reasoningContent: out.thinkText || undefined,
                        }),
                    });
                }
                if (!out.calls.length) {
                    if (t.steerQueue.length) continue;
                    return finish("completed");
                }
                const calls = out.incomplete
                    ? out.calls.map((c) =>
                          c.parseError
                              ? c
                              : {
                                    ...c,
                                    parseError: `Tool call aborted because model response was incomplete (${out.incomplete}). Re-issue with concise arguments.`,
                                },
                      )
                    : out.calls;
                const loop = await runStepTools(
                    t,
                    calls,
                    groupKey,
                    out.thinkBlocks,
                    out.thinkText || undefined,
                );
                if (loop.aborted) return finish("aborted");
                if (loop.shouldRefresh && !t.toolMap.has("tool_call") && ctx.toolExecutor)
                    await loadTools();
                if (loop.doomMsg) {
                    emitWarn(ctx, loop.doomMsg);
                    if (loop.doomFatal) return finish("failed", { error: loop.doomMsg });
                    addStep(t, {
                        kind: "user_message",
                        id: `${ctx.turnId}:doomguard:${step}`,
                        text: `[System Guard] ${loop.doomMsg}`,
                    });
                }
            }
            const msg = `Exceeded maximum native agent steps (${maxSteps})`;
            emitWarn(ctx, msg);
            return finish("failed", { error: msg });
        } catch (err: unknown) {
            return t.signal.aborted || E.isAbortError(err)
                ? finish("aborted")
                : finish("failed", { error: Core.formatErrorMessage(err) });
        } finally {
            ctx.signal.removeEventListener("abort", onAbort);
            if (this.activeRuns.get(ctx.thread.id) === activeRun)
                this.activeRuns.delete(ctx.thread.id);
            if (t.history.length) {
                const evicted = Core.setBoundedMapEntry(
                    this.lastSeenHistory,
                    ctx.thread.id,
                    [...t.history],
                    128,
                );
                if (evicted !== undefined) {
                    this.threadCompactions.delete(evicted);
                    this.threadReplayMeta.delete(evicted);
                }
            }
            if (t.meta.size) {
                const persisted = new Map(t.meta);
                const asstIdxByTurn = new Map<string, number>();
                const thinkIdxByTurn = new Map<string, number>();
                for (const item of t.history) {
                    if (item.kind === "tool_call") {
                        const m = t.meta.get(item.id);
                        if (m) persisted.set(`toolCall:${item.callId}`, m);
                    } else if (item.kind === "assistant_message") {
                        const idx = asstIdxByTurn.get(item.turnId) ?? 0;
                        asstIdxByTurn.set(item.turnId, idx + 1);
                        const m = t.meta.get(item.id);
                        if (m) persisted.set(`asst:${item.turnId}:${idx}`, m);
                    } else if (item.kind === "thinking" && item.text.length > 0) {
                        const idx = thinkIdxByTurn.get(item.turnId) ?? 0;
                        thinkIdxByTurn.set(item.turnId, idx + 1);
                        const m = t.meta.get(item.id);
                        if (m) persisted.set(`think:${item.turnId}:${idx}`, m);
                    }
                }
                Core.setBoundedMapEntry(this.threadReplayMeta, ctx.thread.id, persisted, 128);
            }
        }
    }
    private resolveChannel(instance: C.DriverInstanceConfig): ModelChannel {
        if (this.options.channelFactory) return this.options.channelFactory(instance);
        const proto = instance.apiProtocol ?? "openai-responses";
        const shared = {
            baseUrl: instance.apiBaseUrl,
            apiKey: resolveApiKey(instance, this.env),
            fetchImpl: this.fetchImpl,
            ...Core.compactObj({
                maxRetries: this.options.maxRetries,
                retryBaseDelayMs: this.options.retryBaseDelayMs,
                idleTimeoutMs: this.options.idleTimeoutMs,
            }),
        };
        return proto === "anthropic-messages"
            ? new AnthropicMessagesChannel(shared)
            : proto === "google-gemini"
              ? new GoogleGeminiChannel(shared)
              : new OpenAiResponsesChannel({
                    ...shared,
                    mode: proto === "openai-chat" ? "chat" : "responses",
                });
    }
}
