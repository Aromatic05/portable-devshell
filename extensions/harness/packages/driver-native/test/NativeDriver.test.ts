import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import type {
    JsonObject,
    ReasoningEffort,
    StepItem,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import type {
    DriverToolDescriptor,
    DriverTurnContext,
} from "@portable-devshell/harness-driver-core";

import { assertCacheWindow, j } from "../../driver-core/test/TestFixtures.js";
import {
    AnthropicMessagesChannel,
    ASK_USER_TOOL_NAME,
    buildNativeSystemPrompt,
    clearStrictFallbackCache,
    clearWorkspacePromptCache,
    compileContext,
    computeDynamicCharBudget,
    ContextOverflowError,
    DEFAULT_ANTHROPIC_MAX_TOKENS,
    DEFAULT_MAX_RETRIES,
    DEFAULT_NATIVE_SYSTEM_PROMPT,
    deserializeReplayMetadata,
    findKnownContextWindow,
    formatStepItemLine,
    GoogleGeminiChannel,
    isRetryableModelError,
    isStrictFallbackCandidateError,
    isStrictModeDisabled,
    makeStrictFallbackKey,
    MAX_INLINE_MEMORY_CHARS,
    ModelProviderError,
    NATIVE_DRIVER_CAPABILITIES,
    NativeDriver,
    PARALLEL_SAFE_READ_ONLY_TOOLS,
    PLAN_MODE_READ_ONLY_TOOLS,
    serializeReplayMetadata,
    StreamInterruptedError,
    stripStrictNullOptionals,
    summarizeForCompaction,
    toStrictToolSchema,
    validateAndCoerceToolArgs,
    withStreamIdleTimeout,
    WORKSPACE_AUTO_ALLOWED_TOOLS,
    type FetchLike,
    type ModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
} from "../src/index.js";
import {
    aBlk,
    aEnd,
    aMsg,
    antTextSse,
    assertAll,
    aStart,
    aText,
    aThink,
    aTool,
    att,
    b64Img,
    baseItem,
    chatD,
    chatSse,
    chatTc,
    DONE,
    drain,
    endErr,
    evOf,
    evObj,
    gemCand,
    gemSse,
    gemTextSse,
    hasNotice,
    mkAnt,
    mkExec,
    mkGem,
    mkInst,
    mkMem,
    mkOai,
    mkSkill,
    mkStream,
    mkt,
    mkThread,
    mkTmp,
    mkTool,
    names,
    nMsg,
    NOW,
    oaiAddFn,
    oaiDone,
    oaiFn,
    oaiTextSse,
    readTool,
    replay,
    roles,
    rTool,
    runTurn,
    scripted,
    ScriptedModelChannel,
    seqDriver,
    seqFetch,
    sleep,
    sseRes,
    tc,
    td,
    th,
    thItem,
    tItem,
    uMsg,
    waitAbort,
} from "./TestChannel.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const { match, doesNotMatch: noMatch } = assert;

test("ContextCompiler: stable prefix, immutable compaction, deterministic summaries, keepRecentItems, no leading assistant", () => {
    const memories = [
        mkMem("coding-style", "Strict TypeScript", "Never use any. Always use .js extensions.", {
            id: "mem-1",
            tags: ["typescript", "esm"],
        }),
    ];
    const t1 = [uMsg(1, "Inspect the repository")];
    const t2 = [...t1, aMsg(2, "Repository inspected."), uMsg(3, "Run unit tests next.", "turn-2")];
    const opts = {
        projectInstructions: "Follow INV-7 strictly.",
        memorySnippets: memories,
        compactionSummary: "Earlier setup completed.",
    };
    const c1 = compileContext(t1, opts);
    const c2 = compileContext(t2, opts);
    deq(c1.messages.slice(0, 3), c2.messages.slice(0, 3));
    deq(roles(c1.messages.slice(0, 3)), ["system", "system", "user"]);
    match(c1.messages[0].content, /Follow INV-7 strictly\./);
    match(c1.messages[1].content, /\[project\/coding-style\] Strict TypeScript/);
    eq(c1.messages[2].content, "Earlier setup completed.");
    deq(roles(c2.messages.slice(3)), ["user", "assistant", "user"]);
    const bigItems = [
        uMsg(1, `First large user prompt: ${"A".repeat(300)}`),
        tItem(2, "call-1", "ds_bash_run", { command: "ls -la" }, `Big stdout: ${"B".repeat(300)}`),
        aMsg(3, `Detailed analysis: ${"C".repeat(300)}`),
        uMsg(4, "Latest concise question", "turn-2"),
    ];
    const frozen = Object.freeze(bigItems.map((i) => Object.freeze({ ...i })));
    const snap = JSON.stringify(frozen);
    const comp = compileContext(frozen, { maxCharBudget: 450, memorySnippets: memories });
    eq(JSON.stringify(frozen), snap);
    ok(comp.compactedCount > 0 && comp.compactionSummary);
    match(comp.compactionSummary, /\[Compacted History Summary:/);
    deq(roles(comp.messages.slice(0, 3)), ["system", "system", "user"]);
    eq(comp.messages[2].content, comp.compactionSummary);
    eq(comp.messages.at(-1)?.role, "user");
    eq(comp.messages.at(-1)?.content, "Latest concise question");
    const sum = summarizeForCompaction([
        uMsg(1, "Fix login bug"),
        tItem(2, "c1", "ds_file_read", { path: "src/auth.ts" }, "export function login() {}"),
    ]);
    assertAll(sum, [
        /\[Compacted History Summary: 2 earlier items\]/,
        /- User: Fix login bug/,
        /- Tool ds_file_read \(completed\): output=export function login/,
    ]);
    const items = [
        uMsg(1, `Prompt 1 ${"X".repeat(220)}`),
        aMsg(2, `Answer 1 ${"Y".repeat(220)}`),
        uMsg(3, "Prompt 2", "turn-2"),
        tItem(4, "c2", "ds_bash_run", { command: "pwd" }, "/repo", "turn-2"),
        aMsg(5, "Answer 2", "turn-2"),
        uMsg(6, "Current turn question", "turn-3"),
        nMsg(7, "Tool ready", "turn-3"),
    ];
    const kept = compileContext(items, {
        maxCharBudget: 420,
        keepRecentItems: 5,
        maxSummaryChars: 140,
        currentInput: "Current turn question",
        currentTurnId: "turn-3",
    });
    eq(kept.compactedCount, 2);
    ok(kept.compactionSummary && kept.compactionSummary.length <= 140);
    const ns5 = kept.messages.filter((m) => m.role !== "system");
    eq(ns5[0]?.content, kept.compactionSummary);
    eq(ns5[1]?.content, "Prompt 2");
    eq(
        kept.messages.filter((m) => m.role === "user" && m.content === "Current turn question")
            .length,
        1,
    );
    const avoid = compileContext(items, {
        maxCharBudget: 400,
        keepRecentItems: 3,
        maxSummaryChars: 120,
    });
    const nsA = avoid.messages.filter((m) => m.role !== "system");
    eq(nsA[0]?.content, avoid.compactionSummary);
    eq(nsA[1]?.role, "user");
    eq(nsA[1]?.content, "Current turn question");
    ok(summarizeForCompaction(items, 90).length <= 90);
});

test("ContextCompiler: plan instruction, attachments, deterministic memory sorting, inline cap, dynamic budget, parallel grouping & stale output pruning", () => {
    const planCtx = compileContext([], {
        approvalProfile: "plan",
        currentInput: "Review the architecture",
        currentTurnId: "turn-plan-1",
        attachments: [
            att("att-1", "diagram.png", "image/png", 4096, { path: "/tmp/diagram.png" }),
            att("att-2", "spec.md", "text/markdown", 1024),
        ],
    });
    eq(planCtx.messages[0].role, "system");
    assertAll(planCtx.messages[0].content, [/Plan Mode \(Read-Only\)/, /read-only planning mode/i]);
    const user = planCtx.messages.at(-1)!;
    eq(user.role, "user");
    assertAll(user.content, [
        /^Review the architecture/,
        /\[Attachments: diagram\.png \(image\/png, 4096 bytes, path=\/tmp\/diagram\.png\); spec\.md \(text\/markdown, 1024 bytes\)\]/,
    ]);
    const unsorted = [
        mkMem("z-last", "Z", "Last", { updatedAt: "2026-01-05T00:00:00.000Z" }),
        mkMem("a-first", "A", "First"),
    ];
    const compA = compileContext([], { memorySnippets: unsorted });
    eq(
        compA.messages[1]?.content,
        compileContext([], { memorySnippets: [...unsorted].reverse() }).messages[1]?.content,
    );
    ok(
        compA.messages[1]!.content.indexOf("a-first") <
            compA.messages[1]!.content.indexOf("z-last"),
    );
    ok(
        computeDynamicCharBudget({ contextWindow: 400_000 }) >
            computeDynamicCharBudget({ contextWindow: 32_000 }) * 5,
    );
    const many = Array.from({ length: 30 }, (_, i) => {
        const n = String(i + 1).padStart(2, "0");
        return mkMem(
            `rule-${n}`,
            `Rule ${n}`,
            `Detailed engineering convention ${n}: ${"x".repeat(400)}`,
            { tags: ["policy"] },
        );
    });
    const memMsg = compileContext([], { memorySnippets: many }).messages[1];
    eq(memMsg.role, "system");
    ok(memMsg.content.length <= MAX_INLINE_MEMORY_CHARS);
    match(memMsg.content, /^- \[project\/rule-01\] Rule 01: /m);
    const m =
        /\(\+(\d+) more memories; use memory\(action="search"\|"get"\) via tool_search\)$/.exec(
            memMsg.content,
        );
    ok(m);
    eq(
        memMsg.content.split("\n").filter((l) => l.startsWith("- [project/rule-")).length +
            Number(m[1]),
        many.length,
    );
    const pruned = compileContext(
        [
            uMsg(1, "Read two files"),
            aMsg(2, "Reading both in parallel."),
            tItem(3, "c1", "ds_file_read", { path: "big.log" }, `HEAD_${"X".repeat(3000)}_TAIL`),
            tItem(4, "c2", "ds_file_read", { path: "small.ts" }, "export const ok = true;"),
            uMsg(5, "Now summarize.", "turn-2"),
            aMsg(6, "Summary ready.", "turn-2"),
        ],
        { maxCharBudget: 1_800, keepRecentItems: 2 },
    );
    eq(pruned.compactedCount, 0);
    eq(pruned.prunedToolResultCount, 1);
    const grouped = pruned.messages.find(
        (msg) => msg.role === "assistant" && msg.toolCalls?.length,
    );
    eq(grouped?.content, "Reading both in parallel.");
    eq(grouped?.toolCalls?.length, 2);
    match(
        pruned.messages.find((msg) => msg.role === "tool" && msg.toolCallId === "c1")?.content ??
            "",
        /^HEAD_.*pruned \d+ chars of older tool output.*_TAIL$/s,
    );
});

test("NativeDriver Replay: multi-step tool loop, mid-run steer, tool_progress streaming, and plan_updated", async () => {
    const t1: ModelStreamChunk[] = [
        th("Need package.json."),
        tc("call_read_1", "ds_file_read", { path: "package.json" }),
        { type: "usage", inputTokens: 120, outputTokens: 25, cachedTokens: 60 },
        DONE,
    ];
    const t2: ModelStreamChunk[] = [
        th("Found 1.4.2."),
        td("The package version is "),
        td("1.4.2."),
        { type: "usage", inputTokens: 180, outputTokens: 15, cachedTokens: 100 },
        DONE,
    ];
    const pkgTool = {
        descriptor: readTool,
        handler: (i: unknown) => ({
            output: `{"name":"portable-devshell","version":"1.4.2","path":${JSON.stringify((i as JsonObject).path)}}`,
        }),
    };
    const r1 = await replay([t1, t2], {
        inputText: "Check version in package.json",
        tools: [pkgTool],
    });
    eq(r1.result.status, "completed");
    eq(r1.result.assistantText, "The package version is 1.4.2.");
    deq(r1.result.tokenUsage, {
        inputTokens: 180,
        outputTokens: 40,
        cachedTokens: 100,
        totalTokens: 340,
    });
    eq(r1.toolInvocations.length, 1);
    eq(r1.toolInvocations[0].name, "ds_file_read");
    deq(r1.toolInvocations[0].input, { path: "package.json" });
    eq(r1.modelRequests.length, 2);
    ok(r1.modelRequests[1].messages.some((m) => m.role === "tool"));
    for (const t of ["thinking_delta", "tool_start", "tool_end", "assistant_delta", "token_usage"])
        ok(r1.events.some((e) => e.type === t));
    const rSteer = await replay(
        [
            [tc("call_1", "ds_file_read", { path: "config.json" }), DONE],
            [td("Short JSON summary as steered."), DONE],
        ],
        {
            tools: [rTool("ds_file_read", '{"port":3000}')],
            steers: [{ afterToolCall: 1, message: "Keep the final answer to one short sentence." }],
        },
    );
    eq(rSteer.result.status, "completed");
    eq(rSteer.result.assistantText, "Short JSON summary as steered.");
    ok(
        rSteer.modelRequests[1]?.messages.some(
            (m) =>
                m.role === "user" &&
                m.content.includes("Keep the final answer to one short sentence."),
        ),
    );
    const progTool = {
        descriptor: mkTool("ds_bash_run"),
        handler: async (_i: unknown, ctx: { onProgress?: (c: string) => void }) => {
            eq(typeof ctx.onProgress, "function");
            for (const l of ["PASS test-1\n", "", "WARN stderr line\n", "PASS test-2\n"])
                ctx.onProgress?.(l);
            return { output: "PASS test-1\nWARN stderr line\nPASS test-2\n" };
        },
    };
    const rProg = await replay(
        [
            [tc("bash-stream-1", "ds_bash_run", { command: "pnpm test" }), DONE],
            [td("All tests passed."), DONE],
        ],
        { approvalProfile: "full-auto", tools: [progTool] },
    );
    eq(rProg.result.status, "completed");
    const sIdx = rProg.events.findIndex(
        (e) => e.type === "tool_start" && e.callId === "bash-stream-1",
    );
    const eIdx = rProg.events.findIndex(
        (e) => e.type === "tool_end" && e.callId === "bash-stream-1",
    );
    ok(sIdx >= 0 && eIdx > sIdx);
    deq(
        evOf(rProg.events, "tool_progress"),
        ["PASS test-1\n", "WARN stderr line\n", "PASS test-2\n"].map((chunk) => ({
            type: "tool_progress",
            callId: "bash-stream-1",
            chunk,
        })),
    );
    rProg.events.forEach((ev, idx) => {
        if (ev.type === "tool_progress") ok(idx > sIdx && idx < eIdx);
    });
    const step = (id: string, title: string, status: string, detail?: string) => ({
        id,
        title,
        status,
        ...(detail ? { detail } : {}),
    });
    const planArgs: JsonObject = {
        steps: [
            { id: "s1", title: "Inspect driver", status: "completed" },
            {
                id: "s2",
                title: "Wire progress",
                status: "inProgress",
                activeForm: "Wiring progress",
            },
            { id: "s3", title: "Run tests", status: "pending" },
        ],
    };
    const todoArgs: JsonObject = {
        name: "todo_write",
        arguments: {
            todos: [
                { content: "Inspect driver", status: "done" },
                { content: "Wire progress", status: "done" },
                { content: "Run tests", status: "blocked", detail: "Waiting on CI" },
            ],
        },
    };
    const failTool = {
        descriptor: mkTool("update_plan"),
        handler: () => ({ output: "invalid plan", isError: true }),
    };
    const planTurns = [
        [
            tc("plan-1", "plan_update", planArgs),
            tc("plan-2", "tool_call", todoArgs),
            tc("plan-fail", "update_plan", { plan: [{ step: "No", status: "pending" }] }),
            DONE,
        ],
        [td("Plan updated."), DONE],
    ];
    const rPlan = await replay(planTurns, {
        approvalProfile: "full-auto",
        tools: [rTool("plan_update"), rTool("tool_call"), failTool],
    });
    eq(rPlan.result.status, "completed");
    const pe = evOf(rPlan.events, "plan_updated");
    eq(pe.length, 2);
    deq(pe[0]?.steps, [
        step("s1", "Inspect driver", "done"),
        step("s2", "Wire progress", "in_progress", "Wiring progress"),
        step("s3", "Run tests", "pending"),
    ]);
    deq(pe[1]?.steps, [
        step("step-1", "Inspect driver", "done"),
        step("step-2", "Wire progress", "done"),
        step("step-3", "Run tests", "blocked", "Waiting on CI"),
    ]);
});

test("NativeDriver: abort mid-stream, approval denial, abort signal to approval, and overlapping-run preemption", async () => {
    const c1 = new AbortController();
    const p1 = replay(
        [[td("Part 1... "), td("Part 2... "), td("Part 3... "), td("Part 4... "), DONE]],
        { chunkDelayMs: 25, signal: c1.signal },
    );
    setTimeout(() => c1.abort(), 40);
    const rAbort = await p1;
    eq(rAbort.result.status, "aborted");
    ok(
        evOf(rAbort.events, "assistant_delta")
            .map((e) => e.delta)
            .join("").length < 40,
    );
    const rDeny = await replay(
        [
            [tc("call_denied", "ds_file_read", { path: "secret.txt" }), DONE],
            [td("Skipped."), DONE],
        ],
        {
            requireApprovalForTools: ["ds_file_read"],
            approvalDecision: "deny",
            tools: [rTool("ds_file_read", "SHOULD_NOT_RUN")],
        },
    );
    eq(rDeny.result.status, "completed");
    eq(rDeny.toolInvocations.length, 0);
    match(endErr(rDeny.events, "call_denied"), /denied/i);
    let approvalSignal: AbortSignal | undefined;
    let ran = false;
    const c2 = new AbortController();
    const d2 = scripted(
        [() => [tc("call_abort_approval", "ds_file_read", { path: "a.ts" }), DONE]],
        undefined,
        { requireApprovalForTools: ["ds_file_read"] },
    );
    const r2 = await runTurn(d2, {
        thread: mkThread("thread-abort-approval"),
        toolExecutor: mkExec([readTool], async () => ((ran = true), { output: "no" })),
        requestApproval: async (req) => {
            approvalSignal = req.signal;
            c2.abort();
            return "approve";
        },
        signal: c2.signal,
    });
    eq(r2.res.status, "aborted");
    eq(approvalSignal?.aborted, true);
    eq(ran, false);
    eq(endErr(r2.events, "call_abort_approval"), "Aborted");
    const thread = mkThread("thread-overlap");
    let firstAborted = false;
    let release!: () => void;
    const started = new Promise<void>((r) => (release = r));
    const d3 = scripted([
        () => [tc("call_slow_1", "ds_file_read", { path: "slow.ts" }), DONE],
        () => [td("Second run completed"), DONE],
    ]);
    const slowExec = mkExec([readTool], async (_n, _i, signal) => {
        release();
        await waitAbort(signal, () => (firstAborted = true));
        return { output: "never" };
    });
    const firstP = runTurn(d3, { thread, turnId: "turn-1", toolExecutor: slowExec });
    await started;
    const second = await runTurn(d3, { thread, turnId: "turn-2" });
    const first = await firstP;
    eq(firstAborted, true);
    eq(first.res.status, "aborted");
    eq(endErr(first.events, "call_slow_1"), "Aborted");
    eq(second.res.status, "completed");
    eq(second.res.assistantText, "Second run completed");
});

test("NativeDriver: custom channel, no-model fail-fast, rollback, envKeys isolation, capabilities, modelDescriptors, and context windows", async () => {
    for (const cap of ["planMode", "reasoningEffort", "availableCommands", "vision"] as const)
        eq(NATIVE_DRIVER_CAPABILITIES[cap], true);
    const seenReqs: ModelStreamRequest[] = [];
    const scripted = new ScriptedModelChannel({
        turns: [
            [th("Planning read."), tc("call_1", "ds_file_read", { path: "README.md" }), DONE],
            [td("Read README.md successfully."), DONE],
            [th("Checking metadata."), td("Inspected."), DONE],
        ],
    });
    const driver = new NativeDriver({
        channelFactory: () => ({
            async *stream(req) {
                seenReqs.push(req);
                yield* scripted.stream(req);
            },
        }),
    });
    const customInst = mkInst({ id: "native-custom", model: "gpt-5.4" });
    const thread = mkThread("thread-custom-1", { model: "gpt-5.4" });
    const probedCustom = await driver.probe(customInst);
    eq(probedCustom.available, true);
    deq(probedCustom.commands, []);
    eq(await driver.rollbackConversation(customInst, thread, "turn-0"), true);

    const noModelRes = await runTurn(
        driver,
        { thread: mkThread("thread-nomodel", { model: undefined }), inputText: "Hello" },
        { model: undefined, models: undefined },
    );
    eq(noModelRes.res.status, "failed");
    match(noModelRes.res.error ?? "", /No model configured for native provider/i);

    const echoExec = mkExec([readTool], async (_n, i) => ({
        output: `contents of ${JSON.stringify(i)}`,
    }));
    const toolRun = await runTurn(
        driver,
        { thread, inputText: "Read README.md", toolExecutor: echoExec },
        customInst,
    );
    eq(toolRun.res.status, "completed");
    eq(toolRun.res.assistantText, "Read README.md successfully.");
    ok(
        toolRun.events.some((e) => e.type === "tool_start") &&
            toolRun.events.some((e) => e.type === "tool_end"),
    );
    const metaRun = await runTurn(
        driver,
        {
            thread: mkThread("thread-meta", { model: "gpt-5.4" }),
            inputText: "Inspect log",
            approvalProfile: "workspace-auto",
            reasoningEffort: "high",
            attachments: [att("att-log", "error.log", "text/plain", 512)],
        },
        { model: "gpt-5.4" },
    );
    eq(metaRun.res.status, "completed");
    const lastReq = seenReqs[seenReqs.length - 1];
    eq(lastReq?.approvalProfile, "workspace-auto");
    eq(lastReq?.reasoningEffort, "high");
    match(
        lastReq?.messages.find((m) => m.role === "user")?.content ?? "",
        /\[Attachments: error\.log \(text\/plain, 512 bytes\)\]/,
    );

    const envDrv = new NativeDriver({
        env: { OPENAI_API_KEY: "ambient-openai", ANTHROPIC_API_KEY: "ambient-anthropic" },
    });
    for (const [apiProtocol, key] of [
        ["openai-responses", "CUSTOM_OPENAI_KEY"],
        ["anthropic-messages", "CUSTOM_ANTHROPIC_KEY"],
    ] as const) {
        eq((await envDrv.probe(mkInst({ apiProtocol, envKeys: [key] }))).available, false);
    }
    const hEmpty = await envDrv.probe(
        mkInst({
            apiProtocol: "openai-responses",
            model: undefined,
            models: undefined,
            extraEnv: { OPENAI_API_KEY: "k" },
        }),
    );
    eq(hEmpty.available, true);
    deq(hEmpty.modelDescriptors, []);
    deq(hEmpty.models, []);
    deq(hEmpty.commands, []);

    const h = await envDrv.probe(
        mkInst({
            apiProtocol: "openai-responses",
            model: undefined,
            models: ["gpt-5.4", "my-local-qwen"],
            extraEnv: { OPENAI_API_KEY: "k" },
        }),
    );
    eq(h.available, true);
    deq(h.modes, ["plan", "supervised", "workspace-auto", "full-auto"]);
    deq(h.reasoningLevels, ["none", "low", "medium", "high", "xhigh", "max"]);
    deq(h.models, ["gpt-5.4", "my-local-qwen"]);
    const byId = new Map(h.modelDescriptors?.map((d) => [d.id, d]));
    eq(byId.get("gpt-5.4")?.contextWindow, 400_000);
    eq(byId.get("my-local-qwen")?.contextWindow, undefined);
    for (const [m, w] of [
        ["gemini-2.5-pro", 1_000_000],
        ["google/gemini-3-flash", 1_000_000],
        ["gpt-5.4", 400_000],
        ["gpt-6", undefined],
        ["deepseek-chat", 128_000],
        ["deepseek/deepseek-reasoner", 128_000],
        ["qwen3-coder", 128_000],
        ["qwen-2.5-72b", 128_000],
        ["kimi-k2.5", 262_144],
        ["k3-preview", undefined],
        ["unknown-custom-model", undefined],
    ] as const)
        eq(findKnownContextWindow(m), w);
    const probeModels = ["gpt-5.4", "deepseek-r1", "qwen3-coder", "kimi-k2", "gemini-2.5-pro"];
    const hKnown = await envDrv.probe(
        mkInst({
            apiProtocol: "openai-responses",
            extraEnv: { OPENAI_API_KEY: "k" },
            model: undefined,
            models: probeModels,
        }),
    );
    const knownMap = new Map(hKnown.modelDescriptors?.map((d) => [d.id, d.contextWindow]));
    deq(
        probeModels.map((m) => knownMap.get(m)),
        [400_000, 128_000, 128_000, 262_144, 1_000_000],
    );
});

test("NativeDriver: plan mode filtering and supervised vs workspace-auto vs full-auto without bridge double-approval", async () => {
    const planPrompts: string[] = [];
    const planTurns = [
        [
            tc("call_read_plan", "ds_file_read", { path: "src/app.ts" }),
            tc("call_edit_plan", "ds_file_edit", { path: "src/app.ts", content: "mutated" }),
            DONE,
        ],
        [td("Here is my read-only plan."), DONE],
    ];
    const rPlan = await replay(planTurns, {
        approvalProfile: "plan",
        onApprovalRequest: (n) => (planPrompts.push(n), "approve"),
        tools: [
            rTool("ds_file_read", "export const app = 1;"),
            rTool("ds_file_edit", "NO"),
            rTool("ds_bash_run", "NO"),
        ],
    });
    eq(rPlan.result.status, "completed");
    eq(rPlan.result.assistantText, "Here is my read-only plan.");
    deq(names(rPlan.modelRequests[0].tools), ["ds_file_read"]);
    match(rPlan.modelRequests[0].messages[0].content, /Plan Mode \(Read-Only\)/);
    deq(names(rPlan.toolInvocations), ["ds_file_read"]);
    deq(planPrompts, []);
    match(endErr(rPlan.events, "call_edit_plan"), /plan mode/i);
    const tools = [
        rTool("ds_file_read", "ok", "builtin"),
        rTool("ds_file_edit", "ok", "builtin"),
        rTool("ds_bash_run", "ok", "builtin"),
        rTool("ds_code_eval", "ok", "builtin"),
        rTool("custom_deploy_prod", "ok", "mcp"),
    ];
    const tNames = tools.map((t) => t.descriptor.name);
    for (const [profile, decision, expPrompted, expRan] of [
        ["supervised", "approve_rule", tNames.slice(1), tNames],
        ["workspace-auto", "deny", tNames.slice(2), tNames.slice(0, 2)],
        ["full-auto", "deny", [], tNames],
    ] as const) {
        const prompted: string[] = [];
        const r = await replay(
            [
                [...tNames.map((n, i) => tc(`c_${i}`, n)), DONE],
                [td("Done."), DONE],
            ],
            {
                approvalProfile: profile,
                onApprovalRequest: (n) => (prompted.push(n), decision),
                tools,
            },
        );
        deq(prompted, expPrompted);
        deq(names(r.toolInvocations), expRan);
    }
    const bridgePrompted: string[] = [];
    const br = await replay(
        [
            [tc("c_bridge", "ds_bash_run", { command: "echo ok" }), DONE],
            [td("Bridge ran."), DONE],
        ],
        {
            approvalProfile: "supervised",
            onApprovalRequest: (n) => (bridgePrompted.push(n), "deny"),
            tools: [rTool("ds_bash_run", "ok", "bridge")],
        },
    );
    deq(bridgePrompted, []);
    eq(br.toolInvocations.length, 1);
    ok(PLAN_MODE_READ_ONLY_TOOLS.has("ds_task_inspect"));
    ok(
        WORKSPACE_AUTO_ALLOWED_TOOLS.has("ds_task_inspect") &&
            WORKSPACE_AUTO_ALLOWED_TOOLS.has("ds_file_edit"),
    );
    ok(!WORKSPACE_AUTO_ALLOWED_TOOLS.has("ds_bash_run"));
});

test("OpenAiResponsesChannel: SSE parsing, 404 fallback + cancel, CRLF split, abnormal EOF, reasoningEffort", async () => {
    let reqUrl = "";
    let reqBody = "";
    const oaiSse = [
        evObj("response.reasoning_summary_text.delta", { delta: "Checking repo..." }),
        evObj("response.output_text.delta", { delta: "Hello " }),
        evObj("response.output_text.delta", { delta: "world" }),
        ...oaiFn("fc_1", "call_abc", "ds_bash_run", '{"cmd":"pwd"}'),
        oaiDone({
            input_tokens: 200,
            output_tokens: 30,
            input_tokens_details: { cached_tokens: 120 },
        }),
    ];
    const ch1 = mkOai(async (input, init) => {
        reqUrl = String(input);
        reqBody = String(init?.body ?? "");
        return sseRes(oaiSse);
    });
    const chunks1 = await drain(ch1, {
        model: "gpt-4.1",
        messages: [
            { role: "system", content: "System instructions" },
            { role: "user", content: "Say hi" },
        ],
        tools: [mkTool("ds_bash_run")],
    });
    eq(reqUrl, "https://api.example.test/v1/responses");
    const body = JSON.parse(reqBody) as JsonObject;
    eq(body.instructions, "System instructions");
    eq(body.store, false);
    deq(body.include, ["reasoning.encrypted_content"]);
    deq(chunks1, [
        th("Checking repo..."),
        td("Hello "),
        td("world"),
        {
            type: "tool_call",
            id: "call_abc",
            itemId: "fc_1",
            name: "ds_bash_run",
            arguments: { cmd: "pwd" },
        },
        { type: "usage", inputTokens: 200, outputTokens: 30, cachedTokens: 120 },
        DONE,
    ]);
    const urls: string[] = [];
    let cancelled = false;
    const chatFallback = [
        chatD({ reasoning_content: "Thinking..." }),
        chatD({ content: "Fallback ok" }),
        chatTc({ name: "ds_read", arguments: '{"p":' }, { index: 0, id: "chat_call_1" }),
        chatTc({ arguments: '"a.ts"}' }, { index: 0 }, "tool_calls"),
        chatSse({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 12 } }),
        chatSse("[DONE]"),
    ];
    const ch2 = mkOai(
        async (input) => {
            const url = String(input);
            urls.push(url);
            return url.endsWith("/responses")
                ? new Response(new ReadableStream({ cancel: () => void (cancelled = true) }), {
                      status: 404,
                  })
                : sseRes(chatFallback);
        },
        { baseUrl: "https://compat.example.test/v1" },
    );
    const chunks2 = await drain(ch2, { model: "custom-model" });
    eq(cancelled, true);
    deq(urls, [
        "https://compat.example.test/v1/responses",
        "https://compat.example.test/v1/chat/completions",
    ]);
    deq(chunks2, [
        th("Thinking..."),
        td("Fallback ok"),
        tc("chat_call_1", "ds_read", { p: "a.ts" }),
        { type: "usage", inputTokens: 50, outputTokens: 12 },
        DONE,
    ]);
    const chCrlf = mkOai(async () =>
        sseRes([
            "event: response.output_text.delta\r",
            '\ndata: {"type":"response.output_text.delta","delta":"first"}\r\n\r',
            '\nevent: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"second"}\r\n\r\n',
            'event: response.completed\r\ndata: {"type":"response.completed","response":{}}\r\n\r\n',
        ]),
    );
    deq(await drain(chCrlf, { model: "gpt-5.4" }), [td("first"), td("second"), DONE]);
    const chEof = mkOai(
        async () =>
            sseRes([
                chatD({ content: "Starting..." }),
                chatTc(
                    { name: "ds_bash_run", arguments: '{"command":"rm -rf' },
                    { index: 0, id: "trunc_1" },
                ),
            ]),
        { mode: "chat", maxRetries: 0 },
    );
    const eofChunks: ModelStreamChunk[] = [];
    await assert.rejects(
        async () => {
            for await (const c of chEof.stream({
                model: "custom-model",
                messages: [{ role: "user", content: "Hi" }],
                tools: [],
                signal: new AbortController().signal,
            }))
                eofChunks.push(c);
        },
        (err: unknown) => err instanceof StreamInterruptedError && err.retryable,
    );
    deq(eofChunks, [td("Starting...")]);
    const payloads: JsonObject[] = [];
    const chEff = mkOai(seqFetch([() => oaiTextSse("ok")], payloads));
    const efforts: ReadonlyArray<[ReasoningEffort, JsonObject | undefined]> = [
        ["none", undefined],
        ["low", { effort: "low" }],
        ["medium", { effort: "medium" }],
        ["high", { effort: "high" }],
        ["xhigh", { effort: "xhigh" }],
        ["max", { effort: "xhigh" }],
    ];
    for (const [reasoningEffort] of efforts)
        await drain(chEff, { model: "gpt-5.4", reasoningEffort });
    efforts.forEach(([, exp], i) => deq(payloads[i]?.reasoning, exp));
});

test("AnthropicMessagesChannel: SSE parsing, cache_control, thinking budget_tokens, multimodal serialization across all protocols, and /v1/models discovery", async (t) => {
    const dir = await mkTmp(t, "devshell-native-mm-");
    let reqUrl = "";
    let sentBody = "";
    const antSse = [
        aStart({ input_tokens: 150, cache_read_input_tokens: 80 }),
        ...aThink(0, "Planning tool call."),
        ...aText(1, "Checking file."),
        ...aTool(2, "toolu_1", "ds_file_read", '{"path":', '"src/index.ts"}'),
        ...aEnd("tool_use", 45),
    ];
    const ch = mkAnt(async (input, init) => {
        reqUrl = String(input);
        sentBody = String(init?.body ?? "");
        return sseRes(antSse);
    });
    const chunks = await drain(ch, {
        model: "claude-sonnet-4-5",
        messages: [
            { role: "system", content: "Base system prompt" },
            { role: "system", content: "Memory block" },
            { role: "user", content: "Inspect src/index.ts" },
        ],
        tools: [mkTool("ds_file_read")],
    });
    eq(reqUrl, "https://api.anthropic.test/v1/messages");
    const p = JSON.parse(sentBody) as {
        max_tokens: number;
        system: Array<{ cache_control?: unknown }>;
        tools: Array<{ cache_control?: unknown }>;
        messages: Array<{ content: Array<{ cache_control?: unknown }> }>;
    };
    eq(p.max_tokens, DEFAULT_ANTHROPIC_MAX_TOKENS);
    for (const blk of [
        p.system[0],
        p.system.at(-1),
        p.tools.at(-1),
        p.messages.at(-1)?.content.at(-1),
    ])
        deq(blk?.cache_control, { type: "ephemeral" });
    deq(chunks, [
        th("Planning tool call."),
        {
            type: "thinking_block",
            block: {
                type: "thinking",
                thinking: "Planning tool call.",
                providerData: { kind: "anthropic_thinking" },
            },
        },
        td("Checking file."),
        tc("toolu_1", "ds_file_read", { path: "src/index.ts" }),
        { type: "usage", inputTokens: 230, outputTokens: 45, cachedTokens: 80 },
        DONE,
    ]);
    const sent: Array<{
        max_tokens: number;
        thinking?: { type: string; budget_tokens?: number };
        output_config?: { effort: string };
    }> = [];
    const chB = mkAnt(
        async (_i, init) => (
            sent.push(JSON.parse(String(init?.body ?? "{}")) as (typeof sent)[number]),
            sseRes([evObj("message_stop")])
        ),
        { thinkingBudgetTokens: 1024 },
    );
    const budgets: ReadonlyArray<[ReasoningEffort, number | undefined]> = [
        ["none", undefined],
        ["low", 2048],
        ["medium", 6144],
        ["high", 12288],
        ["xhigh", 20480],
        ["max", 32768],
    ];
    // Older Claude models use enabled + budget_tokens
    for (const [reasoningEffort] of budgets)
        await drain(chB, { model: "claude-sonnet-4-5", reasoningEffort });
    budgets.forEach(([, b], i) => {
        if (b === undefined) eq(sent[i]!.thinking, undefined);
        else {
            deq(sent[i]!.thinking, { type: "enabled", budget_tokens: b });
            eq(sent[i]!.output_config, undefined);
            ok(sent[i]!.max_tokens > b);
        }
    });
    // Claude 4.6 models use adaptive thinking + output_config.effort
    const adaptiveStart = sent.length;
    const adaptiveCases: ReadonlyArray<[ReasoningEffort, string | undefined]> = [
        ["none", undefined],
        ["low", "low"],
        ["medium", "medium"],
        ["high", "high"],
        ["xhigh", "max"],
        ["max", "max"],
    ];
    for (const [reasoningEffort] of adaptiveCases)
        await drain(chB, { model: "claude-sonnet-4-6", reasoningEffort });
    adaptiveCases.forEach(([, effort], i) => {
        const body = sent[adaptiveStart + i]!;
        if (effort === undefined) {
            eq(body.thinking, undefined);
            eq(body.output_config, undefined);
        } else {
            deq(body.thinking, { type: "adaptive" });
            deq(body.output_config, { effort });
        }
    });
    const localPng = join(dir, "local.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await writeFile(localPng, pngBytes);
    const compiled = compileContext([], {
        currentInput: "Describe these images",
        attachments: [
            att("a1", "inline.png", "image/png", 16, {
                previewDataUrl: "data:image/png;base64,aGVsbG8=",
            }),
            att("a2", "local.png", "image/png", pngBytes.length, { path: localPng }),
        ],
    });
    const user = compiled.messages.find((m) => m.role === "user");
    match(user?.content ?? "", /Describe these images.*inline\.png/s);
    deq(
        user?.contentParts?.map((x) => x.type),
        ["text", "image", "image"],
    );
    const cap = async (mkCh: (f: FetchLike) => ModelChannel, model: string, res: Response) => {
        const bodies: JsonObject[] = [];
        await drain(mkCh(seqFetch([() => res], bodies)), { model, messages: compiled.messages });
        return bodies[0]!;
    };
    type CMsg = { role?: string; content?: Array<Record<string, unknown>> };
    const respIn = (await cap(mkOai, "gpt-5.4", sseRes([oaiDone()]))).input as CMsg[];
    eq(respIn[0]?.content?.[0]?.type, "input_text");
    deq(respIn[0]?.content?.[1], {
        type: "input_image",
        image_url: "data:image/png;base64,aGVsbG8=",
    });
    const chatUser = (
        (
            await cap(
                (f) => mkOai(f, { mode: "chat" }),
                "gpt-5.4",
                sseRes([chatD({ content: "ok" }, "stop"), chatSse("[DONE]")]),
            )
        ).messages as CMsg[]
    ).find((m) => m.role === "user");
    eq(chatUser?.content?.[0]?.type, "text");
    deq(chatUser?.content?.[1], {
        type: "image_url",
        image_url: { url: "data:image/png;base64,aGVsbG8=" },
    });
    const antMsgs = (await cap(mkAnt, "claude-sonnet-4-6", sseRes([evObj("message_stop")])))
        .messages as CMsg[];
    eq(antMsgs[0]?.content?.[0]?.type, "text");
    deq(antMsgs[0]?.content?.[1], b64Img("aGVsbG8="));
    deq(
        antMsgs[0]?.content?.[2],
        b64Img(pngBytes.toString("base64"), { cache_control: { type: "ephemeral" } }),
    );
    const urls: string[] = [];
    const hdrs: Array<Record<string, string>> = [];
    const gwModels = [
        {
            id: "custom-model-rich",
            display_name: "Custom Rich Model",
            context_length: 262_144,
            supports_vision: false,
        },
        { id: "unknown-bare-model" },
    ];
    const drv = new NativeDriver({
        env: {},
        fetchImpl: async (input, init) => {
            const url = String(input);
            urls.push(url);
            hdrs.push({ ...((init?.headers as Record<string, string>) ?? {}) });
            if (url === "https://gateway.example.test/models")
                return Response.json({ data: gwModels });
            if (url === "https://api.anthropic.com/v1/models")
                return Response.json({
                    data: [{ id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" }],
                });
            return new Response("Not Found", { status: 404 });
        },
    });
    const oaiInst = mkInst({
        apiProtocol: "openai-responses",
        apiBaseUrl: "https://gateway.example.test",
        extraEnv: { OPENAI_API_KEY: "extra-env-secret" },
        models: ["unknown-bare-model"],
    });
    const h1 = await drv.probe(oaiInst);
    eq(h1.available, true);
    eq(h1.status, "ready");
    eq(h1.auth?.status, "authenticated");
    deq(h1.commands, []);
    eq(h1.modelDescriptors?.[0]?.contextWindow, undefined);
    eq(
        (
            await drv.probe(
                mkInst({
                    apiProtocol: "openai-responses",
                    apiBaseUrl: "https://gateway.example.test",
                }),
            )
        ).auth?.status,
        "unauthenticated",
    );
    const hLoc = await drv.probe(
        mkInst({ apiProtocol: "openai-chat", apiBaseUrl: "http://127.0.0.1:11434/v1" }),
    );
    eq(hLoc.auth?.status, "unknown");
    eq(hLoc.status, "ready");
    const refreshed = await drv.refreshModels(oaiInst);
    deq(urls, ["https://gateway.example.test/v1/models", "https://gateway.example.test/models"]);
    eq(hdrs[0]?.authorization, "Bearer extra-env-secret");
    deq(
        refreshed.map((m) => [m.id, m.label, m.contextWindow, m.supportsVision]),
        [
            ["custom-model-rich", "Custom Rich Model", 262_144, false],
            ["unknown-bare-model", "unknown-bare-model", undefined, undefined],
        ],
    );
    const antModels = await drv.refreshModels(
        mkInst({
            apiProtocol: "anthropic-messages",
            extraEnv: { ANTHROPIC_API_KEY: "sk-ant-extra" },
        }),
    );
    eq(urls[2], "https://api.anthropic.com/v1/models");
    eq(hdrs[2]?.["x-api-key"], "sk-ant-extra");
    eq(hdrs[2]?.["anthropic-version"], "2023-06-01");
    eq(antModels[0]?.id, "claude-sonnet-4-6");
    eq(antModels[0]?.contextWindow, 200_000);
});

test("Native v2: retries 429/529, short-circuits auth/billing/overflow, SSE idle timeout, premature EOF, and mid-SSE TypeError('terminated') recovery", async () => {
    eq(DEFAULT_MAX_RETRIES, 4);
    eq(isRetryableModelError(new TypeError("terminated")), true);
    eq(
        isRetryableModelError(
            new StreamInterruptedError("terminated", { cause: new TypeError("terminated") }),
        ),
        true,
    );
    const retryPayloads: JsonObject[] = [];
    const retryRes = [
        () => new Response("Rate limited", { status: 429, headers: { "retry-after-ms": "5" } }),
        () => new Response("Overloaded", { status: 529 }),
        () =>
            antTextSse("Recovered", {
                input_tokens: 10,
                cache_creation_input_tokens: 40,
                cache_read_input_tokens: 50,
                output_tokens: 7,
            }),
    ];
    const chunks = await drain(
        mkAnt(seqFetch(retryRes, retryPayloads), { maxRetries: 3, retryBaseDelayMs: 5 }),
        { model: "claude-sonnet-4-6" },
    );
    eq(retryPayloads.length, 3);
    deq(
        chunks.find((c) => c.type === "usage"),
        {
            type: "usage",
            inputTokens: 100,
            outputTokens: 7,
            cachedTokens: 50,
            cacheCreationTokens: 40,
        },
    );
    for (const [kind, status, body, isOvf] of [
        ["oai", 401, "invalid_api_key", false],
        ["oai", 429, '{"error":{"code":"insufficient_quota"}}', false],
        ["ant", 400, "prompt is too long: 210000 tokens > 200000 maximum", true],
    ] as const) {
        let tries = 0;
        const f: FetchLike = async () => ((tries += 1), new Response(body, { status }));
        const ch =
            kind === "oai"
                ? mkOai(f, { maxRetries: 3, retryBaseDelayMs: 5 })
                : mkAnt(f, { maxRetries: 3, retryBaseDelayMs: 5 });
        await assert.rejects(
            () => drain(ch, { model: kind === "oai" ? "gpt-5.4" : "claude-sonnet-4-6" }),
            (e: unknown) => !isOvf || e instanceof ContextOverflowError,
        );
        eq(tries, 1);
    }
    const partialCases: Array<[ModelChannel, string]> = [
        [
            mkOai(async () => sseRes([evObj("response.output_text.delta", { delta: "partial" })]), {
                maxRetries: 0,
            }),
            "gpt-5.4",
        ],
        [
            mkAnt(
                async () =>
                    sseRes([
                        evObj("content_block_delta", {
                            index: 0,
                            delta: { type: "text_delta", text: "partial" },
                        }),
                    ]),
                { maxRetries: 0 },
            ),
            "claude-sonnet-4-6",
        ],
    ];
    for (const [ch, model] of partialCases)
        await assert.rejects(
            () => drain(ch, { model }),
            (e: unknown) => e instanceof StreamInterruptedError,
        );
    const brokenRes = () =>
        new Response(
            mkStream(
                [evObj("response.output_text.delta", { delta: "CORRUPT_PARTIAL_" })],
                new TypeError("terminated"),
            ),
            { status: 200, headers: { "content-type": "text/event-stream" } },
        );
    const chaosPayloads: JsonObject[] = [];
    const chaosRes = [
        () => new Response("429", { status: 429, headers: { "retry-after-ms": "2" } }),
        () => new Response("503", { status: 503 }),
        brokenRes,
        () =>
            sseRes([
                ...oaiFn("fc_ok", "call_ok", "ds_file_read", '{"path":"ok.ts"}'),
                oaiDone({ input_tokens: 50, output_tokens: 10 }),
            ]),
        () => oaiTextSse("Clean final answer.", { input_tokens: 60, output_tokens: 8 }),
    ];
    const toolCalls: string[] = [];
    const chaosExec = mkExec([readTool], async (n, i) => {
        toolCalls.push(`${n}:${JSON.stringify(i)}`);
        return { output: "export const ok = 1;" };
    });
    const chaosDrv = seqDriver({ OPENAI_API_KEY: "test-key" }, chaosRes, chaosPayloads, {
        retryBaseDelayMs: 2,
    });
    const oaiCfg = {
        apiProtocol: "openai-responses" as const,
        apiBaseUrl: "https://api.example.test/v1",
        model: "gpt-5.4",
    };
    const chaos = await runTurn(
        chaosDrv,
        { thread: mkThread("t-chaos"), toolExecutor: chaosExec },
        oaiCfg,
    );
    eq(chaos.res.status, "completed");
    eq(chaos.res.assistantText, "Clean final answer.");
    eq(chaosPayloads.length, 5);
    deq(toolCalls, ['ds_file_read:{"path":"ok.ts"}']);
    ok(!chaos.res.assistantText?.includes("CORRUPT_PARTIAL_"));
    let customCalls = 0;
    const rawDrv = new NativeDriver({
        retryBaseDelayMs: 2,
        channelFactory: () => ({
            async *stream() {
                if (++customCalls === 1) {
                    yield th("partial-think");
                    yield td("partial-text");
                    throw new TypeError("terminated");
                }
                yield* [th("clean-think"), td("Recovered text."), DONE];
            },
        }),
    });
    const raw = await runTurn(rawDrv, { thread: mkThread("t-raw-reset") });
    eq(raw.res.status, "completed");
    eq(raw.res.assistantText, "Recovered text.");
    eq(customCalls, 2);
    const deltas = evOf(raw.events, "assistant_delta");
    eq(deltas.length, 2);
    assert.notEqual(deltas[0]?.itemId, deltas[1]?.itemId);
});

test("Native v2: protocol replay fixes (Chat Completions, Anthropic thinking/signatures, OpenAI encrypted_content/incomplete, KV prefix ordering)", async () => {
    const chatPayloads: JsonObject[] = [];
    const chatS1 = () =>
        sseRes([
            chatD({ reasoning_content: "Step 1 reasoning" }),
            chatTc({ name: "ds_file_read", arguments: '{"path":' }, { id: "tc_a" }),
            chatTc({ name: "ds_file_read", arguments: '"a.ts"}' }, { id: "tc_a" }),
            chatTc({ name: "ds_file_read", arguments: "{bad json" }, { id: "tc_b" }),
            chatD({}, "tool_calls"),
            chatSse("[DONE]"),
        ]);
    const chatS2 = () =>
        sseRes([chatD({ content: "Recovered from bad JSON." }, "stop"), chatSse("[DONE]")]);
    const chatRan: string[] = [];
    const chatExec = mkExec(
        [readTool],
        async (n, i) => (chatRan.push(`${n}:${JSON.stringify(i)}`), { output: "file contents" }),
    );
    const chatRes = await runTurn(
        seqDriver({ OPENAI_API_KEY: "test-key" }, [chatS1, chatS2], chatPayloads),
        {
            thread: mkThread("thread-chat-1", { model: "deepseek-reasoner" }),
            reasoningEffort: "high",
            toolExecutor: chatExec,
        },
        {
            apiProtocol: "openai-chat",
            apiBaseUrl: "https://chat.example.test/v1",
            model: "deepseek-reasoner",
        },
    );
    eq(chatRes.res.status, "completed");
    eq(chatRes.res.assistantText, "Recovered from bad JSON.");
    deq(chatRan, ['ds_file_read:{"path":"a.ts"}']);
    eq(chatPayloads[0]?.reasoning_effort, "high");
    const cMsgs = chatPayloads[1]?.messages as Array<{
        role: string;
        reasoning_content?: string;
        tool_calls?: Array<{ function: { name: string } }>;
        content?: string;
        tool_call_id?: string;
    }>;
    const cAssts = cMsgs.filter((m) => m.role === "assistant");
    eq(cAssts.length, 1);
    eq(cAssts[0]?.reasoning_content, "Step 1 reasoning");
    deq(
        cAssts[0]?.tool_calls?.map((t) => t.function.name),
        ["ds_file_read", "ds_file_read"],
    );
    match(
        cMsgs.find((m) => m.role === "tool" && m.tool_call_id === "tc_b")?.content ?? "",
        /Invalid JSON arguments/i,
    );
    const antPayloads: JsonObject[] = [];
    const antS1 = () =>
        sseRes([
            aStart({
                input_tokens: 50,
                cache_creation_input_tokens: 100,
                cache_read_input_tokens: 0,
            }),
            ...aThink(0, "Deep thought", "sig_part_1", "_part_2"),
            ...aBlk(1, { type: "redacted_thinking", data: "opaque_redacted_blob" }),
            ...aTool(2, "toolu_fail", "ds_file_read", '{"path":"missing.ts"}'),
            ...aEnd("tool_use", 30),
        ]);
    const antS2 = () =>
        antTextSse("File was missing.", {
            input_tokens: 20,
            cache_read_input_tokens: 180,
            output_tokens: 10,
        });
    const antExec = mkExec([readTool], async () => ({ output: "ENOENT", isError: true }));
    const antRes = await runTurn(
        seqDriver({ ANTHROPIC_API_KEY: "sk-ant-key" }, [antS1, antS2], antPayloads),
        {
            thread: mkThread("thread-ant-1", { model: "claude-sonnet-4-6" }),
            reasoningEffort: "medium",
            toolExecutor: antExec,
        },
        { apiProtocol: "anthropic-messages", model: "claude-sonnet-4-6" },
    );
    eq(antRes.res.status, "completed");
    eq(antRes.res.assistantText, "File was missing.");
    const aMsgs = (
        antPayloads[1] as {
            messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
        }
    ).messages;
    const aAsst = aMsgs.find((m) => m.role === "assistant")!;
    deq(aAsst.content[0], {
        type: "thinking",
        thinking: "Deep thought",
        signature: "sig_part_1_part_2",
    });
    deq(aAsst.content[1], { type: "redacted_thinking", data: "opaque_redacted_blob" });
    eq(aAsst.content[2]?.type, "tool_use");
    const toolRes = aMsgs.at(-1)!;
    eq(toolRes.role, "user");
    eq(toolRes.content[0]?.type, "tool_result");
    eq(toolRes.content[0]?.is_error, true);
    deq(toolRes.content[0]?.cache_control, { type: "ephemeral" });
    const oaiPayloads: JsonObject[] = [];
    const rItem = {
        id: "rs_123",
        type: "reasoning",
        summary: [{ type: "summary_text", text: "Thinking..." }],
        encrypted_content: "enc_abc_xyz",
    };
    const oaiS1 = () =>
        sseRes([
            evObj("response.output_item.done", { item: rItem }),
            ...oaiFn("fc_item_99", "call_99", "ds_file_read", '{"path":"x.ts"}'),
            oaiDone({ input_tokens: 100, output_tokens: 20 }),
        ]);
    const incMeta = {
        response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
    };
    const oaiS2 = () =>
        sseRes([
            oaiAddFn("fc_trunc", "call_trunc", "ds_file_read"),
            evObj("response.function_call_arguments.delta", {
                item_id: "fc_trunc",
                delta: '{"path":"cut',
            }),
            evObj("response.incomplete", incMeta),
        ]);
    const oaiS3 = () => oaiTextSse("Finished cleanly.", { input_tokens: 140, output_tokens: 12 });
    const oaiCalls: string[] = [];
    const oaiExec = mkExec(
        [readTool],
        async (_n, i) => (oaiCalls.push(JSON.stringify(i)), { output: "export const x = 1;" }),
    );
    const oaiRes = await runTurn(
        seqDriver({ OPENAI_API_KEY: "sk-test" }, [oaiS1, oaiS2, oaiS3], oaiPayloads),
        {
            thread: mkThread("thread-oai-cache-key", { model: "gpt-5.4" }),
            reasoningEffort: "xhigh",
            toolExecutor: oaiExec,
        },
        { apiProtocol: "openai-responses", model: "gpt-5.4" },
    );
    eq(oaiRes.res.status, "completed");
    eq(oaiRes.res.assistantText, "Finished cleanly.");
    deq(oaiCalls, ['{"path":"x.ts"}']);
    ok(hasNotice(oaiRes.events, /max_output_tokens/, "warning"));
    eq(oaiPayloads[0]?.store, false);
    deq(oaiPayloads[0]?.include, ["reasoning.encrypted_content"]);
    eq(oaiPayloads[0]?.prompt_cache_key, "thread-oai-cache-key");
    const step2In = oaiPayloads[1]?.input as Array<Record<string, unknown>>;
    eq(step2In.find((i) => i.type === "reasoning")?.encrypted_content, "enc_abc_xyz");
    const fn = step2In.find((i) => i.type === "function_call");
    eq(fn?.id, "fc_item_99");
    eq(fn?.call_id, "call_99");
    eq(fn?.status, "completed");
    const checkKv = async (
        ch: (f: FetchLike) => ModelChannel,
        req: Partial<ModelStreamRequest> & { model: string },
        res: () => Response,
        keys: string,
    ) => {
        const bodies: JsonObject[] = [];
        const msgs = [
            { role: "system" as const, content: "Static" },
            { role: "user" as const, content: "Input" },
        ];
        await drain(ch(seqFetch([res], bodies)), { ...req, messages: msgs, tools: [readTool] });
        deq(Object.keys(bodies[0]!), keys.split(" "));
    };
    await checkKv(
        (f) => mkOai(f, { mode: "responses", maxRetries: 0 }),
        { model: "gpt-5.4", threadId: "t-p", reasoningEffort: "high", maxTokens: 1024 },
        () => oaiTextSse("ok", { input_tokens: 10, output_tokens: 2 }),
        "model store stream include prompt_cache_key prompt_cache_retention reasoning max_output_tokens instructions tools input",
    );
    await checkKv(
        (f) => mkOai(f, { mode: "chat", maxRetries: 0 }),
        { model: "gpt-5.4", reasoningEffort: "medium", maxTokens: 1024 },
        () => sseRes([chatD({ content: "ok" }, "stop"), chatSse("[DONE]")]),
        "model stream stream_options reasoning_effort max_tokens tools messages",
    );
    await checkKv(
        (f) => mkAnt(f, { maxRetries: 0 }),
        { model: "claude-sonnet-4-6", reasoningEffort: "low", maxTokens: 2048 },
        () => antTextSse("ok", { input_tokens: 10, output_tokens: 2 }),
        "model max_tokens stream thinking output_config system tools messages",
    );
});

test("Native v2: parallel read-only tools, immediate steer skip, dynamic tool refresh, $skill dedup, doom-loop guard & poll/task_input exemptions", async () => {
    let inFlight = 0;
    let maxConc = 0;
    const slow = (name: string, out: string) => ({
        descriptor: mkTool(name),
        handler: async () => {
            maxConc = Math.max(maxConc, ++inFlight);
            await sleep(25);
            inFlight -= 1;
            return { output: out };
        },
    });
    const parTurns = [
        [
            tc("r1", "ds_file_read", { path: "1.ts" }),
            tc("r2", "ds_file_glob", { pattern: "*.ts" }),
            tc("r3", "ds_file_grep", { pattern: "foo" }),
            DONE,
        ],
        [td("All read."), DONE],
    ];
    const par = await replay(parTurns, {
        tools: [
            slow("ds_file_read", "file-1"),
            slow("ds_file_glob", "1.ts"),
            slow("ds_file_grep", "foo:1"),
        ],
    });
    eq(par.result.status, "completed");
    ok(maxConc >= 2);
    deq(
        evOf(par.events, "tool_end").map((e) => e.callId),
        ["r1", "r2", "r3"],
    );
    const st = await replay(
        [
            [
                tc("b1", "ds_bash_run", { command: "echo 1" }),
                tc("b2", "ds_bash_run", { command: "echo 2" }),
                DONE,
            ],
            [td("Steered."), DONE],
        ],
        {
            tools: [rTool("ds_bash_run")],
            steers: [{ afterToolCall: 1, message: "Stop and pivot now." }],
        },
    );
    eq(st.toolInvocations.length, 1);
    match(endErr(st.events, "b2"), /Skipped.*steering/i);
    ok(
        st.modelRequests[1]?.messages.some(
            (m) => m.role === "user" && m.content === "Stop and pivot now.",
        ),
    );
    let spawned = false;
    const recorded: ModelStreamRequest[] = [];
    const loop = (n: number) => () => [
        tc(`loop_${n}`, "ds_file_read", { path: "README.md" }),
        DONE,
    ];
    const dynDrv = scripted(
        [
            () => [tc("sp1", "agent_spawn", { task: "sub" }), DONE],
            loop(2),
            loop(3),
            loop(4),
            () => [td("Broke out of loop."), DONE],
        ],
        recorded,
    );
    const dynExec = mkExec(
        () => [mkTool("agent_spawn"), readTool, ...(spawned ? [mkTool("agent_poll")] : [])],
        async (n) =>
            n === "agent_spawn"
                ? ((spawned = true), { output: "spawned c1" })
                : { output: "still running" },
    );
    const dynRes = await runTurn(dynDrv, {
        thread: mkThread("t-dyn"),
        turnId: "turn-dyn-1",
        inputText: '<skill name="review">Full instructions</skill>\ncheck repo',
        history: [uMsg(1, "$review check repo", "turn-dyn-1", "t-dyn", "u-raw")],
        toolExecutor: dynExec,
    });
    eq(dynRes.res.status, "completed");
    eq(dynRes.res.assistantText, "Broke out of loop.");
    const step1Users = recorded[0].messages.filter((m) => m.role === "user");
    eq(step1Users.length, 1);
    match(step1Users[0].content, /Full instructions/);
    deq(names(recorded[0].tools), ["agent_spawn", "ds_file_read"]);
    deq(names(recorded[1].tools), ["agent_spawn", "ds_file_read", "agent_poll"]);
    ok(recorded[4].messages.some((m) => m.role === "user" && m.content.includes("[System Guard]")));
    const polls = Array.from({ length: 4 }, (_, i) => () => [
        tc(`poll_${i + 1}`, "agent_poll", { agents: ["worker-1"], cursor: 0 }),
        DONE,
    ]);
    const tasks = Array.from({ length: 4 }, (_, i) => () => [
        tc(`proxy_task_${i + 5}`, "tool_call", {
            name: "ds_task_input",
            arguments: { taskId: "bg-1", input: "" },
        }),
        DONE,
    ]);
    const pollDrv = scripted([
        ...polls,
        ...tasks,
        () => [td("All polling finished cleanly."), DONE],
    ]);
    const pollRes = await runTurn(pollDrv, {
        thread: mkThread("t-poll-exempt"),
        approvalProfile: "full-auto",
        toolExecutor: mkExec([mkTool("agent_poll"), mkTool("tool_call")], async () => ({
            output: "running",
        })),
    });
    eq(pollRes.res.status, "completed");
    eq(pollRes.res.assistantText, "All polling finished cleanly.");
    ok(!hasNotice(pollRes.events, /repeated the exact same tool call/i));
    const proxied = evOf(pollRes.events, "tool_start").filter((e) =>
        e.callId.startsWith("proxy_task_"),
    );
    eq(proxied.length, 4);
    eq(proxied[0]?.toolName, "tool_call -> ds_task_input");
    const replayed = compileContext([
        uMsg(1, "Check task", "turn-1", "t-poll-exempt"),
        tItem(
            2,
            "proxy_task_5",
            "tool_call -> ds_task_input",
            { name: "ds_task_input", arguments: { taskId: "bg-1" } },
            "running",
            "turn-1",
            "t-poll-exempt",
        ),
    ]);
    eq(replayed.messages.find((m) => m.toolCalls?.length)?.toolCalls?.[0]?.name, "tool_call");
});

test("Native v2: LLM compactConversation (direct & thread-based), auto-overflow compaction_applied + persistence, and rollbackConversation abort", async () => {
    const isCmp = (r: ModelStreamRequest) =>
        !r.tools.length && r.messages[0]?.content.includes("context summarization assistant");
    const ovfRecorded: ModelStreamRequest[] = [];
    let ovfCalls = 0;
    const sum1 =
        "## User Goal & Constraints\nKeep strict TS.\n## Active Plan & Progress\nStep 1 done.";
    const ovfStream: ModelChannel = {
        async *stream(req) {
            if (isCmp(req)) {
                yield* [td(sum1), { type: "usage", inputTokens: 80, outputTokens: 25 }, DONE];
                return;
            }
            ovfRecorded.push({ ...req, messages: [...req.messages], tools: [...req.tools] });
            if (++ovfCalls === 1)
                throw new ContextOverflowError("context_length_exceeded: too many tokens", 400);
            yield* [
                td(`Response #${ovfRecorded.length}`),
                { type: "usage", inputTokens: 120, outputTokens: 15 },
                DONE,
            ];
        },
    };
    const driver = new NativeDriver({ channelFactory: () => ovfStream });
    const history = [
        uMsg(1, "Initial huge task", "turn-0", "t-ovf"),
        tItem(
            2,
            "c-h2",
            "ds_file_read",
            { path: "src/app.ts" },
            "export const app = 1;",
            "turn-0",
            "t-ovf",
        ),
        aMsg(3, "Read src/app.ts", "turn-0", "t-ovf"),
    ];
    const oai = mkInst({ apiProtocol: "openai-responses" });
    const cDirect = await driver.compactConversation(oai, { history });
    eq(cDirect.usedLlm, true);
    assertAll(cDirect.summary, [/User Goal & Constraints/, /src\/app\.ts/]);
    ovfCalls = 0;
    const rec1 = await runTurn(
        driver,
        { thread: mkThread("t-ovf"), turnId: "turn-2", history },
        oai,
    );
    eq(rec1.res.status, "completed");
    ok(hasNotice(rec1.events, /Context window exceeded/i));
    const compEv = evOf(rec1.events, "compaction_applied")[0];
    ok(compEv && compEv.compactedUpToSeq !== undefined && compEv.compactedUpToSeq >= 1);
    match(compEv.summary, /Keep strict TS/);
    const rec2 = await runTurn(
        driver,
        { thread: mkThread("t-ovf"), turnId: "turn-3", history },
        oai,
    );
    eq(rec2.res.status, "completed");
    ok(ovfRecorded.at(-1)?.messages.some((m) => m.content.includes("Keep strict TS")));
    const captured: ModelStreamRequest[] = [];
    const cmpText =
        "## User Goal & Constraints\n- Export `computeTokenHash`\n- Error code `ERR_TOKEN_EXPIRED`\n- Forbidden: `eval`";
    const tDrv = scripted(
        [(req) => [td(isCmp(req) ? cmpText : "Using computeTokenHash."), DONE]],
        captured,
    );
    const thread = mkThread("t-cmp-1");
    const cHist = [
        uMsg(
            1,
            "Must export computeTokenHash, return ERR_TOKEN_EXPIRED, never use eval.",
            "turn-1",
            thread.id,
        ),
        aMsg(2, "Noted.", "turn-1", thread.id),
    ];
    const cOut = await tDrv.compactConversation(oai, thread, undefined, cHist);
    eq(cOut.compacted, true);
    ok(cOut.summary);
    assertAll(cOut.summary, [/computeTokenHash/, /ERR_TOKEN_EXPIRED/, /eval/]);
    match(captured[0]?.messages[0]?.content ?? "", /Turn 1 constraints/i);
    const notice = nMsg(
        3,
        `[Compacted Conversation Summary]\n${cOut.summary}`,
        undefined,
        thread.id,
        `compacted:${thread.id}:3`,
    );
    const t2Thread = { ...thread, compactionSummary: cOut.summary, compactedUpToSeq: 3 };
    const t2 = await runTurn(
        tDrv,
        {
            thread: t2Thread,
            turnId: "turn-2",
            inputText: "Implement now.",
            history: [notice, uMsg(4, "Implement now.", "turn-2", thread.id)],
        },
        oai,
    );
    eq(t2.res.status, "completed");
    const matches = (captured[1]?.messages ?? []).filter((m) =>
        m.content.includes("ERR_TOKEN_EXPIRED"),
    );
    eq(matches.length, 1);
    eq(matches[0]?.content, cOut.summary);
    let started!: () => void;
    const runStarted = new Promise<void>((r) => (started = r));
    const blocking = new NativeDriver({
        channelFactory: () => ({
            async *stream(req) {
                started();
                await waitAbort(req.signal);
                yield DONE;
            },
        }),
    });
    const rbThread = mkThread("t-rollback-active");
    const activeP = runTurn(blocking, { thread: rbThread });
    await runStarted;
    eq(await blocking.rollbackConversation(mkInst(), rbThread, "turn-0"), true);
    eq((await activeP).res.status, "aborted");
});

test("Native v2: buildNativeSystemPrompt workspace discovery, mode gating, tool_search/tool_call, and remote instances", async (t) => {
    const ws = await mkTmp(t, "devshell-native-prompt-");
    noMatch(DEFAULT_NATIVE_SYSTEM_PROMPT, /plan_update|plan_read/);
    clearWorkspacePromptCache();
    t.after(clearWorkspacePromptCache);
    await writeFile(join(ws, "AGENTS.md"), "Always run timeout 20s tests.", "utf8");
    await mkdir(join(ws, ".git"), { recursive: true });
    await writeFile(join(ws, ".git", "HEAD"), "ref: refs/heads/feat/native-v2\n", "utf8");
    await mkdir(join(ws, ".agents", "skills", "code-audit"), { recursive: true });
    await writeFile(
        join(ws, ".agents", "skills", "code-audit", "SKILL.md"),
        "---\nname: code-audit\ndescription: Audit code quality and security\n---\n# Body",
        "utf8",
    );
    const wsPrompt = await buildNativeSystemPrompt({
        thread: mkThread("t-prompt", { target: { instance: "local", path: ws } }),
        tools: [mkTool("ds_file_edit")],
    });
    assertAll(wsPrompt, [
        /Begin Patch/,
        new RegExp(ws.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")),
        /feat\/native-v2/,
        /Always run timeout 20s tests\./,
        /\$code-audit/,
        /Audit code quality and security/,
    ]);
    const sp = (
        mode: ThreadRecord["executionMode"],
        ov: Omit<Parameters<typeof buildNativeSystemPrompt>[0], "thread"> = { tools: [] },
    ) =>
        buildNativeSystemPrompt({
            thread: mkThread(`t-${mode}`, { executionMode: mode }),
            primaryInstance: "local",
            discoverWorkspaceFiles: false,
            ...ov,
        });
    const envs = [
        { instance: "local", workspace: "/repo" },
        { instance: "gpu-box", workspace: "/srv/train" },
    ];
    const disPrompt = await sp("devshell-disabled", {
        tools: [mkTool("plan_update"), mkTool("plan_read")],
        attachedEnvironments: envs,
        availableRemoteInstances: ["gpu-box", "staging"],
        enableProgrammaticToolCalling: true,
    });
    assertAll(
        disPrompt,
        [/Core Working Guidelines/],
        [
            /plan_update|plan_read/,
            /ds_file_read|ds_file_glob|ds_file_grep|ds_file_edit|ds_/,
            /Begin Patch/,
            /tool_search/,
            /Attached Environments/,
            /gpu-box|staging/,
        ],
    );
    const hybridTools = mkt(
        "ds_file_read ds_file_glob ds_file_grep ds_file_edit ui_render tool_search tool_call",
    );
    const hybridPrompt = await sp("local-hybrid", {
        tools: hybridTools,
        attachedEnvironments: [...envs, { instance: "staging" }],
    });
    assertAll(
        hybridPrompt,
        [
            /`ds_file_read`, `ds_file_glob`, `ds_file_grep`/,
            /Begin Patch/,
            /Proactively use `ui_render`/,
            /Additional tools \(background tasks `ds_task_\*`, `ds_code_eval`, remote\/extension tools, `memory`, `board`, `event_wait`, `trigger_manage`, `channel`, and peer management\) are discovered via `tool_search` and invoked via `tool_call`\./,
            /## Attached Environments/,
            /local: \/repo \(primary\)/,
            /gpu-box: \/srv\/train/,
            /staging: home/,
            /pass `instance` on supported `ds_\*` tools/,
        ],
        [/plan_update|plan_read/, /ds_environ_info|ds_environ_remote/],
    );
    const remPrompt = await sp("local-hybrid", {
        tools: [],
        availableRemoteInstances: ["gpu-box", "staging"],
    });
    assertAll(remPrompt, [
        /## Attached Environments/,
        /local: \/repo \(primary\)/,
        /gpu-box, staging/,
    ]);
});

test("Native v2: deferred-proxy KV stability, plan-mode tool_search/tool_call enforcement, and native ask_user tool", async () => {
    ok(
        PLAN_MODE_READ_ONLY_TOOLS.has("tool_search") &&
            WORKSPACE_AUTO_ALLOWED_TOOLS.has("tool_search"),
    );
    ok(
        PARALLEL_SAFE_READ_ONLY_TOOLS.has("tool_search") &&
            !PLAN_MODE_READ_ONLY_TOOLS.has("tool_call"),
    );
    const proxyNames = ["tool_search", "tool_call", "agent_spawn"];
    const proxyTools = mkt("tool_search tool_call agent_spawn");
    let spawned = false;
    let listCalls = 0;
    const dReqs: ModelStreamRequest[] = [];
    const dExec = mkExec(
        () => ((listCalls += 1), [...proxyTools, ...(spawned ? [mkTool("agent_poll")] : [])]),
        async (n) =>
            n === "agent_spawn" ? ((spawned = true), { output: "spawned c1" }) : { output: "ok" },
    );
    const dDrv = scripted(
        [
            () => [tc("call_spawn_1", "agent_spawn", { task: "sub" }), DONE],
            () => [td("Done."), DONE],
        ],
        dReqs,
    );
    const dRes = await runTurn(dDrv, {
        thread: mkThread("t-deferred-kv"),
        attachedEnvironments: [{ instance: "gpu-1", workspace: "/work" }],
        toolExecutor: dExec,
    });
    eq(dRes.res.status, "completed");
    eq(listCalls, 1);
    deq(names(dReqs[0].tools), proxyNames);
    deq(names(dReqs[1].tools), proxyNames);
    match(dReqs[0].messages[0].content, /## Attached Environments.*gpu-1: \/work/s);
    let inFlight = 0;
    let maxConc = 0;
    let planApprovals = 0;
    const ran: string[] = [];
    const pReqs: ModelStreamRequest[] = [];
    const pStep1 = [
        tc("call_ts_1", "tool_search", { query: "memory" }),
        tc("call_tc_ro", "tool_call", {
            name: "memory",
            arguments: { action: "search", query: "auth" },
        }),
        tc("call_tc_mem_mut", "tool_call", {
            name: "memory",
            arguments: { action: "upsert", scope: "project", key: "k", title: "T", content: "C" },
        }),
        tc("call_tc_mut", "tool_call", { name: "ds_bash_run", arguments: { command: "rm -rf /" } }),
        DONE,
    ];
    const pExec = mkExec(proxyTools, async (name) => {
        maxConc = Math.max(maxConc, ++inFlight);
        ran.push(name);
        await sleep(15);
        inFlight -= 1;
        return { output: `ok:${name}` };
    });
    const pDrv = scripted([() => pStep1, () => [td("Plan complete."), DONE]], pReqs);
    const pRes = await runTurn(pDrv, {
        thread: mkThread("t-plan-proxy"),
        approvalProfile: "plan",
        toolExecutor: pExec,
        requestApproval: async () => ((planApprovals += 1), "approve"),
    });
    eq(pRes.res.status, "completed");
    eq(planApprovals, 0);
    deq(names(pReqs[0].tools), ["tool_search", "tool_call"]);
    eq(maxConc, 2);
    deq(ran, ["tool_search", "tool_call"]);
    match(endErr(pRes.events, "call_tc_mem_mut"), /memory.*blocked in plan mode/i);
    match(endErr(pRes.events, "call_tc_mut"), /ds_bash_run.*blocked in plan mode/i);

    // Direct consolidated tools + agent_inspect: action-aware read-only, parallel-safe, and plan-mode safety
    ok(
        PARALLEL_SAFE_READ_ONLY_TOOLS.has("agent_inspect") &&
            PLAN_MODE_READ_ONLY_TOOLS.has("agent_inspect") &&
            WORKSPACE_AUTO_ALLOWED_TOOLS.has("agent_inspect"),
    );
    const actTools: DriverToolDescriptor[] = [
        { name: "agent_inspect", description: "inspect", inputSchema: {}, source: "bridge" },
        { name: "memory", description: "mem", inputSchema: {}, source: "bridge" },
        { name: "board", description: "board", inputSchema: {}, source: "bridge" },
        { name: "trigger_manage", description: "trig", inputSchema: {}, source: "bridge" },
        { name: "channel", description: "chan", inputSchema: {}, source: "bridge" },
    ];
    let actConc = 0;
    let actMaxConc = 0;
    const actRan: string[] = [];
    const actStep = [
        tc("a1", "agent_inspect", { view: "threads" }),
        tc("a2", "memory", { action: "get", key: "k" }),
        tc("a3", "board", { action: "read" }),
        tc("a4", "trigger_manage", { action: "list" }),
        tc("a5", "channel", { action: "list" }),
        tc("b1", "memory", { action: "delete", id: "m1" }),
        tc("b2", "board", { action: "post", title: "T", content: "C" }),
        tc("b3", "trigger_manage", { action: "delete", triggerId: "tr1" }),
        tc("b4", "channel", { action: "send", text: "hi" }),
        DONE,
    ];
    const actExec = mkExec(actTools, async (name, input) => {
        actMaxConc = Math.max(actMaxConc, ++actConc);
        const act =
            typeof input === "object" && input && "action" in input ? String(input.action) : "view";
        actRan.push(`${name}:${act}`);
        await sleep(15);
        actConc -= 1;
        return { output: `ok:${name}:${act}` };
    });
    const actReqs: ModelStreamRequest[] = [];
    const actDrv = scripted([() => actStep, () => [td("Action check done."), DONE]], actReqs);
    const actRes = await runTurn(actDrv, {
        thread: mkThread("t-plan-actions"),
        approvalProfile: "plan",
        toolExecutor: actExec,
    });
    eq(actRes.res.status, "completed");
    deq(names(actReqs[0].tools), ["agent_inspect", "memory", "board", "trigger_manage", "channel"]);
    eq(actMaxConc, 5);
    deq(actRan, [
        "agent_inspect:view",
        "memory:get",
        "board:read",
        "trigger_manage:list",
        "channel:list",
    ]);
    for (const cid of ["b1", "b2", "b3", "b4"])
        match(endErr(actRes.events, cid), /blocked in plan mode/i);
    const askReqs: ModelStreamRequest[] = [];
    const dbOpts = [
        { id: "pg", label: "PostgreSQL" },
        { id: "sqlite", label: "SQLite" },
    ];
    const ask1 = tc("ask-1", ASK_USER_TOOL_NAME, {
        header: "Database",
        prompt: "Which database should we target?",
        options: dbOpts,
        allowFreeText: true,
    });
    const ask2 = tc("ask-2", ASK_USER_TOOL_NAME, { prompt: "Confirm migration window?" });
    let qCount = 0;
    let askApprovals = 0;
    const askHandler: NonNullable<DriverTurnContext["requestUserInput"]> = async (req) => {
        if (++qCount === 1) {
            eq(req.header, "Database");
            eq(req.options?.length, 2);
            return { cancelled: false, selectedOptionIds: ["pg"], answer: "Use version 16" };
        }
        return { cancelled: true };
    };
    const askDrv = scripted(
        [() => [ask1, DONE], () => [ask2, DONE], () => [td("Proceeding with PostgreSQL."), DONE]],
        askReqs,
    );
    const askRes = await runTurn(askDrv, {
        thread: mkThread("t-ask-user"),
        approvalProfile: "plan",
        requestApproval: async () => ((askApprovals += 1), "approve"),
        requestUserInput: askHandler,
    });
    eq(askRes.res.status, "completed");
    eq(askRes.res.assistantText, "Proceeding with PostgreSQL.");
    eq(askApprovals, 0);
    eq(qCount, 2);
    ok(askReqs[0].tools.some((t) => t.name === ASK_USER_TOOL_NAME));
    match(askReqs[0].messages[0].content, /`ask_user`/);
    const toolMsgs = askReqs[2].messages.filter((m) => m.role === "tool");
    eq(toolMsgs.length, 2);
    match(toolMsgs[0].content, /Selected options: pg \(PostgreSQL\).*Answer: Use version 16/s);
    match(toolMsgs[1].content, /cancelled/i);
});

test("NativeDriver: Anthropic promptCacheExpiresAt, generateText, and ui_render step formatting", async () => {
    const mkCh = (chunks: ModelStreamChunk[], reqs?: ModelStreamRequest[]) => ({
        channelFactory: () => ({
            async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
                reqs?.push(req);
                for (const c of chunks) yield c;
            },
        }),
    });
    for (const [proto, createTok, refreshOnRead, expectExp] of [
        ["anthropic-messages", 250, false, true],
        ["anthropic-messages", 0, false, false],
        ["anthropic-messages", 0, true, true],
        ["openai-responses", 250, true, false],
    ] as const) {
        const before = Date.now();
        const drv = new NativeDriver(
            mkCh([
                td("ok"),
                {
                    type: "usage",
                    inputTokens: 300,
                    outputTokens: 10,
                    cachedTokens: 50,
                    cacheCreationTokens: createTok,
                },
                DONE,
            ]),
        );
        const { res, events } = await runTurn(
            drv,
            {
                thread: mkThread("t-cache"),
                inputText: "hi",
                refreshPromptCacheTtlOnRead: refreshOnRead,
            },
            { apiProtocol: proto },
        );
        const uEv = evOf(events, "token_usage")[0];
        ok(uEv);
        eq(uEv.cacheCreationTokens, createTok);
        if (expectExp) {
            assertCacheWindow(uEv.promptCacheExpiresAt, before, 3_600_000);
            eq(res.tokenUsage?.promptCacheExpiresAt, uEv.promptCacheExpiresAt);
        } else eq(uEv.promptCacheExpiresAt, undefined);
    }

    {
        const before = Date.now();
        const drv5m = new NativeDriver({
            channelFactory: () => ({
                promptCacheTtl: "5m",
                async *stream() {
                    yield td("ok");
                    yield {
                        type: "usage",
                        inputTokens: 300,
                        outputTokens: 10,
                        cachedTokens: 50,
                        cacheCreationTokens: 250,
                    };
                    yield DONE;
                },
            }),
        });
        const { events } = await runTurn(
            drv5m,
            { thread: mkThread("t-cache-5m"), inputText: "hi" },
            { apiProtocol: "anthropic-messages" },
        );
        assertCacheWindow(evOf(events, "token_usage")[0]?.promptCacheExpiresAt, before, 300_000);
    }

    const genReqs: ModelStreamRequest[] = [];
    const oai = mkInst({ id: "n-gen", apiProtocol: "openai-responses", model: "gpt-5.4" });
    const genDrv = new NativeDriver(mkCh([td("  Concise title \n"), DONE], genReqs));
    eq(await genDrv.generateText(oai, "Summarize", "Be brief"), "Concise title");
    deq(
        [genReqs[0]?.maxTokens, genReqs[0]?.reasoningEffort, genReqs[0]?.tools.length],
        [256, "none", 0],
    );
    eq(
        await genDrv.generateText({ ...oai, model: undefined, models: undefined }, "Summarize"),
        undefined,
    );
    eq(await new NativeDriver({ env: {} }).generateText(oai, "Summarize"), undefined);
    const errDrv = new NativeDriver({
        channelFactory: () => ({
            async *stream(): AsyncIterable<ModelStreamChunk> {
                if (Date.now() < 0) yield DONE;
                throw new Error("boom");
            },
        }),
    });
    eq(await errDrv.generateText(oai, "Summarize"), undefined);

    const mkUi = (ov: { plainText?: string; summary?: string; title?: string }): StepItem => ({
        kind: "ui_render",
        id: "ui-1",
        ...baseItem(1),
        ...(ov.plainText !== undefined ? { plainText: ov.plainText } : {}),
        spec: {
            ...(ov.title ? { title: ov.title } : {}),
            ...(ov.summary ? { summary: ov.summary } : {}),
            root: { type: "text", text: "x" },
        },
    });
    for (const [ov, compactLine, verboseLine] of [
        [
            { plainText: "Revenue up 20%", summary: "Sum", title: "T" },
            "- UI: Revenue up 20%",
            "UI: Revenue up 20%",
        ],
        [{ summary: "Latency chart", title: "T" }, "- UI: Latency chart", "UI: Latency chart"],
        [{ title: "Build Status" }, "- UI: Build Status", "UI: Build Status"],
        [{}, "- UI: [UI]", "UI: [UI]"],
    ] as const) {
        const item = mkUi(ov);
        eq(formatStepItemLine(item, false), compactLine);
        eq(formatStepItemLine(item, true), verboseLine);
    }
    ok(
        compileContext([mkUi({ title: "Metrics" })]).messages.some((m) =>
            m.content.includes("[UI] Metrics"),
        ),
    );
});

test("Hardening: cross-turn replayMeta persistence/rehydration & OpenAI invalid_encrypted_content/prompt_cache_retention fallbacks", async () => {
    const antMeta = serializeReplayMetadata({
        groupKey: "turn-1:step:0",
        thinkingBlocks: [
            { type: "thinking", thinking: "Checked auth", signature: "sig_persisted_1" },
            { type: "redacted_thinking", data: "redacted_persisted_2" },
        ],
        reasoningContent: "Checked auth",
    });
    const oaiReason = j<JsonObject>(
        '{"id":"rs_persist_1","type":"reasoning","summary":[{"type":"summary_text","text":"Analyzed diff"}],"encrypted_content":"enc_persisted_blob"}',
    );
    const oaiThinkMeta = serializeReplayMetadata({
        groupKey: "turn-1:step:0",
        thinkingBlocks: [{ type: "thinking", thinking: "Analyzed diff", providerData: oaiReason }],
        reasoningContent: "Analyzed diff",
    });
    const oaiToolMeta = serializeReplayMetadata({
        groupKey: "turn-1:step:0",
        toolCallItemId: "fc_persisted_42",
    });
    deq(
        [
            deserializeReplayMetadata(antMeta)?.thinkingBlocks?.length,
            deserializeReplayMetadata(oaiToolMeta)?.toolCallItemId,
        ],
        [2, "fc_persisted_42"],
    );

    const rehydrate = async (
        env: Record<string, string>,
        apiProtocol: "anthropic-messages" | "openai-responses" | "openai-chat",
        model: string,
        thrId: string,
        history: StepItem[],
        responses: Array<() => Response>,
    ) => {
        const bodies: JsonObject[] = [];
        const out = await runTurn(
            seqDriver(env, responses, bodies),
            { thread: mkThread(thrId, { model }), turnId: "turn-2", inputText: "Next", history },
            { apiProtocol, model },
        );
        return { ...out, bodies };
    };

    const ant = await rehydrate(
        { ANTHROPIC_API_KEY: "sk-ant" },
        "anthropic-messages",
        "claude-sonnet-4-6",
        "t-ant-rehydrate",
        [
            uMsg(1, "Turn 1", "turn-1", "t-ant-rehydrate"),
            thItem(2, "Checked auth", antMeta, "turn-1", "t-ant-rehydrate"),
            aMsg(3, "Turn 1 answer", "turn-1", "t-ant-rehydrate"),
        ],
        [() => antTextSse("Turn 2 complete.")],
    );
    eq(ant.res.status, "completed");
    const antAsst = (
        ant.bodies[0]!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
    ).find((m) => m.role === "assistant")!;
    deq(antAsst.content.slice(0, 2), [
        { type: "thinking", thinking: "Checked auth", signature: "sig_persisted_1" },
        { type: "redacted_thinking", data: "redacted_persisted_2" },
    ]);

    const oai = await rehydrate(
        { OPENAI_API_KEY: "sk-oai" },
        "openai-responses",
        "gpt-5.4",
        "t-oai-rehydrate",
        [
            uMsg(1, "Inspect code", "turn-1", "t-oai-rehydrate"),
            thItem(2, "Analyzed diff", oaiThinkMeta, "turn-1", "t-oai-rehydrate"),
            tItem(
                3,
                "call_42",
                "ds_file_read",
                { path: "src/a.ts" },
                "export const a = 1;",
                "turn-1",
                "t-oai-rehydrate",
                oaiToolMeta,
            ),
            aMsg(4, "Done turn 1", "turn-1", "t-oai-rehydrate"),
        ],
        [
            () =>
                new Response('{"error":{"code":"invalid_encrypted_content","message":"expired"}}', {
                    status: 400,
                }),
            () => oaiTextSse("Recovered after stripping stale encrypted_content."),
        ],
    );
    deq(
        [oai.res.status, oai.res.assistantText, oai.bodies.length],
        ["completed", "Recovered after stripping stale encrypted_content.", 2],
    );
    const [in0, in1] = oai.bodies.map((b) => b.input as Array<Record<string, unknown>>);
    deq(
        [
            in0!.find((i) => i.type === "reasoning")?.encrypted_content,
            in0!.find((i) => i.type === "function_call")?.id,
            in1!.find((i) => i.type === "reasoning"),
            in1!.find((i) => i.type === "function_call")?.id,
        ],
        ["enc_persisted_blob", "fc_persisted_42", undefined, "fc_persisted_42"],
    );

    const dsMeta = serializeReplayMetadata({
        groupKey: "turn-1:step:0",
        reasoningContent: "DeepSeek chain of thought",
    });
    const ds = await rehydrate(
        { OPENAI_API_KEY: "sk-ds" },
        "openai-chat",
        "deepseek-reasoner",
        "t-ds-rehydrate",
        [
            uMsg(1, "Solve", "turn-1", "t-ds-rehydrate"),
            thItem(2, "DeepSeek chain of thought", dsMeta, "turn-1", "t-ds-rehydrate"),
            aMsg(3, "Solved", "turn-1", "t-ds-rehydrate"),
        ],
        [() => sseRes([chatD({ content: "DeepSeek turn 2 ok." }, "stop"), chatSse("[DONE]")])],
    );
    const dsAsst = (ds.bodies[0]!.messages as Array<Record<string, unknown>>).find(
        (m) => m.role === "assistant",
    );
    eq(dsAsst?.reasoning_content, "DeepSeek chain of thought");

    const retBodies: JsonObject[] = [];
    const retCh = mkOai(
        seqFetch(
            [
                () =>
                    new Response(
                        '{"error":{"message":"Unknown parameter: prompt_cache_retention"}}',
                        { status: 400 },
                    ),
                () => oaiTextSse("Fallback 1 ok"),
                () => oaiTextSse("Fallback 2 ok"),
            ],
            retBodies,
        ),
        { maxRetries: 0 },
    );
    await drain(retCh, { model: "gpt-5.4", threadId: "t-ret" });
    await drain(retCh, { model: "gpt-5.4", threadId: "t-ret" });
    deq(
        [
            retBodies.length,
            retBodies[0]!.prompt_cache_retention,
            "prompt_cache_retention" in retBodies[1]!,
            "prompt_cache_retention" in retBodies[2]!,
        ],
        [3, "24h", false, false],
    );
});

test("Hardening: Anthropic sys[0] independent cache breakpoint, optional 1h TTL, and SystemPrompt skill symlink/user-invocable rules", async (t) => {
    const ttlBodies: JsonObject[] = [];
    const ch1h = mkAnt(seqFetch([() => antTextSse("ok"), () => antTextSse("ok")], ttlBodies), {
        promptCacheTtl: "1h",
    });
    for (const [mem, msg] of [
        ["## Relevant Memory\n- m1: initial", "Hi"],
        ["## Relevant Memory\n- m1: updated memory!", "Hi again"],
    ] as const)
        await drain(ch1h, {
            model: "claude-sonnet-4-6",
            messages: [
                { role: "system", content: "Static CLAUDE.md instructions" },
                { role: "system", content: mem },
                { role: "user", content: msg },
            ],
            tools: [readTool],
        });
    for (const body of ttlBodies) {
        const sys = body.system as Array<{ cache_control?: unknown }>;
        deq(
            [sys.length, sys[0]!.cache_control, sys[1]!.cache_control],
            [2, { type: "ephemeral", ttl: "1h" }, { type: "ephemeral", ttl: "1h" }],
        );
    }
    deq(
        (ttlBodies[0]!.system as Array<Record<string, unknown>>)[0],
        (ttlBodies[1]!.system as Array<Record<string, unknown>>)[0],
    );

    const ws = await mkTmp(t, "devshell-skill-rules-");
    const outside = await mkTmp(t, "devshell-skill-outside-");
    clearWorkspacePromptCache();
    t.after(clearWorkspacePromptCache);
    await mkSkill(ws, ".agents/skills/visible-skill", "visible-skill", "Allowed skill");
    await mkSkill(
        ws,
        ".agents/skills/hidden-skill",
        "hidden-skill",
        "Hidden",
        "user-invocable: false",
    );
    await mkSkill(ws, ".gemini/skills/gemini-skill", "gemini-skill", "Gemini root skill");
    await mkSkill(outside, "evil-skill", "evil-skill", "Escaped via symlink");
    await symlink(join(outside, "evil-skill"), join(ws, ".agents", "skills", "evil-link"));
    await mkdir(join(ws, ".agents", "skills", "evil-file-link"), { recursive: true });
    await symlink(
        join(outside, "evil-skill", "SKILL.md"),
        join(ws, ".agents", "skills", "evil-file-link", "SKILL.md"),
    );

    const prompt = await buildNativeSystemPrompt({
        thread: mkThread("t-skill-sec", { target: { instance: "local", path: ws } }),
        tools: [],
    });
    assertAll(
        prompt,
        [/\$visible-skill/, /\$gemini-skill/],
        [/\$hidden-skill/, /\$evil-skill/, /\$evil-file-link/, /plan_update|plan_read/],
    );
});

test("Hardening: schema validation + scalar coercion, ds_file_edit changes appendix, retry itemId reuse, 2x overflow truncation, & oscillation doom-loop escalation", async () => {
    const schema = j<JsonObject>(
        '{"type":"object","required":["path","limit"],"additionalProperties":false,"properties":{"path":{"type":"string"},"limit":{"type":"integer","minimum":1},"dryRun":{"type":"boolean"},"mode":{"type":"string","enum":["fast","deep"]},"tags":{"type":"array","items":{"type":"integer"}}}}',
    );
    const coerced = validateAndCoerceToolArgs(schema, {
        path: "src/a.ts",
        limit: "42",
        dryRun: "true",
        mode: "fast",
        tags: ["1", "2"],
    });
    eq(coerced.ok, true);
    if (coerced.ok)
        deq(coerced.value, {
            path: "src/a.ts",
            limit: 42,
            dryRun: true,
            mode: "fast",
            tags: [1, 2],
        });
    const invalid = validateAndCoerceToolArgs(schema, {
        limit: "not-a-number",
        mode: "invalid",
        extra: 1,
    });
    eq(invalid.ok, false);
    if (!invalid.ok)
        for (const sub of [
            'missing required field "path"',
            'field "limit"',
            'field "mode"',
            'unexpected field "extra"',
        ])
            ok(invalid.errors.some((e) => e.includes(sub)));

    const seenArgs: JsonObject[] = [];
    const strictTool = mkTool(
        "strict_search",
        "bridge",
        j(
            '{"type":"object","required":["query","limit"],"properties":{"query":{"type":"string"},"limit":{"type":"integer"},"caseSensitive":{"type":"boolean"}}}',
        ),
    );
    const valRes = await replay(
        [
            [tc("v1", "strict_search", { limit: "bad" }), DONE],
            [tc("v2", "strict_search", { query: "foo", limit: "25", caseSensitive: "true" }), DONE],
            [td("Found matches."), DONE],
        ],
        {
            tools: [
                {
                    descriptor: strictTool,
                    handler: (inp) => (seenArgs.push(inp as JsonObject), { output: "match:1" }),
                },
            ],
        },
    );
    eq(valRes.result.status, "completed");
    match(
        endErr(valRes.events, "v1"),
        /Invalid arguments for tool "strict_search".*missing required field "query"/i,
    );
    deq(seenArgs, [{ query: "foo", limit: 25, caseSensitive: true }]);

    const cmp = await new NativeDriver({ env: {} }).compactConversation(
        mkInst({ apiProtocol: "openai-responses" }),
        {
            history: [
                tItem(
                    1,
                    "r1",
                    "ds_file_read",
                    { files: [{ path: "src/read-from-array.ts" }] },
                    "content",
                ),
                tItem(
                    2,
                    "e1",
                    "ds_file_edit",
                    {
                        changes:
                            "*** Begin Patch\n*** Rewrite File: src/rewritten.ts\n+export const x = 1;\n*** Update File: src/updated.ts\n@@\n-a\n+b\n*** End Patch",
                    },
                    "applied",
                ),
                tItem(
                    3,
                    "e2",
                    "ds_file_edit",
                    { changes: [{ path: "src/from-obj.ts", moveTo: "src/moved.ts" }] },
                    "applied",
                ),
            ],
        },
    );
    assertAll(cmp.summary, [
        /<files_read>[\s\S]*src\/read-from-array\.ts[\s\S]*<\/files_read>/,
        /<files_modified>[\s\S]*src\/from-obj\.ts[\s\S]*src\/moved\.ts[\s\S]*src\/rewritten\.ts[\s\S]*src\/updated\.ts[\s\S]*<\/files_modified>/,
    ]);

    let preFailCalls = 0;
    const preFailDrv = new NativeDriver({
        retryBaseDelayMs: 2,
        channelFactory: () => ({
            async *stream() {
                if (++preFailCalls === 1) throw new TypeError("terminated");
                yield* [td("Clean first emission."), DONE];
            },
        }),
    });
    const preFail = await runTurn(preFailDrv, { thread: mkThread("t-pre-fail"), turnId: "tpf" });
    const preDeltas = evOf(preFail.events, "assistant_delta");
    deq(
        [preFail.res.status, preDeltas.length, preDeltas[0]!.itemId],
        ["completed", 1, "tpf:assistant:0"],
    );

    const ovfReqs: ModelStreamRequest[] = [];
    let ovfAttempt = 0;
    const hugeOut = `HEAD_MARKER_${"X".repeat(20_000)}_TAIL_MARKER`;
    const ovf2Drv = new NativeDriver({
        channelFactory: () => ({
            async *stream(req) {
                if (
                    !req.tools.length &&
                    req.messages[0]?.content.includes("context summarization")
                ) {
                    yield* [td("## Summary\nCompacted."), DONE];
                    return;
                }
                ovfReqs.push({ ...req, messages: [...req.messages], tools: [...req.tools] });
                if (++ovfAttempt <= 2)
                    throw new ContextOverflowError("context_length_exceeded", 400);
                yield* [td("Succeeded after 2nd overflow truncation."), DONE];
            },
        }),
    });
    const ovf2 = await runTurn(
        ovf2Drv,
        {
            thread: mkThread("t-ovf2"),
            turnId: "t-ovf2-1",
            history: [
                uMsg(1, "Analyze huge log", "t-ovf2-0", "t-ovf2"),
                tItem(
                    2,
                    "big-1",
                    "ds_file_read",
                    { path: "huge.log" },
                    hugeOut,
                    "t-ovf2-0",
                    "t-ovf2",
                ),
                aMsg(3, "Got log", "t-ovf2-0", "t-ovf2"),
                uMsg(4, "Summarize", "t-ovf2-1", "t-ovf2"),
                tItem(
                    5,
                    "big-2",
                    "ds_file_read",
                    { path: "huge2.log" },
                    hugeOut,
                    "t-ovf2-1",
                    "t-ovf2",
                ),
            ],
        },
        mkInst({ apiProtocol: "openai-responses" }),
    );
    deq(
        [ovf2.res.status, ovf2.res.assistantText, ovfAttempt],
        ["completed", "Succeeded after 2nd overflow truncation.", 3],
    );
    const lastToolMsg = ovfReqs.at(-1)?.messages.find((m) => m.role === "tool");
    ok(lastToolMsg && lastToolMsg.content.length < 4_000);
    match(lastToolMsg?.content ?? "", /truncated \d+ chars due to context overflow/i);

    const osc = await replay(
        [
            ...["a.ts", "b.ts", "a.ts", "b.ts"].map((path, i) => [
                tc(`o${i + 1}`, "ds_file_read", { path }),
                DONE,
            ]),
            [td("Stopped oscillating."), DONE],
        ],
        { tools: [rTool("ds_file_read")] },
    );
    eq(osc.result.status, "completed");
    ok(hasNotice(osc.events, /oscillating between the same two tool calls/i, "warning"));
    ok(
        osc.modelRequests[4]?.messages.some(
            (m) => m.role === "user" && m.content.includes("oscillating"),
        ),
    );

    const stubbornTurns: ModelStreamChunk[][] = Array.from({ length: 12 }, (_, i) => [
        tc(`s${i}`, "ds_file_read", { path: "loop.ts" }),
        DONE,
    ]);
    const stubborn = await replay(stubbornTurns, { tools: [rTool("ds_file_read")], maxSteps: 20 });
    eq(stubborn.result.status, "failed");
    match(stubborn.result.error ?? "", /Stopped turn after 3 repeated tool-loop guard triggers/i);
    ok(stubborn.toolInvocations.length <= 9);
});

test("GoogleGeminiChannel: streaming text/thinking/thoughtSignature round-trip, function calls, usage normalization, reasoningEffort, and GEMINI_API_KEY fallback", async () => {
    const payloads: JsonObject[] = [];
    const urls: string[] = [];
    let callIdx = 0;
    const stepResponses = [
        () =>
            gemSse([
                gemCand([
                    {
                        text: "Inspecting file first.",
                        thought: true,
                        thoughtSignature: "sig_thought_1",
                    },
                ]),
                gemCand(
                    [
                        {
                            functionCall: {
                                id: "gem_call_1",
                                name: "ds_file_read",
                                args: { path: "src/main.ts" },
                            },
                            thoughtSignature: "sig_fn_1",
                        },
                    ],
                    "STOP",
                    {
                        promptTokenCount: 200,
                        cachedContentTokenCount: 80,
                        candidatesTokenCount: 15,
                        thoughtsTokenCount: 25,
                    },
                ),
            ]),
        () =>
            gemTextSse("Main exports hello().", {
                promptTokenCount: 260,
                cachedContentTokenCount: 120,
                candidatesTokenCount: 10,
            }),
    ];

    const gemDrv = new NativeDriver({
        env: { GEMINI_API_KEY: "gem-env-key" },
        fetchImpl: async (input, init) => {
            urls.push(String(input));
            payloads.push(JSON.parse(String(init?.body ?? "{}")) as JsonObject);
            return stepResponses[Math.min(callIdx++, stepResponses.length - 1)]!();
        },
    });
    const gemInst = mkInst({
        apiProtocol: "google-gemini",
        apiBaseUrl: "https://gemini.example.test",
        model: "gemini-2.5-pro",
    });

    const gemHealth = await gemDrv.probe(gemInst);
    deq([gemHealth.available, gemHealth.auth?.status], [true, "authenticated"]);
    eq(
        (
            await gemDrv.probe(
                mkInst({ apiProtocol: "google-gemini", envKeys: ["CUSTOM_GEMINI_KEY"] }),
            )
        ).available,
        false,
    );

    const gemRun = await runTurn(
        gemDrv,
        {
            thread: mkThread("t-gem-1", { model: "gemini-2.5-pro" }),
            reasoningEffort: "medium",
            toolExecutor: mkExec([readTool], async () => ({
                output: "export function hello() {}",
            })),
        },
        gemInst,
    );
    deq(
        [gemRun.res.status, gemRun.res.assistantText, payloads.length],
        ["completed", "Main exports hello().", 2],
    );
    match(
        urls[0]!,
        /^https:\/\/gemini\.example\.test\/.*models\/gemini-2\.5-pro:streamGenerateContent/,
    );
    deq(
        evOf(gemRun.events, "token_usage").map((u) => [
            u.inputTokens,
            u.outputTokens,
            u.cachedTokens,
        ]),
        [
            [200, 40, 80],
            [260, 10, 120],
        ],
    );

    const step2Contents = payloads[1]!.contents as Array<{
        role: string;
        parts: Array<Record<string, unknown>>;
    }>;
    const modelTurn = step2Contents.find((c) => c.role === "model");
    deq(modelTurn?.parts, [
        { text: "Inspecting file first.", thought: true, thoughtSignature: "sig_thought_1" },
        {
            functionCall: { id: "gem_call_1", name: "ds_file_read", args: { path: "src/main.ts" } },
            thoughtSignature: "sig_fn_1",
        },
    ]);
    const fnRespTurn = step2Contents.at(-1);
    eq(fnRespTurn?.role, "user");
    deq(fnRespTurn?.parts[0], {
        functionResponse: {
            id: "gem_call_1",
            name: "ds_file_read",
            response: { output: "export function hello() {}" },
        },
    });

    const cfgPayloads: JsonObject[] = [];
    const chGem = mkGem(seqFetch([() => gemTextSse("ok")], cfgPayloads));
    await drain(chGem, { model: "gemini-3-flash", reasoningEffort: "high" });
    await drain(chGem, { model: "gemini-2.5-pro", reasoningEffort: "low" });
    deq(
        cfgPayloads.map((p) => (p.generationConfig as JsonObject)?.thinkingConfig),
        [
            { includeThoughts: true, thinkingLevel: "HIGH" },
            { includeThoughts: true, thinkingBudget: 2048 },
        ],
    );
    const chGemEof = mkGem(async () => gemSse([gemCand([{ text: "cut" }])]));
    await assert.rejects(
        () => drain(chGemEof, { model: "gemini-2.5-pro" }),
        (e: unknown) => e instanceof StreamInterruptedError,
    );
});

test("SchemaValidator (Ajv): oneOf exclusivity, $ref/$defs, formats, key-order-independent const/enum, and immutable input coercion", () => {
    const oneOfSchema = j<JsonObject>(
        '{"oneOf":[{"type":"object","required":["file"],"properties":{"file":{"type":"string"}}},{"type":"object","required":["url"],"properties":{"url":{"type":"string","format":"uri"}}}]}',
    );
    for (const [inp, wantOk] of [
        [{ file: "a.ts" }, true],
        [{ url: "https://example.test/a" }, true],
        [{ url: "not-a-uri" }, false],
    ] as const)
        eq(validateAndCoerceToolArgs(oneOfSchema, inp).ok, wantOk);
    const both = validateAndCoerceToolArgs(oneOfSchema, {
        file: "a.ts",
        url: "https://example.test/a",
    });
    eq(both.ok, false);
    if (!both.ok) ok(both.errors.some((e) => /exactly one/i.test(e)));

    const refSchema = j<JsonObject>(
        '{"$defs":{"positiveInt":{"type":"integer","minimum":1},"pair":{"type":"object","required":["k","v"],"properties":{"k":{"type":"string"},"v":{"$ref":"#/$defs/positiveInt"}}}},"type":"object","required":["count","item"],"properties":{"count":{"$ref":"#/$defs/positiveInt"},"item":{"$ref":"#/$defs/pair"},"meta":{"const":{"a":1,"b":2}}}}',
    );
    const original: JsonObject = {
        count: "7",
        item: { k: "retries", v: "3" },
        meta: { b: 2, a: 1 },
    };
    const res = validateAndCoerceToolArgs(refSchema, original);
    eq(res.ok, true);
    if (res.ok) deq(res.value, { count: 7, item: { k: "retries", v: 3 }, meta: { b: 2, a: 1 } });
    deq(original, { count: "7", item: { k: "retries", v: "3" }, meta: { b: 2, a: 1 } });
    eq(validateAndCoerceToolArgs(refSchema, { count: "0", item: { k: "x", v: "1" } }).ok, false);

    const idSchemaA = j<JsonObject>(
        '{"$id":"https://example.test/schemas/tool-args.json","type":"object","required":["path"],"additionalProperties":false,"properties":{"path":{"type":"string"},"count":{"type":"integer","minimum":1}}}',
    );
    const idSchemaB = structuredClone(idSchemaA);
    const draft4IdA = j<JsonObject>(
        '{"id":"urn:tool:legacy","type":"object","required":["name"],"properties":{"name":{"type":"string"}}}',
    );
    const draft4IdB = structuredClone(draft4IdA);
    deq(
        [
            validateAndCoerceToolArgs(idSchemaA, { path: "a.ts", count: "2" }).ok,
            validateAndCoerceToolArgs(idSchemaA, { count: 0 }).ok,
            validateAndCoerceToolArgs(idSchemaB, { path: "b.ts", count: "3" }).ok,
            validateAndCoerceToolArgs(draft4IdA, { name: "ok" }).ok,
            validateAndCoerceToolArgs(draft4IdB, { name: "ok" }).ok,
            validateAndCoerceToolArgs(draft4IdB, {}).ok,
        ],
        [true, false, true, true, true, false],
    );
    const idBInvalid = validateAndCoerceToolArgs(idSchemaB, { extra: true });
    eq(idBInvalid.ok, false);
    if (!idBInvalid.ok) {
        ok(idBInvalid.errors.some((e) => e.includes('missing required field "path"')));
        ok(idBInvalid.errors.some((e) => e.includes('unexpected field "extra"')));
    }
    deq(
        [idSchemaA.$id, idSchemaB.$id, draft4IdA.id],
        [
            "https://example.test/schemas/tool-args.json",
            "https://example.test/schemas/tool-args.json",
            "urn:tool:legacy",
        ],
    );
});

test("Hardening R4: Gemini 429 quota short-circuit + transient retry, keyless local Anthropic/Gemini channels, and cross-provider thinking isolation", async () => {
    let quotaTries = 0;
    const chGemQuota = mkGem(
        async () => (
            (quotaTries += 1),
            new Response(
                '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"insufficient_quota: billing quota exceeded"}}',
                { status: 429, headers: { "content-type": "application/json" } },
            )
        ),
        { apiKey: "gem-test-key", maxRetries: 3, retryBaseDelayMs: 5 },
    );
    await assert.rejects(() => drain(chGemQuota, { model: "gemini-2.5-pro" }));
    eq(quotaTries, 1);

    let transientTries = 0;
    const chGemTransient = mkGem(
        async () => {
            transientTries += 1;
            if (transientTries === 1)
                return new Response("Rate limited", {
                    status: 429,
                    headers: { "retry-after-ms": "2" },
                });
            if (transientTries === 2) return new Response("Service unavailable", { status: 503 });
            return gemTextSse("Recovered Gemini");
        },
        { apiKey: "gem-test-key", maxRetries: 3, retryBaseDelayMs: 5 },
    );
    deq(await drain(chGemTransient, { model: "gemini-2.5-pro" }), [td("Recovered Gemini"), DONE]);
    eq(transientTries, 3);

    let antKeylessHeaders: Headers | undefined;
    const chAntKeyless = new AnthropicMessagesChannel({
        baseUrl: "http://localhost:18080",
        maxRetries: 0,
        fetchImpl: async (_i, init) => (
            (antKeylessHeaders = new Headers(init?.headers)),
            antTextSse("Local Anthropic ok")
        ),
    });
    ok(
        (await drain(chAntKeyless, { model: "claude-local" })).some(
            (c) => c.type === "text_delta" && c.delta === "Local Anthropic ok",
        ),
    );
    deq(
        [antKeylessHeaders?.has("x-api-key"), antKeylessHeaders?.has("authorization")],
        [false, false],
    );

    let gemKeylessHeaders: Headers | undefined;
    const chGemKeyless = new GoogleGeminiChannel({
        baseUrl: "http://localhost:18081",
        maxRetries: 0,
        fetchImpl: async (_i, init) => (
            (gemKeylessHeaders = new Headers(init?.headers)),
            gemTextSse("Local Gemini ok")
        ),
    });
    deq(await drain(chGemKeyless, { model: "gemini-local" }), [td("Local Gemini ok"), DONE]);
    deq(
        [gemKeylessHeaders?.has("x-goog-api-key"), gemKeylessHeaders?.has("authorization")],
        [false, false],
    );

    const mixedMessages: ModelStreamRequest["messages"] = [
        { role: "user", content: "Start" },
        {
            role: "assistant",
            content: "Step 1",
            thinkingBlocks: [
                {
                    type: "thinking",
                    thinking: "Anthropic private thought",
                    signature: "ant_sig_opaque",
                    providerData: { kind: "anthropic_thinking" },
                },
                {
                    type: "thinking",
                    thinking: "Legacy untagged Anthropic thought",
                    signature: "ant_sig_legacy",
                },
                {
                    type: "thinking",
                    thinking: "Gemini private thought",
                    signature: "gem_sig_opaque",
                    providerData: { provider: "google-gemini", kind: "thought" },
                },
            ],
        },
        { role: "user", content: "Continue" },
    ];
    const antCrossBodies: JsonObject[] = [];
    await drain(mkAnt(seqFetch([() => antTextSse("Ant ok")], antCrossBodies), { maxRetries: 0 }), {
        model: "claude-sonnet-4-6",
        messages: mixedMessages,
    });
    const antAsstBlocks = (
        antCrossBodies[0]!.messages as Array<{
            role: string;
            content: Array<Record<string, unknown>>;
        }>
    ).find((m) => m.role === "assistant")!.content;
    deq(
        antAsstBlocks.filter((b) => b.type === "thinking").map((b) => b.signature),
        ["ant_sig_opaque", "ant_sig_legacy"],
    );

    const gemCrossBodies: JsonObject[] = [];
    await drain(mkGem(seqFetch([() => gemTextSse("Gem ok")], gemCrossBodies)), {
        model: "gemini-2.5-pro",
        messages: mixedMessages,
    });
    const gemModelParts = (
        gemCrossBodies[0]!.contents as Array<{
            role: string;
            parts: Array<Record<string, unknown>>;
        }>
    ).find((c) => c.role === "model")!.parts;
    deq(
        gemModelParts.filter((p) => p.thought === true).map((p) => p.thoughtSignature),
        ["gem_sig_opaque"],
    );
});

test("StrictSchema: toStrictToolSchema normalizes closed schemas, opts out open schemas, and stripStrictNullOptionals preserves genuine nullables", async () => {
    const originalSchema: JsonObject = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        required: ["command"],
        properties: {
            command: {
                type: "string",
                enum: ["list", "create", "close"],
                minLength: 1,
                description: "Operation.",
            },
            cwd: {
                type: "string",
                minLength: 1,
                maxLength: 256,
                default: ".",
                pattern: "^[^\\0]+$",
            },
            limit: {
                type: "integer",
                minimum: 1,
                maximum: 500,
            },
            mode: {
                type: "string",
                enum: ["fast", "safe"],
                description: "Optional mode.",
            },
            nullableNote: {
                type: ["string", "null"],
                description: "Explicitly nullable.",
            },
            tags: {
                type: "array",
                minItems: 1,
                maxItems: 10,
                items: {
                    type: "object",
                    required: ["key"],
                    properties: {
                        key: { type: "string", format: "hostname" },
                        val: { type: "string" },
                    },
                },
            },
        },
    };
    const origSnap = JSON.stringify(originalSchema);
    const strict = toStrictToolSchema(originalSchema);
    ok(strict);
    // Original schema is never mutated
    eq(JSON.stringify(originalSchema), origSnap);
    eq(strict.$schema, undefined);
    eq(strict.additionalProperties, false);
    deq(strict.required, ["command", "cwd", "limit", "mode", "nullableNote", "tags"]);

    const props = strict.properties as Record<string, JsonObject>;
    deq(props.command, {
        type: "string",
        enum: ["list", "create", "close"],
        description: "Operation.",
    });
    deq(props.cwd, { type: ["string", "null"] });
    deq(props.limit, { type: ["integer", "null"] });
    deq(props.mode, {
        description: "Optional mode.",
        anyOf: [{ type: "string", enum: ["fast", "safe"] }, { type: "null" }],
    });
    deq(props.nullableNote, { type: ["string", "null"], description: "Explicitly nullable." });
    const tagsItems = (props.tags as { items: JsonObject }).items;
    eq(tagsItems.additionalProperties, false);
    deq(tagsItems.required, ["key", "val"]);
    deq((tagsItems.properties as Record<string, JsonObject>).key, { type: "string" });
    deq((tagsItems.properties as Record<string, JsonObject>).val, { type: ["string", "null"] });

    // Open-ended objects & dynamic maps cleanly opt out (return undefined)
    eq(
        toStrictToolSchema({
            type: "object",
            additionalProperties: false,
            required: ["name"],
            properties: { name: { type: "string" }, arguments: { type: "object" } },
        }),
        undefined,
    );
    eq(
        toStrictToolSchema({
            type: "object",
            additionalProperties: false,
            required: ["root"],
            properties: { state: { type: "object" }, root: { type: "object" } },
        }),
        undefined,
    );
    eq(
        toStrictToolSchema({
            type: "object",
            required: ["command"],
            properties: {
                command: { type: "string" },
                env: { type: "object", additionalProperties: { type: ["string", "null"] } },
            },
        }),
        undefined,
    );
    eq(
        toStrictToolSchema({
            type: "object",
            additionalProperties: true,
            properties: { x: { type: "string" } },
        }),
        undefined,
    );

    // stripStrictNullOptionals strips null ONLY on optional non-nullable fields
    const stripped = stripStrictNullOptionals(
        {
            command: "list",
            cwd: null,
            limit: null,
            mode: null,
            nullableNote: null,
            tags: [{ key: "env", val: null }],
        },
        originalSchema,
    );
    deq(stripped, {
        command: "list",
        nullableNote: null,
        tags: [{ key: "env" }],
    });

    // Preserves null inside additionalProperties maps (like env: { FOO: null })
    const envSchema: JsonObject = {
        type: "object",
        required: ["command"],
        properties: {
            command: { type: "string" },
            cwd: { type: "string" },
            env: { type: "object", additionalProperties: { type: ["string", "null"] } },
        },
    };
    deq(
        stripStrictNullOptionals(
            { command: "echo hi", cwd: null, env: { FOO: null, BAR: "1" } },
            envSchema,
        ),
        { command: "echo hi", env: { FOO: null, BAR: "1" } },
    );

    // End-to-end StepRunner integration: strict-mode null padding passes Ajv and reaches tool executor cleanly
    const receivedArgs: unknown[] = [];
    const strictClosedTool: DriverToolDescriptor = {
        name: "ds_task_manage",
        description: "Manage tasks",
        source: "bridge",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["command"],
            properties: {
                command: { type: "string", enum: ["list", "create", "close"] },
                cwd: { type: "string" },
                task: { type: "string" },
            },
        },
    };
    const turn = await runTurn(
        scripted([
            () => [tc("s1", "ds_task_manage", { command: "list", cwd: null, task: null }), DONE],
            () => [td("Listed tasks."), DONE],
        ]),
        {
            toolExecutor: mkExec([strictClosedTool], async (_name, args) => {
                receivedArgs.push(args);
                return { output: "[]" };
            }),
        },
    );
    eq(turn.res.status, "completed");
    deq(receivedArgs, [{ command: "list" }]);

    // Edge cases: nullable object -> anyOf, reject multi-type non-null object, reject anyOf + sibling schema keys,
    // infer scalar type for untyped homogeneous enum, opt out mixed untyped enum
    const nullableObjStrict = toStrictToolSchema({
        type: "object",
        required: ["cfg"],
        properties: {
            cfg: {
                type: ["object", "null"],
                description: "Nullable config.",
                properties: {
                    host: { type: "string" },
                    port: { type: "integer" },
                },
                required: ["host"],
            },
            cfgRev: {
                type: ["null", "object"],
                properties: { ok: { type: "boolean" } },
            },
        },
    });
    ok(nullableObjStrict);
    const nullableObjProps = nullableObjStrict.properties as Record<string, JsonObject>;
    deq(nullableObjProps.cfg, {
        description: "Nullable config.",
        anyOf: [
            {
                type: "object",
                properties: {
                    host: { type: "string" },
                    port: { type: ["integer", "null"] },
                },
                required: ["host", "port"],
                additionalProperties: false,
            },
            { type: "null" },
        ],
    });
    deq(nullableObjProps.cfgRev, {
        anyOf: [
            {
                type: "object",
                properties: { ok: { type: ["boolean", "null"] } },
                required: ["ok"],
                additionalProperties: false,
            },
            { type: "null" },
        ],
    });

    // Reject multi-type object unions other than ["object", "null"]
    eq(
        toStrictToolSchema({
            type: "object",
            properties: {
                x: { type: ["object", "string"], properties: { a: { type: "string" } } },
            },
        }),
        undefined,
    );
    eq(
        toStrictToolSchema({
            type: "object",
            properties: {
                x: { type: ["object", "array"], properties: { a: { type: "string" } } },
            },
        }),
        undefined,
    );

    // Reject anyOf alongside sibling schema keywords (e.g. properties, type)
    eq(
        toStrictToolSchema({
            type: "object",
            properties: {
                x: {
                    anyOf: [{ type: "string" }, { type: "null" }],
                    properties: { a: { type: "string" } },
                },
            },
        }),
        undefined,
    );
    eq(
        toStrictToolSchema({
            type: "object",
            properties: {
                x: {
                    type: "string",
                    anyOf: [{ enum: ["a"] }, { enum: ["b"] }],
                },
            },
        }),
        undefined,
    );

    // Untyped homogeneous enum infers scalar type (and [scalarType, "null"] when null included)
    const inferredEnumStrict = toStrictToolSchema({
        type: "object",
        required: ["strEnum", "intEnum", "numEnum", "boolEnum", "nullableStrEnum"],
        properties: {
            strEnum: { enum: ["a", "b"] },
            intEnum: { enum: [1, 2, 3] },
            numEnum: { enum: [1, 2.5] },
            boolEnum: { enum: [true, false] },
            nullableStrEnum: { enum: ["a", null] },
        },
    });
    ok(inferredEnumStrict);
    const enumProps = inferredEnumStrict.properties as Record<string, JsonObject>;
    deq(enumProps.strEnum, { type: "string", enum: ["a", "b"] });
    deq(enumProps.intEnum, { type: "integer", enum: [1, 2, 3] });
    deq(enumProps.numEnum, { type: "number", enum: [1, 2.5] });
    deq(enumProps.boolEnum, { type: "boolean", enum: [true, false] });
    deq(enumProps.nullableStrEnum, { type: ["string", "null"], enum: ["a", null] });

    // Mixed or non-scalar untyped enum opts out cleanly
    eq(
        toStrictToolSchema({
            type: "object",
            properties: { bad: { enum: ["a", 1] } },
        }),
        undefined,
    );
    eq(
        toStrictToolSchema({
            type: "object",
            properties: { bad: { enum: [{ a: 1 }] } },
        }),
        undefined,
    );

    // stripStrictNullOptionals: unwraps single array branch inside anyOf/oneOf AND aligns schemaAllowsNull with enum/const
    const arrayAnyOfAndEnumSchema: JsonObject = {
        type: "object",
        properties: {
            items: {
                anyOf: [
                    {
                        type: "array",
                        items: {
                            type: "object",
                            required: ["id"],
                            properties: {
                                id: { type: "string" },
                                label: { type: "string" },
                            },
                        },
                    },
                    { type: "null" },
                ],
            },
            mode: { type: ["string", "null"], enum: ["a", "b"] },
            nullableMode: { type: ["string", "null"], enum: ["a", "b", null] },
            fixedTag: { type: ["string", "null"], const: "v1" },
        },
    };
    deq(
        stripStrictNullOptionals(
            {
                items: [{ id: "1", label: null }],
                mode: null,
                nullableMode: null,
                fixedTag: null,
            },
            arrayAnyOfAndEnumSchema,
        ),
        {
            items: [{ id: "1" }],
            nullableMode: null,
        },
    );
    deq(stripStrictNullOptionals({ items: null }, arrayAnyOfAndEnumSchema), { items: null });
});

test("Channels: OpenAI (Responses + Chat) and Anthropic send strict: true with 400 fallback caching; Gemini preserves additionalProperties: false", async () => {
    clearStrictFallbackCache();

    const closedTool: DriverToolDescriptor = {
        name: "ds_task_manage",
        description: "Manage tasks",
        source: "bridge",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["command"],
            properties: {
                command: { type: "string", enum: ["list", "create", "close"] },
                cwd: { type: "string", minLength: 1 },
            },
        },
    };
    const openTool: DriverToolDescriptor = {
        name: "tool_call",
        description: "Call deferred tool",
        source: "bridge",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["name"],
            properties: {
                name: { type: "string" },
                arguments: { type: "object" },
            },
        },
    };
    const nestedClosedTool: DriverToolDescriptor = {
        name: "ds_file_read",
        description: "Read files",
        source: "bridge",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                files: {
                    type: "array",
                    items: {
                        type: "object",
                        additionalProperties: false,
                        required: ["path"],
                        properties: { path: { type: "string" } },
                    },
                },
            },
        },
    };

    // 1. OpenAI Responses API: sends strict: true for closed tool, omits for open tool, falls back on 400 and caches
    const oaiRespBodies: JsonObject[] = [];
    const chOaiResp = mkOai(
        seqFetch(
            [
                () =>
                    new Response(
                        JSON.stringify({
                            error: {
                                message: "Unknown parameter: 'tools[0].strict'",
                                type: "invalid_request_error",
                            },
                        }),
                        { status: 400, headers: { "content-type": "application/json" } },
                    ),
                () => oaiTextSse("Fallback ok 1"),
                () => oaiTextSse("Cached non-strict ok 2"),
            ],
            oaiRespBodies,
        ),
        { baseUrl: "https://proxy-resp.example.test/v1", maxRetries: 0 },
    );
    deq(
        await drain(chOaiResp, {
            model: "proxy-model-1",
            tools: [closedTool, openTool],
        }),
        [td("Fallback ok 1"), DONE],
    );
    eq(oaiRespBodies.length, 2);
    const respToolsAttempt1 = oaiRespBodies[0]!.tools as Array<Record<string, unknown>>;
    eq(respToolsAttempt1[0]?.strict, true);
    deq((respToolsAttempt1[0]?.parameters as JsonObject).required, ["command", "cwd"]);
    eq(respToolsAttempt1[1]?.strict, undefined);
    const respToolsAttempt2 = oaiRespBodies[1]!.tools as Array<Record<string, unknown>>;
    eq(respToolsAttempt2[0]?.strict, undefined);
    deq(respToolsAttempt2[0]?.parameters, closedTool.inputSchema);

    // Second request to same (baseUrl, model) skips strict immediately (zero extra 400)
    deq(
        await drain(chOaiResp, {
            model: "proxy-model-1",
            tools: [closedTool, openTool],
        }),
        [td("Cached non-strict ok 2"), DONE],
    );
    eq(oaiRespBodies.length, 3);
    eq((oaiRespBodies[2]!.tools as Array<Record<string, unknown>>)[0]?.strict, undefined);

    // 2. OpenAI Chat Completions API: strict inside function + 400 fallback + caching
    const oaiChatBodies: JsonObject[] = [];
    const chOaiChat = mkOai(
        seqFetch(
            [
                () =>
                    new Response(
                        JSON.stringify({
                            error: {
                                message: "strict mode is not supported by this gateway",
                            },
                        }),
                        { status: 400, headers: { "content-type": "application/json" } },
                    ),
                () => sseRes([chatD({ content: "Chat fallback 1" }, "stop"), chatSse("[DONE]")]),
                () => sseRes([chatD({ content: "Chat cached 2" }, "stop"), chatSse("[DONE]")]),
            ],
            oaiChatBodies,
        ),
        { mode: "chat", baseUrl: "https://proxy-chat.example.test/v1", maxRetries: 0 },
    );
    deq(
        await drain(chOaiChat, {
            model: "deepseek-chat",
            tools: [closedTool, openTool],
        }),
        [td("Chat fallback 1"), DONE],
    );
    eq(oaiChatBodies.length, 2);
    const chatTools1 = oaiChatBodies[0]!.tools as Array<{ function: Record<string, unknown> }>;
    eq(chatTools1[0]?.function.strict, true);
    eq(chatTools1[1]?.function.strict, undefined);
    const chatTools2 = oaiChatBodies[1]!.tools as Array<{ function: Record<string, unknown> }>;
    eq(chatTools2[0]?.function.strict, undefined);
    deq(chatTools2[0]?.function.parameters, closedTool.inputSchema);

    deq(
        await drain(chOaiChat, {
            model: "deepseek-chat",
            tools: [closedTool, openTool],
        }),
        [td("Chat cached 2"), DONE],
    );
    eq(oaiChatBodies.length, 3);
    eq(
        (oaiChatBodies[2]!.tools as Array<{ function: Record<string, unknown> }>)[0]?.function
            .strict,
        undefined,
    );

    // 3. Anthropic Messages API: sends strict: true + strict input_schema, falls back on 400 and caches
    const antBodies: JsonObject[] = [];
    const chAnt = mkAnt(
        seqFetch(
            [
                () =>
                    new Response(
                        JSON.stringify({
                            type: "error",
                            error: {
                                type: "invalid_request_error",
                                message: "tools.0.strict: Extra inputs are not permitted",
                            },
                        }),
                        { status: 400, headers: { "content-type": "application/json" } },
                    ),
                () => antTextSse("Ant fallback 1"),
                () => antTextSse("Ant cached 2"),
            ],
            antBodies,
        ),
        { baseUrl: "https://proxy-ant.example.test", maxRetries: 0 },
    );
    const antChunks1 = await drain(chAnt, {
        model: "claude-proxy-model",
        tools: [closedTool, openTool],
    });
    ok(antChunks1.some((c) => c.type === "text_delta" && c.delta === "Ant fallback 1"));
    eq(antBodies.length, 2);
    const antTools1 = antBodies[0]!.tools as Array<Record<string, unknown>>;
    eq(antTools1[0]?.strict, true);
    deq((antTools1[0]?.input_schema as JsonObject).required, ["command", "cwd"]);
    eq(antTools1[1]?.strict, undefined);
    const antTools2 = antBodies[1]!.tools as Array<Record<string, unknown>>;
    eq(antTools2[0]?.strict, undefined);
    deq(antTools2[0]?.input_schema, closedTool.inputSchema);

    const antChunks2 = await drain(chAnt, {
        model: "claude-proxy-model",
        tools: [closedTool, openTool],
    });
    ok(antChunks2.some((c) => c.type === "text_delta" && c.delta === "Ant cached 2"));
    eq(antBodies.length, 3);
    eq((antBodies[2]!.tools as Array<Record<string, unknown>>)[0]?.strict, undefined);

    // 4. Google Gemini API: preserves additionalProperties: false in parametersJsonSchema
    const gemBodies: JsonObject[] = [];
    const chGem = mkGem(seqFetch([() => gemTextSse("Gem schema ok")], gemBodies));
    deq(
        await drain(chGem, {
            model: "gemini-2.5-pro",
            tools: [nestedClosedTool],
        }),
        [td("Gem schema ok"), DONE],
    );
    const gemDecl = (
        gemBodies[0]!.tools as Array<{
            functionDeclarations: Array<{ parametersJsonSchema?: JsonObject }>;
        }>
    )[0]!.functionDeclarations[0]!.parametersJsonSchema;
    eq(gemDecl?.additionalProperties, false);
    const gemNested = (gemDecl?.properties as Record<string, { items?: JsonObject }>).files?.items;
    eq(gemNested?.additionalProperties, false);

    // 5. Targeted allowlist: unrelated 400 (e.g., reasoning.effort) does NOT trigger strict fallback or poison cache
    eq(
        isStrictFallbackCandidateError(
            new ModelProviderError("Unsupported parameter: 'reasoning.effort'", { status: 400 }),
        ),
        false,
    );
    eq(
        isStrictFallbackCandidateError(
            new ContextOverflowError("tools strict prompt is too long", 400),
        ),
        false,
    );
    eq(
        isStrictFallbackCandidateError(
            new ModelProviderError("Unknown parameter: 'tools[0].strict'", { status: 400 }),
        ),
        true,
    );
    eq(
        isStrictFallbackCandidateError(
            new ModelProviderError("Unsupported parameters in tools[0]", { status: 400 }),
        ),
        true,
    );

    const unrelatedBodies: JsonObject[] = [];
    const chUnrelated = mkOai(
        seqFetch(
            [
                () =>
                    new Response(
                        JSON.stringify({
                            error: {
                                message: "Unsupported parameter: 'reasoning.effort'",
                                type: "invalid_request_error",
                            },
                        }),
                        { status: 400, headers: { "content-type": "application/json" } },
                    ),
                () => oaiTextSse("Next call keeps strict"),
            ],
            unrelatedBodies,
        ),
        { baseUrl: "https://unrelated-400.example.test/v1", maxRetries: 0 },
    );
    await assert.rejects(
        () => drain(chUnrelated, { model: "strict-model", tools: [closedTool] }),
        /reasoning\.effort/u,
    );
    // Only 1 request was made (no strict fallback retry), and cache was NOT poisoned
    eq(unrelatedBodies.length, 1);
    eq(
        isStrictModeDisabled(
            makeStrictFallbackKey(
                "openai-responses",
                "https://unrelated-400.example.test/v1",
                "strict-model",
            ),
        ),
        false,
    );
    deq(await drain(chUnrelated, { model: "strict-model", tools: [closedTool] }), [
        td("Next call keeps strict"),
        DONE,
    ]);
    eq(unrelatedBodies.length, 2);
    eq((unrelatedBodies[1]!.tools as Array<Record<string, unknown>>)[0]?.strict, true);

    // 6. Failed non-strict retry does NOT poison cache; only a successful non-strict retry caches disablement
    const failedRetryBodies: JsonObject[] = [];
    const chFailedRetry = mkAnt(
        seqFetch(
            [
                // Attempt 1 (strict): strict-candidate 400
                () =>
                    new Response(
                        JSON.stringify({
                            type: "error",
                            error: {
                                type: "invalid_request_error",
                                message: "tools.0.strict: Extra inputs are not permitted",
                            },
                        }),
                        { status: 400, headers: { "content-type": "application/json" } },
                    ),
                // Attempt 2 (non-strict retry): also fails with 400 (e.g. bad image/gateway error)
                () =>
                    new Response(
                        JSON.stringify({
                            type: "error",
                            error: {
                                type: "invalid_request_error",
                                message: "Invalid image payload",
                            },
                        }),
                        { status: 400, headers: { "content-type": "application/json" } },
                    ),
                // Next turn attempt 1 (strict still tried because cache was NOT poisoned!)
                () =>
                    new Response(
                        JSON.stringify({
                            type: "error",
                            error: {
                                type: "invalid_request_error",
                                message: "tools.0.strict: Extra inputs are not permitted",
                            },
                        }),
                        { status: 400, headers: { "content-type": "application/json" } },
                    ),
                // Next turn attempt 2 (non-strict retry SUCCEEDS -> now caches disablement)
                () => antTextSse("Recovered after retry"),
                // Third turn skips strict immediately
                () => antTextSse("Cached after success"),
            ],
            failedRetryBodies,
        ),
        { baseUrl: "https://failed-retry.example.test", maxRetries: 0 },
    );
    await assert.rejects(
        () => drain(chFailedRetry, { model: "claude-retry-test", tools: [closedTool] }),
        /Invalid image payload/u,
    );
    eq(failedRetryBodies.length, 2);
    eq(
        isStrictModeDisabled(
            makeStrictFallbackKey(
                "anthropic",
                "https://failed-retry.example.test",
                "claude-retry-test",
            ),
        ),
        false,
    );
    const recoveredChunks = await drain(chFailedRetry, {
        model: "claude-retry-test",
        tools: [closedTool],
    });
    ok(recoveredChunks.some((c) => c.type === "text_delta" && c.delta === "Recovered after retry"));
    eq(failedRetryBodies.length, 4);
    eq((failedRetryBodies[2]!.tools as Array<Record<string, unknown>>)[0]?.strict, true);
    eq((failedRetryBodies[3]!.tools as Array<Record<string, unknown>>)[0]?.strict, undefined);
    eq(
        isStrictModeDisabled(
            makeStrictFallbackKey(
                "anthropic",
                "https://failed-retry.example.test",
                "claude-retry-test",
            ),
        ),
        true,
    );
    const cachedChunks = await drain(chFailedRetry, {
        model: "claude-retry-test",
        tools: [closedTool],
    });
    ok(cachedChunks.some((c) => c.type === "text_delta" && c.delta === "Cached after success"));
    eq(failedRetryBodies.length, 5);
    eq((failedRetryBodies[4]!.tools as Array<Record<string, unknown>>)[0]?.strict, undefined);
});

