import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type * as K from "@portable-devshell/harness-contracts";
import type * as D from "@portable-devshell/harness-driver-core";

import {
    assertCacheWindow,
    evOf,
    FakeChildProcess as FakeProc,
    j,
    mkTestInst,
    mkTestThread,
    mkTurnCtx,
    NOW,
    sleep,
    type Rec,
} from "../../driver-core/test/TestFixtures.js";
import * as Cl from "../src/index.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const ofType = evOf;

const mkThread = (ov: Partial<K.ThreadRecord> = {}): K.ThreadRecord =>
    mkTestThread("claude", {
        sid: "abc123",
        path: "/abc123/main",
        target: { instance: "local", path: "/tmp/workspace" },
        title: "Test thread",
        ...ov,
    });
const mkInst = (ov: Partial<K.DriverInstanceConfig> = {}): K.DriverInstanceConfig =>
    mkTestInst("claude", {
        name: "Claude Default",
        model: "claude-sonnet-4-5",
        models: ["claude-sonnet-4-5"],
        ...ov,
    });
const mkCtx = (ov: Partial<D.DriverTurnContext> = {}) =>
    mkTurnCtx(mkThread(), { inputText: "Fix the bug" }, ov);

const mkDriver = (spawner: D.ProcessSpawner, ov: Partial<Cl.ClaudeDriverOptions> = {}) =>
    new Cl.ClaudeCodeDriver({
        spawner,
        hasManagedMcpConfig: async () => false,
        baseEnv: { PATH: "/usr/bin" },
        ...ov,
    });
const onUser =
    (fn: (p: FakeProc, m: Rec) => void): D.ProcessSpawner =>
    () =>
        new FakeProc({
            onLine: (m, p) => {
                if (m.type === "user") fn(p, m);
            },
        });
const flagVal = (args: readonly string[], flag: string) => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
};

type CtrlResp = { requestId: string; behavior: string; message?: string; updatedInput?: Rec };
const parseCtrlResp = (msg: Rec): CtrlResp | undefined => {
    if (msg.type !== "control_response") return undefined;
    const outer = msg.response as
        | {
              request_id?: string;
              response?: { behavior?: string; message?: string; updatedInput?: Rec };
          }
        | undefined;
    if (!outer?.request_id) return undefined;
    return {
        requestId: outer.request_id,
        behavior: outer.response?.behavior ?? "",
        message: outer.response?.message,
        updatedInput: outer.response?.updatedInput,
    };
};

test("ClaudeCodeDriver declares honest capabilities", () => {
    const d = new Cl.ClaudeCodeDriver();
    eq(d.kind, "claude");
    deq(d.capabilities, Cl.CLAUDE_DRIVER_CAPABILITIES);
    const tCaps =
        "streaming,thinking,resume,steer,approvalInterception,mcpInjection,disableBuiltinTools,modelSelection,planMode,reasoningEffort,availableCommands,vision".split(
            ",",
        );
    for (const k of tCaps) eq(d.capabilities[k as keyof typeof d.capabilities], true);
    deq([d.capabilities.fork, d.capabilities.rollbackConversation], [false, false]);
});

