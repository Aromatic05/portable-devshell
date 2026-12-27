import assert from "node:assert/strict";
import test from "node:test";

import type {
    AttachmentRecord,
    DriverInstanceConfig,
    MemoryRecord,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import type {
    DriverMcpInjection,
    DriverTurnContext,
    DriverUserInputRequest,
    ProcessSpawner,
} from "@portable-devshell/harness-driver-core";

import {
    assertCacheWindow,
    evOf,
    FakeChildProcess,
    j,
    mkTestInst,
    mkTestThread,
    mkTurnCtx,
    NOW,
    sleep,
    stripCacheExp,
    type Rec,
} from "../../driver-core/test/TestFixtures.js";
import * as X from "../src/index.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const ofType = evOf;

class FakeProc extends FakeChildProcess {
    constructor(onMsg?: (msg: Rec, p: FakeProc) => void) {
        super({
            pid: 5151,
            exitOnAnyKill: true,
            onLine: onMsg ? (m, p) => onMsg(m, p as FakeProc) : undefined,
        });
    }
    tok(tot: [number, number, number], last: [number, number, number], cw: number): void {
        const mk = ([i, o, c]: [number, number, number]) => ({
            inputTokens: i,
            outputTokens: o,
            cachedInputTokens: c,
        });
        this.notify("thread/tokenUsage/updated", {
            tokenUsage: { total: mk(tot), last: mk(last), modelContextWindow: cw },
        });
    }
}

const mkThread = (ov: Partial<ThreadRecord> = {}): ThreadRecord =>
    mkTestThread("codex", {
        sid: "xyz789",
        path: "/xyz789/main",
        target: { instance: "local", path: "/tmp/codex-repo" },
        title: "Codex thread",
        ...ov,
    });
const mkInst = (ov: Partial<DriverInstanceConfig> = {}): DriverInstanceConfig =>
    mkTestInst("codex", {
        name: "Codex Default",
        model: "gpt-5.3-codex",
        models: ["gpt-5.3-codex"],
        ...ov,
    });
const mkCtx = (ov: Partial<DriverTurnContext> = {}) =>
    mkTurnCtx(
        mkThread(),
        {
            turnId: "turn-codex-1",
            inputText: "Review diff",
            requestApproval: async () => "approve_session",
        },
        ov,
    );

function mkAppServer(
    opts: {
        threadId?: string;
        turnId?: string;
        autoComplete?: boolean;
        onTurn?: (p: FakeProc, turnId: string, params: Rec) => void;
        onMethod?: (msg: Rec, p: FakeProc) => boolean | void;
        onReply?: (id: string, result: Rec, p: FakeProc) => void;
    } = {},
) {
    let args: readonly string[] = [];
    let env: Record<string, string | undefined> | undefined;
    const params: Record<string, Rec> = {};
    const replies = new Map<string, Rec>();
    const methods: string[][] = [];
    const procs: FakeProc[] = [];

    const spawner: ProcessSpawner = (_cmd, a, o) => {
        args = a;
        env = o.env;
        const idx = procs.length;
        const seen: string[] = [];
        methods.push(seen);
        let tNum = 0;
        const proc = new FakeProc((msg, p) => {
            if (typeof msg.method === "string") {
                seen.push(msg.method);
                if (msg.params) params[msg.method] = msg.params as Rec;
                if (opts.onMethod?.(msg, p)) return;
                if (msg.method === "initialize") p.reply(msg.id, { userAgent: "codex" });
                else if (msg.method === "thread/start")
                    p.reply(msg.id, { thread: { id: opts.threadId ?? `thr-${idx + 1}` } });
                else if (msg.method === "thread/resume") {
                    const tid = (msg.params as { threadId?: string } | undefined)?.threadId;
                    p.reply(msg.id, { thread: { id: tid ?? opts.threadId ?? `thr-${idx + 1}` } });
                } else if (msg.method === "turn/start") {
                    tNum += 1;
                    const tid = opts.turnId ?? `turn-${idx + 1}-${tNum}`;
                    p.reply(msg.id, { turn: { id: tid } });
                    opts.onTurn?.(p, tid, (msg.params ?? {}) as Rec);
                    if (opts.autoComplete !== false)
                        p.notify("turn/completed", { turn: { id: tid, status: "completed" } });
                }
            } else if (typeof msg.id === "string") {
                const res = (msg.result ?? {}) as Rec;
                replies.set(msg.id, res);
                opts.onReply?.(msg.id, res, p);
            }
        });
        procs.push(proc);
        return proc;
    };
    return { spawner, getArgs: () => args, getEnv: () => env, params, replies, methods, procs };
}

const mkDriver = (spawner: ProcessSpawner, ov: Partial<X.CodexDriverOptions> = {}) =>
    new X.CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" }, ...ov });

test("CodexDriver declares honest capabilities", () => {
    const d = new X.CodexDriver();
    eq(d.kind, "codex");
    deq(d.capabilities, X.CODEX_DRIVER_CAPABILITIES);
    const caps =
        "steer,disableBuiltinTools,approvalInterception,mcpInjection,planMode,reasoningEffort,vision".split(
            ",",
        );
    for (const k of caps) eq(d.capabilities[k as keyof typeof d.capabilities], true);
});

test("CodexDriver devshell-strict flags, sandbox, strictKeepWebSearch, exposure header, attachedEnvs, devshell-disabled", async () => {
    type RunOpts = {
        executionMode?: "devshell-strict" | "devshell-disabled" | "local-hybrid";
        strictKeepWebSearch?: boolean;
        mcpBridge?: DriverMcpInjection;
        instanceArgs?: string[];
        attachedEnvironments?: DriverTurnContext["attachedEnvironments"];
    };
    const run = async (o: RunOpts) => {
        const srv = mkAppServer({ threadId: "codex-strict-1", turnId: "turn-strict-1" });
        const { context } = mkCtx({
            approvalProfile: "full-auto",
            strictKeepWebSearch: o.strictKeepWebSearch,
            mcpBridge: o.mcpBridge,
            attachedEnvironments: o.attachedEnvironments,
            projectInstructions: "Follow AGENTS.md",
            thread: mkThread({ executionMode: o.executionMode ?? "devshell-strict" }),
        });
        const res = await mkDriver(srv.spawner).runTurn(mkInst({ args: o.instanceArgs }), context);
        return { res, srv };
    };
    const envs = j<DriverTurnContext["attachedEnvironments"]>(
        '[{"instance":"local","workspace":"/tmp/codex-repo"},{"instance":"gpu-box","workspace":"/srv/ml","label":"GPU"}]',
    );

    const r1 = await run({
        strictKeepWebSearch: true,
        mcpBridge: j<DriverMcpInjection>(
            '{"endpointUrl":"http://127.0.0.1:4444/mcp","bearerToken":"s1","serverName":"devshell","exposureMode":"deferred-proxy"}',
        ),
        attachedEnvironments: envs,
    });
    eq(r1.res.status, "completed");
    const a1 = r1.srv.getArgs();
    const pre1 = a1.slice(0, a1.indexOf("app-server"));
    ok(pre1.length > 0);
    for (const f of X.CODEX_STRICT_DISABLED_FEATURES) {
        ok(
            pre1.some((a, i) => a === "--disable" && pre1[i + 1] === f),
            `Missing --disable ${f}`,
        );
    }
    eq(pre1.includes("view_image"), false);
    eq(
        pre1.some((a) => a.includes("web_search")),
        false,
    );
    ok(pre1.includes('sandbox_mode="read-only"') && pre1.includes('approval_policy="on-request"'));
    ok(pre1.includes('mcp_servers.devshell.http_headers.x-harness-tool-exposure="deferred-proxy"'));
    deq(
        [r1.srv.params["thread/start"]?.sandbox, r1.srv.params["thread/start"]?.approvalPolicy],
        ["read-only", "on-request"],
    );
    deq(r1.srv.params["turn/start"]?.sandboxPolicy, { type: "readOnly" });
    eq(r1.srv.params["turn/start"]?.approvalPolicy, "on-request");
    const instr1 = String(r1.srv.params["thread/start"]?.developerInstructions ?? "");
    const expectedParts =
        "<devshell_context>||</devshell_context>||mcp__devshell_harness__ds_file_read||mcp__devshell_harness__ds_file_edit||mcp__devshell_harness__ds_bash_run||## Attached Environments||`gpu-box` (GPU): workspace=/srv/ml";
    for (const p of expectedParts.split("||")) ok(instr1.includes(p), `Missing ${p}`);
    assert.match(instr1, /mcp__devshell_harness__tool_search.*mcp__devshell_harness__tool_call/);

    const r2 = await run({
        strictKeepWebSearch: false,
        instanceArgs: ["--disable", "shell_tool"],
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:4444/mcp",
            bearerToken: "s2",
            serverName: "devshell",
        },
    });
    const a2 = r2.srv.getArgs();
    const pre2 = a2.slice(0, a2.indexOf("app-server"));
    eq(r2.res.status, "completed");
    ok(pre2.includes('web_search="disabled"'));
    eq(pre2.filter((a, i) => a === "--disable" && pre2[i + 1] === "shell_tool").length, 0);
    ok(pre2.includes('mcp_servers.devshell.http_headers.x-harness-tool-exposure="deferred-proxy"'));

    const r3 = await run({ executionMode: "devshell-disabled", attachedEnvironments: envs });
    eq(r3.res.status, "completed");
    eq(
        r3.srv.getArgs().some((a) => a.includes("mcp_servers.")),
        false,
    );
    eq(r3.srv.getEnv()?.[X.CODEX_MCP_TOKEN_ENV_VAR], undefined);
    eq(r3.srv.params["thread/start"]?.sandbox, "danger-full-access");
    const instr3 = String(r3.srv.params["thread/start"]?.developerInstructions ?? "");
    assert.match(instr3, /Follow AGENTS\.md/);
    ok(!instr3.includes("<devshell_context>") && !instr3.includes("gpu-box"));
    eq(instr3.includes(X.CODEX_MCP_TOOL_PREFIX), false);
});