test("Reliability P1-4: Gemini multi-step tool calls without provider IDs generate unique IDs and preserve all thoughtSignatures", async () => {
    const payloads: JsonObject[] = [];
    const responses = [
        () =>
            gemSse([
                gemCand(
                    [
                        {
                            functionCall: {
                                name: "ds_file_read",
                                args: { path: "a.ts" },
                            },
                            thoughtSignature: "sig_step1_a",
                        },
                    ],
                    "STOP",
                ),
            ]),
        () =>
            gemSse([
                gemCand(
                    [
                        {
                            functionCall: {
                                name: "ds_file_read",
                                args: { path: "b.ts" },
                            },
                            thoughtSignature: "sig_step2_b",
                        },
                    ],
                    "STOP",
                ),
            ]),
        () => gemTextSse("Read both a.ts and b.ts."),
    ];
    const drv = seqDriver({ GEMINI_API_KEY: "gem-key" }, responses, payloads, { maxRetries: 0 });
    const inst = mkInst({
        apiProtocol: "google-gemini",
        apiBaseUrl: "https://gemini.example.test",
        model: "gemini-2.5-pro",
    });
    const run = await runTurn(
        drv,
        {
            thread: mkThread("t-gem-p1-4", { model: "gemini-2.5-pro" }),
            toolExecutor: mkExec([readTool], async (_name, input) => ({
                output: `contents of ${String((input as JsonObject).path)}`,
            })),
        },
        inst,
    );
    deq(
        [run.res.status, run.res.assistantText, payloads.length],
        ["completed", "Read both a.ts and b.ts.", 3],
    );

    const starts = evOf(run.events, "tool_start");
    eq(starts.length, 2);
    const [call1Id, call2Id] = starts.map((e) => e.callId);
    ok(call1Id && call2Id);
    ok(call1Id !== call2Id, `Expected distinct call IDs, got duplicate: ${call1Id}`);
    match(call1Id, /^gemini_call_[0-9a-f]{8}_1$/u);
    match(call2Id, /^gemini_call_[0-9a-f]{8}_1$/u);

    const step3Contents = payloads[2]!.contents as Array<{
        role: string;
        parts: Array<Record<string, unknown>>;
    }>;
    const modelTurns = step3Contents.filter((c) => c.role === "model");
    eq(modelTurns.length, 2);
    deq(modelTurns[0]!.parts, [
        {
            functionCall: { id: call1Id, name: "ds_file_read", args: { path: "a.ts" } },
            thoughtSignature: "sig_step1_a",
        },
    ]);
    deq(modelTurns[1]!.parts, [
        {
            functionCall: { id: call2Id, name: "ds_file_read", args: { path: "b.ts" } },
            thoughtSignature: "sig_step2_b",
        },
    ]);
    const fnResps = step3Contents
        .filter((c) => c.role === "user")
        .flatMap((c) => c.parts)
        .filter((p) => "functionResponse" in p)
        .map((p) => p.functionResponse);
    deq(fnResps, [
        { id: call1Id, name: "ds_file_read", response: { output: "contents of a.ts" } },
        { id: call2Id, name: "ds_file_read", response: { output: "contents of b.ts" } },
    ]);
});