test("ClaudeCodeDriver probe, refreshModels, managed-mcp, and unauthenticated detection", async () => {
    let cmd = "";
    let args: readonly string[] = [];
    let env: Record<string, string | undefined> | undefined;
    const seen: Rec[] = [];
    const initPayload = j(
        '{"claude_code_version":"2.1.357","account":{"email":"dev@example.com","subscriptionType":"pro","tokenSource":"oauth","apiProvider":"firstParty"},"models":[{"value":"default","resolvedModel":"claude-sonnet-4-6[1m]","displayName":"Default"},{"value":"claude-sonnet-4-6[1m]","resolvedModel":"claude-sonnet-4-6[1m]","displayName":"Claude Sonnet 4.6 (1M)","description":"Fast 1M context model","supportedEffortLevels":["low","medium","high","xhigh","max"]},{"value":"claude-kimi-262k","displayName":"Kimi Pro","description":"Kimi · 262K","supportedEffortLevels":["low","high","xhigh"]}],"commands":[{"name":"compact","description":"Compact context","argumentHint":"<instructions>"},{"name":"mem:backup","description":"Backup memory","argumentHint":["setup|restore"]}]}',
    );
    const spawner: D.ProcessSpawner = (c, a, o) => {
        cmd = c;
        args = a;
        env = o.env;
        return new FakeProc({
            onLine: (msg, p) => {
                seen.push(msg);
                if (
                    msg.type === "control_request" &&
                    (msg.request as { subtype?: string })?.subtype === "initialize"
                ) {
                    p.ctrlOk(msg.request_id, initPayload);
                }
            },
            onKill: (_s, p) => p.finish(0),
        });
    };

    const baseEnv = j<Record<string, string>>(
        '{"PATH":"/usr/bin","ANTHROPIC_API_KEY":"a","OPENAI_API_KEY":"o","CLAUDECODE":"1","CLAUDE_CODE_SESSION_ID":"outer"}',
    );
    const driver = mkDriver(spawner, { baseEnv });
    const inst = mkInst(
        j(
            '{"envKeys":[],"models":["extra-configured-model"],"extraEnv":{"CLAUDE_CONFIG_DIR":"/tmp/claude-alt-profile"}}',
        ),
    );
    const h = await driver.probe(inst);

    eq(cmd, "claude");
    ok(args.includes("--print") && args.includes("--verbose"));
    ok(args.includes("--strict-mcp-config"));
    eq(flagVal(args, "--settings"), '{"disableAllHooks":true}');
    eq(flagVal(args, "--mcp-config"), '{"mcpServers":{}}');
    const stripped = [
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "CLAUDECODE",
        "CLAUDE_CODE_SESSION_ID",
    ];
    for (const k of stripped) eq(env?.[k], undefined);
    eq(env?.CLAUDE_CONFIG_DIR, "/tmp/claude-alt-profile");
    eq(env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
    eq(env?.CLAUDE_CODE_AUTO_CONNECT_IDE, "0");
    eq(env?.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL, "1");
    eq(seen.length, 1);
    eq((seen[0]?.request as { subtype?: string })?.subtype, "initialize");
    deq([h.available, h.installed, h.status, h.version], [true, true, "ready", "2.1.357"]);
    deq(
        h.auth,
        j('{"status":"authenticated","label":"Claude Pro Subscription","email":"dev@example.com"}'),
    );
    deq(h.reasoningLevels, ["low", "medium", "high", "xhigh", "max"]);
    const ids = (h.modelDescriptors ?? []).map((m) => m.id);
    deq(ids, ["claude-sonnet-4-6[1m]", "claude-kimi-262k", "extra-configured-model"]);
    const [m0, m1] = h.modelDescriptors ?? [];
    deq([m0?.isDefault, m0?.contextWindow, m1?.contextWindow], [true, 1_000_000, 262_144]);
    const expCmds = j(
        '[{"name":"compact","description":"Compact context","source":"provider","argumentHint":"<instructions>"},{"name":"mem:backup","description":"Backup memory","source":"provider","argumentHint":"setup|restore"}]',
    );
    deq(h.commands, expCmds);

    const refIds = (await driver.refreshModels(mkInst({ models: [] }))).map((m) => m.id);
    deq(refIds, ["claude-sonnet-4-6[1m]", "claude-kimi-262k"]);

    await mkDriver(spawner, { hasManagedMcpConfig: async () => true }).probe(mkInst());
    eq(args.includes("--strict-mcp-config"), false);

    const unauthBody = j(
        '{"claude_code_version":"2.1.357","account":{"tokenSource":"none","apiKeySource":"none","apiProvider":"firstParty"},"models":[],"commands":[]}',
    );
    const unauth = mkDriver(
        () =>
            new FakeProc({
                onLine: (m, p) => p.ctrlOk(m.request_id, unauthBody),
                onKill: (_s, p) => p.finish(0),
            }),
    );
    const uh = await unauth.probe(mkInst());
    deq(
        [uh.available, uh.installed, uh.status, uh.auth?.status],
        [false, true, "error", "unauthenticated"],
    );
    assert.match(uh.detail ?? "", /not signed in/i);
});

test("ClaudeCodeDriver probeUsage handles custom endpoint short-circuit, active get_usage, 429, and unsupported", async () => {
    let spawns = 0;
    let mode: "ok" | "rl429" | "unsup" = "ok";
    const driver = mkDriver(() => {
        spawns += 1;
        return new FakeProc({
            onLine: (msg, p) => {
                const sub = (msg.request as { subtype?: string } | undefined)?.subtype;
                if (sub === "initialize")
                    p.ctrlOk(
                        msg.request_id,
                        j(
                            '{"account":{"email":"quota@example.com","tokenSource":"oauth"},"models":[],"commands":[]}',
                        ),
                    );
                else if (sub === "get_usage") {
                    if (mode === "rl429")
                        p.ctrlErr(
                            msg.request_id,
                            "HTTP 429 Too Many Requests: rate limit exceeded",
                        );
                    else if (mode === "unsup")
                        p.ctrlErr(msg.request_id, "Unsupported control request subtype: get_usage");
                    else
                        p.ctrlOk(
                            msg.request_id,
                            j(
                                '{"rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":42.5,"resets_at":"2026-12-25T21:00:00Z"},"seven_day":{"utilization":18,"resets_at":"2026-12-30T00:00:00Z"}}}',
                            ),
                        );
                }
            },
            onKill: (_s, p) => p.finish(0),
        });
    });

    const uCustom = await driver.probeUsage(
        mkInst({ extraEnv: { ANTHROPIC_BASE_URL: "http://127.0.0.1:15721" } }),
    );
    deq([spawns, uCustom.unsupported], [0, true]);
    const uOk = await driver.probeUsage(mkInst());
    deq(
        [spawns, uOk.unsupported, uOk.accountEmail, uOk.windows.length],
        [1, undefined, "quota@example.com", 2],
    );
    deq(
        [
            uOk.windows[0]?.usedPercent,
            uOk.windows[0]?.remainingPercent,
            uOk.windows[1]?.usedPercent,
        ],
        [42.5, 57.5, 18],
    );

    mode = "rl429";
    const uRl = await driver.probeUsage(mkInst());
    eq(uRl.unsupported, undefined);
    assert.match(uRl.message ?? "", /429/);
    mode = "unsup";
    eq((await driver.probeUsage(mkInst())).unsupported, true);
});

test("ClaudeCodeDriver strict --tools whitelist, managed-mcp, --append-system-prompt, MCP config & cleanup", async () => {
    let lastArgs: readonly string[] = [];
    let lastEnv: Record<string, string | undefined> | undefined;
    let mcpPath = "";
    let mcpContent = "";

    const spawner: D.ProcessSpawner = (_c, a, o) => {
        lastArgs = a;
        lastEnv = o.env;
        const pMcp = flagVal(a, "--mcp-config") ?? "";
        if (pMcp) mcpPath = pMcp;
        return new FakeProc({
            onLine: (_m, p) =>
                void (async () => {
                    if (pMcp) mcpContent = await readFile(pMcp, "utf8");
                    p.raw('{"type":"system","subtype":"init","session_id":"sess-1"}');
                    p.raw(
                        '{"type":"result","subtype":"success","session_id":"sess-1","result":"ok"}',
                    );
                    p.finish(0);
                })(),
        });
    };
    const mem = j<K.MemoryRecord[]>(
        `[{"id":"m1","scope":"project","key":"style.indent","title":"Indent","content":"Always use 4-space indentation","tags":[],"createdAt":"${NOW}","updatedAt":"${NOW}"}]`,
    );
    const mcpBridge = j<D.DriverMcpInjection>(
        '{"endpointUrl":"http://127.0.0.1:4312/mcp","bearerToken":"scoped-secret-token","serverName":"devshell","headers":{"X-Thread-Id":"thread-claude-1","authorization":"Bearer stale-lower-case-token"}}',
    );
    const strictCtx = mkCtx({
        thread: mkThread({ executionMode: "devshell-strict", externalSessionId: "prev-sess-99" }),
        projectInstructions: "Follow strict TypeScript rules.",
        memorySnippets: mem,
        mcpBridge,
    });
    const dStrict = mkDriver(spawner, {
        baseEnv: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "kept", OPENAI_API_KEY: "stripped" },
    });
    const rStrict = await dStrict.runTurn(
        mkInst({ envKeys: ["ANTHROPIC_API_KEY"] }),
        strictCtx.context,
    );
    eq(rStrict.status, "completed");

    const strictTools = "AskUserQuestion,TodoWrite,Skill,ToolSearch,WebSearch,WebFetch";
    deq([lastEnv?.ANTHROPIC_API_KEY, lastEnv?.OPENAI_API_KEY], ["kept", undefined]);
    eq(lastArgs.includes("--disallowedTools"), false);
    eq(flagVal(lastArgs, "--tools"), strictTools);
    ok(lastArgs.includes("--strict-mcp-config"));
    eq(flagVal(lastArgs, "--resume"), "prev-sess-99");
    eq(flagVal(lastArgs, "--model"), "claude-sonnet-4-5");
    const ap = flagVal(lastArgs, "--append-system-prompt") ?? "";
    ok(
        ap.includes("Follow strict TypeScript rules.") &&
            ap.includes("Always use 4-space indentation"),
    );
    const expMcp = j(
        '{"mcpServers":{"devshell":{"type":"http","url":"http://127.0.0.1:4312/mcp","headers":{"X-Thread-Id":"thread-claude-1","x-harness-tool-exposure":"deferred","Authorization":"Bearer scoped-secret-token"}}}}',
    );
    deq(JSON.parse(mcpContent), expMcp);
    await assert.rejects(access(mcpPath));

    await mkDriver(spawner, { hasManagedMcpConfig: async () => true }).runTurn(
        mkInst(),
        strictCtx.context,
    );
    eq(lastArgs.includes("--strict-mcp-config"), false);
    eq(flagVal(lastArgs, "--tools"), strictTools);

    const hCtx = mkCtx({ thread: mkThread({ executionMode: "local-hybrid" }) }).context;
    eq((await mkDriver(spawner).runTurn(mkInst(), hCtx)).status, "completed");
    deq([lastArgs.includes("--tools"), lastArgs.includes("--mcp-config")], [false, false]);
});