test("CodexDriver observes collabAgentToolCall native subagent items", async () => {
    const srv = mkAppServer({
        threadId: "codex-collab-thr",
        turnId: "codex-collab-turn",
        onTurn: (p) => {
            p.notify(
                "item/started",
                j(
                    '{"item":{"type":"collabAgentToolCall","id":"collab-1","tool":"spawnAgent","role":"explorer","prompt":"Audit auth token validation across routes","model":"gpt-5.4-mini","senderThreadId":"codex-collab-thr","receiverThreadIds":["sub-thr-1"]}}',
                ),
            );
            p.notify(
                "item/completed",
                j(
                    '{"item":{"type":"collabAgentToolCall","id":"collab-1","tool":"spawnAgent","role":"explorer","prompt":"Audit auth token validation across routes","status":"completed","agentsStates":{"sub-thr-1":{"status":"completed","message":"Found 2 middleware handlers"}}}}',
                ),
            );
            p.notify(
                "item/completed",
                j(
                    '{"item":{"type":"collabAgentToolCall","id":"collab-2","tool":"wait","status":"completed","receiverThreadIds":["sub-thr-1"],"agentsStates":{"sub-thr-1":{"status":"completed","message":"Done"}}}}',
                ),
            );
        },
    });
    const { context, events } = mkCtx();
    eq((await mkDriver(srv.spawner).runTurn(mkInst(), context)).status, "completed");

    const starts = ofType(events, "tool_start");
    const s1 = starts.find((e) => e.callId === "collab-1");
    ok(s1);
    deq(
        [s1.toolName, s1.source, (s1.input as Rec).role],
        ["subagent.spawn_agent (explorer)", "builtin", "explorer"],
    );
    eq((s1.input as Rec).summary, "[explorer] Audit auth token validation across routes");
    const e1 = ofType(events, "tool_end").find((e) => e.callId === "collab-1");
    assert.match(e1?.output ?? "", /sub-thr-1 \(completed\): Found 2 middleware handlers/);
    eq(starts.find((e) => e.callId === "collab-2")?.toolName, "subagent.wait");
});