test("Reliability P2-2: SDK streaming channels enforce idleTimeoutMs across OpenAI Responses/Chat, Anthropic, Gemini, and NativeDriver", async () => {
    const mkStalledSse = (firstChunk: string, stallMs: number, signal?: AbortSignal): Response => {
        const enc = new TextEncoder();
        let timer: ReturnType<typeof setTimeout> | undefined;
        return new Response(
            new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(enc.encode(firstChunk));
                    const onAbort = () => {
                        if (timer) clearTimeout(timer);
                        try {
                            controller.error(signal?.reason ?? new Error("aborted"));
                        } catch {
                            // Stream already closed.
                        }
                    };
                    if (signal?.aborted) {
                        onAbort();
                        return;
                    }
                    signal?.addEventListener("abort", onAbort, { once: true });
                    timer = setTimeout(() => {
                        signal?.removeEventListener("abort", onAbort);
                        try {
                            controller.close();
                        } catch {
                            // Stream already errored.
                        }
                    }, stallMs);
                    timer.unref?.();
                },
                cancel() {
                    if (timer) clearTimeout(timer);
                },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
        );
    };

    const cases: Array<{
        name: string;
        model: string;
        firstChunk: string;
        makeChannel: (fetchImpl: FetchLike) => ModelChannel;
    }> = [
        {
            name: "openai-responses",
            model: "gpt-5.4",
            firstChunk: evObj("response.output_text.delta", { delta: "chunk-1" }),
            makeChannel: (fetchImpl) => mkOai(fetchImpl, { maxRetries: 0, idleTimeoutMs: 25 }),
        },
        {
            name: "openai-chat",
            model: "gpt-5.4",
            firstChunk: chatD({ content: "chunk-1" }),
            makeChannel: (fetchImpl) =>
                mkOai(fetchImpl, { mode: "chat", maxRetries: 0, idleTimeoutMs: 25 }),
        },
        {
            name: "anthropic-messages",
            model: "claude-sonnet-4-6",
            firstChunk: evObj("content_block_delta", {
                index: 0,
                delta: { type: "text_delta", text: "chunk-1" },
            }),
            makeChannel: (fetchImpl) => mkAnt(fetchImpl, { maxRetries: 0, idleTimeoutMs: 25 }),
        },
        {
            name: "google-gemini",
            model: "gemini-2.5-pro",
            firstChunk: `data: ${JSON.stringify(gemCand([{ text: "chunk-1" }]))}\n\n`,
            makeChannel: (fetchImpl) => mkGem(fetchImpl, { maxRetries: 0, idleTimeoutMs: 25 }),
        },
    ];

    for (const c of cases) {
        let seenSignal: AbortSignal | undefined;
        const ch = c.makeChannel(async (_input, init) => {
            seenSignal = init?.signal ?? undefined;
            return mkStalledSse(c.firstChunk, 200, seenSignal);
        });
        const t0 = Date.now();
        await assert.rejects(
            () => drain(ch, { model: c.model }),
            (err: unknown) =>
                err instanceof StreamInterruptedError &&
                err instanceof ModelProviderError &&
                err.retryable === true &&
                /timed out after 25ms/iu.test(err.message),
            `Expected idle timeout on ${c.name}`,
        );
        const elapsed = Date.now() - t0;
        ok(elapsed < 160, `${c.name} should abort before 200ms stall finished (took ${elapsed}ms)`);
        eq(seenSignal?.aborted, true, `${c.name} should abort underlying fetch signal on timeout`);
    }

    // NativeDriver propagates idleTimeoutMs into SDK channels (fail when maxRetries: 0, recover when maxRetries: 1)
    let drvAttempts = 0;
    const drvFail = new NativeDriver({
        env: { OPENAI_API_KEY: "sk-oai" },
        maxRetries: 0,
        idleTimeoutMs: 25,
        fetchImpl: async (_input, init) => {
            drvAttempts += 1;
            return mkStalledSse(
                evObj("response.output_text.delta", { delta: "stalled" }),
                200,
                init?.signal ?? undefined,
            );
        },
    });
    const failRun = await runTurn(
        drvFail,
        { thread: mkThread("t-idle-fail", { model: "gpt-5.4" }) },
        {
            apiProtocol: "openai-responses",
            apiBaseUrl: "https://api.example.test/v1",
            model: "gpt-5.4",
        },
    );
    eq(drvAttempts, 1);
    eq(failRun.res.status, "failed");
    match(failRun.res.error ?? "", /timed out after 25ms/iu);

    let recoverAttempts = 0;
    const drvRecover = new NativeDriver({
        env: { GEMINI_API_KEY: "gem-key" },
        maxRetries: 1,
        retryBaseDelayMs: 5,
        idleTimeoutMs: 25,
        fetchImpl: async (_input, init) => {
            recoverAttempts += 1;
            if (recoverAttempts === 1) {
                return mkStalledSse(
                    `data: ${JSON.stringify(gemCand([{ text: "stalled" }]))}\n\n`,
                    200,
                    init?.signal ?? undefined,
                );
            }
            return gemTextSse("Recovered after idle timeout.");
        },
    });
    const recRun = await runTurn(
        drvRecover,
        { thread: mkThread("t-idle-recover", { model: "gemini-2.5-pro" }) },
        {
            apiProtocol: "google-gemini",
            apiBaseUrl: "https://gemini.example.test",
            model: "gemini-2.5-pro",
        },
    );
    eq(recoverAttempts, 2);
    deq(
        [recRun.res.status, recRun.res.assistantText],
        ["completed", "Recovered after idle timeout."],
    );

    // Synchronous throw from iterator.next() still rejects cleanly and removes abort listener / clears timer
    const syncAc = new AbortController();
    let removedAbortListener = false;
    const origRemove = syncAc.signal.removeEventListener.bind(syncAc.signal);
    syncAc.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
        if (args[0] === "abort") removedAbortListener = true;
        return origRemove(...args);
    }) as typeof origRemove;
    const syncThrowIterable: AsyncIterable<string> = {
        [Symbol.asyncIterator]() {
            return {
                next() {
                    throw new Error("sync next boom");
                },
            };
        },
    };
    await assert.rejects(async () => {
        for await (const _chunk of withStreamIdleTimeout(syncThrowIterable, 500, syncAc.signal)) {
            // unreachable
        }
    }, /sync next boom/u);
    eq(removedAbortListener, true);
});

