import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import type * as K from "@portable-devshell/harness-contracts";

import * as C from "../src/index.js";
import { assertCacheWindow, FakeChildProcess, j, mkTestThread } from "./TestFixtures.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const th: typeof assert.throws = assert.throws;
const NOW = "2026-12-26T00:00:00.000Z";
const BASE_CAPS = j<K.DriverCapabilities>(
    '{"streaming":true,"thinking":false,"resume":false,"steer":false,"followUp":true,"fork":false,"rollbackConversation":false,"approvalInterception":false,"mcpInjection":false,"disableBuiltinTools":false,"modelSelection":true}',
);
const fakeDriver = (
    kind: C.EngineDriver["kind"],
    ov: Partial<K.DriverCapabilities> = {},
    onDispose?: () => void,
): C.EngineDriver => ({
    kind,
    capabilities: { ...BASE_CAPS, ...ov },
    probe: async () => ({ available: true }),
    runTurn: async () => ({ status: "completed", assistantText: "ok" }),
    dispose: async () => void onDispose?.(),
});
const mockChild = (exitOnTerm = false) => new FakeChildProcess({ pid: 9999, exitOnTerm });

class FakeWarm implements C.WarmProcessHandle {
    alive = true;
    closedCount = 0;
    throwOnClose = false;
    constructor(readonly id: string) {}
    isAlive = () => this.alive;
    async close() {
        this.closedCount += 1;
        this.alive = false;
        if (this.throwOnClose) throw new Error(`close failed for ${this.id}`);
    }
}

test("DriverRegistry lifecycle, error isolation, and assertCapabilities", async () => {
    const reg = new C.DriverRegistry();
    let disposed = 0;
    const nat = fakeDriver("native", { steer: true }, () => (disposed += 1));
    const cla = fakeDriver("claude", { mcpInjection: true }, () => (disposed += 1));
    reg.register(nat).register(cla);

    deq([reg.has("native"), reg.has("codex")], [true, false]);
    deq([reg.get("native"), reg.require("claude")], [nat, cla]);
    const kinds = reg.list().map((d) => d.kind);
    deq(kinds, ["native", "claude"]);
    th(() => reg.require("codex"), /No engine driver registered/);
    deq([reg.unregister("claude"), reg.unregister("claude"), reg.list().length], [true, false, 1]);

    await reg.disposeAll();
    deq([disposed, reg.list().length], [1, 0]);

    let second = false;
    const boom = () => {
        throw new Error("boom");
    };
    reg.register(fakeDriver("claude", {}, boom)).register(
        fakeDriver("codex", {}, () => (second = true)),
    );
    await assert.doesNotReject(() => reg.disposeAll());
    deq([second, reg.list().length], [true, 0]);

    const codex = fakeDriver("codex", { streaming: true, resume: true });
    assert.doesNotThrow(() => C.assertCapabilities(codex, ["streaming", "resume"]));
    assert.doesNotThrow(() =>
        C.assertCapabilities(codex, { streaming: true, rollbackConversation: false }),
    );
    const capErr = (miss: string[], kind?: string) => (e: unknown) =>
        e instanceof C.DriverCapabilityError &&
        (!kind || e.driverKind === kind) &&
        JSON.stringify(e.missingCapabilities) === JSON.stringify(miss);
    const bad1 = () => C.assertCapabilities(codex, ["streaming", "rollbackConversation", "steer"]);
    th(bad1, capErr(["rollbackConversation", "steer"], "codex"));
    const bad2 = () => C.assertCapabilities(codex, { disableBuiltinTools: true, fork: true });
    th(bad2, capErr(["disableBuiltinTools", "fork"]));
});