test("CodexDriver probe discovers paginated models, skills, configRequirements, and detects unauthenticated", async () => {
    const p1 = j(
        '{"data":[{"model":"gpt-5.4","displayName":"GPT-5.4","description":"Fast multimodal model","hidden":false,"isDefault":true,"defaultReasoningEffort":"high","supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"medium"},{"reasoningEffort":"high"},{"reasoningEffort":"xhigh"},{"reasoningEffort":"max"}],"inputModalities":["text","image"]},{"model":"internal-hidden-model","displayName":"Hidden","hidden":true}],"nextCursor":"page-2"}',
    );
    const p2 = j(
        '{"data":[{"model":"gpt-5.4-mini","displayName":"GPT-5.4 Mini","hidden":false,"defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"medium"}],"inputModalities":["text"]}],"nextCursor":null}',
    );
    const skills = j(
        '{"data":[{"cwd":"/tmp/codex-repo","skills":[{"name":"review-pr","description":"Review pull requests","path":"/tmp/codex-repo/.agents/skills/review-pr/SKILL.md","scope":"repo","enabled":true},{"name":"disabled-skill","description":"Ignored","enabled":false}]}]}',
    );

    const srv = mkAppServer({
        onMethod: (msg, p) => {
            const m = msg.method as string;
            if (m === "initialize")
                p.reply(msg.id, { userAgent: "portable-devshell-harness/0.180.0 (Linux x86_64)" });
            else if (m === "account/read")
                p.reply(
                    msg.id,
                    j(
                        '{"account":{"type":"chatgpt","email":"codex@example.com","planType":"pro"},"requiresOpenaiAuth":true}',
                    ),
                );
            else if (m === "model/list")
                p.reply(msg.id, (msg.params as { cursor?: string } | undefined)?.cursor ? p2 : p1);
            else if (m === "config/read")
                p.reply(
                    msg.id,
                    j(
                        '{"config":{"model":"gpt-5.4","model_provider":"openai","openai_base_url":null}}',
                    ),
                );
            else if (m === "configRequirements/read")
                p.reply(
                    msg.id,
                    j('{"requirements":{"allowedSandboxModes":["read-only","workspace-write"]}}'),
                );
            else if (m === "skills/list") p.reply(msg.id, skills);
            return true;
        },
    });
    const driver = mkDriver(srv.spawner, {
        workspaceCwd: "/tmp/codex-repo",
        baseEnv: { PATH: "/usr/bin", OPENAI_API_KEY: "ambient-o", ANTHROPIC_API_KEY: "ambient-a" },
    });
    const st = await driver.probe(
        mkInst({ models: [], extraEnv: { CODEX_HOME: "/tmp/codex-alt-home" } }),
    );

    deq(srv.getArgs(), ["app-server"]);
    deq(
        [srv.getEnv()?.OPENAI_API_KEY, srv.getEnv()?.ANTHROPIC_API_KEY, srv.getEnv()?.CODEX_HOME],
        [undefined, undefined, "/tmp/codex-alt-home"],
    );
    eq(
        (srv.params.initialize?.capabilities as { experimentalApi?: boolean })?.experimentalApi,
        true,
    );
    eq(srv.methods[0]?.includes("account/rateLimits/read"), false);
    deq([st.available, st.installed, st.status, st.version], [true, true, "ready", "0.180.0"]);
    deq(
        st.auth,
        j(
            '{"status":"authenticated","label":"ChatGPT Pro 200 Subscription","email":"codex@example.com"}',
        ),
    );
    deq(st.modes, ["plan", "supervised", "workspace-auto"]);
    deq(st.reasoningLevels, ["low", "medium", "high", "xhigh", "max"]);
    deq(
        (st.modelDescriptors ?? []).map((m) => m.id),
        ["gpt-5.4", "gpt-5.4-mini"],
    );
    const [m0, m1] = st.modelDescriptors ?? [];
    deq([m0?.isDefault, m0?.supportsVision, m1?.supportsVision], [true, true, false]);
    deq(
        st.skills,
        j(
            '[{"name":"review-pr","description":"Review pull requests","source":"skill","scope":"repo","skillPath":"/tmp/codex-repo/.agents/skills/review-pr/SKILL.md"}]',
        ),
    );

    const unauth = mkAppServer({
        onMethod: (msg, p) => {
            if (msg.method === "initialize") p.reply(msg.id, { userAgent: "codex/0.180.0" });
            else if (msg.method === "account/read")
                p.reply(msg.id, { account: null, requiresOpenaiAuth: true });
            return true;
        },
    });
    const st2 = await mkDriver(unauth.spawner).probe(mkInst());
    deq(
        [st2.available, st2.installed, st2.status, st2.auth?.status],
        [false, true, "error", "unauthenticated"],
    );
});

test("CodexDriver probeUsage gates custom endpoints, preserves 429, and prefers codex bucket", async () => {
    let sc: "custom" | "rl429" | "ok" = "custom";
    let rlCalled = false;
    const srv = mkAppServer({
        onMethod: (msg, p) => {
            const m = msg.method as string;
            if (m === "initialize") p.reply(msg.id, {});
            else if (m === "account/read")
                p.reply(
                    msg.id,
                    j(
                        sc === "custom"
                            ? '{"account":null,"requiresOpenaiAuth":false}'
                            : '{"account":{"type":"chatgpt","email":"user@example.com","planType":"plus"},"requiresOpenaiAuth":true}',
                    ),
                );
            else if (m === "config/read")
                p.reply(
                    msg.id,
                    j(
                        sc === "custom"
                            ? '{"config":{"model_provider":"custom","model_providers":{"custom":{"name":"Proxy","base_url":"https://proxy.example.com"}}}}'
                            : '{"config":{"model_provider":"openai","openai_base_url":null}}',
                    ),
                );
            else if (m === "account/rateLimits/read") {
                rlCalled = true;
                if (sc === "rl429") p.err(msg.id, -32000, "HTTP 429 Too Many Requests");
                else
                    p.reply(
                        msg.id,
                        j(
                            '{"rateLimits":{"limitId":"gpt-5-spark","primary":{"usedPercent":99}},"rateLimitsByLimitId":{"codex":{"limitId":"codex","primary":{"usedPercent":25,"windowDurationMins":300},"secondary":{"usedPercent":10,"windowDurationMins":10080}}}}',
                        ),
                    );
            }
            return true;
        },
    });
    const d = mkDriver(srv.spawner);
    const u1 = await d.probeUsage(mkInst());
    deq([rlCalled, u1.unsupported], [false, true]);
    sc = "rl429";
    const u2 = await d.probeUsage(mkInst());
    deq([rlCalled, u2.unsupported], [true, undefined]);
    assert.match(u2.message ?? "", /429/);
    sc = "ok";
    const u3 = await d.probeUsage(mkInst());
    deq([u3.unsupported, u3.accountEmail, u3.windows.length], [undefined, "user@example.com", 2]);
    deq([u3.windows[0]?.usedPercent, u3.windows[1]?.usedPercent], [25, 10]);
});