test("Reliability P2-3: OpenAI Chat Completions HTTP 200 empty 0-chunk stream throws retryable ModelProviderError", async () => {
    for (const [label, resFactory] of [
        [
            "empty body",
            () =>
                new Response("", {
                    status: 200,
                    headers: { "content-type": "text/event-stream" },
                }),
        ],
        ["DONE-only without chunks", () => sseRes([chatSse("[DONE]")])],
    ] as const) {
        const ch = mkOai(async () => resFactory(), { mode: "chat", maxRetries: 0 });
        await assert.rejects(
            () => drain(ch, { model: "gpt-5.4" }),
            (err: unknown) =>
                err instanceof ModelProviderError &&
                err instanceof StreamInterruptedError &&
                err.retryable === true &&
                isRetryableModelError(err) &&
                /empty response/iu.test(err.message),
            `Expected empty stream error for ${label}`,
        );
    }

    // NativeDriver fails with maxRetries: 0 (does NOT return completed empty text)
    const chatInst = {
        apiProtocol: "openai-chat" as const,
        apiBaseUrl: "https://chat.example.test/v1",
        model: "gpt-5.4",
    };
    const drvFail = seqDriver(
        { OPENAI_API_KEY: "sk-chat" },
        [
            () =>
                new Response("", {
                    status: 200,
                    headers: { "content-type": "text/event-stream" },
                }),
        ],
        [],
        { maxRetries: 0 },
    );
    const failed = await runTurn(
        drvFail,
        { thread: mkThread("t-chat-empty-fail", { model: "gpt-5.4" }) },
        chatInst,
    );
    eq(failed.res.status, "failed");
    match(failed.res.error ?? "", /empty response/iu);

    // NativeDriver retries and recovers cleanly when maxRetries >= 1
    const drvRecover = seqDriver(
        { OPENAI_API_KEY: "sk-chat" },
        [
            () =>
                new Response("", {
                    status: 200,
                    headers: { "content-type": "text/event-stream" },
                }),
            () =>
                sseRes([
                    chatD({ content: "Recovered from empty chat stream." }, "stop"),
                    chatSse("[DONE]"),
                ]),
        ],
        [],
        { maxRetries: 1, retryBaseDelayMs: 2 },
    );
    const recovered = await runTurn(
        drvRecover,
        { thread: mkThread("t-chat-empty-recover", { model: "gpt-5.4" }) },
        chatInst,
    );
    deq(
        [recovered.res.status, recovered.res.assistantText],
        ["completed", "Recovered from empty chat stream."],
    );
});