test("stripAmbientCredentials strips secrets without mutating source and honors allowlist", () => {
    const rawKeys =
        "ANTHROPIC_API_KEY,ANTHROPIC_AUTH_TOKEN,ANTHROPIC_BASE_URL,CLAUDE_CODE_OAUTH_TOKEN,OPENAI_API_KEY,OPENAI_BASE_URL,CODEX_API_KEY,GEMINI_API_KEY,GOOGLE_API_KEY,OPENROUTER_API_KEY,DEEPSEEK_API_KEY,DEVSHELL_CONTROL_TOKEN,DEVSHELL_HARNESS_MCP_TOKEN,CLAUDECODE,CLAUDE_CODE_SESSION_ID,CLAUDE_CODE_HOST_SESSION_ID,CLAUDE_CODE_CHILD_SESSION,CLAUDE_CODE_MESSAGING_SOCKET,CLAUDE_CODE_MESSAGING_TOKEN,CLAUDE_EFFORT,CLAUDE_PID,CLAUDE_AGENT_SDK_VERSION,CLAUDE_CODE_ENTRYPOINT,CLAUDE_CODE_SSE_PORT,ELECTRON_RUN_AS_NODE,AWS_SECRET_ACCESS_KEY,AWS_SESSION_TOKEN,GH_TOKEN,GITHUB_TOKEN,GOOGLE_APPLICATION_CREDENTIALS";
    const src: Record<string, string | undefined> = {
        PATH: "/usr/bin:/bin",
        HOME: "/home/dev",
        UNDEFINED_VAR: undefined,
        ...Object.fromEntries(rawKeys.split(",").map((k) => [k, `v-${k}`])),
    };
    const out = C.stripAmbientCredentials(src);
    deq(out, { PATH: "/usr/bin:/bin", HOME: "/home/dev" });
    for (const k of C.AMBIENT_CREDENTIAL_ENV_KEYS) eq(k in out, false);
    eq(src.OPENAI_API_KEY, "v-OPENAI_API_KEY");
    const sub = j<Record<string, string>>(
        '{"PATH":"/usr/bin","ANTHROPIC_API_KEY":"a","OPENAI_API_KEY":"o","GEMINI_API_KEY":"g"}',
    );
    deq(C.stripAmbientCredentials(sub, ["OPENAI_API_KEY"]), {
        PATH: "/usr/bin",
        OPENAI_API_KEY: "o",
    });
});

test("Process utilities handle SIGKILL escalation, signalCode, detached, and UTF-8 probeCliBinary", async () => {
    const stubborn = mockChild(false);
    C.terminateChildProcess(stubborn, 20);
    deq(stubborn.signals, ["SIGTERM"]);
    await new Promise((r) => setTimeout(r, 40));
    deq(stubborn.signals, ["SIGTERM", "SIGKILL"]);

    const signaled = mockChild(false);
    signaled.signalCode = "SIGTERM";
    C.terminateChildProcess(signaled, 20);
    deq(signaled.signals, []);

    const detached = mockChild(true);
    C.terminateChildProcess(detached, { graceMs: 20, detached: true });
    deq(detached.signals, ["SIGTERM"]);

    const coop = mockChild(true);
    C.terminateChildProcess(coop, 20);
    await new Promise((r) => setTimeout(r, 40));
    deq(coop.signals, ["SIGTERM"]);

    const bytes = Buffer.from("v1.0-你好\n", "utf8");
    const st = await C.probeCliBinary(
        () => {
            const p = mockChild(true);
            queueMicrotask(() => {
                p.stdout.write(bytes.subarray(0, 6));
                p.stdout.write(bytes.subarray(6));
                p.finish(0);
            });
            return p;
        },
        "fake-cli",
        {},
        { timeoutMs: 500 },
    );
    deq([st.available, st.version], [true, "v1.0-你好"]);
});

test("StdioJsonRpcClient decodes split UTF-8, rejects unknown methods, isolates errors, caps buffer", async () => {
    const [stdin, stdout] = [new PassThrough(), new PassThrough()];
    const written: Record<string, unknown>[] = [];
    let buf = "";
    stdin.on("data", (c: Buffer | string) => {
        buf += c.toString("utf8");
        for (let i = buf.indexOf("\n"); i !== -1; i = buf.indexOf("\n")) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (line) written.push(JSON.parse(line) as Record<string, unknown>);
        }
    });
    const rpc = new C.StdioJsonRpcClient(stdin, stdout, 1_000);
    const notifs: Array<{ method: string; params: unknown }> = [];
    rpc.setNotificationHandler((method, params) => notifs.push({ method, params }));
    rpc.setRequestHandler(async (m) => {
        if (m === "known/ping") return { ok: true };
        throw new C.JsonRpcError(-32601, `Method not found: ${m}`);
    });

    const msg = Buffer.from(
        '{"jsonrpc":"2.0","method":"msg/delta","params":{"text":"你好世界🚀"}}\n',
        "utf8",
    );
    const split = msg.indexOf(Buffer.from("你", "utf8")) + 1;
    stdout.write(msg.subarray(0, split));
    stdout.write(msg.subarray(split));
    stdout.write('{"jsonrpc":"2.0","id":"srv-1","method":"unknown/method","params":{}}\n');
    await new Promise((r) => setTimeout(r, 20));
    rpc.close();

    deq(notifs, [{ method: "msg/delta", params: { text: "你好世界🚀" } }]);
    const err = written.find((e) => e.id === "srv-1")?.error as { code: number; message: string };
    eq(err.code, -32601);
    assert.match(err.message, /unknown\/method/);

    const out1 = new PassThrough();
    const rpc1 = new C.StdioJsonRpcClient(new PassThrough(), out1, 1_000);
    let calls = 0;
    rpc1.setNotificationHandler(() => {
        calls += 1;
        throw new Error("boom");
    });
    out1.write('{"jsonrpc":"2.0","method":"b/1"}\n{"jsonrpc":"2.0","method":"b/2"}\n');
    eq(calls, 2);
    rpc1.close();

    const out2 = new PassThrough();
    const p2 = new C.StdioJsonRpcClient(new PassThrough(), out2, 1_000, 64).request("slow/op");
    out2.write("x".repeat(128));
    await assert.rejects(p2, /exceeded maximum size/i);

    const out3 = new PassThrough();
    const p3 = new C.StdioJsonRpcClient(new PassThrough(), out3, 1_000).request("err/op");
    out3.emit("error", new Error("broken stdout pipe"));
    await assert.rejects(p3, /broken stdout pipe/);
});