test("CodexDriver turn lifecycle: developerInstructions, steer, approvals, tokenUsage delta, rate_limit filter", async () => {
    const srv = mkAppServer({
        threadId: "codex-thr-100",
        turnId: "codex-turn-1",
        autoComplete: false,
        onTurn: (p) =>
            p.req(
                "srv-req-1",
                "item/commandExecution/requestApproval",
                j('{"itemId":"cmd-1","command":"git status","reason":"Inspect git working tree"}'),
            ),
        onMethod: (msg, p) => {
            if (msg.method !== "turn/steer") return false;
            p.reply(msg.id, {});
            p.notify(
                "account/rateLimits/updated",
                j('{"rateLimits":{"limitId":"gpt-5-spark","primary":{"usedPercent":99}}}'),
            );
            p.notify(
                "account/rateLimits/updated",
                j(
                    '{"rateLimits":{"limitId":"codex","primary":{"usedPercent":30,"windowDurationMins":300}}}',
                ),
            );
            p.tok([1200, 300, 500], [200, 50, 80], 400_000);
            p.tok([1500, 380, 600], [300, 80, 100], 400_000);
            p.notify("item/agentMessage/delta", { itemId: "msg-1", delta: "All clean." });
            p.notify("turn/completed", { turn: { id: "codex-turn-1", status: "completed" } });
            return true;
        },
    });
    const mem = j<MemoryRecord[]>(
        `[{"id":"m1","scope":"project","key":"style.types","title":"Strict types","content":"Prefer strict types","tags":[],"createdAt":"${NOW}","updatedAt":"${NOW}"}]`,
    );
    const driver = mkDriver(srv.spawner);
    const { context, events } = mkCtx({
        approvalProfile: "plan",
        reasoningEffort: "xhigh",
        projectInstructions: "Follow AGENTS.md",
        memorySnippets: mem,
        mcpBridge: j<DriverMcpInjection>(
            '{"endpointUrl":"http://127.0.0.1:4444/mcp","bearerToken":"ultra-secret-bearer-token","serverName":"devshell"}',
        ),
        requestApproval: async () => "approve_session",
    });

    const pTurn = driver.runTurn(mkInst(), context);
    await sleep(20);
    eq(await driver.steer(context.thread.id, "Focus on security"), true);
    const res = await pTurn;

    deq(
        [res.status, res.externalSessionId, res.assistantText],
        ["completed", "codex-thr-100", "All clean."],
    );
    deq(stripCacheExp(res.tokenUsage), { inputTokens: 500, outputTokens: 130, cachedTokens: 180 });
    eq(srv.params["thread/start"]?.baseInstructions, undefined);
    const devI = String(srv.params["thread/start"]?.developerInstructions ?? "");
    ok(devI.includes("Follow AGENTS.md") && devI.includes("Prefer strict types"));

    const ts = srv.params["turn/start"];
    deq([ts?.summary, ts?.effort, ts?.approvalPolicy], ["auto", "xhigh", "untrusted"]);
    deq(ts?.sandboxPolicy, { type: "readOnly" });
    deq(
        ts?.collaborationMode,
        j('{"mode":"plan","settings":{"model":"gpt-5.3-codex","reasoning_effort":"xhigh"}}'),
    );
    deq(
        srv.params["turn/steer"],
        j(
            '{"threadId":"codex-thr-100","expectedTurnId":"codex-turn-1","input":[{"type":"text","text":"Focus on security"}]}',
        ),
    );
    eq(
        srv.getArgs().some((a) => a.includes("ultra-secret-bearer-token")),
        false,
    );
    eq(srv.getEnv()?.[X.CODEX_MCP_TOKEN_ENV_VAR], "ultra-secret-bearer-token");
    deq(srv.replies.get("srv-req-1"), { decision: "acceptForSession" });
    ok(ofType(events, "driver_metadata_discovered").some((e) => e.contextWindow === 400_000));
    deq(ofType(events, "token_usage").map(stripCacheExp), [
        { type: "token_usage", inputTokens: 200, outputTokens: 50, cachedTokens: 80 },
        { type: "token_usage", inputTokens: 300, outputTokens: 80, cachedTokens: 100 },
    ]);
    const rls = ofType(events, "rate_limit_update");
    deq([rls.length, rls[0]?.limits.windows[0]?.usedPercent], [1, 30]);
});

test("CodexDriver thread/resume maps supervised, workspace-auto, and full-auto policies", async () => {
    const matrix = [
        ["supervised", "read-only", "readOnly", "untrusted"],
        ["workspace-auto", "workspace-write", "workspaceWrite", "on-request"],
        ["full-auto", "danger-full-access", "dangerFullAccess", "never"],
    ] as const;
    for (const [profile, sb, sbPolicy, ap] of matrix) {
        const srv = mkAppServer({ threadId: "resumed-1", turnId: "turn-1" });
        const { context } = mkCtx({
            approvalProfile: profile,
            projectInstructions: "Keep changes minimal",
            thread: mkThread({ executionMode: "local-hybrid", externalSessionId: "resumed-1" }),
        });
        eq((await mkDriver(srv.spawner).runTurn(mkInst(), context)).status, "completed");
        if (profile === "supervised") {
            const devI = String(srv.params["thread/resume"]?.developerInstructions ?? "");
            ok(devI.includes("Keep changes minimal") && devI.includes("<devshell_context>"));
            ok(devI.includes("mcp__devshell_harness__ds_*"));
        }
        eq(srv.params["thread/resume"]?.sandbox, sb);
        deq(srv.params["turn/start"]?.sandboxPolicy, { type: sbPolicy });
        eq(srv.params["turn/start"]?.approvalPolicy, ap);
    }
});

test("CodexDriver performAbort starts hard-kill timer concurrently with hung turn/interrupt", async () => {
    const srv = mkAppServer({
        threadId: "thr-abort-1",
        turnId: "turn-abort-1",
        autoComplete: false,
    });
    const driver = mkDriver(srv.spawner, { abortGraceMs: 40 });
    const { context } = mkCtx();
    const run = driver.runTurn(mkInst(), context);
    await sleep(15);
    const t0 = Date.now();
    await driver.abort(context.thread.id);
    deq([(await run).status, srv.procs[0]?.killed], ["aborted", true]);
    ok(Date.now() - t0 < 500, "killTimer was not concurrent");
});

test("CodexDriver exec --json fallback and rateLimits/tokenUsage/decision helpers", async () => {
    let args: readonly string[] = [];
    const spawner: ProcessSpawner = (_c, a) => {
        args = a;
        const p = new FakeProc();
        queueMicrotask(() => {
            p.raw('{"type":"thread.started","thread_id":"exec-thr-1"}');
            p.raw(
                '{"type":"item.completed","item":{"id":"m-1","type":"agent_message","text":"Exec done"}}',
            );
            p.raw('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}');
            p.finish(0);
        });
        return p;
    };
    const att = j<AttachmentRecord[]>(
        '[{"id":"a1","name":"spec.md","mimeType":"text/markdown","size":10,"path":"/tmp/spec.md"}]',
    );
    const ctx = mkCtx({ inputText: "--malicious-flag-prompt", attachments: att }).context;
    const res = await mkDriver(spawner).runTurn(mkInst({ args: ["exec"] }), ctx);
    deq([res.status, res.assistantText, args[args.length - 2]], ["completed", "Exec done", "--"]);
    deq(stripCacheExp(res.tokenUsage), { inputTokens: 10, outputTokens: 5 });

    const decs = ["approve", "approve_rule", "deny"] as const;
    deq(decs.map(X.mapApprovalDecisionToCodex), ["accept", "acceptForSession", "decline"]);
    eq(
        X.parseCodexRateLimits(
            j('{"rateLimits":{"limitId":"codex_other","primary":{"usedPercent":50}}}'),
            "passive_stream",
        ),
        undefined,
    );
    const parsed = X.parseCodexTokenUsagePayload(
        j(
            '{"tokenUsage":{"total":{"inputTokens":100,"outputTokens":20,"cachedInputTokens":40},"last":{"inputTokens":30,"outputTokens":5,"cachedInputTokens":10},"modelContextWindow":256000}}',
        ),
    );
    deq(
        parsed,
        j(
            '{"total":{"inputTokens":100,"outputTokens":20,"cachedTokens":40},"last":{"inputTokens":30,"outputTokens":5,"cachedTokens":10},"modelContextWindow":256000}',
        ),
    );
});