test("Reliability P2-4: Gemini thoughtSignature persists across turns (daemon-projected & replayMeta) and stays isolated from Anthropic/OpenAI", async () => {
    const payloads: JsonObject[] = [];
    const responses = [
        // Turn 1 Step 0: functionCall with thoughtSignature and NO visible thought text
        () =>
            gemSse([
                gemCand(
                    [
                        {
                            functionCall: {
                                name: "ds_file_read",
                                args: { path: "src/x.ts" },
                            },
                            thoughtSignature: "sig_fn_turn1",
                        },
                    ],
                    "STOP",
                ),
            ]),
        // Turn 1 Step 1: final text with thoughtSignature and NO visible thought text
        () =>
            gemSse([
                gemCand(
                    [
                        {
                            text: "src/x.ts exports 42.",
                            thoughtSignature: "sig_text_turn1",
                        },
                    ],
                    "STOP",
                ),
            ]),
        // Turn 2 Step 0: follow-up turn
        () => gemTextSse("Turn 2 answered with preserved signatures."),
    ];
    const gemInst = mkInst({
        apiProtocol: "google-gemini",
        apiBaseUrl: "https://gemini.example.test",
        model: "gemini-2.5-pro",
    });
    const drv = seqDriver({ GEMINI_API_KEY: "gem-key" }, responses, payloads, { maxRetries: 0 });
    const tid = "t-gem-p2-4";
    const thread = mkThread(tid, { model: "gemini-2.5-pro" });
    const exec = mkExec([readTool], async () => ({ output: "export const x = 42;" }));

    const turn1 = await runTurn(
        drv,
        { thread, turnId: "turn-1", inputText: "Inspect src/x.ts", toolExecutor: exec },
        gemInst,
    );
    deq([turn1.res.status, turn1.res.assistantText], ["completed", "src/x.ts exports 42."]);
    eq(evOf(turn1.events, "thinking_delta").length, 0);
    const turn1ToolStart = evOf(turn1.events, "tool_start")[0]!;
    const turn1AsstDelta = evOf(turn1.events, "assistant_delta")[0]!;

    // Reconstruct Turn 2 history exactly as Daemon's DriverEventProjector persists it (no ThinkingStepItem, no replayMeta, tool ID = tool:turnId:callId)
    const turn2History: StepItem[] = [
        uMsg(1, "Inspect src/x.ts", "turn-1", tid),
        {
            kind: "tool_call",
            id: `tool:turn-1:${turn1ToolStart.callId}`,
            threadId: tid,
            turnId: "turn-1",
            seq: 2,
            createdAt: NOW,
            callId: turn1ToolStart.callId,
            toolName: "ds_file_read",
            source: "bridge",
            input: { path: "src/x.ts" },
            status: "completed",
            output: "export const x = 42;",
        },
        {
            kind: "assistant_message",
            id: turn1AsstDelta.itemId,
            threadId: tid,
            turnId: "turn-1",
            seq: 3,
            createdAt: NOW,
            text: "src/x.ts exports 42.",
        },
    ];

    const turn2 = await runTurn(
        drv,
        {
            thread,
            turnId: "turn-2",
            inputText: "What did x.ts export?",
            history: turn2History,
            toolExecutor: exec,
        },
        gemInst,
    );
    deq(
        [turn2.res.status, turn2.res.assistantText, payloads.length],
        ["completed", "Turn 2 answered with preserved signatures.", 3],
    );

    const turn2Contents = payloads[2]!.contents as Array<{
        role: string;
        parts: Array<Record<string, unknown>>;
    }>;
    const turn2ModelTurns = turn2Contents.filter((c) => c.role === "model");
    eq(turn2ModelTurns.length, 2);
    deq(turn2ModelTurns[0]!.parts, [
        {
            functionCall: {
                id: turn1ToolStart.callId,
                name: "ds_file_read",
                args: { path: "src/x.ts" },
            },
            thoughtSignature: "sig_fn_turn1",
        },
    ]);
    deq(turn2ModelTurns[1]!.parts, [
        {
            text: "src/x.ts exports 42.",
            thoughtSignature: "sig_text_turn1",
        },
    ]);

    // Persisted replayMeta rehydration on a brand-new NativeDriver instance + cross-provider isolation
    const persistedThoughtMeta = serializeReplayMetadata({
        groupKey: "turn-1:step:0",
        thinkingBlocks: [
            {
                type: "thinking",
                thinking: "Planned read",
                signature: "sig_thought_db",
                providerData: { provider: "google-gemini", kind: "thought" },
            },
        ],
        reasoningContent: "Planned read",
    });
    const persistedToolMeta = serializeReplayMetadata({
        groupKey: "turn-1:step:0",
        thinkingBlocks: [
            {
                type: "thinking",
                thinking: "Planned read",
                signature: "sig_thought_db",
                providerData: { provider: "google-gemini", kind: "thought" },
            },
            {
                type: "thinking",
                thinking: "",
                signature: "sig_fn_db",
                providerData: {
                    provider: "google-gemini",
                    kind: "functionCall",
                    callId: "gem_db_call_1",
                },
            },
        ],
        reasoningContent: "Planned read",
    });
    const persistedTextMeta = serializeReplayMetadata({
        groupKey: "turn-1:step:1",
        thinkingBlocks: [
            {
                type: "thinking",
                thinking: "",
                signature: "sig_text_db",
                providerData: { provider: "google-gemini", kind: "text" },
            },
        ],
    });
    const dbHistory: StepItem[] = [
        uMsg(1, "Inspect DB file", "turn-1", "t-gem-db"),
        thItem(2, "Planned read", persistedThoughtMeta, "turn-1", "t-gem-db"),
        tItem(
            3,
            "gem_db_call_1",
            "ds_file_read",
            { path: "src/db.ts" },
            "export const db = 1;",
            "turn-1",
            "t-gem-db",
            persistedToolMeta,
        ),
        thItem(4, "", persistedTextMeta, "turn-1", "t-gem-db"),
        aMsg(5, "DB inspected.", "turn-1", "t-gem-db"),
    ];

    // 1. Fresh Gemini driver replays all 3 signatures with zero duplication
    const freshGemBodies: JsonObject[] = [];
    const freshGemRun = await runTurn(
        seqDriver(
            { GEMINI_API_KEY: "gem-key" },
            [() => gemTextSse("Fresh Gemini ok.")],
            freshGemBodies,
        ),
        {
            thread: mkThread("t-gem-db", { model: "gemini-2.5-pro" }),
            turnId: "turn-2",
            inputText: "Continue",
            history: dbHistory,
        },
        gemInst,
    );
    eq(freshGemRun.res.status, "completed");
    const freshGemModels = (
        freshGemBodies[0]!.contents as Array<{
            role: string;
            parts: Array<Record<string, unknown>>;
        }>
    ).filter((c) => c.role === "model");
    deq(freshGemModels[0]!.parts, [
        { text: "Planned read", thought: true, thoughtSignature: "sig_thought_db" },
        {
            functionCall: {
                id: "gem_db_call_1",
                name: "ds_file_read",
                args: { path: "src/db.ts" },
            },
            thoughtSignature: "sig_fn_db",
        },
    ]);
    deq(freshGemModels[1]!.parts, [{ text: "DB inspected.", thoughtSignature: "sig_text_db" }]);

    // 2. Switching Turn 2 to Anthropic strips ALL Gemini thoughtSignatures
    const antSwitchBodies: JsonObject[] = [];
    const antSwitchRun = await runTurn(
        seqDriver({ ANTHROPIC_API_KEY: "sk-ant" }, [() => antTextSse("Ant ok.")], antSwitchBodies),
        {
            thread: mkThread("t-gem-db", { model: "claude-sonnet-4-6" }),
            turnId: "turn-2",
            inputText: "Continue on Claude",
            history: dbHistory,
        },
        { apiProtocol: "anthropic-messages", model: "claude-sonnet-4-6" },
    );
    eq(antSwitchRun.res.status, "completed");
    const antBlocks = (
        antSwitchBodies[0]!.messages as Array<{
            role: string;
            content: Array<Record<string, unknown>>;
        }>
    )
        .filter((m) => m.role === "assistant")
        .flatMap((m) => m.content);
    eq(
        antBlocks.filter((b) => b.type === "thinking").length,
        0,
        "Gemini thoughtSignatures must NEVER leak to Anthropic",
    );

    // 3. Switching Turn 2 to OpenAI Responses strips ALL Gemini thoughtSignatures
    const oaiSwitchBodies: JsonObject[] = [];
    const oaiSwitchRun = await runTurn(
        seqDriver({ OPENAI_API_KEY: "sk-oai" }, [() => oaiTextSse("OAI ok.")], oaiSwitchBodies),
        {
            thread: mkThread("t-gem-db", { model: "gpt-5.4" }),
            turnId: "turn-2",
            inputText: "Continue on OpenAI",
            history: dbHistory,
        },
        { apiProtocol: "openai-responses", model: "gpt-5.4" },
    );
    eq(oaiSwitchRun.res.status, "completed");
    const oaiInputs = oaiSwitchBodies[0]!.input as Array<Record<string, unknown>>;
    eq(
        oaiInputs.filter((it) => it.type === "reasoning").length,
        0,
        "Gemini thoughtSignatures must NEVER leak to OpenAI",
    );
});