test("JSON guards, extended Driver contracts, and SharedUtils (PlanNormalizer, ModelUtils)", async () => {
    deq([C.isRecord({ a: 1 }), C.isRecord([]), C.isRecord(null)], [true, false, false]);
    deq([C.asString("ok"), C.asString(42), C.asNumber(3.14)], ["ok", undefined, 3.14]);
    deq(
        [C.asNumber(Number.NaN), C.asBoolean(false), C.asBoolean("no")],
        [undefined, false, undefined],
    );
    deq(C.toJsonValue({ a: 1, b: undefined, c: [true, null] }), { a: 1, c: [true, null] });
    deq([C.asOptionalString("  hi  "), C.asOptionalString("   ")], ["hi", undefined]);
    deq([C.asOptionalString(123), C.asStringArray(["a", 1, "b"])], [undefined, ["a", "b"]]);
    deq([C.asStringArray("no"), C.pickString({ a: "", b: " ok " }, "a", "b")], [undefined, "ok"]);
    deq(
        [C.pickString(null, "a"), C.pickNumber({ a: Number.NaN, b: 42 }, "a", "b")],
        [undefined, 42],
    );
    deq(C.compactObj({ a: 1, b: undefined, c: "x" }), { a: 1, c: "x" });
    deq([C.formatErrorMessage(new Error("boom")), C.formatErrorMessage(404)], ["boom", "404"]);
    deq(C.asJsonValue({ a: 1, b: undefined }), { a: 1 });

    // Extended Driver health/usage/MCP/turn contracts
    const limits = j<K.DriverUsageLimits>(
        `{"checkedAt":"${NOW}","source":"active_probe","windows":[{"id":"weekly","kind":"weekly","label":"Weekly","usedPercent":25,"remainingPercent":75}]}`,
    );
    const models = j<K.ModelDescriptor[]>(
        '[{"id":"model-x","contextWindow":200000,"reasoningLevels":["low","high","max"]}]',
    );
    const hRaw =
        '{"available":true,"installed":true,"status":"ready","auth":{"status":"authenticated","label":"Claude CLI"},"skills":[{"name":"review","description":"Review","source":"skill"}]}';
    const hData: C.DriverHealthStatus = { ...j(hRaw), usageLimits: limits };
    const ext: C.EngineDriver = {
        ...fakeDriver("claude"),
        probe: async () => hData,
        refreshModels: async () => models,
        probeUsage: async () => limits,
    };
    const inst = j<K.DriverInstanceConfig>(
        '{"id":"claude-1","name":"Claude","driver":"claude","enabled":true}',
    );
    const h = await ext.probe(inst);
    deq(
        [h.installed, h.status, h.auth?.status, h.skills?.length],
        [true, "ready", "authenticated", 1],
    );
    eq(h.usageLimits?.windows[0]?.remainingPercent, 75);
    deq([await ext.refreshModels?.(inst), await ext.probeUsage?.(inst)], [models, limits]);

    const bMcp = { endpointUrl: "http://127.0.0.1:4321/mcp", serverName: "devshell-harness" };
    const mcpBridge: C.DriverMcpInjection = {
        ...bMcp,
        bearerToken: "tok-1",
        exposureMode: "deferred-proxy",
    };
    const legacy: C.DriverMcpInjection = { ...bMcp, bearerToken: "tok-2" };
    deq([mcpBridge.exposureMode, legacy.exposureMode], ["deferred-proxy", undefined]);
    const thread = j<K.ThreadRecord>(
        `{"id":"t1","sid":"s1","projectId":"p1","path":"/root","origin":"user","lifecycle":"alive","runState":"running","driverInstanceId":"claude-1","driverKind":"claude","executionMode":"local-hybrid","target":{"instance":"local","path":"/repo"},"title":"T","pendingApprovalCount":0,"createdAt":"${NOW}","updatedAt":"${NOW}"}`,
    );
    const ctx: C.DriverTurnContext = {
        ...j(
            '{"turnId":"turn-1","inputText":"hi","mode":"followUp","toolDiscoveryMode":"progressive","strictKeepWebSearch":true,"enableProgrammaticToolCalling":true,"attachedEnvironments":[{"instance":"gpu-box","workspace":"/data/train","label":"GPU"}],"availableRemoteInstances":["gpu-box"],"history":[]}',
        ),
        thread,
        mcpBridge,
        requestApproval: async () => "approve",
        requestUserInput: async (r) => ({
            cancelled: false,
            selectedOptionIds: r.options?.map((o) => o.id),
            answer: "confirmed",
        }),
        emit: () => undefined,
        signal: new AbortController().signal,
    };
    eq((await ext.runTurn(inst, ctx)).status, "completed");
    const uResp = await ctx.requestUserInput?.({
        prompt: "Pick",
        options: [{ id: "opt-1", label: "Fast" }],
    });
    deq(uResp, { cancelled: false, selectedOptionIds: ["opt-1"], answer: "confirmed" });
    const evts: C.DriverTurnEvent[] = [
        { type: "rate_limit_update", limits },
        {
            ...j<Extract<C.DriverTurnEvent, { type: "driver_metadata_discovered" }>>(
                '{"type":"driver_metadata_discovered","modes":["plan","supervised"],"commands":[{"name":"compact","description":"Compact","source":"provider"}],"contextWindow":1000000}',
            ),
            models,
        },
        { type: "compaction_applied", summary: "Compacted", compactedUpToSeq: 42 },
    ];
    deq(
        evts.map((e) => e.type),
        ["rate_limit_update", "driver_metadata_discovered", "compaction_applied"],
    );

    // PlanNormalizer & ModelUtils
    const rawSt = [true, "completed", "inProgress", "cancelled", "unknown"];
    deq(rawSt.map(C.normalizePlanStatus), ["done", "done", "in_progress", "blocked", "pending"]);
    deq(["mcp__harness__update_plan", "TodoWrite", "ds_bash_run"].map(C.isPlanUpdateToolName), [
        true,
        true,
        false,
    ]);
    const cPlan = C.parsePlanStepsFromPayload(
        j(
            '{"msg":{"explanation":"Initial pass","plan":[{"step":"Run tests","status":"in_progress"}]}}',
        ),
    );
    deq(cPlan, [
        { id: "step-1", title: "Run tests", status: "in_progress", detail: "Initial pass" },
    ]);
    const todos = j<K.JsonValue>(
        '[{"id":"1","content":"Build","status":"in_progress","activeForm":"Building now"},{"id":"2","content":"Ship","status":"completed"}]',
    );
    deq(
        C.parsePlanStepsFromToolInput("TodoWrite", { todos }),
        j(
            '[{"id":"1","title":"Build","status":"in_progress","detail":"Building now"},{"id":"2","title":"Ship","status":"done"}]',
        ),
    );
    const tcPlan = C.parsePlanStepsFromToolInput(
        "tool_call",
        j('{"name":"update_plan","arguments":{"steps":["One","Two"]}}'),
    );
    deq(
        tcPlan,
        j(
            '[{"id":"step-1","title":"One","status":"pending"},{"id":"step-2","title":"Two","status":"pending"}]',
        ),
    );

    eq(C.inferEffortFromModelId("gemini-4-neon-xhigh"), "xhigh");
    deq(C.stripEffortSuffix("gemini-4-neon-high"), { stem: "gemini-4-neon", effort: "high" });
    const rawM = j<K.ModelDescriptor[]>(
        '[{"id":"gemini-4-neon-low","label":"Gemini Neon (Low)"},{"id":"gemini-4-neon-xhigh","label":"Gemini Neon (XHigh)","isDefault":true},{"id":"claude-sonnet-4-6","label":"Claude Sonnet 4.6","contextWindow":200000}]',
    );
    const folded = C.foldEffortSuffixedModels(rawM, { defaultSupportsVision: true });
    eq(folded.length, 2);
    const f0 = folded[0];
    const f1 = folded[1];
    deq(
        [f0.id, f0.label, f0.defaultEffort, f0.contextWindow, f0.isDefault, f1.contextWindow],
        ["gemini-4-neon", "Gemini Neon", "low", undefined, true, 200_000],
    );
    deq(
        [f0.reasoningLevels, C.collectReasoningLevels(folded)],
        [
            ["low", "xhigh"],
            ["low", "xhigh"],
        ],
    );
    deq(
        [C.resolveModelLabel(folded, "gemini-4-neon"), C.resolveModelLabel(folded)],
        ["Gemini Neon", "Gemini Neon"],
    );

    // Unified cross-driver helpers
    deq(
        [C.asRecord({ a: 1 }), C.asRecord([]), C.pickRecord({ a: 1, b: { x: 2 } }, "a", "b")],
        [{ a: 1 }, undefined, { x: 2 }],
    );
    eq(C.createDriverCapabilities({ fork: true, mcpInjection: false }).fork, true);
    deq(C.parseJsonSchemaOptions({ enum: ["a", "b"], enumNames: ["Alpha", "Beta"] }), [
        { id: "a", label: "Alpha" },
        { id: "b", label: "Beta" },
    ]);
    deq(C.parseJsonSchemaOptions({ items: { anyOf: [{ const: "x", title: "X" }] } }), [
        { id: "x", label: "X" },
    ]);
    eq(C.parseJsonSchemaOptions({ items: { enum: ["x"] } }, { includeItems: false }).length, 0);
    eq(C.DEFAULT_PROMPT_CACHE_TTL_MS, 3_600_000);
    for (const [u, refresh, infer, want] of [
        [{ inputTokens: 100, cachedTokens: 50, cacheCreationTokens: 20 }, false, false, true],
        [{ inputTokens: 100, cachedTokens: 50, cacheCreationTokens: 0 }, false, false, false],
        [{ inputTokens: 100, cachedTokens: 50, cacheCreationTokens: 0 }, true, false, true],
        [{ inputTokens: 100, cachedTokens: 50 }, false, true, true],
        [{ inputTokens: 50, cachedTokens: 50 }, false, true, false],
    ] as const) {
        const before = Date.now();
        const exp = C.computePromptCacheExpiry(u, undefined, refresh, infer);
        eq(Boolean(exp), want);
        if (want) assertCacheWindow(exp, before, 3_600_000);
    }
    const prog = new C.IncrementalProgressTracker();
    deq(
        [
            prog.push("c", "a"),
            prog.push("c", "a"),
            prog.push("c", "ab"),
            prog.push("c", "x", false),
        ],
        ["a", undefined, "b", "x"],
    );
    prog.delete("c");
    eq(prog.push("c", "a"), "a");
    const rto = C.resolveTurnOptions(inst, {
        ...ctx,
        thread: mkTestThread("claude", { target: { instance: "local", path: "/repo" } }),
        capabilityBoundary: {
            executionMode: "devshell-strict",
            workspaceScope: "project-root",
            canSpawn: false,
            maxDepth: 0,
        },
    });
    deq(
        [rto.executionMode, rto.approvalProfile, rto.cwd],
        ["devshell-strict", "supervised", "/repo"],
    );
    eq(
        C.buildWarmFingerprint(["a"], {
            ...mcpBridge,
            headers: { B: "2", A: "1", Authorization: "x" },
        }),
        C.buildWarmFingerprint(["a"], { ...mcpBridge, headers: { A: "1", B: "2" } }),
    );
    const badSp = C.spawnJsonRpcChild(
        () => {
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
        "missing-bin",
        [],
        { env: {}, rpcTimeoutMs: 100, abortGraceMs: 20 },
    );
    deq([badSp.ok, !badSp.ok && badSp.installed], [false, false]);
    const okSp = C.spawnJsonRpcChild(() => mockChild(true), "ok", [], {
        env: {},
        rpcTimeoutMs: 100,
        abortGraceMs: 20,
    });
    ok(okSp.ok);
    const hRpc = new C.BaseWarmJsonRpcHandle(okSp.child, okSp.rpc, "Test", 20);
    eq(hRpc.isAlive(), true);
    hRpc.close();
    eq(hRpc.isAlive(), false);
});

test("buildDevShellContextBlock covers disabled, strict, local-hybrid, and empty prefix modes", () => {
    const mem = j<K.MemoryRecord[]>(
        `[{"id":"m1","scope":"project","projectId":"p1","key":"k","title":"Style","content":"Always run prettier before committing.","tags":["style"],"createdAt":"${NOW}","updatedAt":"${NOW}"}]`,
    );
    const att = j<K.ProjectAttachedEnvironment[]>(
        '[{"instance":"local","workspace":"/repo","label":"Primary"},{"instance":"gpu-box","workspace":"/data/train","label":"GPU Cluster"},{"instance":"mac-mini","workspace":"/Users/dev/app"}]',
    );
    const has = (s: string | undefined, inc: string, exc = "") => {
        ok(s);
        for (const p of inc.split("||").filter(Boolean)) ok(s.includes(p), `Missing: ${p}`);
        for (const p of exc.split("||").filter(Boolean)) ok(!s.includes(p), `Unexpected: ${p}`);
    };
    type In = Parameters<typeof C.buildDevShellContextBlock>[0];
    const base: In = {
        ...j(
            '{"executionMode":"devshell-disabled","exposureMode":"deferred-proxy","mcpToolPrefix":"mcp__devshell_harness__","target":{"instance":"local","path":"/repo"},"enableProgrammaticToolCalling":true,"driverKind":"codex"}',
        ),
        attachedEnvironments: att,
    };
    const blk = (ov: Partial<In>) => C.buildDevShellContextBlock({ ...base, ...ov });

    eq(blk({ availableRemoteInstances: ["reverse-mac", "gpu-box"] }), undefined);
    const dis = blk({
        ...j(
            '{"availableRemoteInstances":["reverse-mac"],"driverKind":"claude","projectInstructions":"Follow strict TypeScript rules."}',
        ),
        memorySnippets: mem,
    });
    has(
        dis,
        "Follow strict TypeScript rules.||Always run prettier before committing.",
        "Attached Environments||ds_||tool_search||tool_call||ds_code_eval||<devshell_context>||reverse-mac",
    );

    const strict = blk({ executionMode: "devshell-strict", strictKeepWebSearch: true });
    ok(strict?.startsWith("<devshell_context>\n") && strict.endsWith("\n</devshell_context>"));
    has(
        strict,
        "mcp__devshell_harness__ds_file_read||mcp__devshell_harness__ds_file_edit||mcp__devshell_harness__ds_file_glob||mcp__devshell_harness__ds_file_grep||mcp__devshell_harness__ds_bash_run||## Attached Environments||gpu-box||GPU Cluster||/data/train||mac-mini||Omit `instance` for the primary local workspace||NEVER pass a filesystem path as `instance`||mcp__devshell_harness__tool_search||mcp__devshell_harness__tool_call||mcp__devshell_harness__ds_code_eval",
    );
    assert.match(strict!, /read-only local sandbox/iu);
    assert.match(strict!, /web search/iu);

    const hybIn = j<In>(
        '{"executionMode":"local-hybrid","exposureMode":"eager","mcpToolPrefix":"mcp__devshell-harness__","target":{"instance":"local","path":"/workspace/app"},"availableRemoteInstances":["local","reverse-mac","android-arch-5d169a","reverse-mac"],"driverKind":"claude","wrapTag":false,"projectInstructions":"Keep diffs small."}',
    );
    const hybrid = C.buildDevShellContextBlock({ ...hybIn, memorySnippets: mem });
    has(
        hybrid,
        "Keep diffs small.||Always run prettier before committing.||mcp__devshell-harness__ds_*||mcp__devshell-harness__ui_render||mcp__devshell-harness__agent_inspect||mcp__devshell-harness__agent_interact||mcp__devshell-harness__agent_spawn||mcp__devshell-harness__memory||mcp__devshell-harness__board||Available remote DevShell instances (pass as instance=..., or call mcp__devshell-harness__ds_instance_list): reverse-mac, android-arch-5d169a||DevShell, ui_render, agent_*, event_wait, trigger_manage, channel, memory, and board MCP tools are exposed under the mcp__devshell-harness__ prefix and can be loaded on demand with ToolSearch.",
        "<devshell_context>||ds_code_eval",
    );
    assert.match(
        hybrid!,
        /prefer native built-in tools for the primary local workspace \(local:\/workspace\/app\)/iu,
    );

    const nat = blk({
        ...j(
            '{"executionMode":"devshell-strict","exposureMode":"eager","mcpToolPrefix":"","driverKind":"native"}',
        ),
        attachedEnvironments: undefined,
    });
    has(
        nat,
        "`ds_file_read`||`ds_bash_run`||single ds_code_eval call||Omit `instance` for the primary local workspace",
        "ToolSearch||tool_search",
    );
});

test("Layered prompt sections, buildDriverDevShellContext, and composePromptPreviewParts", () => {
    const mem = j<K.MemoryRecord[]>(
        `[{"id":"m1","scope":"project","projectId":"p1","key":"k","title":"Rule","content":"Use strict mode.","tags":[],"createdAt":"${NOW}","updatedAt":"${NOW}"}]`,
    );
    const thread = j<K.ThreadRecord>(
        `{"id":"t1","sid":"s1","projectId":"p1","path":"/root","origin":"user","lifecycle":"alive","runState":"running","driverInstanceId":"claude-1","driverKind":"claude","executionMode":"local-hybrid","target":{"instance":"local","path":"/repo"},"title":"T","pendingApprovalCount":0,"createdAt":"${NOW}","updatedAt":"${NOW}"}`,
    );

    const ctx: C.DriverTurnContext = {
        thread,
        turnId: "turn-1",
        inputText: "hi",
        mode: "followUp",
        history: [],
        globalPrompt: "Always answer concisely.",
        projectInstructions: "Follow repo style.",
        memorySnippets: mem,
        driverPromptConfig: {
            appendix: "Prefer minimal diffs.",
            sections: { projectInstructions: false, memory: false },
        },
        requestApproval: async () => "approve",
        emit: () => undefined,
        signal: new AbortController().signal,
    };

    const fromDriver = C.buildDriverDevShellContext(ctx);
    ok(fromDriver);
    ok(fromDriver.includes("## Global Instructions\nAlways answer concisely."));
    ok(fromDriver.includes("## Agent Instructions\nPrefer minimal diffs."));
    ok(fromDriver.includes("<devshell_context>"));
    ok(!fromDriver.includes("## Project Instructions"));
    ok(!fromDriver.includes("## Relevant Memory"));

    // Toggle globalPrompt and devshellContext off -> only appendix remains
    const onlyAppendix = C.buildDevShellContextBlock({
        executionMode: "local-hybrid",
        target: thread.target,
        globalPrompt: "Global text",
        driverPromptAppendix: "Agent appendix",
        projectInstructions: "Project text",
        memorySnippets: mem,
        promptSections: {
            globalPrompt: false,
            projectInstructions: false,
            memory: false,
            devshellContext: false,
        },
    });
    eq(onlyAppendix, "## Agent Instructions\nAgent appendix");

    // All sections disabled with no appendix -> undefined
    eq(
        C.buildDevShellContextBlock({
            executionMode: "local-hybrid",
            target: thread.target,
            globalPrompt: "Global text",
            promptSections: { globalPrompt: false, devshellContext: false },
        }),
        undefined,
    );

    // composePromptPreviewParts returns per-part stats & matches buildDevShellContextBlock
    const preview = C.composePromptPreviewParts({
        executionMode: "local-hybrid",
        target: thread.target,
        baseContent: "Base system prompt",
        globalPrompt: "Global rule",
        driverPromptAppendix: "Agent rule",
        projectInstructions: "Project rule",
        workspaceContent: "## Workspace Instructions\nAGENTS content",
        skillsContent: "## Available Workspace Skills\n- $demo",
        memorySnippets: mem,
        promptSections: {
            projectInstructions: false,
            workspaceFiles: false,
            skills: true,
            memory: true,
            devshellContext: false,
        },
    });

    deq(
        preview.parts.map((p) => [p.id, p.source, p.enabled]),
        [
            ["base", "base", true],
            ["global", "global", true],
            ["agent", "agent", true],
            ["project", "project", false],
            ["workspace", "workspace", false],
            ["skills", "skills", true],
            ["memory", "memory", true],
            ["devshell", "devshell", false],
        ],
    );
    for (const part of preview.parts) {
        eq(part.chars, part.content.length);
        eq(part.estimatedTokens, Math.ceil(part.chars / 4));
    }
    eq(preview.totalChars, preview.combined.length);
    eq(preview.totalEstimatedTokens, Math.ceil(preview.totalChars / 4));
    ok(preview.combined.includes("Base system prompt"));
    ok(preview.combined.includes("## Global Instructions\nGlobal rule"));
    ok(preview.combined.includes("## Agent Instructions\nAgent rule"));
    ok(preview.combined.includes("Available Workspace Skills"));
    ok(preview.combined.includes("Use strict mode."));
    ok(!preview.combined.includes("Project rule"));
    ok(!preview.combined.includes("AGENTS content"));
    ok(!preview.combined.includes("<devshell_context>"));
});

test("WorkspacePolicy guards lexical, symlink escape, and dangling symlinks", async () => {
    const base = mkdtempSync(join(tmpdir(), "harness-ws-policy-"));
    try {
        const p = (s: string) => join(base, s);
        const [root, outside] = [p("repo"), p("outside")];
        mkdirSync(root);
        mkdirSync(outside);
        const [secret, okF, esc, dang] = [
            p("outside/secret.txt"),
            p("repo/ok.txt"),
            p("repo/escape/secret.txt"),
            p("repo/dangling"),
        ];
        writeFileSync(secret, "secret");
        writeFileSync(okF, "ok");
        symlinkSync(outside, p("repo/escape"));
        symlinkSync(p("outside/missing-target"), dang);

        deq([C.isPathWithinRoot(root, okF), C.isPathWithinRoot(root, secret)], [true, false]);
        const rAll = [okF, p("repo/new-dir/file.ts"), esc, dang].map((x) =>
            C.isPathWithinRootReal(root, x),
        );
        deq(await Promise.all(rAll), [true, true, false, false]);
        deq(
            [okF, esc, dang].map((x) => C.isPathWithinRootRealSync(root, x)),
            [true, false, false],
        );
        const ev = (candidatePaths: string[], workspaceScope?: "unrestricted") =>
            C.evaluateWorkspaceAutoPath({ rootPath: root, candidatePaths, workspaceScope });
        const evRes = await Promise.all([
            ev([]),
            ev([okF]),
            ev([esc]),
            ev([secret], "unrestricted"),
        ]);
        deq(evRes, ["ask", "allow", "ask", "allow"]);
    } finally {
        rmSync(base, { recursive: true, force: true });
    }
});

test("WarmProcessPool hit/miss, mismatch, dead handles, TTL, LRU, evict, and disposeAll", async () => {
    const pool = new C.WarmProcessPool<FakeWarm>({ idleTtlMs: 5_000, maxSize: 4 });
    const h1 = new FakeWarm("h1");
    pool.release("t1", "fp-a", h1);
    deq([pool.size, pool.take("t1", "fp-a"), pool.size, h1.closedCount], [1, h1, 0, 0]);
    eq(pool.take("t1", "fp-a"), undefined);
    pool.release("t1", "fp-old", h1);
    deq([pool.take("t1", "fp-new"), pool.size, h1.closedCount], [undefined, 0, 1]);

    const [h2, h3] = [new FakeWarm("h2"), new FakeWarm("h3")];
    pool.release("t2", "fp-a", h2);
    h2.alive = false;
    deq([pool.take("t2", "fp-a"), h2.closedCount], [undefined, 1]);
    h3.alive = false;
    pool.release("t3", "fp-b", h3);
    deq([pool.size, h3.closedCount], [0, 1]);
    await pool.disposeAll();

    const ttl = new C.WarmProcessPool<FakeWarm>({ idleTtlMs: 25 });
    const exp = new FakeWarm("exp");
    ttl.release("t1", "fp", exp);
    await new Promise((r) => setTimeout(r, 60));
    deq([ttl.size, exp.closedCount, ttl.take("t1", "fp")], [0, 1, undefined]);
    await ttl.disposeAll();

    const lru = new C.WarmProcessPool<FakeWarm>({ idleTtlMs: 5_000, maxSize: 2 });
    const [a, b, c] = ["a", "b", "c"].map((id) => new FakeWarm(id));
    lru.release("k1", "fp", a);
    lru.release("k2", "fp", b);
    eq(lru.take("k1", "fp"), a);
    lru.release("k1", "fp", a);
    lru.release("k3", "fp", c);
    deq([lru.size, a.closedCount, b.closedCount, c.closedCount], [2, 0, 1, 0]);
    deq([lru.take("k2", "fp"), lru.take("k1", "fp"), lru.take("k3", "fp")], [undefined, a, c]);
    await lru.disposeAll();

    const p2 = new C.WarmProcessPool<FakeWarm>({ idleTtlMs: 5_000 });
    const [d1, d2, d3, d4] = ["d1", "d2", "d3", "d4"].map((id) => new FakeWarm(id));
    d2.throwOnClose = true;
    [d1, d2, d3].forEach((d, i) => p2.release(`k${i + 1}`, "fp", d));
    await p2.evict("k1");
    deq([d1.closedCount, p2.size], [1, 2]);
    await assert.doesNotReject(() => p2.disposeAll());
    deq([p2.size, d2.closedCount, d3.closedCount], [0, 1, 1]);
    p2.release("k4", "fp", d4);
    deq([p2.size, d4.closedCount], [0, 1]);
});