test("CodexDriver devshell-strict + full-auto maps on-request, auto-accepts bridge MCP, declines native", async () => {
    for (const [prof, mode, exp] of [
        ["plan", "devshell-strict", "untrusted"],
        ["supervised", "devshell-strict", "untrusted"],
        ["workspace-auto", "devshell-strict", "on-request"],
        ["full-auto", "devshell-strict", "on-request"],
        ["full-auto", "local-hybrid", "never"],
    ] as const)
        eq(X.mapApprovalProfileToCodexPolicy(prof, mode).approvalPolicy, exp);

    const srv = mkAppServer({
        threadId: "strict-thr-1",
        turnId: "strict-turn-1",
        autoComplete: false,
        onTurn: (p) => {
            p.req(
                "req-mcp-tool",
                "item/tool/requestApproval",
                j('{"server":"devshell-harness","toolName":"mcp__devshell_harness__ds_file_edit"}'),
            );
            p.req(
                "req-mcp-elicit",
                "mcpServer/elicitation/request",
                j(
                    '{"threadId":"strict-thr-1","turnId":"strict-turn-1","serverName":"devshell-harness","environmentId":null,"mode":"form","_meta":{"codex_approval_kind":"mcp_tool_call"},"message":"Allow devshell-harness to run ds_bash_run?","requestedSchema":{"type":"object","properties":{}}}',
                ),
            );
            p.req("req-native-file", "item/fileChange/requestApproval", {
                itemId: "fc-1",
                reason: "Write",
            });
            p.req("req-native-cmd", "item/commandExecution/requestApproval", {
                itemId: "cmd-1",
                command: "rm -rf /tmp/foo",
            });
            p.req("req-legacy-patch", "applyPatchApproval", { callId: "patch-1" });
        },
        onReply: (_id, _r, p) => {
            if (srv.replies.size === 5)
                p.notify("turn/completed", { turn: { id: "strict-turn-1", status: "completed" } });
        },
    });
    const driver = mkDriver(srv.spawner);
    const { context, approvals } = mkCtx({
        approvalProfile: "full-auto",
        mcpBridge: j<DriverMcpInjection>(
            '{"endpointUrl":"http://127.0.0.1:4444/mcp","bearerToken":"t","serverName":"devshell-harness","exposureMode":"eager"}',
        ),
        thread: mkThread({ executionMode: "devshell-strict" }),
    });
    eq((await driver.runTurn(mkInst(), context)).status, "completed");
    eq(approvals.length, 0);
    deq(srv.replies.get("req-mcp-tool"), { decision: "accept" });
    deq(srv.replies.get("req-mcp-elicit"), { action: "accept", content: {}, _meta: null });
    deq(srv.replies.get("req-native-file"), { decision: "decline" });
    deq(srv.replies.get("req-native-cmd"), { decision: "decline" });
    ok(
        typeof (srv.replies.get("req-legacy-patch")?.decision as { denied?: unknown })?.denied ===
            "object",
    );
    await driver.dispose();
});

test("CodexDriver WarmProcessPool reuses app-server across turns and evicts on mode change or dispose", async () => {
    const srv = mkAppServer({
        onTurn: (p, tid) =>
            p.notify("item/agentMessage/delta", { itemId: `msg-${tid}`, delta: `reply-${tid}` }),
    });
    const driver = mkDriver(srv.spawner, { warmProcessIdleTtlMs: 60_000 });
    const inst = mkInst();
    const runT = (turnId: string, ov: Partial<ThreadRecord>) =>
        driver.runTurn(
            inst,
            mkCtx({
                turnId,
                approvalProfile: "workspace-auto",
                thread: mkThread({ id: "warm-thread", ...ov }),
            }).context,
        );

    const r1 = await runT("t1", {});
    deq(
        [r1.status, r1.externalSessionId, r1.assistantText],
        ["completed", "thr-1", "reply-turn-1-1"],
    );
    deq([srv.procs.length, srv.procs[0]?.killed], [1, false]);

    const r2 = await runT("t2", { externalSessionId: "thr-1" });
    deq(
        [r2.status, r2.externalSessionId, r2.assistantText, srv.procs.length],
        ["completed", "thr-1", "reply-turn-1-2", 1],
    );
    deq(srv.methods[0], ["initialize", "initialized", "thread/start", "turn/start", "turn/start"]);

    const r3 = await runT("t3", { executionMode: "devshell-strict", externalSessionId: "thr-1" });
    deq(
        [r3.status, srv.procs.length, srv.procs[0]?.killed, srv.procs[1]?.killed],
        ["completed", 2, true, false],
    );
    deq(srv.methods[1], ["initialize", "initialized", "thread/resume", "turn/start"]);

    // Clearing externalSessionId (e.g. portable handoff / session reset) must close stale warm handle and start fresh
    const r4 = await runT("t4", {
        executionMode: "devshell-strict",
        externalSessionId: undefined,
    });
    deq(
        [
            r4.status,
            r4.externalSessionId,
            srv.procs.length,
            srv.procs[1]?.killed,
            srv.procs[2]?.killed,
        ],
        ["completed", "thr-3", 3, true, false],
    );
    deq(srv.methods[2], ["initialize", "initialized", "thread/start", "turn/start"]);

    await driver.dispose();
    eq(srv.procs[2]?.killed, true);
});

test("CodexDriver routes item/tool/requestUserInput and elicitation/create with fallback when unavailable", async () => {
    const srv = mkAppServer({
        threadId: "input-thr-1",
        turnId: "input-turn-1",
        autoComplete: false,
        onTurn: (p) => {
            p.req(
                "req-u1",
                "item/tool/requestUserInput",
                j(
                    '{"threadId":"input-thr-1","turnId":"input-turn-1","itemId":"ask-1","isBlocking":true,"autoResolutionMs":null,"questions":[{"id":"q_env","header":"Target Env","question":"Which env?","isOther":false,"isSecret":false,"options":[{"label":"Staging","description":"Pre-prod cluster"},{"label":"Production","description":"Live cluster"}]},{"id":"q_note","header":"Release Note","question":"Optional note","isOther":true,"isSecret":false,"options":null}]}',
                ),
            );
            p.req(
                "req-e1",
                "elicitation/create",
                j(
                    '{"message":"Confirm deployment tag","requestedSchema":{"type":"object","properties":{"tag":{"type":"string","title":"Version Tag","description":"Enter git tag"}}}}',
                ),
            );
        },
        onReply: (_id, _r, p) => {
            if (srv.replies.size === 2)
                p.notify("turn/completed", { turn: { id: "input-turn-1", status: "completed" } });
        },
    });
    const captured: DriverUserInputRequest[] = [];
    const d1 = mkDriver(srv.spawner);
    const { context } = mkCtx({
        requestUserInput: async (req) => {
            captured.push(req);
            if (req.header === "Target Env")
                return { cancelled: false, selectedOptionIds: ["Staging"] };
            return {
                cancelled: false,
                answer: req.header === "Release Note" ? "hotfix-42" : "v1.2.3",
            };
        },
    });
    eq((await d1.runTurn(mkInst(), context)).status, "completed");
    eq(captured.length, 3);
    deq(
        captured[0]?.options,
        j(
            '[{"id":"Staging","label":"Staging","description":"Pre-prod cluster"},{"id":"Production","label":"Production","description":"Live cluster"}]',
        ),
    );
    deq(
        srv.replies.get("req-u1"),
        j('{"answers":{"q_env":{"answers":["Staging"]},"q_note":{"answers":["hotfix-42"]}}}'),
    );
    deq(srv.replies.get("req-e1"), { action: "accept", content: { tag: "v1.2.3" } });

    const fb = mkAppServer({
        autoComplete: false,
        onTurn: (p) => {
            p.req(
                "fb-1",
                "item/tool/requestUserInput",
                j('{"questions":[{"id":"q1","header":"H","question":"Q?"}]}'),
            );
            p.req("fb-2", "elicitation/create", { message: "Confirm?" });
        },
        onReply: (_id, _r, p) => {
            if (fb.replies.size === 2)
                p.notify("turn/completed", { turn: { id: "turn-1-1", status: "completed" } });
        },
    });
    const d2 = mkDriver(fb.spawner);
    eq(
        (await d2.runTurn(mkInst(), mkCtx({ requestUserInput: undefined }).context)).status,
        "completed",
    );
    deq([fb.replies.get("fb-1"), fb.replies.get("fb-2")], [{ answers: {} }, { action: "cancel" }]);
    await d1.dispose();
    await d2.dispose();
});