test("ClaudeCodeDriver handles steer across multiple result frames, text separation, approvals, and inputTokens", async () => {
    const received: Rec[] = [];
    let stdinEnded = false;
    const spawner: D.ProcessSpawner = () =>
        new FakeProc({
            onLine: (msg, p) => {
                received.push(msg);
                if (msg.type === "user" && received.length === 1) {
                    p.raw(
                        '{"type":"system","subtype":"init","session_id":"claude-sess-42","model":"claude-sonnet-4-6"}',
                    );
                    p.raw(
                        '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Let me check... "}}}',
                    );
                    p.raw(
                        '{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Step one."}}}',
                    );
                    p.raw(
                        '{"type":"assistant","message":{"content":[{"type":"text","text":"Step one."},{"type":"tool_use","id":"tool-1","name":"mcp__devshell__ds_bash_run","input":{"command":"ls -la"}}]}}',
                    );
                    p.raw(
                        '{"type":"control_request","request_id":"req-approve-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"rm -rf tmp"},"description":"Run rm -rf tmp"}}',
                    );
                } else if (msg.type === "control_response") {
                    p.raw(
                        '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tool-1","content":"file1.ts\\nfile2.ts","is_error":false}]}}',
                    );
                } else if (msg.type === "user" && received.length >= 3) {
                    p.raw(
                        '{"type":"result","subtype":"success","session_id":"claude-sess-42","usage":{"input_tokens":10,"output_tokens":5}}',
                    );
                    queueMicrotask(() => {
                        stdinEnded = p.stdin.writableEnded;
                        p.raw(
                            '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Step two."}}}',
                        );
                        p.raw(
                            '{"type":"assistant","message":{"content":[{"type":"text","text":"Step two."}]}}',
                        );
                        p.raw(
                            '{"type":"result","subtype":"success","session_id":"claude-sess-42","usage":{"input_tokens":120,"output_tokens":45,"cache_read_input_tokens":30}}',
                        );
                        p.finish(0);
                    });
                }
            },
        });
    const driver = mkDriver(spawner);
    const { context, events, approvals } = mkCtx({
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:9000/mcp",
            bearerToken: "tok",
            serverName: "devshell",
        },
    });
    const turn = driver.runTurn(mkInst(), context);
    await sleep(20);
    eq(await driver.steer(context.thread.id, "Also check tests"), true);
    const res = await turn;

    deq(
        [stdinEnded, res.status, res.externalSessionId, approvals.length],
        [false, "completed", "claude-sess-42", 1],
    );
    eq(res.assistantText, "Step one.\n\nStep two.");
    deq(res.tokenUsage, { inputTokens: 150, outputTokens: 45, cachedTokens: 30 });
    ok(ofType(events, "tool_start").some((e) => e.callId === "tool-1" && e.source === "bridge"));
});

test("ClaudeCodeDriver abort sends control_request interrupt first before signal fallback", async () => {
    let procRef: FakeProc | undefined;
    const onKill = (s: NodeJS.Signals | number | undefined, p: FakeProc) => {
        if (s === "SIGTERM") p.finish(null, "SIGTERM");
    };
    const driver = mkDriver(() => (procRef = new FakeProc({ onKill })), { abortGraceMs: 20 });
    const { context } = mkCtx();
    const turn = driver.runTurn(mkInst(), context);
    await sleep(10);
    await driver.abort(context.thread.id);
    eq((await turn).status, "aborted");
    const msgs = (procRef?.stdinLines ?? []).map(
        (l) => JSON.parse(l) as { type?: string; request?: { subtype?: string } },
    );
    ok(msgs.some((m) => m.type === "control_request" && m.request?.subtype === "interrupt"));
    deq(procRef?.signals, ["SIGINT", "SIGTERM"]);
});

test("ClaudeCodeDriver maps approvalProfile, executionMode, and reasoningEffort accurately", async () => {
    const cases: ReadonlyArray<
        [
            K.ApprovalProfile,
            K.ExecutionMode,
            string | undefined,
            boolean,
            K.ReasoningEffort,
            string | undefined,
        ]
    > = [
        ["plan", "local-hybrid", "plan", false, "low", "low"],
        ["supervised", "local-hybrid", undefined, false, "medium", "medium"],
        ["workspace-auto", "local-hybrid", "acceptEdits", false, "high", "high"],
        ["full-auto", "local-hybrid", "bypassPermissions", true, "xhigh", "xhigh"],
        ["full-auto", "local-hybrid", "bypassPermissions", true, "max", "max"],
        ["full-auto", "devshell-strict", "acceptEdits", false, "none", undefined],
    ];
    for (const [prof, mode, expMode, expDanger, effort, expEffort] of cases) {
        let args: readonly string[] = [];
        const driver = mkDriver((_c, a) => {
            args = a;
            return new FakeProc({
                onLine: (_m, p) => {
                    p.raw('{"type":"result","subtype":"success","result":"ok"}');
                    p.finish(0);
                },
            });
        });
        const { context } = mkCtx({
            approvalProfile: prof,
            reasoningEffort: effort,
            thread: mkThread({ executionMode: mode }),
        });
        eq((await driver.runTurn(mkInst(), context)).status, "completed");
        deq(
            [
                flagVal(args, "--permission-mode"),
                args.includes("--allow-dangerously-skip-permissions"),
                flagVal(args, "--effort"),
            ],
            [expMode, expDanger, expEffort],
        );
    }
});