test("CodexDriver tokenUsage emits per-step last fill while returning cumulative turn usage", async () => {
    const srv = mkAppServer({
        onTurn: (p) => {
            p.tok([20_000, 400, 5_000], [20_000, 400, 5_000], 200_000);
            p.tok([44_000, 900, 23_000], [24_000, 500, 18_000], 200_000);
        },
    });
    const driver = mkDriver(srv.spawner);
    const { context, events } = mkCtx();
    const res = await driver.runTurn(mkInst(), context);
    eq(res.status, "completed");
    deq(ofType(events, "token_usage").map(stripCacheExp), [
        { type: "token_usage", inputTokens: 20_000, outputTokens: 400, cachedTokens: 5_000 },
        { type: "token_usage", inputTokens: 24_000, outputTokens: 500, cachedTokens: 18_000 },
    ]);
    deq(stripCacheExp(res.tokenUsage), {
        inputTokens: 44_000,
        outputTokens: 900,
        cachedTokens: 23_000,
    });
    await driver.dispose();
});

test("CodexDriver honors refreshPromptCacheTtlOnRead for pure cache-read steps", async () => {
    for (const refreshOnRead of [false, true]) {
        const before = Date.now();
        const srv = mkAppServer({
            onTurn: (p) => {
                p.tok([50_000, 100, 50_000], [50_000, 100, 50_000], 400_000);
            },
        });
        const driver = mkDriver(srv.spawner);
        const { context, events } = mkCtx({ refreshPromptCacheTtlOnRead: refreshOnRead });
        const res = await driver.runTurn(mkInst(), context);
        eq(res.status, "completed");
        const ev = ofType(events, "token_usage")[0];
        eq(Boolean(ev?.promptCacheExpiresAt), refreshOnRead);
        eq(Boolean(res.tokenUsage?.promptCacheExpiresAt), refreshOnRead);
        if (refreshOnRead) assertCacheWindow(ev?.promptCacheExpiresAt, before, 3_600_000);
        await driver.dispose();
    }
});

test("CodexDriver emits tool_progress deltas and plan_updated across notifications, tools, and exec todo_list", async () => {
    const chunk2 = JSON.stringify(Array.from(Buffer.from("chunk-2\n", "utf8")));
    const notifs: ReadonlyArray<[string, string]> = [
        [
            "turn/plan/updated",
            '{"threadId":"plan-thr-1","turnId":"plan-turn-1","plan":[{"step":"Inspect CodexDriver","status":"completed"},{"step":"Stream command output","status":"inProgress"},{"step":"Verify build","status":"pending"}]}',
        ],
        ["item/started", '{"item":{"id":"cmd-1","type":"commandExecution","command":"pnpm test"}}'],
        ["item/commandExecution/outputDelta", '{"itemId":"cmd-1","delta":"chunk-1\\n"}'],
        ["codex/event/exec_command_output_delta", `{"msg":{"call_id":"cmd-1","chunk":${chunk2}}}`],
        [
            "item/completed",
            '{"item":{"id":"cmd-1","type":"commandExecution","status":"completed","aggregatedOutput":"chunk-1\\nchunk-2\\n"}}',
        ],
        [
            "item/started",
            '{"item":{"id":"mcp-1","type":"mcpToolCall","server":"devshell-harness","tool":"ds_bash_run","arguments":{"command":"echo hi"}}}',
        ],
        ["item/mcpToolCall/progress", '{"itemId":"mcp-1","message":"hi\\n"}'],
        [
            "item/completed",
            '{"item":{"id":"mcp-1","type":"mcpToolCall","server":"devshell-harness","tool":"ds_bash_run","status":"completed","result":"hi\\n"}}',
        ],
        [
            "codex/event/plan_update",
            '{"msg":{"type":"plan_update","plan":[{"step":"Inspect CodexDriver","status":"completed"},{"step":"Stream command output","status":"completed"},{"step":"Verify build","status":"in_progress"}]}}',
        ],
    ];
    const srv = mkAppServer({
        threadId: "plan-thr-1",
        turnId: "plan-turn-1",
        onTurn: (p) => {
            for (const [m, raw] of notifs) p.notify(m, j(raw));
            const planItem = j(
                '{"id":"plan-tool-1","type":"toolCall","name":"update_plan","input":{"plan":[{"id":"p1","step":"Inspect CodexDriver","status":"done"},{"id":"p2","step":"Stream command output","status":"done"},{"id":"p3","step":"Verify build","status":"done"}]}}',
            );
            p.notify("item/started", { item: planItem });
            p.notify("item/completed", {
                item: { ...planItem, status: "completed", output: "ok" },
            });
        },
    });
    const d1 = mkDriver(srv.spawner);
    const { context, events } = mkCtx();
    eq((await d1.runTurn(mkInst(), context)).status, "completed");

    deq(
        ofType(events, "tool_progress"),
        j(
            '[{"type":"tool_progress","callId":"cmd-1","chunk":"chunk-1\\n"},{"type":"tool_progress","callId":"cmd-1","chunk":"chunk-2\\n"},{"type":"tool_progress","callId":"mcp-1","chunk":"hi\\n"}]',
        ),
    );
    const plans = ofType(events, "plan_updated");
    eq(plans.length, 3);
    const snap = (i: number) =>
        plans[i]?.steps.map((s) => `${s.id}:${s.title}:${s.status}`).join("|");
    eq(
        snap(0),
        "step-1:Inspect CodexDriver:done|step-2:Stream command output:in_progress|step-3:Verify build:pending",
    );
    eq(
        snap(1),
        "step-1:Inspect CodexDriver:done|step-2:Stream command output:done|step-3:Verify build:in_progress",
    );
    eq(snap(2), "p1:Inspect CodexDriver:done|p2:Stream command output:done|p3:Verify build:done");

    const execDriver = mkDriver(() => {
        const p = new FakeProc();
        queueMicrotask(() => {
            p.raw(
                '{"type":"item.updated","item":{"id":"todo-1","type":"todo_list","items":[{"text":"Step A","completed":true},{"text":"Step B","completed":false}]}}',
            );
            p.raw(
                '{"type":"item.completed","item":{"id":"msg-1","type":"agent_message","text":"Done."}}',
            );
            p.finish(0);
        });
        return p;
    });
    const execCtx = mkCtx({ thread: mkThread({ id: "exec-plan-thr" }) });
    eq((await execDriver.runTurn(mkInst({ args: ["exec"] }), execCtx.context)).status, "completed");
    const execPlans = ofType(execCtx.events, "plan_updated");
    eq(execPlans.length, 1);
    deq(
        execPlans[0]?.steps,
        j(
            '[{"id":"step-1","title":"Step A","status":"done"},{"id":"step-2","title":"Step B","status":"pending"}]',
        ),
    );
    await d1.dispose();
    await execDriver.dispose();
});

test("CodexDriver compactConversation, forkSession, steer receipt guard, and rateLimitResetAt", async () => {
    const rpcDrv = (method: string, fail: boolean, res: Rec = {}) =>
        mkDriver(
            mkAppServer({
                onMethod: (m, p) => {
                    if (m.method !== method) return false;
                    if (fail) p.err(m.id, -32601, "unsupported");
                    else p.reply(m.id, res);
                    return true;
                },
            }).spawner,
        );

    for (const [sid, fail, want] of [
        [undefined, false, false],
        ["codex-thr-1", false, true],
        ["codex-thr-1", true, false],
    ] as const) {
        const drv = rpcDrv("thread/compact/start", fail);
        deq(await drv.compactConversation(mkInst(), mkThread({ externalSessionId: sid })), {
            compacted: want,
        });
        await drv.dispose();
    }
    for (const [sid, fromTurn, fail, expected] of [
        [undefined, undefined, false, { forked: false }],
        ["codex-src", "turn-1", false, { forked: false }],
        ["codex-src", undefined, false, { forked: true, externalSessionId: "codex-fork-2" }],
        ["codex-src", undefined, true, { forked: false }],
    ] as ReadonlyArray<
        [
            string | undefined,
            string | undefined,
            boolean,
            { forked: boolean; externalSessionId?: string },
        ]
    >) {
        const drv = rpcDrv("thread/fork", fail, { thread: { id: "codex-fork-2" } });
        deq(
            await drv.forkSession(
                mkInst(),
                mkThread({ externalSessionId: sid }),
                mkThread({ id: "thread-fork" }),
                fromTurn,
            ),
            expected,
        );
        await drv.dispose();
    }

    for (const confirmed of [true, false]) {
        const drv = mkDriver(
            mkAppServer({
                threadId: "steer-thr",
                turnId: "steer-turn",
                autoComplete: false,
                onMethod: (m, p) => {
                    if (m.method !== "turn/steer") return false;
                    p.reply(m.id, {});
                    if (confirmed)
                        p.notify("item/started", {
                            item: {
                                id: "u-steer-1",
                                type: "userMessage",
                                content: [{ type: "text", text: "Pivot now" }],
                            },
                        });
                    p.notify("turn/completed", { turn: { id: "steer-turn", status: "completed" } });
                    return true;
                },
            }).spawner,
        );
        const { context, events } = mkCtx();
        const pending = drv.runTurn(mkInst(), context);
        await sleep(20);
        eq(await drv.steer(context.thread.id, "Pivot now"), true);
        eq((await pending).status, "completed");
        const warns = ofType(events, "notice").filter((n) => n.level === "warning");
        eq(warns.length, confirmed ? 0 : 1);
        if (!confirmed) ok(warns[0]?.text.includes("Steer message may not have been delivered"));
        await drv.dispose();
    }

    const rlDrv = mkDriver(
        mkAppServer({
            threadId: "rl-thr",
            turnId: "rl-turn",
            autoComplete: false,
            onTurn: (p) => {
                p.notify("account/rateLimits/updated", {
                    rateLimits: {
                        limitId: "codex",
                        primary: { usedPercent: 100, resetsAt: "2026-12-26T20:00:00.000Z" },
                    },
                });
                p.notify("turn/completed", {
                    turn: { id: "rl-turn", status: "failed", error: { message: "Rate limit hit" } },
                });
            },
        }).spawner,
    );
    const rlRes = await rlDrv.runTurn(mkInst(), mkCtx().context);
    deq([rlRes.status, rlRes.rateLimitResetAt], ["failed", "2026-12-26T20:00:00.000Z"]);
    await rlDrv.dispose();
});

test("CodexDriver emits thread_title_updated for thread/name/updated and thread/title/updated", async () => {
    const drv = mkDriver(
        mkAppServer({
            threadId: "title-thr",
            turnId: "title-turn",
            autoComplete: false,
            onTurn: (p) => {
                p.notify("thread/name/updated", {
                    threadId: "title-thr",
                    threadName: "Fix OAuth callback",
                });
                p.notify("thread/title/updated", {
                    threadId: "title-thr",
                    title: "Refined OAuth callback fix",
                });
                p.notify("turn/completed", { turn: { id: "title-turn", status: "completed" } });
            },
        }).spawner,
    );
    const { context, events } = mkCtx();
    eq((await drv.runTurn(mkInst(), context)).status, "completed");
    deq(
        ofType(events, "thread_title_updated").map((e) => e.title),
        ["Fix OAuth callback", "Refined OAuth callback fix"],
    );
    await drv.dispose();
});