test("StreamJson parseUsage, stream_usage, parseModelUsageContextWindow, control_response, attachments, rate_limit", async () => {
    const u1 = Cl.parseUsage(
        j(
            '{"input_tokens":1200,"output_tokens":340,"cache_read_input_tokens":500,"cache_creation_input_tokens":250}',
        ),
    );
    deq(u1, { inputTokens: 1950, outputTokens: 340, cachedTokens: 500, cacheCreationTokens: 250 });
    const u2 = Cl.parseUsage(
        j('{"input_tokens":1000,"output_tokens":20,"cache_creation_input_tokens":400}'),
    );
    deq(u2, { inputTokens: 1400, outputTokens: 20, cacheCreationTokens: 400 });

    const sStart = Cl.parseClaudeStreamLine(
        '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1","role":"assistant","usage":{"input_tokens":100,"cache_read_input_tokens":800,"cache_creation_input_tokens":200,"output_tokens":1}}}}',
    );
    deq(
        sStart,
        j(
            '{"kind":"stream_usage","phase":"message_start","usage":{"inputTokens":1100,"outputTokens":1,"cachedTokens":800,"cacheCreationTokens":200},"hasInputTokens":true}',
        ),
    );
    const sDelta = Cl.parseClaudeStreamLine(
        '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":95}}}',
    );
    deq(
        sDelta,
        j(
            '{"kind":"stream_usage","phase":"message_delta","usage":{"inputTokens":0,"outputTokens":95},"hasInputTokens":false}',
        ),
    );

    const mu = j(
        '{"claude-haiku-4-5":{"contextWindow":200000},"claude-opus-4-6":{"contextWindow":1000000}}',
    );
    eq(Cl.parseModelUsageContextWindow(mu, "claude-opus-4-6"), 1_000_000);
    eq(Cl.parseModelUsageContextWindow(mu, "claude-opus-4-6[1m]"), 1_000_000);
    eq(Cl.parseModelUsageContextWindow(mu), 200_000);

    const ctrl = j<{
        response: {
            response: { behavior: string; updatedInput: Rec; updatedPermissions?: unknown[] };
        };
    }>(
        Cl.formatClaudeControlResponse("req-1", "approve_session", "non-object", [
            j('{"type":"addRules","rules":[{"toolName":"Bash"}]}'),
        ]),
    ).response.response;
    deq([ctrl.behavior, ctrl.updatedInput, ctrl.updatedPermissions?.length], ["allow", {}, 1]);

    const imgDir = await mkdtemp(join(tmpdir(), "devshell-claude-attach-"));
    const pngPath = join(imgDir, "diagram.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await writeFile(pngPath, pngBytes);
    try {
        const frames = [
            '{"type":"system","subtype":"init","session_id":"sess-rl-1","model":"claude-sonnet-4-6"}',
            '{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour","utilization":0.35,"resetsAt":"2026-12-25T20:00:00Z","status":"allowed"}}',
            '{"type":"result","subtype":"success","session_id":"sess-rl-1","result":"Analyzed images","usage":{"input_tokens":1200,"output_tokens":340,"cache_read_input_tokens":500,"cache_creation_input_tokens":250},"modelUsage":{"claude-haiku-4-5":{"contextWindow":200000},"claude-sonnet-4-6":{"contextWindow":1000000}}}',
        ];
        const driver = mkDriver(
            onUser((p) => {
                frames.forEach((f) => p.raw(f));
                p.finish(0);
            }),
        );
        const attachments: readonly K.AttachmentRecord[] = [
            j<K.AttachmentRecord>(
                '{"id":"a1","name":"notes.txt","mimeType":"text/plain","size":120,"path":"/tmp/notes.txt"}',
            ),
            {
                id: "a2",
                name: "diagram.png",
                mimeType: "image/png",
                size: pngBytes.length,
                path: pngPath,
            },
        ];
        const { context, events } = mkCtx({ inputText: "Inspect attached files", attachments });
        const res = await driver.runTurn(mkInst(), context);
        eq(res.status, "completed");
        const { promptCacheExpiresAt: exp, ...usage } = res.tokenUsage ?? {};
        deq(usage, {
            inputTokens: 1950,
            outputTokens: 340,
            cachedTokens: 500,
            cacheCreationTokens: 250,
        });
        ok(exp);
        eq(ofType(events, "driver_metadata_discovered")[0]?.contextWindow, 1_000_000);
        eq(ofType(events, "rate_limit_update")[0]?.limits.windows[0]?.usedPercent, 35);
    } finally {
        await rm(imgDir, { recursive: true, force: true });
    }
});

test("ClaudeCodeDriver strictKeepWebSearch, exposureMode, devshell-disabled, attachedEnvs, Agent/Task tracking", async () => {
    eq(
        Cl.buildClaudeStrictToolsWhitelist(true),
        "AskUserQuestion,TodoWrite,Skill,ToolSearch,WebSearch,WebFetch",
    );
    eq(Cl.buildClaudeStrictToolsWhitelist(false), "AskUserQuestion,TodoWrite,Skill,ToolSearch");

    let args: readonly string[] = [];
    let mcpJson = "";
    const driver = mkDriver((_c, a) => {
        args = a;
        const pMcp = flagVal(a, "--mcp-config") ?? "";
        return new FakeProc({
            onLine: (_m, p) =>
                void (async () => {
                    mcpJson = pMcp ? await readFile(pMcp, "utf8") : "";
                    p.raw(
                        '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"subagent-1","name":"Agent","input":{"subagent_type":"Explore","description":"Inspect MCP bridge headers","prompt":"Check headers"}},{"type":"tool_use","id":"subagent-2","name":"Task","input":{"subagent_type":"general-purpose","prompt":"Verify test fixtures across driver packages"}}]}}',
                    );
                    p.raw(
                        '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"subagent-1","content":"ok","is_error":false},{"type":"tool_result","tool_use_id":"subagent-2","content":"ok","is_error":false}]}}',
                    );
                    p.raw('{"type":"result","subtype":"success","result":"All done"}');
                    p.finish(0);
                })(),
        });
    });

    const c1 = mkCtx({
        strictKeepWebSearch: false,
        thread: mkThread({ executionMode: "devshell-strict" }),
        attachedEnvironments: j(
            '[{"instance":"local","workspace":"/tmp/workspace"},{"instance":"build-vm","workspace":"/srv/build","label":"Builder"}]',
        ),
        mcpBridge: j<D.DriverMcpInjection>(
            '{"endpointUrl":"http://127.0.0.1:5000/mcp","bearerToken":"tok","serverName":"devshell","exposureMode":"eager"}',
        ),
    });
    eq((await driver.runTurn(mkInst(), c1.context)).status, "completed");
    eq(flagVal(args, "--tools"), "AskUserQuestion,TodoWrite,Skill,ToolSearch");
    eq(
        j<{ mcpServers: { devshell: { headers: Record<string, string> } } }>(mcpJson).mcpServers
            .devshell.headers["x-harness-tool-exposure"],
        "eager",
    );
    const ap1 = flagVal(args, "--append-system-prompt") ?? "";
    const parts =
        "<devshell_context>||mcp__devshell-harness__ds_file_read||ToolSearch||## Attached Environments||- `build-vm` (Builder): workspace=/srv/build";
    for (const part of parts.split("||")) ok(ap1.includes(part), `Missing ${part}`);

    const starts = ofType(c1.events, "tool_start");
    const aStart = starts.find((e) => e.callId === "subagent-1");
    ok(aStart);
    deq(
        [aStart.toolName, aStart.source, (aStart.input as Rec).subagent_type],
        ["Agent (Explore)", "builtin", "Explore"],
    );
    deq(
        [(aStart.input as Rec).description, (aStart.input as Rec).summary],
        ["Inspect MCP bridge headers", "[Explore] Inspect MCP bridge headers"],
    );
    const tStart = starts.find((e) => e.callId === "subagent-2");
    deq(
        [tStart?.toolName, (tStart?.input as Rec)?.description],
        ["Task (general-purpose)", "Verify test fixtures across driver packages"],
    );

    const c2 = mkCtx({
        thread: mkThread({ executionMode: "devshell-disabled" }),
        projectInstructions: "Only keep plain project rules.",
        attachedEnvironments: [{ instance: "build-vm", workspace: "/srv/build" }],
        enableProgrammaticToolCalling: true,
    });
    eq((await driver.runTurn(mkInst(), c2.context)).status, "completed");
    deq(
        [
            args.includes("--mcp-config"),
            args.includes("--tools"),
            args.includes("--strict-mcp-config"),
        ],
        [false, false, false],
    );
    const ap2 = flagVal(args, "--append-system-prompt") ?? "";
    ok(ap2.includes("Only keep plain project rules.") && !ap2.includes("<devshell_context>"));
    ok(!ap2.includes("mcp__devshell-harness__") && !ap2.includes("build-vm"));
});

test("ClaudeCodeDriver devshell-strict + full-auto auto-allows bridge MCP & helpers and denies native Bash/Write", async () => {
    const resps: CtrlResp[] = [];
    const reqs = j<Array<[string, string, Rec]>>(
        '[["req-mcp-1","mcp__devshell-harness__ds_bash_run",{"command":"ls"}],["req-skill-1","Skill",{"skill":"review"}],["req-toolsearch-1","ToolSearch",{"query":"select:mcp__devshell-harness__ds_file_read"}],["req-bash-1","Bash",{"command":"whoami"}],["req-write-1","Write",{"file_path":"/tmp/a.txt","content":"hi"}]]',
    );
    const driver = mkDriver(
        () =>
            new FakeProc({
                onLine: (msg, p) => {
                    if (msg.type === "user") {
                        for (const [request_id, tool_name, input] of reqs) {
                            p.send({
                                type: "control_request",
                                request_id,
                                request: { subtype: "can_use_tool", tool_name, input },
                            });
                        }
                    } else {
                        const parsed = parseCtrlResp(msg);
                        if (parsed) {
                            resps.push(parsed);
                            if (resps.length === 5) {
                                p.raw(
                                    '{"type":"result","subtype":"success","session_id":"sess-strict-auto","result":"All checks handled"}',
                                );
                                p.finish(0);
                            }
                        }
                    }
                },
            }),
    );
    const { context, approvals } = mkCtx({
        approvalProfile: "full-auto",
        thread: mkThread({ executionMode: "devshell-strict", approvalProfile: "full-auto" }),
        mcpBridge: j<D.DriverMcpInjection>(
            '{"endpointUrl":"http://127.0.0.1:4312/mcp","bearerToken":"tok","serverName":"devshell-harness","exposureMode":"eager"}',
        ),
    });
    eq((await driver.runTurn(mkInst(), context)).status, "completed");
    eq(approvals.length, 0);
    const byId = new Map(resps.map((r) => [r.requestId, r]));
    deq(
        [byId.get("req-mcp-1")?.behavior, byId.get("req-mcp-1")?.updatedInput],
        ["allow", { command: "ls" }],
    );
    deq(
        [byId.get("req-skill-1")?.behavior, byId.get("req-toolsearch-1")?.behavior],
        ["allow", "allow"],
    );
    deq([byId.get("req-bash-1")?.behavior, byId.get("req-write-1")?.behavior], ["deny", "deny"]);
    assert.match(byId.get("req-bash-1")?.message ?? "", /mcp__devshell-harness__ds_\*/);
    assert.match(byId.get("req-write-1")?.message ?? "", /Full DevShell mode/);
});

test("ClaudeCodeDriver routes AskUserQuestion through requestUserInput and denies when cancelled or unavailable", async () => {
    const receivedInputs: D.DriverUserInputRequest[] = [];
    const resps: CtrlResp[] = [];
    const askLine =
        '{"type":"control_request","request_id":"req-ask-1","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","input":{"questions":[{"question":"Which database should we use?","header":"Database","multiSelect":false,"options":[{"label":"PostgreSQL","description":"Relational SQL"},{"label":"SQLite","description":"Embedded DB"}]},{"question":"Enable caching?","header":"Cache","multiSelect":true,"options":[{"label":"Redis","description":"In-memory store"},{"label":"Memory","description":"Process LRU"}]}]}}}';
    const driver = mkDriver(
        () =>
            new FakeProc({
                onLine: (msg, p) => {
                    if (msg.type === "user") p.raw(askLine);
                    else {
                        const parsed = parseCtrlResp(msg);
                        if (parsed) {
                            resps.push(parsed);
                            p.raw('{"type":"result","subtype":"success","result":"Done"}');
                            p.finish(0);
                        }
                    }
                },
            }),
    );

    const c1 = mkCtx({
        requestUserInput: async (req) => {
            receivedInputs.push(req);
            return req.header === "Database"
                ? { cancelled: false, selectedOptionIds: ["PostgreSQL"] }
                : { cancelled: false, selectedOptionIds: ["Redis", "Memory"] };
        },
    });
    eq((await driver.runTurn(mkInst(), c1.context)).status, "completed");
    deq([c1.approvals.length, receivedInputs.length, receivedInputs[0]?.source], [0, 2, "driver"]);
    deq(
        [
            receivedInputs[0]?.allowFreeText,
            receivedInputs[0]?.options?.[0]?.label,
            resps[0]?.behavior,
        ],
        [true, "PostgreSQL", "allow"],
    );
    deq(resps[0]?.updatedInput?.answers, {
        "Which database should we use?": "PostgreSQL",
        "Enable caching?": "Redis, Memory",
    });

    for (const [tid, handler] of [
        ["thread-ask-cancel", async () => ({ cancelled: true })],
        ["thread-ask-missing", undefined],
    ] as const) {
        resps.length = 0;
        const c = mkCtx({ thread: mkThread({ id: tid }), requestUserInput: handler });
        eq((await driver.runTurn(mkInst(), c.context)).status, "completed");
        deq(
            [resps[0]?.behavior, resps[0]?.message],
            ["deny", "User cancelled interactive question."],
        );
    }
});

test("ClaudeCodeDriver reuses warm persistent process across turns and cleans up temp MCP dir on dispose", async () => {
    let spawns = 0;
    let mcpPath = "";
    let procRef: FakeProc | undefined;
    let lastArgs: string[] = [];
    let n = 0;
    const driver = mkDriver(
        (_c, a) => {
            spawns += 1;
            lastArgs = [...a];
            mcpPath = flagVal(a, "--mcp-config") ?? mcpPath;
            const spawnNum = spawns;
            const sid = `warm-sess-${spawnNum}`;
            let localN = 0;
            return (procRef = new FakeProc({
                onLine: (m, p) => {
                    if (m.type !== "user") return;
                    n += 1;
                    localN += 1;
                    if (localN === 1)
                        p.raw(
                            `{"type":"system","subtype":"init","session_id":"${sid}","model":"claude-sonnet-4-6"}`,
                        );
                    p.raw(
                        `{"type":"stream_event","event":{"type":"message_start","message":{"usage":{"input_tokens":${100 * n},"cache_read_input_tokens":${500 * n},"cache_creation_input_tokens":50,"output_tokens":1}}}}`,
                    );
                    p.raw(
                        `{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Reply ${n}"}}}`,
                    );
                    p.raw(
                        `{"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":${20 * n}}}}`,
                    );
                    p.raw(
                        `{"type":"result","subtype":"success","session_id":"${sid}","result":"Reply ${n}","usage":{"input_tokens":${100 * n},"cache_read_input_tokens":${500 * n},"cache_creation_input_tokens":50,"output_tokens":${20 * n}}}`,
                    );
                },
                onKill: (_s, p) => p.finish(0),
            }));
        },
        { warmProcessIdleTtlMs: 60_000 },
    );
    const mcpBridge = j<D.DriverMcpInjection>(
        '{"endpointUrl":"http://127.0.0.1:4312/mcp","bearerToken":"warm-token","serverName":"devshell-harness","exposureMode":"eager"}',
    );
    const mkWarm = (turnId: string, inputText: string, externalSessionId?: string) =>
        mkCtx({
            turnId,
            inputText,
            approvalProfile: "full-auto",
            mcpBridge,
            thread: mkThread({
                id: "thread-warm-1",
                executionMode: "devshell-strict",
                approvalProfile: "full-auto",
                externalSessionId,
            }),
        });

    const c1 = mkWarm("t1", "Hello 1");
    const r1 = await driver.runTurn(mkInst(), c1.context);
    deq(
        [r1.status, r1.assistantText, r1.externalSessionId],
        ["completed", "Reply 1", "warm-sess-1"],
    );
    deq([spawns, procRef?.stdin.writableEnded], [1, false]);
    ok(mcpPath);
    await access(mcpPath);
    const u1 = ofType(c1.events, "token_usage");
    eq(u1.length, 2);
    deq(
        u1.map(({ promptCacheExpiresAt: _exp, ...rest }) => rest),
        [
            {
                type: "token_usage",
                inputTokens: 650,
                outputTokens: 1,
                cachedTokens: 500,
                cacheCreationTokens: 50,
            },
            {
                type: "token_usage",
                inputTokens: 650,
                outputTokens: 20,
                cachedTokens: 500,
                cacheCreationTokens: 50,
            },
        ],
    );
    ok(u1[0]?.promptCacheExpiresAt && u1[1]?.promptCacheExpiresAt);

    const r2 = await driver.runTurn(mkInst(), mkWarm("t2", "Follow-up 2", "warm-sess-1").context);
    deq(
        [r2.status, r2.assistantText, r2.externalSessionId],
        ["completed", "Reply 2", "warm-sess-1"],
    );
    deq([spawns, procRef?.stdinLines.length], [1, 2]);

    // Clearing externalSessionId (e.g. after portable handoff) must NOT reuse the stale warm handle.
    const staleProc = procRef;
    const r3 = await driver.runTurn(
        mkInst(),
        mkWarm("t3", "Fresh after handoff", undefined).context,
    );
    deq(
        [r3.status, r3.assistantText, r3.externalSessionId],
        ["completed", "Reply 3", "warm-sess-2"],
    );
    deq([spawns, staleProc?.killed, flagVal(lastArgs, "--resume")], [2, true, undefined]);

    await driver.dispose();
    eq(procRef?.killed, true);
    await assert.rejects(access(mcpPath));

    // refreshPromptCacheTtlOnRead controls whether cache read hits without cache_creation refresh promptCacheExpiresAt
    for (const [refreshOnRead, expectExp] of [
        [false, false],
        [true, true],
    ] as const) {
        const readOnlyDrv = mkDriver(
            onUser((p) => {
                p.raw(
                    '{"type":"system","subtype":"init","session_id":"read-hit-sess","model":"claude-sonnet-4-6"}',
                );
                p.raw(
                    '{"type":"result","subtype":"success","session_id":"read-hit-sess","result":"Hit","usage":{"input_tokens":100,"cache_read_input_tokens":400,"cache_creation_input_tokens":0,"output_tokens":10}}',
                );
                p.finish(0);
            }),
        );
        const rCtx = mkCtx({
            turnId: `t-rh-${String(refreshOnRead)}`,
            inputText: "cache read only",
            refreshPromptCacheTtlOnRead: refreshOnRead,
        });
        const rRes = await readOnlyDrv.runTurn(mkInst(), rCtx.context);
        deq(
            [rRes.status, Boolean(rRes.tokenUsage?.promptCacheExpiresAt)],
            ["completed", expectExp],
        );
        await readOnlyDrv.dispose();
    }
});

test("ClaudeCodeDriver emits plan_updated from TodoWrite/TaskCreate/TaskUpdate and deduplicated tool_progress", async () => {
    const frames = [
        '{"type":"system","subtype":"init","session_id":"plan-prog-claude-1"}',
        '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu-todo-1","name":"TodoWrite","input":{"todos":[{"id":"t1","content":"Inspect ClaudeDriver","status":"completed"},{"id":"t2","content":"Implement streaming progress","status":"in_progress","activeForm":"Implementing streaming progress"}]}}]}}',
        '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu-todo-1","content":"Todos updated"}]}}',
        '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu-bash-1","name":"Bash","input":{"command":"pnpm test"}}]}}',
        '{"type":"progress","toolUseID":"tu-bash-1","data":{"type":"bash_progress","output":"line 1\\n"}}',
        '{"type":"progress","toolUseID":"tu-bash-1","data":{"type":"bash_progress","fullOutput":"line 1\\nline 2\\n"}}',
        '{"type":"progress","toolUseID":"tu-bash-1","data":{"type":"bash_progress","fullOutput":"line 1\\nline 2\\n"}}',
        '{"type":"tool_progress","tool_use_id":"tu-bash-1","message":"line 3\\n"}',
        '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu-bash-1","content":"line 1\\nline 2\\nline 3\\n"}]}}',
        '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu-tc-1","name":"TaskCreate","input":{"subject":"Add unit tests","description":"Cover TodoWrite and tool_progress"}}]}}',
        '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu-tc-1","content":"Task #10 created successfully"}]}}',
        '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu-tu-1","name":"TaskUpdate","input":{"taskId":"10","status":"completed"}},{"type":"tool_use","id":"tu-tu-2","name":"TaskUpdate","input":{"taskId":"t1","status":"deleted"}}]}}',
        '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu-tu-1","content":"ok"},{"type":"tool_result","tool_use_id":"tu-tu-2","content":"deleted"}]}}',
        '{"type":"result","subtype":"success","session_id":"plan-prog-claude-1","result":"All done"}',
    ];
    const driver = mkDriver(
        onUser((p) => {
            frames.forEach((f) => p.raw(f));
            p.finish(0);
        }),
    );
    const { context, events } = mkCtx({
        approvalProfile: "full-auto",
        thread: mkThread({ id: "thread-plan-prog-claude", approvalProfile: "full-auto" }),
    });
    eq((await driver.runTurn(mkInst(), context)).status, "completed");

    deq(ofType(events, "tool_progress"), [
        { type: "tool_progress", callId: "tu-bash-1", chunk: "line 1\n" },
        { type: "tool_progress", callId: "tu-bash-1", chunk: "line 2\n" },
        { type: "tool_progress", callId: "tu-bash-1", chunk: "line 3\n" },
    ]);
    const plans = ofType(events, "plan_updated");
    eq(plans.length, 5);
    deq(
        plans[0]?.steps,
        j(
            '[{"id":"t1","title":"Inspect ClaudeDriver","status":"done"},{"id":"t2","title":"Implement streaming progress","status":"in_progress","detail":"Implementing streaming progress"}]',
        ),
    );
    deq(
        plans[2]?.steps[2],
        j(
            '{"id":"10","title":"Add unit tests","status":"pending","detail":"Cover TodoWrite and tool_progress"}',
        ),
    );
    deq(
        plans[4]?.steps,
        j(
            '[{"id":"t2","title":"Implement streaming progress","status":"in_progress","detail":"Implementing streaming progress"},{"id":"10","title":"Add unit tests","status":"done","detail":"Cover TodoWrite and tool_progress"}]',
        ),
    );
    await driver.dispose();
});

test("ClaudeCodeDriver cache TTL inference, rateLimitResetAt, compactConversation, and forkSession", async () => {
    for (const [label, extraEnv, createTok, expectedTtl] of [
        ["api key -> 5m TTL", { ANTHROPIC_API_KEY: "sk-ant" }, 120, 300_000],
        ["subscription -> 60m TTL", {}, 120, 3_600_000],
        ["100% cache hit -> no TTL", { ANTHROPIC_API_KEY: "sk-ant" }, 0, null],
    ] as ReadonlyArray<[string, Record<string, string>, number, number | null]>) {
        const before = Date.now();
        const drv = mkDriver(
            onUser((p) => {
                p.raw(
                    `{"type":"result","subtype":"success","session_id":"s-ttl","result":"ok","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":90,"cache_creation_input_tokens":${createTok}}}`,
                );
                p.finish(0);
            }),
            { baseEnv: { PATH: "/usr/bin", ...extraEnv } },
        );
        const { context, events } = mkCtx();
        const res = await drv.runTurn(mkInst({ envKeys: Object.keys(extraEnv) }), context);
        const ev = ofType(events, "token_usage")[0];
        eq(ev?.cacheCreationTokens, createTok, label);
        if (expectedTtl === null)
            deq(
                [ev?.promptCacheExpiresAt, res.tokenUsage?.promptCacheExpiresAt],
                [undefined, undefined],
                label,
            );
        else assertCacheWindow(ev?.promptCacheExpiresAt, before, expectedTtl);
        await drv.dispose();
    }

    for (const [frames, expectedReset] of [
        [
            [
                '{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour","utilization":1,"resetsAt":"2026-12-26T18:00:00.000Z","status":"rejected"}}',
                '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Rate limit exceeded"}',
            ],
            "2026-12-26T18:00:00.000Z",
        ],
        [
            [
                '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"429 Too Many Requests; resets at 2026-12-26T19:30:00Z"}',
            ],
            "2026-12-26T19:30:00Z",
        ],
    ] as const) {
        const drv = mkDriver(
            onUser((p) => {
                frames.forEach((f) => p.raw(f));
                p.finish(1);
            }),
        );
        const res = await drv.runTurn(mkInst(), mkCtx().context);
        deq([res.status, res.rateLimitResetAt], ["failed", expectedReset]);
        await drv.dispose();
    }

    const seenArgs: (readonly string[])[] = [];
    const seenMsgs: string[] = [];
    for (const [sid, line, wantOk, wantSummary] of [
        [undefined, null, false],
        [
            "sid-1",
            '{"type":"result","subtype":"success","session_id":"sid-1","result":"Compacted summary"}',
            true,
            "Compacted summary",
        ],
        [
            "sid-1",
            '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"failed"}',
            false,
        ],
    ] as ReadonlyArray<[string | undefined, string | null, boolean, string?]>) {
        const drv = mkDriver((_cmd, args) => {
            seenArgs.push(args);
            return new FakeProc({
                onLine: (m, p) => {
                    if (m.type !== "user") return;
                    seenMsgs.push(String((m.message as Rec | undefined)?.content ?? ""));
                    if (line) p.raw(line);
                    p.finish(wantOk ? 0 : 1);
                },
            });
        });
        deq(
            await drv.compactConversation(mkInst(), mkThread({ externalSessionId: sid })),
            wantSummary ? { compacted: wantOk, summary: wantSummary } : { compacted: wantOk },
        );
        await drv.dispose();
    }
    ok(seenArgs.some((a) => a.includes("--resume") && a.includes("sid-1")));
    ok(seenMsgs.includes("/compact"));

    for (const [sid, fromTurn, succeed, expected] of [
        [undefined, undefined, false, { forked: false }],
        ["sid-src", "turn-1", false, { forked: false }],
        ["sid-src", undefined, true, { forked: true, externalSessionId: "sid-fork-1" }],
        ["sid-src", undefined, false, { forked: false }],
    ] as ReadonlyArray<
        [
            string | undefined,
            string | undefined,
            boolean,
            { forked: boolean; externalSessionId?: string },
        ]
    >) {
        const drv = mkDriver(
            () =>
                new FakeProc({
                    onLine: (m, p) => {
                        if (m.type !== "control_request") return;
                        if (succeed) {
                            p.raw('{"type":"system","subtype":"init","session_id":"sid-fork-1"}');
                            p.finish(0);
                        } else {
                            p.ctrlErr(m.request_id, "unsupported --fork-session");
                            p.finish(1);
                        }
                    },
                }),
        );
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
});

test("ClaudeCodeDriver emits thread_title_updated and supports generateText", async () => {
    const titleDrv = mkDriver(
        onUser((p) => {
            p.raw('{"type":"custom-title","customTitle":"  Refactor auth middleware  "}');
            p.raw('{"type":"summary","summary":"Auth middleware summary"}');
            p.raw('{"type":"system","subtype":"session_title","title":"System title update"}');
            p.raw('{"type":"result","subtype":"success","session_id":"s-title","result":"done"}');
            p.finish(0);
        }),
    );
    const { context, events } = mkCtx();
    eq((await titleDrv.runTurn(mkInst(), context)).status, "completed");
    deq(
        ofType(events, "thread_title_updated").map((e) => e.title),
        ["Refactor auth middleware", "Auth middleware summary", "System title update"],
    );
    await titleDrv.dispose();

    let seenCmd = "";
    let seenArgs: readonly string[] = [];
    let seenEnv: Record<string, string | undefined> | undefined;
    let seenStdin = "";
    const genDrv = mkDriver((cmd, args, opts) => {
        seenCmd = cmd;
        seenArgs = args;
        seenEnv = opts.env;
        const p = new FakeProc();
        p.stdin.on("data", (c: Buffer | string) => {
            seenStdin += c.toString();
        });
        p.stdin.on("end", () => {
            p.stdout.write("  Concise Thread Title \n");
            p.finish(0);
        });
        return p;
    });
    const out = await genDrv.generateText(
        mkInst({ command: "/custom/claude", model: "claude-haiku-4-5", extraEnv: { FOO: "bar" } }),
        "Summarize this conversation",
        "Write a short title.",
    );
    eq(out, "Concise Thread Title");
    eq(seenCmd, "/custom/claude");
    eq(seenEnv?.FOO, "bar");
    eq(seenStdin, "Summarize this conversation");
    deq(seenArgs, [
        "-p",
        "--output-format",
        "text",
        "--no-session-persistence",
        "--max-turns",
        "1",
        "--model",
        "claude-haiku-4-5",
        "--system-prompt",
        "Write a short title.",
    ]);

    const failDrv = mkDriver(() => {
        const p = new FakeProc();
        p.stdin.on("end", () => {
            p.stderr.write("CLI error");
            p.finish(1);
        });
        return p;
    });
    await assert.rejects(() => failDrv.generateText(mkInst(), "hello"), /CLI error/);

    let killed = false;
    const ac = new AbortController();
    const abortDrv = mkDriver(
        () =>
            new FakeProc({
                onKill: () => {
                    killed = true;
                },
            }),
    );
    const pending = abortDrv.generateText(mkInst(), "wait", undefined, ac.signal);
    ac.abort();
    await assert.rejects(() => pending, /Aborted/);
    eq(killed, true);
    await Promise.all([genDrv.dispose(), failDrv.dispose(), abortDrv.dispose()]);
});

test("ClaudeCodeDriver parses user <task-notification> and system task_notification notices without colliding with thread_title_updated", async () => {
    const userXmlStr = Cl.parseClaudeStreamLine(
        JSON.stringify({
            type: "user",
            message: {
                role: "user",
                content:
                    "<task-notification><task-id>agent-42</task-id><tool-use-id>toolu_1</tool-use-id><status>completed</status><summary>Finished security scan</summary></task-notification>",
            },
        }),
    );
    deq(userXmlStr, {
        kind: "notice",
        level: "info",
        text: "Task agent-42 (completed): Finished security scan",
    });

    const userXmlBlocks = Cl.parseClaudeStreamLine(
        JSON.stringify({
            type: "user",
            message: {
                role: "user",
                content: [
                    {
                        type: "text",
                        text: "<task-notification><task-id>bg-bash-9</task-id><status>failed</status><summary>Command exited with code 1</summary></task-notification>",
                    },
                ],
            },
        }),
    );
    deq(userXmlBlocks, {
        kind: "notice",
        level: "warning",
        text: "Task bg-bash-9 (failed): Command exited with code 1",
    });

    // tool_result body containing <task-notification> prose must NOT trigger a notice
    const toolResultOnly = Cl.parseClaudeStreamLine(
        JSON.stringify({
            type: "user",
            message: {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "tu-read-1",
                        content: "<task-notification><task-id>fake</task-id></task-notification>",
                    },
                ],
            },
        }),
    );
    deq(toolResultOnly, {
        kind: "user",
        toolResults: [
            {
                toolUseId: "tu-read-1",
                content: "<task-notification><task-id>fake</task-id></task-notification>",
                isError: false,
            },
        ],
    });

    const sysNotif = Cl.parseClaudeStreamLine(
        JSON.stringify({
            type: "system",
            subtype: "task_notification",
            task_id: "bg-77",
            status: "killed",
            title: "Should NOT become thread title",
            summary: "Stopped by user",
        }),
    );
    deq(sysNotif, {
        kind: "notice",
        level: "warning",
        text: "Task bg-77 (killed): Stopped by user",
    });

    for (const subtype of ["task_started", "task_updated", "background_tasks_changed"]) {
        eq(
            Cl.parseClaudeStreamLine(
                JSON.stringify({ type: "system", subtype, task_id: "bg-77", title: "Task Title" }),
            ),
            null,
        );
    }

    const drv = mkDriver(
        onUser((p) => {
            p.raw(
                JSON.stringify({
                    type: "system",
                    subtype: "task_started",
                    task_id: "bg-1",
                    title: "Background test run",
                }),
            );
            p.raw(
                JSON.stringify({
                    type: "system",
                    subtype: "task_updated",
                    task_id: "bg-1",
                    title: "Background test run",
                }),
            );
            p.raw(
                JSON.stringify({
                    type: "user",
                    message: {
                        role: "user",
                        content:
                            "<task-notification><task-id>agent-sub-1</task-id><status>completed</status><summary>Subagent done</summary></task-notification>",
                    },
                }),
            );
            p.raw(
                JSON.stringify({
                    type: "system",
                    subtype: "task_notification",
                    task_id: "bg-1",
                    status: "failed",
                    summary: "Test suite failed",
                }),
            );
            p.raw('{"type":"result","subtype":"success","session_id":"s-tn","result":"Done"}');
            p.finish(0);
        }),
    );
    const { context, events } = mkCtx();
    eq((await drv.runTurn(mkInst(), context)).status, "completed");
    eq(ofType(events, "thread_title_updated").length, 0);
    deq(
        ofType(events, "notice").map((n) => [n.level, n.text]),
        [
            ["info", "Task agent-sub-1 (completed): Subagent done"],
            ["warning", "Task bg-1 (failed): Test suite failed"],
        ],
    );
    await drv.dispose();
});