test("CodexDriver parses MultiAgentV2 subAgentActivity, receiverAgents, expanded collab tools, sleep, and exec --json tool items", async () => {
    const srv = mkAppServer({
        threadId: "codex-v2-thr",
        turnId: "codex-v2-turn",
        onTurn: (p) => {
            p.notify(
                "item/started",
                j(
                    '{"item":{"type":"subAgentActivity","id":"v2-1","activityKind":"started","agentThreadId":"sub-v2-1","agentPath":"/root/review_daemon","model":"gpt-5.4-mini","reasoningEffort":"high"}}',
                ),
            );
            p.notify(
                "item/completed",
                j(
                    '{"item":{"type":"subAgentActivity","id":"v2-1","activityKind":"started","agentThreadId":"sub-v2-1","agentPath":"/root/review_daemon","status":"completed"}}',
                ),
            );
            p.notify(
                "item/completed",
                j(
                    '{"item":{"type":"sub_agent_activity","id":"v2-2","activity_kind":"interacted","agent_thread_id":"sub-v2-1","agent_path":"/root/review_daemon","reasoning_effort":"medium","status":"completed"}}',
                ),
            );
            p.notify(
                "item/completed",
                j(
                    '{"item":{"type":"subAgentActivity","id":"v2-3","activityKind":"observed","agentThreadId":"sub-v2-2","agentPath":"/root/team/auditor","status":"completed"}}',
                ),
            );
            p.notify(
                "item/completed",
                j(
                    '{"item":{"type":"collabAgentToolCall","id":"v2-ra","tool":"spawnAgent","task_name":"lint_check","receiver_agents":[{"thread_id":"sub-v2-3","agent_path":"/root/linter","nickname":"linter","role":"verifier"}],"status":"completed"}}',
                ),
            );
            p.notify(
                "item/completed",
                j(
                    '{"item":{"type":"wait_agent","id":"v2-wait","receiverThreadIds":["sub-v2-1"],"status":"completed","agentsStates":{"sub-v2-1":{"status":"completed","message":"All clean"}}}}',
                ),
            );
            p.notify(
                "item/completed",
                j(
                    '{"item":{"type":"followup_task","id":"v2-fu","agentThreadId":"sub-v2-1","prompt":"Also verify error paths","status":"completed"}}',
                ),
            );
            p.notify(
                "item/completed",
                j(
                    '{"item":{"type":"send_message","id":"v2-sm","receiverThreadIds":["sub-v2-1"],"message":"Ping","status":"completed"}}',
                ),
            );
            p.notify(
                "item/completed",
                j(
                    '{"item":{"type":"interrupt_agent","id":"v2-int","receiverThreadIds":["sub-v2-2"],"status":"completed"}}',
                ),
            );
            p.notify(
                "item/completed",
                j('{"item":{"type":"list_agents","id":"v2-list","status":"completed"}}'),
            );
            p.notify(
                "item/started",
                j(
                    '{"item":{"type":"sleep","id":"v2-sleep","durationMs":3000,"reason":"Wait for CI webhook"}}',
                ),
            );
            p.notify(
                "item/completed",
                j(
                    '{"item":{"type":"sleep","id":"v2-sleep","durationMs":3000,"reason":"Wait for CI webhook","status":"completed"}}',
                ),
            );
        },
    });
    const drv = mkDriver(srv.spawner);
    const { context, events } = mkCtx();
    eq((await drv.runTurn(mkInst(), context)).status, "completed");

    const starts = new Map(ofType(events, "tool_start").map((e) => [e.callId, e]));
    const ends = new Map(ofType(events, "tool_end").map((e) => [e.callId, e]));

    const s1 = starts.get("v2-1");
    ok(s1);
    deq(
        [
            s1.toolName,
            (s1.input as Rec).role,
            (s1.input as Rec).agentPath,
            (s1.input as Rec).activityKind,
            (s1.input as Rec).model,
            (s1.input as Rec).reasoningEffort,
            (s1.input as Rec).receiverThreadIds,
        ],
        [
            "subagent.spawn_agent (review_daemon)",
            "review_daemon",
            "/root/review_daemon",
            "started",
            "gpt-5.4-mini",
            "high",
            ["sub-v2-1"],
        ],
    );
    const s2 = starts.get("v2-2");
    deq(
        [s2?.toolName, (s2?.input as Rec)?.activityKind, (s2?.input as Rec)?.reasoningEffort],
        ["subagent.send_input (review_daemon)", "interacted", "medium"],
    );
    eq(starts.get("v2-3")?.toolName, "subagent.interact (team/auditor)");

    const sRa = starts.get("v2-ra");
    deq(
        [
            sRa?.toolName,
            (sRa?.input as Rec)?.taskName,
            (sRa?.input as Rec)?.agentPath,
            (sRa?.input as Rec)?.receiverThreadIds,
        ],
        ["subagent.spawn_agent (verifier)", "lint_check", "/root/linter", ["sub-v2-3"]],
    );
    deq((sRa?.input as Rec)?.receiverAgents, [
        {
            threadId: "sub-v2-3",
            agentPath: "/root/linter",
            nickname: "linter",
            role: "verifier",
        },
    ]);

    eq(starts.get("v2-wait")?.toolName, "subagent.wait_agent");
    assert.match(ends.get("v2-wait")?.output ?? "", /sub-v2-1 \(completed\): All clean/);
    eq(starts.get("v2-fu")?.toolName, "subagent.followup_task");
    eq(starts.get("v2-sm")?.toolName, "subagent.send_message");
    eq(starts.get("v2-int")?.toolName, "subagent.interrupt_agent");
    eq(starts.get("v2-list")?.toolName, "subagent.list_agents");
    deq(
        [starts.get("v2-sleep")?.toolName, starts.get("v2-sleep")?.input],
        ["sleep", { durationMs: 3000, reason: "Wait for CI webhook" }],
    );

    const execDrv = mkDriver(() => {
        const p = new FakeProc();
        queueMicrotask(() => {
            p.raw('{"type":"thread.started","thread_id":"exec-tools-1"}');
            p.raw(
                '{"type":"item.started","item":{"id":"ec-1","type":"command_execution","command":"git status"}}',
            );
            p.raw(
                '{"type":"item.completed","item":{"id":"ec-1","type":"command_execution","command":"git status","aggregated_output":"On branch main\\n","status":"completed"}}',
            );
            p.raw(
                '{"type":"item.started","item":{"id":"ec-sub","type":"subAgentActivity","activityKind":"started","agentThreadId":"exec-sub-1","agentPath":"/root/worker"}}',
            );
            p.raw(
                '{"type":"item.completed","item":{"id":"ec-sub","type":"subAgentActivity","activityKind":"started","agentThreadId":"exec-sub-1","agentPath":"/root/worker","status":"completed","output":"spawned"}}',
            );
            p.raw(
                '{"type":"item.completed","item":{"id":"ec-msg","type":"agent_message","text":"Finished exec turn"}}',
            );
            p.finish(0);
        });
        return p;
    });
    const execCtx = mkCtx({ thread: mkThread({ id: "exec-tools-thr" }) });
    const execRes = await execDrv.runTurn(mkInst({ args: ["exec"] }), execCtx.context);
    deq([execRes.status, execRes.assistantText], ["completed", "Finished exec turn"]);
    const execStarts = ofType(execCtx.events, "tool_start");
    const execEnds = ofType(execCtx.events, "tool_end");
    deq(
        execStarts.map((e) => [e.callId, e.toolName]),
        [
            ["ec-1", "commandExecution"],
            ["ec-sub", "subagent.spawn_agent (worker)"],
        ],
    );
    deq(
        execEnds.map((e) => [e.callId, e.output]),
        [
            ["ec-1", "On branch main\n"],
            ["ec-sub", "spawned"],
        ],
    );
    await Promise.all([drv.dispose(), execDrv.dispose()]);
});
