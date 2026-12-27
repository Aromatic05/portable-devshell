import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { accessSync, constants as fsConstants } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test from "node:test";

import type {
    ApprovalDecision,
    ApprovalProfile,
    AttachmentRecord,
    DriverInstanceConfig,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import {
    isRecord,
    StdioJsonRpcClient,
    terminateChildProcess,
    type DriverApprovalRequest,
    type DriverMcpInjection,
    type DriverTurnContext,
    type DriverTurnEvent,
    type DriverUserInputRequest,
    type ManagedChildProcess,
    type ProcessSpawner,
} from "@portable-devshell/harness-driver-core";

import {
    ACP_DRIVER_CAPABILITIES,
    ACP_PROTOCOL_VERSION,
    AcpDriver,
    buildAcpMcpServers,
    cleanupManagedAgyStrictAgents,
    ensureManagedAgyStrictAgent,
    extractAcpToolIdentity,
    inferAgyModelContextWindow,
    parseAgyModelsOutput,
    parseAgyUsageJsonOutput,
    parseAgyUsageOutput,
    readAgySessionContextWindow,
} from "../src/AcpDriver.js";

type Rec = Record<string, unknown>;
type RpcCall = { method: string; params: Rec };
const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const { match, doesNotMatch: noMatch } = assert;
const NOW = "2026-01-01T00:00:00.000Z";
const AGY_MODES = ["default", "plan", "auto_edit", "auto"];
const ALL_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const BASE_MCP: DriverMcpInjection = {
    endpointUrl: "http://127.0.0.1:4555/mcp",
    bearerToken: "tok",
    serverName: "devshell",
};
const sel = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });
const CANCELLED = { outcome: { outcome: "cancelled" } };
const opt = (optionId: string, kind?: string, name?: string): Rec => ({
    optionId,
    ...(kind ? { kind } : {}),
    ...(name ? { name } : {}),
});
const allowDeny = (a: string, d: string) => [opt(a, "allow_once"), opt(d, "reject_once")];
const tcObj = (toolCallId: string, title: string, extra: Rec = {}) => ({
    toolCallId,
    title,
    ...extra,
});
const att = (
    id: string,
    name: string,
    mimeType: string,
    size: number,
    ov: Partial<AttachmentRecord> = {},
): AttachmentRecord => ({ id, name, mimeType, size, ...ov });
const md = (id: string, label: string, contextWindow: number, extra: Rec = {}) => ({
    id,
    label,
    ...extra,
    contextWindow,
    supportsVision: true,
});
const elicit = (id: string, message: string, properties?: Rec): ChainItem => ({
    id,
    method: "elicitation/create",
    params: { mode: "form", message, ...(properties ? { requestedSchema: { properties } } : {}) },
});
const mkModes = (currentModeId: string, ids: string[]) => ({
    currentModeId,
    availableModes: ids.map((id) => ({ id })),
});
const mkModels = (currentModelId: string, avail: Array<[string, string?]>) => ({
    currentModelId,
    availableModels: avail.map(([modelId, name]) => ({ modelId, ...(name ? { name } : {}) })),
});
const hdr = (name: string, value: string) => ({ name, value });
const pi = (id: string, tcId: string, title: string, opts: Rec[], extra: Rec = {}): ChainItem => [
    id,
    tcObj(tcId, title, extra),
    opts,
];
const methods = (calls: readonly RpcCall[]) => calls.map((c) => c.method);
const outMap = (m: Map<string, Rec>, keys: string) => keys.split(" ").map((k) => m.get(k));
const assertAll = (text: string, yes: readonly RegExp[], no: readonly RegExp[] = []) => {
    for (const p of yes) match(text, p);
    for (const p of no) noMatch(text, p);
};

class FakeProcess extends EventEmitter implements ManagedChildProcess {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly pid = 6262;
    killed = false;
    exitCode: number | null = null;
    private buf = "";

    constructor(private readonly onMsg?: (msg: Rec, proc: FakeProcess) => void) {
        super();
        this.stdin.on("data", (chunk: Buffer | string) => {
            this.buf += chunk.toString();
            for (let i = this.buf.indexOf("\n"); i !== -1; i = this.buf.indexOf("\n")) {
                const line = this.buf.slice(0, i).trim();
                this.buf = this.buf.slice(i + 1);
                if (line) this.onMsg?.(JSON.parse(line) as Rec, this);
            }
        });
    }

    kill(signal?: NodeJS.Signals | number) {
        this.killed = true;
        this.finish(null, typeof signal === "string" ? signal : "SIGTERM");
        return true;
    }
    send(p: Rec) {
        this.stdout.write(`${JSON.stringify(p)}\n`);
    }
    reply(id: unknown, result: unknown) {
        this.send({ jsonrpc: "2.0", id, result });
    }
    upd(sid: string, sessionUpdate: string, rest: Rec = {}) {
        this.send({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: sid, update: { sessionUpdate, ...rest } },
        });
    }
    tcu(sid: string, toolCallId: string, rest: Rec = {}) {
        this.upd(sid, "tool_call_update", { toolCallId, ...rest });
    }
    msg(sid: string, text: string) {
        this.upd(sid, "agent_message_chunk", { content: { type: "text", text } });
    }
    perm(id: string, sid: string, toolCall: Rec, options: Rec[]) {
        this.send({
            jsonrpc: "2.0",
            id,
            method: "session/request_permission",
            params: { sessionId: sid, toolCall, options },
        });
    }
    finish(code: number | null = 0, signal: NodeJS.Signals | null = null) {
        if (this.exitCode !== null && code !== null) return;
        this.exitCode = code;
        this.stdout.end();
        this.stderr.end();
        this.emit("exit", code, signal);
        this.emit("close", code, signal);
    }
}

const initRes = (caps: Rec = {}, extra: Rec = {}) => ({
    protocolVersion: 1,
    agentCapabilities: caps,
    ...extra,
});
const agyInit = (caps: Rec = {}, extra: Rec = {}) =>
    initRes(caps, { agentInfo: { name: "antigravity", version: "1.6.3" }, ...extra });

type ChainItem =
    [id: string, toolCall: Rec, options: Rec[]] | { id: string; method: string; params: Rec };
type MockState = { spawnIndex: number; sid: string; promptId?: string | number };
interface MockCfg {
    init?: Rec;
    sid?: string | ((n: number) => string);
    sessionNew?: Rec;
    calls?: RpcCall[];
    chain?: readonly ChainItem[];
    outcomes?: Map<string, Rec>;
    onChainDone?: (p: FakeProcess, st: MockState) => void;
    onSpawn?: (
        c: string,
        a: readonly string[],
        e: NodeJS.ProcessEnv | undefined,
        p: FakeProcess,
    ) => void;
    onMethod?: (m: string, msg: Rec, p: FakeProcess, st: MockState) => boolean | void;
    onPrompt?: (msg: Rec, p: FakeProcess, st: MockState) => boolean | void;
}

function mockAcp(cfg: MockCfg = {}): ProcessSpawner {
    let spawns = 0;
    const chainById = new Map((cfg.chain ?? []).map((x, i) => [Array.isArray(x) ? x[0] : x.id, i]));
    const sendStep = (p: FakeProcess, sid: string, x: ChainItem) =>
        Array.isArray(x)
            ? p.perm(x[0], sid, x[1], x[2])
            : p.send({ jsonrpc: "2.0", id: x.id, method: x.method, params: x.params });
    const handleRpc = (msg: Rec, p: FakeProcess, st: MockState) => {
        if (typeof msg.method !== "string") {
            if (typeof msg.id !== "string" || !chainById.has(msg.id)) return;
            cfg.outcomes?.set(msg.id, msg.result as Rec);
            const next = cfg.chain![chainById.get(msg.id)! + 1];
            if (next) sendStep(p, st.sid, next);
            else if (cfg.onChainDone) cfg.onChainDone(p, st);
            else p.reply(st.promptId, { stopReason: "end_turn" });
            return;
        }
        cfg.calls?.push({ method: msg.method, params: (msg.params as Rec) ?? {} });
        if (cfg.onMethod?.(msg.method, msg, p, st) === true) return;
        if (msg.method === "initialize") p.reply(msg.id, cfg.init ?? initRes());
        else if (msg.method === "session/new")
            p.reply(msg.id, { sessionId: st.sid, ...cfg.sessionNew });
        else if (msg.method === "session/resume" || msg.method === "session/load") {
            const pSid = (msg.params as { sessionId?: string } | undefined)?.sessionId;
            if (pSid) st.sid = pSid;
            p.reply(
                msg.id,
                msg.method === "session/resume" ? { sessionId: st.sid, ...cfg.sessionNew } : {},
            );
        } else if (
            "authenticate session/set_model session/set_mode session/set_config_option"
                .split(" ")
                .includes(msg.method)
        ) {
            p.reply(msg.id, {});
        } else if (msg.method === "session/prompt") {
            if (st.promptId === undefined) st.promptId = msg.id as string | number;
            if (cfg.onPrompt?.(msg, p, st) === true) return;
            if (cfg.chain?.length) sendStep(p, st.sid, cfg.chain[0]!);
            else p.reply(msg.id, { stopReason: "end_turn" });
        }
    };
    return (cmd, args, options) => {
        const spawnIndex = ++spawns;
        const sid =
            typeof cfg.sid === "function"
                ? cfg.sid(spawnIndex)
                : (cfg.sid ?? `acp-sess-${spawnIndex}`);
        const st: MockState = { spawnIndex, sid };
        const proc = new FakeProcess((msg, p) => handleRpc(msg, p, st));
        cfg.onSpawn?.(cmd, args, options.env, proc);
        return proc;
    };
}

const mkThread = (ov: Partial<ThreadRecord> = {}): ThreadRecord => ({
    id: "thread-acp-1",
    sid: "acp001",
    projectId: "proj-1",
    path: "/acp001/main",
    origin: "user",
    lifecycle: "alive",
    runState: "running",
    driverInstanceId: "acp-default",
    driverKind: "acp",
    executionMode: "local-hybrid",
    target: { instance: "local", path: "/tmp/acp-workspace" },
    title: "ACP thread",
    pendingApprovalCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...ov,
});
const mkInst = (ov: Partial<DriverInstanceConfig> = {}): DriverInstanceConfig => ({
    id: "acp-default",
    name: "Generic ACP Agent",
    driver: "acp",
    enabled: true,
    command: "opencode",
    args: ["acp"],
    ...ov,
});
const agyInst = (ov: Partial<DriverInstanceConfig> = {}) =>
    mkInst({ command: "agy", args: ["acp"], ...ov });
const mkDriver = (
    spawner: ProcessSpawner,
    opts: Omit<ConstructorParameters<typeof AcpDriver>[0], "spawner"> = {},
) => new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" }, ...opts });

async function runOn(
    driver: AcpDriver,
    ctxOv: Partial<DriverTurnContext> = {},
    inst: DriverInstanceConfig = mkInst(),
) {
    const events: DriverTurnEvent[] = [];
    const approvals: DriverApprovalRequest[] = [];
    const context: DriverTurnContext = {
        thread: mkThread(),
        turnId: "turn-acp-1",
        inputText: "Inspect project files",
        mode: "followUp",
        history: [],
        requestApproval: async (req) => (approvals.push(req), "approve"),
        emit: (e) => events.push(e),
        signal: new AbortController().signal,
        ...ctxOv,
    };
    return { res: await driver.runTurn(inst, context), events, approvals };
}
async function runAcp(
    spawner: ProcessSpawner,
    ctxOv: Partial<DriverTurnContext> = {},
    inst: DriverInstanceConfig = mkInst(),
    drvOpts: Omit<ConstructorParameters<typeof AcpDriver>[0], "spawner"> = {},
) {
    const driver = mkDriver(spawner, drvOpts);
    return { ...(await runOn(driver, ctxOv, inst)), driver };
}
const evOf = <T extends DriverTurnEvent["type"]>(events: readonly DriverTurnEvent[], type: T) =>
    events.filter((e): e is Extract<DriverTurnEvent, { type: T }> => e.type === type);
const hasNotice = (events: readonly DriverTurnEvent[], level: string, text: string) =>
    events.some((e) => e.type === "notice" && e.level === level && e.text.includes(text));
const promptText = (msg: Rec) =>
    (msg.params as { prompt?: Array<{ text?: string }> }).prompt?.[0]?.text ?? "";
async function mkTmp(t: test.TestContext, prefix: string) {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
}
const findBin = (name: string) =>
    (process.env.PATH ?? "")
        .split(delimiter)
        .filter(Boolean)
        .map((d) => join(d, name))
        .find((p) => {
            try {
                accessSync(p, fsConstants.X_OK);
                return true;
            } catch {
                return false;
            }
        });

type AgyMeta = { antigravity?: { eagerMcpServers?: string[]; systemPrompt?: { append?: string } } };

test("AcpDriver declares honest capabilities and enforces devshell-strict boundary on non-agy agents", async () => {
    const driver = new AcpDriver();
    eq(driver.kind, "acp");
    deq(driver.capabilities, ACP_DRIVER_CAPABILITIES);
    for (const cap of [
        "disableBuiltinTools",
        "modelSelection",
        "planMode",
        "availableCommands",
        "reasoningEffort",
        "mcpInjection",
    ] as const)
        eq(driver.capabilities[cap], true);
    const { res } = await runOn(driver, { thread: mkThread({ executionMode: "devshell-strict" }) });
    eq(res.status, "failed");
    match(res.error ?? "", /devshell-strict/);
});

test("AcpDriver runs standard ACP handshake, injects mcpServers, streams updates, and handles permission roundtrip", async () => {
    const calls: RpcCall[] = [];
    const outcomes = new Map<string, Rec>();
    const tc1 = tcObj("tc-1", "Read README.md", { kind: "read", rawInput: { path: "README.md" } });
    const opts1 = [
        opt("opt-allow-once", "allow_once", "Allow"),
        opt("opt-allow-always", "allow_always", "Always Allow"),
        opt("opt-reject", "reject_once", "Reject"),
    ];
    const spawner = mockAcp({
        init: initRes({ loadSession: true, mcpCapabilities: { http: true } }),
        sid: "acp-sess-101",
        calls,
        outcomes,
        onPrompt: (_m, p, st) => {
            p.upd(st.sid, "agent_thought_chunk", {
                content: { type: "text", text: "Planning steps..." },
            });
            p.upd(st.sid, "tool_call", tc1);
        },
        chain: [["perm-1", tc1, opts1]],
        onChainDone: (p, st) => {
            p.tcu(st.sid, "tc-1", { status: "completed", rawOutput: "# Project README" });
            p.msg(st.sid, "README reviewed.");
            p.reply(st.promptId, {
                stopReason: "end_turn",
                usage: { inputTokens: 88, outputTokens: 22 },
            });
        },
    });
    const { res, events, approvals } = await runAcp(spawner, {
        mcpBridge: {
            ...BASE_MCP,
            bearerToken: "acp-bridge-token",
            headers: { "X-Scope": "thread-acp-1" },
        },
    });
    const { promptCacheExpiresAt: resExp, ...resUsage } = res.tokenUsage ?? {};
    ok(resExp && Number.isFinite(Date.parse(resExp)));
    deq(
        [res.status, res.externalSessionId, res.assistantText, resUsage],
        ["completed", "acp-sess-101", "README reviewed.", { inputTokens: 88, outputTokens: 22 }],
    );
    deq(methods(calls), ["initialize", "session/new", "session/prompt"]);
    const expHeaders = [
        hdr("X-Scope", "thread-acp-1"),
        hdr("x-harness-tool-exposure", "deferred-proxy"),
        hdr("Authorization", "Bearer acp-bridge-token"),
    ];
    deq(calls[1]?.params, {
        cwd: "/tmp/acp-workspace",
        mcpServers: [
            {
                type: "http",
                name: "devshell",
                url: "http://127.0.0.1:4555/mcp",
                headers: expHeaders,
            },
        ],
    });
    deq(
        [approvals.length, approvals[0]?.toolName, outcomes.get("perm-1")],
        [1, "Read README.md", sel("opt-allow-once")],
    );
    ok(events.some((e) => e.type === "external_session" && e.externalSessionId === "acp-sess-101"));
    ok(events.some((e) => e.type === "thinking_delta" && e.delta === "Planning steps..."));
    ok(events.some((e) => e.type === "tool_start" && e.callId === "tc-1"));
    ok(
        events.some(
            (e) => e.type === "tool_end" && e.callId === "tc-1" && e.output === "# Project README",
        ),
    );
    ok(events.some((e) => e.type === "assistant_delta" && e.delta === "README reviewed."));
});

test("AcpDriver uses session/load, sends session/cancel on abort, and aborts pending permission signal without deadlocking", async () => {
    const calls: RpcCall[] = [];
    let cancelParams: Rec | undefined;
    const d1 = mkDriver(
        mockAcp({
            init: initRes({ loadSession: true }),
            calls,
            onMethod: (m, msg, p, st) => {
                if (m !== "session/cancel") return;
                cancelParams = msg.params as Rec;
                p.reply(st.promptId, { stopReason: "cancelled" });
                return true;
            },
            onPrompt: () => true,
        }),
    );
    const p1 = runOn(d1, { thread: mkThread({ externalSessionId: "saved-acp-session" }) });
    await sleep(20);
    await d1.abort("thread-acp-1");
    eq((await p1).res.status, "aborted");
    deq(methods(calls), ["initialize", "session/load", "session/prompt", "session/cancel"]);
    deq(cancelParams, { sessionId: "saved-acp-session" });
    let sig: AbortSignal | undefined;
    const d2 = mkDriver(
        mockAcp({
            sid: "acp-hang-1",
            chain: [["perm-hang-1", { title: "Run shell" }, [opt("allow", "allow_once")]]],
        }),
        { abortGraceMs: 25 },
    );
    const p2 = runOn(d2, {
        requestApproval: (req) => ((sig = req.signal), new Promise<ApprovalDecision>(() => {})),
    });
    await sleep(20);
    eq(sig?.aborted, false);
    await d2.abort("thread-acp-1");
    eq((await p2).res.status, "aborted");
    eq(sig?.aborted, true);
});

test("AcpDriver suppresses historical updates during session/load, warns on unsupported HTTP MCP, guards orphan tool_call_update, and never falls back to reject_*", async () => {
    let loadParams: Rec | undefined;
    const outcomes1 = new Map<string, Rec>();
    const { res, events } = await runAcp(
        mockAcp({
            init: initRes({ loadSession: true, mcpCapabilities: { http: false } }),
            outcomes: outcomes1,
            onMethod: (m, msg, p) => {
                if (m !== "session/load") return;
                loadParams = msg.params as Rec;
                p.msg("saved-acp-session", "OLD REPLAYED TEXT");
                p.reply(msg.id, {});
                return true;
            },
            onPrompt: (_m, p) =>
                p.tcu("saved-acp-session", "orphan-tc-1", {
                    title: "Orphan Tool",
                    status: "completed",
                    rawOutput: "done",
                }),
            chain: [
                [
                    "perm-reject-only",
                    { title: "Edit file" },
                    [opt("opt-reject-only", "reject_once", "Reject")],
                ],
            ],
            onChainDone: (p, st) => {
                p.msg("saved-acp-session", "Current turn text.");
                p.reply(st.promptId, { stopReason: "end_turn" });
            },
        }),
        { thread: mkThread({ externalSessionId: "saved-acp-session" }), mcpBridge: BASE_MCP },
    );
    eq(res.status, "completed");
    eq(res.assistantText, "Current turn text.");
    eq(
        events.some((e) => e.type === "assistant_delta" && e.delta.includes("OLD REPLAYED TEXT")),
        false,
    );
    deq(loadParams?.mcpServers, []);
    ok(hasNotice(events, "warning", "mcpCapabilities.http"));
    deq(outcomes1.get("perm-reject-only"), CANCELLED);
    const sIdx = events.findIndex((e) => e.type === "tool_start" && e.callId === "orphan-tc-1");
    ok(
        sIdx >= 0 &&
            events.findIndex((e) => e.type === "tool_end" && e.callId === "orphan-tc-1") > sIdx,
    );
    const ruleChain: ChainItem[] = [
        [
            "perm-both",
            { title: "Edit file" },
            [opt("once", "allow_once"), opt("always", "allow_always"), opt("deny", "reject_once")],
        ],
        ["perm-once-only", { title: "Run tests" }, allowDeny("once-only", "deny")],
        ["perm-reject-only", { title: "Dangerous op" }, [opt("deny-only", "reject_once")]],
    ];
    for (const decision of ["approve_rule", "approve_project_rule"] as ApprovalDecision[]) {
        const outcomes = new Map<string, Rec>();
        eq(
            (
                await runAcp(mockAcp({ sid: "acp-rule-sess", outcomes, chain: ruleChain }), {
                    requestApproval: async () => decision,
                })
            ).res.status,
            "completed",
        );
        deq(outMap(outcomes, "perm-both perm-once-only perm-reject-only"), [
            sel("always"),
            sel("once-only"),
            CANCELLED,
        ]);
    }
});

test("AcpDriver switches model/mode/reasoningEffort, maps approvalProfile to availableModes, and handles unsupported session/set_model", async () => {
    const calls: RpcCall[] = [];
    let env: NodeJS.ProcessEnv | undefined;
    const sessionNew = {
        models: mkModels("gemini-4-carbon-medium", [
            ["gemini-4-carbon-medium", "Gemini Carbon (Medium)"],
            ["gemini-4-neon-high", "Gemini Neon (High)"],
        ]),
        modes: mkModes("default", ["default", "plan", "accept-edits", "auto"]),
        configOptions: [
            {
                id: "thought_level",
                category: "thought_level",
                currentValue: "medium",
                options: ["low", "medium", "high"].map((value) => ({ value, name: value })),
            },
        ],
    };
    const spawner = mockAcp({
        init: initRes({ loadSession: true }),
        sid: "acp-sess-201",
        calls,
        onSpawn: (_c, _a, e) => (env = e),
        sessionNew,
        onPrompt: (_m, p, st) => p.msg(st.sid, "Configured session ready."),
    });
    const driver = new AcpDriver({
        spawner,
        baseEnv: { PATH: "/usr/bin", OPENAI_API_KEY: "should-strip" },
    });
    const r1 = await runOn(
        driver,
        {
            thread: mkThread({ model: "gemini-4-neon-high" }),
            approvalProfile: "plan",
            reasoningEffort: "high",
        },
        agyInst({ extraEnv: { AGY_ACCOUNT: "work", CUSTOM_FLAG: "1" } }),
    );
    eq(r1.res.status, "completed");
    eq(env?.OPENAI_API_KEY, undefined);
    eq(env?.AGY_ACCOUNT, "work");
    eq(env?.CUSTOM_FLAG, "1");
    deq(methods(calls), [
        "initialize",
        "session/new",
        "session/set_model",
        "session/set_mode",
        "session/set_config_option",
        "session/prompt",
    ]);
    deq(
        calls.slice(2, 5).map((c) => c.params),
        [
            { sessionId: "acp-sess-201", modelId: "gemini-4-neon-high" },
            { sessionId: "acp-sess-201", modeId: "plan" },
            { sessionId: "acp-sess-201", configId: "thought_level", value: "high" },
        ],
    );
    for (const [profile, modes, expectedModeId] of [
        ["workspace-auto", ["default", "accept-edits", "auto"], "accept-edits"],
        ["workspace-auto", ["default", "acceptEdits", "auto"], "acceptEdits"],
        ["full-auto", ["default", "plan", "auto"], "auto"],
        ["supervised", ["ask", "plan", "auto"], "ask"],
    ] as Array<[ApprovalProfile, string[], string]>) {
        let modeParams: Rec | undefined;
        const s2 = mockAcp({
            init: initRes({ promptCapabilities: { image: true } }),
            sid: "acp-mode-sess",
            sessionNew: {
                models: mkModels("model-a", [["model-a"]]),
                modes: mkModes("plan", modes),
            },
            onMethod: (m, msg, p) => {
                if (m === "session/set_model") {
                    p.send({
                        jsonrpc: "2.0",
                        id: msg.id,
                        error: { code: -32601, message: "Method not found" },
                    });
                    return true;
                }
                if (m === "session/set_mode") modeParams = msg.params as Rec;
            },
        });
        const r2 = await runAcp(s2, {
            thread: mkThread({ model: "model-b" }),
            approvalProfile: profile,
        });
        eq(r2.res.status, "completed");
        deq(modeParams, { sessionId: "acp-mode-sess", modeId: expectedModeId });
        ok(hasNotice(r2.events, "warning", "session/set_model"));
    }
});

test("AcpDriver injects project instructions and shared memory on new session only (not duplicated on resumed session)", async () => {
    const prompts: string[] = [];
    const driver = mkDriver(
        mockAcp({
            init: initRes({ loadSession: true }),
            sid: "acp-ctx-sess",
            onPrompt: (msg) => void prompts.push(promptText(msg)),
        }),
    );
    const mem = {
        id: "mem-1",
        scope: "project" as const,
        projectId: "proj-1",
        key: "build-cmd",
        title: "Build Command",
        content: "Always run pnpm build before tests.",
        tags: ["workflow"],
        createdAt: NOW,
        updatedAt: NOW,
    };
    const shared = {
        projectInstructions: "Follow strict TypeScript rules.",
        memorySnippets: [mem],
    };
    eq((await runOn(driver, { inputText: "Fix the bug", ...shared })).res.status, "completed");
    match(prompts[0] ?? "", /## Project Instructions.*Follow strict TypeScript rules\./s);
    match(
        prompts[0] ?? "",
        /## Relevant Memory.*Always run pnpm build before tests\..*Fix the bug$/s,
    );
    eq(
        (
            await runOn(driver, {
                thread: mkThread({ externalSessionId: "acp-ctx-sess" }),
                inputText: "Now run tests",
                ...shared,
            })
        ).res.status,
        "completed",
    );
    eq(prompts[1], "Now run tests");
});

test("AcpDriver passive probe (--version only, strips creds), refreshModels, parseAgyModelsOutput, and probeUsage (TSV + JSON + 429 backoff)", async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const modelsTsv =
        "gemini-4-neon-low\tGemini Neon (Low)\ngemini-4-neon-medium\tGemini Neon (Medium)\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-xhigh\tGemini Neon (XHigh)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\nclaude-opus-5-5-max\tClaude Opus 5.5 (Max)\norchestrator-neon\tOrchestrator (Neon)\n";
    const usageTsv =
        "Gemini Models\tWeekly Limit Remaining\t75%\t2026-12-26T21:47:31Z\nGemini Models\tFive Hour Limit Remaining\t65%\t2026-12-25T16:54:32Z\nClaude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-25T15:43:49Z\nDisabled Pool\tWeekly Limit Remaining\tdisabled\t-\n";
    const responses: Record<string, [out: string, err: string, code: number]> = {
        "opencode --version": ["opencode 1.2.3\n", "", 0],
        "/usr/bin/agy --version": ["1.6.3\n", "", 0],
        "/usr/bin/agy models": [modelsTsv, "", 0],
        "/usr/bin/agy usage --json": ["", "error: unknown flag --json\n", 2],
        "/usr/bin/agy usage": [usageTsv, "", 0],
        "agy usage --json": ["", "HTTP 429 Too Many Requests; Retry-After: 120\n", 1],
    };
    const driver = new AcpDriver({
        spawner: (cmd, args, options) => {
            calls.push({ cmd, args, env: options.env });
            const p = new FakeProcess();
            queueMicrotask(() => {
                const [out, err, code] = responses[`${cmd} ${args.join(" ")}`] ?? ["", "", 1];
                if (out) p.stdout.write(out);
                if (err) p.stderr.write(err);
                p.finish(code);
            });
            return p;
        },
        baseEnv: {
            PATH: "/usr/bin",
            GEMINI_API_KEY: "ambient-gemini",
            OPENAI_API_KEY: "ambient-openai",
        },
    });
    const hGeneric = await driver.probe(mkInst());
    deq(
        [hGeneric.available, hGeneric.version, calls[0]?.cmd, calls[0]?.args],
        [true, "opencode 1.2.3", "opencode", ["--version"]],
    );
    deq([calls[0]?.env?.GEMINI_API_KEY, calls[0]?.env?.OPENAI_API_KEY], [undefined, undefined]);
    eq((await driver.probe(mkInst({ command: undefined }))).available, false);
    const inst = agyInst({
        command: "/usr/bin/agy",
        models: ["custom-fallback-low"],
        extraEnv: { AGY_ACCOUNT: "personal" },
    });
    const h = await driver.probe(inst);
    deq(
        [h.available, h.installed, h.status, h.version, calls.length, calls[1]?.args],
        [true, true, "ready", "1.6.3", 2, ["--version"]],
    );
    deq([h.modes, h.reasoningLevels, h.models], [AGY_MODES, ALL_EFFORTS, ["custom-fallback-low"]]);
    deq(h.modelDescriptors, [{ id: "custom-fallback-low", defaultEffort: "low" }]);
    deq([calls[1]?.env?.GEMINI_API_KEY, calls[1]?.env?.AGY_ACCOUNT], [undefined, "personal"]);
    deq(await driver.refreshModels(inst), [
        md("gemini-4-neon", "Gemini Neon", 1_000_000, {
            reasoningLevels: ["low", "medium", "high", "xhigh"],
            defaultEffort: "high",
            isDefault: true,
        }),
        md("claude-opus-5-5", "Claude Opus 5.5", 200_000, {
            reasoningLevels: ["high", "max"],
            defaultEffort: "high",
        }),
        md("orchestrator-neon", "Orchestrator (Neon)", 200_000),
        { id: "custom-fallback-low", defaultEffort: "low" },
    ]);
    deq(calls[2]?.args, ["models"]);
    const usage = await driver.probeUsage(inst);
    deq(
        calls.slice(3, 5).map((c) => c.args),
        [["usage", "--json"], ["usage"]],
    );
    eq(usage.source, "active_probe");
    deq(
        usage.windows.map((w) => [w.kind, w.usedPercent, w.remainingPercent, w.resetsAt]),
        [
            ["weekly", 25, 75, "2026-12-26T21:47:31Z"],
            ["session", 35, 65, "2026-12-25T16:54:32Z"],
            ["weekly", 100, 0, "2026-12-25T15:43:49Z"],
        ],
    );
    deq(
        [(await driver.probeUsage(mkInst({ command: "opencode" }))).unsupported, calls.length],
        [true, 5],
    );
    const rl = await driver.probeUsage(mkInst({ command: "agy" }));
    deq([calls[5]?.args, calls.length, rl.unsupported], [["usage", "--json"], 6, undefined]);
    match(rl.message ?? "", /429/u);
    ok(rl.backoffUntil);
    eq(Date.parse(rl.backoffUntil) - Date.parse(rl.checkedAt), 120_000);
    for (const [m, w] of [
        ["gemini-4-neon", 1_000_000],
        ["claude-opus-5-5", 200_000],
        ["gpt-5.4", 400_000],
        ["orchestrator-neon", 200_000],
    ] as const)
        eq(inferAgyModelContextWindow(m), w);
    deq(
        parseAgyModelsOutput(
            "\rFetching available models...\rgemini-4-carbon-low   Gemini Carbon (Low)\n",
        ),
        [
            md("gemini-4-carbon-low", "Gemini Carbon (Low)", 1_000_000, {
                defaultEffort: "low",
                reasoningLevels: ["low"],
                isDefault: true,
            }),
        ],
    );
    const expModels = parseAgyModelsOutput(
        "claude-opus-5-5-high\tClaude Opus 5.5 (High)\nclaude-opus-5-5-max\tClaude Opus 5.5 (Max)\ngpt-5.4-medium\tGPT-5.4 (Medium)\ngpt-5.4-high\tGPT-5.4 (High) (default)\ngemini-4-neon-medium\tGemini Neon (Medium)\ngemini-4-neon-high\tGemini Neon (High)",
    );
    deq(
        expModels.map((m) => [m.id, m.label, m.contextWindow, m.supportsVision, m.isDefault]),
        [
            ["claude-opus-5-5", "Claude Opus 5.5", 200_000, true, undefined],
            ["gpt-5.4", "GPT-5.4", 400_000, true, true],
            ["gemini-4-neon", "Gemini Neon", 1_000_000, true, undefined],
        ],
    );
    const noMark = parseAgyModelsOutput(
        "claude-sonnet-4-5\tClaude Sonnet 4.5\ngpt-5.4\tGPT-5.4\ngemini-4-neon-high\tGemini Neon (High)",
    );
    deq(
        noMark.map((m) => [m.id, m.contextWindow, m.isDefault]),
        [
            ["claude-sonnet-4-5", 200_000, true],
            ["gpt-5.4", 400_000, undefined],
            ["gemini-4-neon-high", 1_000_000, undefined],
        ],
    );
    const parsedU = parseAgyUsageOutput(
        "Gemini Models\tFive Hour Limit Remaining\t80%\t2026-12-25T18:00:00Z\n",
        "2026-12-25T15:00:00Z",
    );
    deq(
        [parsedU.checkedAt, parsedU.windows[0]?.usedPercent, parsedU.windows[0]?.remainingPercent],
        ["2026-12-25T15:00:00Z", 20, 80],
    );
    const checkedAt = "2026-12-25T18:00:00.000Z";
    const bkt = (id: string, window: string, remaining_fraction: number, reset_time: string) => ({
        id,
        window,
        remaining_fraction,
        reset_time,
    });
    const usageJson = (groups: unknown[], email?: string) =>
        JSON.stringify({
            status: "SUCCESS",
            command: { name: "usage", data: { ...(email ? { email } : {}), groups } },
        });
    const g1 = {
        name: "Gemini Models",
        buckets: [
            bkt("gemini-5h", "5h", 0.6, "2026-12-25T22:00:00Z"),
            bkt("gemini-weekly-untouched", "weekly", 1.0, "1970-01-01T00:00:00Z"),
        ],
    };
    const g2 = {
        name: "Claude and GPT models",
        buckets: [bkt("3p-weekly", "weekly", 0.25, "2026-12-30T00:00:00Z")],
    };
    const parsedJ = parseAgyUsageJsonOutput(usageJson([g1, g2], "dev@example.com"), checkedAt);
    eq(parsedJ?.accountEmail, "dev@example.com");
    deq(
        parsedJ?.windows.map((w) => [w.id, w.kind, w.usedPercent, w.remainingPercent]),
        [
            ["gemini-5h", "session", 40, 60],
            ["3p-weekly", "weekly", 75, 25],
        ],
    );
    const managed = parseAgyUsageJsonOutput(
        usageJson([
            {
                name: "Workspace",
                description: "Please contact your administrator for usage details.",
                buckets: [],
            },
        ]),
        checkedAt,
    );
    deq([managed?.unsupported, managed?.windows.length], [true, 0]);
});

test("AcpDriver emits driver_metadata_discovered, available_commands, current_mode_update, wires image/text attachments, and enforces resetting idle timeout", async (t) => {
    const imgDir = await mkTmp(t, "devshell-acp-attach-");
    const imgPath = join(imgDir, "shot.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await writeFile(imgPath, pngBytes);
    let promptBlocks: unknown;
    let setModelId: string | undefined;
    const sessionNew = {
        models: mkModels("gemini-4-neon-medium", [
            ["gemini-4-neon-medium", "Gemini Neon (Medium)"],
            ["gemini-4-neon-xhigh", "Gemini Neon (XHigh)"],
        ]),
        modes: mkModes("plan", ["plan", "accept-edits", "auto"]),
    };
    const cfgOpts = [
        {
            id: "model",
            category: "model",
            options: [
                { value: "model-alpha-high", name: "Alpha (High)" },
                { value: "model-alpha-max", name: "Alpha (Max)" },
            ],
        },
    ];
    const cmds = [
        { name: "/plan", description: "Create a plan", input: { hint: "<goal>" } },
        { name: "/review", description: "Review code" },
    ];
    const spawner = mockAcp({
        init: initRes({ promptCapabilities: { image: true } }),
        sid: "acp-meta-sess",
        sessionNew,
        onMethod: (m, msg) => {
            if (m === "session/set_model")
                setModelId = (msg.params as { modelId?: string })?.modelId;
        },
        onPrompt: (msg, p, st) => {
            promptBlocks = (msg.params as { prompt?: unknown })?.prompt;
            p.upd(st.sid, "config_option_update", { configOptions: cfgOpts });
            p.upd(st.sid, "available_commands_update", { availableCommands: cmds });
            p.upd(st.sid, "current_mode_update", { currentModeId: "auto" });
        },
    });
    const atts = [
        att("att-1", "readme.md", "text/markdown", 50, { path: "/tmp/readme.md" }),
        att("att-2", "inline.png", "image/png", 16, {
            previewDataUrl: "data:image/png;base64,aGVsbG8=",
        }),
        att("att-3", "shot.png", "image/png", pngBytes.length, { path: imgPath }),
    ];
    const { res, events } = await runAcp(spawner, {
        thread: mkThread({ model: "gemini-4-neon" }),
        reasoningEffort: "xhigh",
        attachments: atts,
    });
    eq(res.status, "completed");
    eq(setModelId, "gemini-4-neon-xhigh");
    const expectedCmds = [
        { name: "plan", description: "Create a plan", source: "provider", argumentHint: "<goal>" },
        { name: "review", description: "Review code", source: "provider" },
    ];
    deq(evOf(events, "available_commands")[0]?.commands, expectedCmds);
    ok(hasNotice(events, "info", 'mode switched to "auto"'));
    const disc = evOf(events, "driver_metadata_discovered");
    eq(disc.length, 3);
    deq(disc[0]?.models, [
        {
            id: "gemini-4-neon",
            label: "Gemini Neon",
            reasoningLevels: ["medium", "xhigh"],
            defaultEffort: "medium",
            isDefault: true,
            supportsVision: true,
        },
    ]);
    deq(disc[0]?.modes, ["plan", "workspace-auto", "full-auto"]);
    deq(disc[1]?.models, [
        {
            id: "model-alpha",
            label: "Alpha",
            reasoningLevels: ["high", "max"],
            defaultEffort: "high",
            isDefault: true,
            supportsVision: true,
        },
    ]);
    deq(disc[2]?.commands, expectedCmds);
    const blocks = promptBlocks as Rec[];
    deq([blocks.length, blocks[0]?.type, blocks[1]?.type], [4, "text", "text"]);
    match(String(blocks[1]?.text ?? ""), /readme\.md/);
    deq(blocks.slice(2), [
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        { type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" },
    ]);
    let noImgBlocks: unknown;
    const rNoImg = await runAcp(
        mockAcp({
            init: initRes({ promptCapabilities: { image: false } }),
            sid: "no-img-1",
            onPrompt: (msg) => void (noImgBlocks = (msg.params as { prompt?: unknown })?.prompt),
        }),
        {
            attachments: [
                att("img-1", "diagram.png", "image/png", 16, {
                    path: "/tmp/diagram.png",
                    previewDataUrl: "data:image/png;base64,aGVsbG8=",
                }),
            ],
        },
    );
    eq(rNoImg.res.status, "completed");
    const nb = noImgBlocks as Rec[];
    eq(nb[1]?.type, "text");
    match(String(nb[1]?.text ?? ""), /path=\/tmp\/diagram\.png/u);
    const { res: slowRes } = await runAcp(
        mockAcp({
            sid: "slow-1",
            onPrompt: (_m, p, st) => {
                setTimeout(() => p.msg(st.sid, "tick1"), 30);
                setTimeout(() => p.msg(st.sid, "tick2"), 60);
                return true;
            },
        }),
        {},
        mkInst(),
        { promptIdleTimeoutMs: 55, abortGraceMs: 15 },
    );
    eq(slowRes.status, "failed");
    match(slowRes.error ?? "", /idle timed out/u);
    eq(slowRes.assistantText, "tick1tick2");
});

test("Real agy acp initialize smoke test (skipped if agy is not on PATH)", async (t) => {
    const agyPath = findBin("agy");
    if (!agyPath) return t.skip("agy binary not found on PATH");
    const child = spawn(agyPath, ["acp"], { stdio: ["pipe", "pipe", "pipe"] });
    ok(child.stdin && child.stdout);
    const rpc = new StdioJsonRpcClient(child.stdin, child.stdout, 10_000);
    t.after(() => {
        rpc.close();
        terminateChildProcess(child, 1_000);
    });
    const init = await rpc.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "portable-devshell-harness", version: "0.1.0" },
    });
    ok(isRecord(init));
    eq(init.protocolVersion, ACP_PROTOCOL_VERSION);
    ok(isRecord(init.agentInfo) && typeof init.agentInfo.name === "string" && init.agentInfo.name);
    const caps = isRecord(init.agentCapabilities) ? init.agentCapabilities : undefined;
    deq(
        [caps?.loadSession, isRecord(caps?.mcpCapabilities) && caps.mcpCapabilities.http],
        [true, true],
    );
    const h = await new AcpDriver({ probeTimeoutMs: 3_000, abortGraceMs: 1_000 }).probe(
        agyInst({
            id: "agy-smoke",
            name: "Antigravity CLI",
            command: agyPath,
            models: ["gemini-4-neon-high"],
        }),
    );
    ok(h.available && h.version && h.modelDescriptors?.length);
    deq([h.modes, h.reasoningLevels], [AGY_MODES, ALL_EFFORTS]);
});

test("AcpDriver auto-prepends acp arg for agy, sends unadvertised HTTP MCP + _meta.antigravity on session/new and session/resume, and enforces capabilityBoundary devshell-strict", async () => {
    const spawnedArgs: Array<readonly string[]> = [];
    const sc: RpcCall[] = [];
    const promptTexts: string[] = [];
    const modelOpt = {
        id: "model",
        category: "model",
        currentValue: "gemini-4-neon",
        options: [
            { value: "gemini-4-neon", name: "Gemini Neon" },
            { value: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
        ],
    };
    const agyCaps = {
        loadSession: true,
        sessionCapabilities: { resume: {} },
        _meta: { antigravity: { systemPrompt: { append: true } } },
    };
    const driver = mkDriver(
        mockAcp({
            init: agyInit(agyCaps, { agentInfo: { name: "antigravity", version: "1.5.30" } }),
            sid: "agy-sess-1",
            sessionNew: { configOptions: [modelOpt] },
            onSpawn: (_c, a) => spawnedArgs.push([...a]),
            onMethod: (m, msg) => {
                if (["session/new", "session/resume", "session/set_config_option"].includes(m))
                    sc.push({ method: m, params: msg.params as Rec });
            },
            onPrompt: (msg) => void promptTexts.push(promptText(msg)),
        }),
    );
    const boundary = {
        executionMode: "devshell-strict" as const,
        workspaceScope: "project-root" as const,
        canSpawn: false,
        maxDepth: 0,
    };
    const { res: strictRes } = await runOn(
        driver,
        { thread: mkThread({ executionMode: "local-hybrid" }), capabilityBoundary: boundary },
        mkInst({ command: "opencode" }),
    );
    eq(strictRes.status, "failed");
    match(strictRes.error ?? "", /devshell-strict/u);
    eq(spawnedArgs.length, 0);
    const inst = agyInst({ command: "/usr/local/bin/agy", args: ["--log-file", "/tmp/agy.log"] });
    const checkSc = (idx: number, method: string, pat: RegExp, modelVal: string) => {
        const meta = sc[idx]?.params._meta as AgyMeta;
        eq(sc[idx]?.method, method);
        eq((sc[idx]?.params.mcpServers as unknown[])?.length, 1);
        deq(meta?.antigravity?.eagerMcpServers, ["devshell"]);
        match(meta?.antigravity?.systemPrompt?.append ?? "", pat);
        deq(sc[idx + 1], {
            method: "session/set_config_option",
            params: { sessionId: "agy-sess-1", configId: "model", value: modelVal },
        });
    };
    const t1 = await runOn(
        driver,
        {
            thread: mkThread({ model: "gemini-4-neon" }),
            reasoningEffort: "xhigh",
            projectInstructions: "Use strict types.",
            mcpBridge: { ...BASE_MCP, bearerToken: "agy-tok", exposureMode: "eager" },
        },
        inst,
    );
    eq(t1.res.status, "completed");
    deq(spawnedArgs[0], ["acp", "--log-file", "/tmp/agy.log"]);
    eq(
        t1.events.some((e) => e.type === "notice" && e.text.includes("mcpCapabilities.http")),
        false,
    );
    eq(promptTexts[0], "Inspect project files");
    checkSc(0, "session/new", /Use strict types\./u, "gemini-4-neon-xhigh");
    const t2 = await runOn(
        driver,
        {
            thread: mkThread({ externalSessionId: "agy-sess-1", model: "gemini-4-neon" }),
            projectInstructions: "Use strict types.",
            mcpBridge: { ...BASE_MCP, bearerToken: "agy-tok", exposureMode: "deferred-proxy" },
        },
        inst,
    );
    eq(t2.res.status, "completed");
    checkSc(2, "session/resume", /Use strict types\..*tool_search/su, "gemini-4-neon");
});

test("AcpDriver enforces agy client-side permission policy and handles authenticate, steer, interaction_*, elicitation/create, item rotation, and unknown-kind options", async (t) => {
    const wsDir = await mkTmp(t, "devshell-agy-policy-");
    const outDir = await mkTmp(t, "devshell-agy-outside-");
    const calls: RpcCall[] = [];
    const outcomes = new Map<string, Rec>();
    let primaryPromptId: string | number | undefined;
    let steered = false;
    const mcpTc = tcObj("tc-mcp-1", "Run mcp_devshell_ds_bash_run?", {
        kind: "other",
        rawInput: { command: "ls" },
    });
    const chain: ChainItem[] = [
        ["perm-mcp", mcpTc, allowDeny("allow-mcp", "deny-mcp")],
        pi("perm-edit-in", "tc-edit-in", "Run edit_file?", [opt("allow-edit-in", "allow_once")], {
            kind: "edit",
            rawInput: { path: join(wsDir, "a.ts") },
        }),
        pi(
            "perm-edit-out",
            "tc-edit-out",
            "Run edit_file?",
            allowDeny("allow-edit-out", "deny-edit-out"),
            { kind: "edit", rawInput: { path: join(outDir, "secret.txt") } },
        ),
        pi(
            "perm-unknown-kind",
            "tc-exec",
            "Running run_command",
            [opt("mystery-deny", undefined, "Deny")],
            { kind: "execute", rawInput: { CommandLine: "echo hi" } },
        ),
        pi("perm-interaction", "interaction_42", "Which framework?", [
            opt("opt-1", undefined, "React"),
            opt("opt-2", undefined, "Vue"),
        ]),
        elicit("elicit-1", "Answer 1 question", { q1: { title: "Target environment?" } }),
    ];
    const polInit = agyInit(
        { loadSession: true },
        {
            agentInfo: { name: "antigravity", version: "1.5.30" },
            authMethods: [{ id: "oauth-personal", type: "agent" }],
        },
    );
    const driver = mkDriver(
        mockAcp({
            init: polInit,
            sid: "agy-pol-1",
            sessionNew: { modes: mkModes("default", ["default", "plan", "auto"]) },
            calls,
            outcomes,
            chain,
            onChainDone: (p) =>
                p.tcu("agy-pol-1", "tc-mcp-1", { status: "completed", rawOutput: "ok" }),
            onPrompt: (msg, p, st) => {
                if (primaryPromptId === undefined) {
                    primaryPromptId = msg.id as string | number;
                    p.msg(st.sid, "Before tool. ");
                    p.upd(st.sid, "tool_call", mcpTc);
                    return false;
                }
                steered = true;
                p.msg(st.sid, "After steer.");
                p.reply(msg.id, { stopReason: "end_turn" });
                p.reply(primaryPromptId, { stopReason: "end_turn" });
                return true;
            },
        }),
    );
    const runP = runOn(
        driver,
        {
            thread: mkThread({ target: { instance: "local", path: wsDir } }),
            approvalProfile: "workspace-auto",
            mcpBridge: BASE_MCP,
        },
        agyInst(),
    );
    for (let i = 0; i < 40 && !outcomes.has("elicit-1"); i += 1) await sleep(10);
    deq(outcomes.get("elicit-1"), { action: "cancel" });
    eq(await driver.steer("thread-acp-1", "Please also summarize."), true);
    const { res, events, approvals } = await runP;
    eq(res.status, "completed");
    eq(steered, true);
    const mList = methods(calls);
    ok(mList.includes("authenticate") && !mList.includes("session/set_mode"));
    deq(outMap(outcomes, "perm-mcp perm-edit-in perm-unknown-kind perm-interaction"), [
        sel("allow-mcp"),
        sel("allow-edit-in"),
        CANCELLED,
        CANCELLED,
    ]);
    deq(
        approvals.map((a) => a.toolName),
        ["edit_file", "run_command"],
    );
    const ts = evOf(events, "tool_start").find((e) => e.callId === "tc-mcp-1");
    eq(ts?.toolName, "mcp__devshell__ds_bash_run");
    eq(ts?.source, "bridge");
    deq(
        evOf(events, "assistant_delta").map((e) => e.itemId),
        ["turn-acp-1:assistant", "turn-acp-1:assistant:1"],
    );
});

test("agy devshell-strict writes managed agent file (with/without search_web), passes --agent, and denies non-bridge/non-helper permissions", async (t) => {
    const tempHome = await mkTmp(t, "devshell-agy-strict-home-");
    eq(await ensureManagedAgyStrictAgent(true, tempHome), "devshell-strict");
    const withWebPath = join(tempHome, ".gemini", "config", "agents", "devshell-strict.md");
    assertAll(await readFile(withWebPath, "utf8"), [
        /name: devshell-strict/u,
        /excludeDefaultComponents: true/u,
        / {2}- search_web/u,
        /ds_file_read/u,
        /ds_bash_run/u,
        /devshell-harness/u,
    ]);
    eq((await stat(withWebPath)).mode & 0o777, 0o600);
    eq(await ensureManagedAgyStrictAgent(false, tempHome), "devshell-strict-noweb");
    const noWebPath = join(tempHome, ".gemini", "config", "agents", "devshell-strict-noweb.md");
    assertAll(await readFile(noWebPath, "utf8"), [/name: devshell-strict-noweb/u], [/search_web/u]);
    eq((await stat(noWebPath)).mode & 0o777, 0o600);
    const spawnedArgs: Array<readonly string[]> = [];
    let strictNewParams: Rec | undefined;
    const outcomes = new Map<string, Rec>();
    const ad = (k: string) => allowDeny(`allow-${k}`, `deny-${k}`);
    const chain: ChainItem[] = [
        pi("perm-builtin", "tc-shell", "Running run_command", ad("sh"), {
            kind: "execute",
            rawInput: { CommandLine: "rm -rf /tmp/x" },
        }),
        pi("perm-web", "tc-web", "Run search_web?", ad("web"), { rawInput: { query: "test" } }),
        pi("perm-helper", "tc-focus", "Run update_focus?", ad("focus"), {
            rawInput: { focus: "Testing" },
        }),
        pi("perm-bridge", "tc-ds", "Run mcp_devshell_tool_search?", ad("ds"), {
            rawInput: { query: "bash" },
        }),
    ];
    const spawner = mockAcp({
        init: agyInit(),
        sid: "agy-strict-sess-1",
        outcomes,
        chain,
        onSpawn: (_c, a) => spawnedArgs.push([...a]),
        onMethod: (m, msg) => {
            if (m === "session/new") strictNewParams = msg.params as Rec;
        },
    });
    const baseEnv = { PATH: "/usr/bin", HOME: tempHome };
    const strictThread = mkThread({ executionMode: "devshell-strict" });
    const r1 = await runAcp(
        spawner,
        {
            thread: strictThread,
            approvalProfile: "full-auto",
            strictKeepWebSearch: false,
            mcpBridge: { ...BASE_MCP, bearerToken: "strict-tok", exposureMode: "deferred-proxy" },
        },
        agyInst(),
        { baseEnv },
    );
    eq(r1.res.status, "completed");
    deq(spawnedArgs[0], ["acp", "--agent", "devshell-strict-noweb"]);
    eq(r1.approvals.length, 0);
    const meta = strictNewParams?._meta as AgyMeta;
    deq(meta?.antigravity?.eagerMcpServers, ["devshell"]);
    match(
        meta?.antigravity?.systemPrompt?.append ?? "",
        /Local filesystem and shell built-in tools are intentionally disabled/u,
    );
    deq(
        outMap(outcomes, "perm-builtin perm-web perm-helper perm-bridge"),
        ["deny-sh", "deny-web", "allow-focus", "allow-ds"].map(sel),
    );
    const r2 = await runAcp(
        mockAcp({
            init: agyInit(),
            sid: "agy-strict-sess-2",
            onSpawn: (_c, a) => spawnedArgs.push([...a]),
        }),
        { thread: strictThread },
        agyInst({ args: ["acp", "--agent", "custom-agent"] }),
        { baseEnv },
    );
    eq(r2.res.status, "completed");
    deq(spawnedArgs[1], ["acp", "--agent", "custom-agent"]);
    await cleanupManagedAgyStrictAgents(tempHome);
    await assert.rejects(() => stat(withWebPath), /ENOENT/u);
    await assert.rejects(() => stat(noWebPath), /ENOENT/u);
    await cleanupManagedAgyStrictAgents(tempHome);
});

test("buildAcpMcpServers includes x-harness-tool-exposure header and unified devshell_context adapts across modes", async () => {
    const chk = (ov: Partial<DriverMcpInjection>, k: string, v: string, tok: string) =>
        deq(buildAcpMcpServers({ ...BASE_MCP, bearerToken: tok, ...ov })[0]?.headers, [
            hdr(k, v),
            hdr("Authorization", `Bearer ${tok}`),
        ]);
    chk({}, "x-harness-tool-exposure", "deferred-proxy", "tok-1");
    chk({ exposureMode: "eager" }, "x-harness-tool-exposure", "eager", "tok-2");
    chk(
        { exposureMode: "eager", headers: { "X-Harness-Tool-Exposure": "deferred" } },
        "X-Harness-Tool-Exposure",
        "deferred",
        "tok-3",
    );
    const sessionNews: Rec[] = [];
    const ctxInit = agyInit({
        mcpCapabilities: { http: true },
        _meta: { antigravity: { systemPrompt: { append: true } } },
    });
    const driver = mkDriver(
        mockAcp({
            init: ctxInit,
            sid: (n) => `ctx-sess-${n}`,
            onMethod: (m, msg) => {
                if (m === "session/new") sessionNews.push(msg.params as Rec);
            },
        }),
    );
    const runMode = async (ov: Partial<DriverTurnContext>) => {
        eq((await runOn(driver, ov, agyInst())).res.status, "completed");
        return sessionNews.at(-1)!;
    };
    const envs = [{ instance: "gpu-box", workspace: "/work" }, { instance: "staging" }];
    const dis = await runMode({
        thread: mkThread({ id: "t-disabled", executionMode: "devshell-disabled" }),
        projectInstructions: "Plain project instructions only.",
        attachedEnvironments: envs,
        enableProgrammaticToolCalling: true,
        mcpBridge: { ...BASE_MCP, exposureMode: "eager" },
    });
    const dMeta = dis._meta as AgyMeta;
    deq(dis.mcpServers, []);
    eq(dMeta?.antigravity?.eagerMcpServers, undefined);
    assertAll(
        dMeta?.antigravity?.systemPrompt?.append ?? "",
        [/Plain project instructions only\./u],
        [/Attached Environments|<devshell_context>|ds_code_eval|tool_search/u],
    );
    const disEmpty = await runMode({
        thread: mkThread({ id: "t-disabled-empty", executionMode: "devshell-disabled" }),
        attachedEnvironments: [envs[0]],
        mcpBridge: { ...BASE_MCP, exposureMode: "eager" },
    });
    eq(disEmpty._meta, undefined);
    const hybrid = await runMode({
        thread: mkThread({ id: "t-hybrid", executionMode: "local-hybrid" }),
        projectInstructions: "Be concise.",
        attachedEnvironments: envs,
        enableProgrammaticToolCalling: true,
        mcpBridge: { ...BASE_MCP, serverName: "devshell-harness", exposureMode: "deferred-proxy" },
    });
    const hMeta = hybrid._meta as AgyMeta;
    deq(hMeta?.antigravity?.eagerMcpServers, ["devshell-harness"]);
    assertAll(hMeta?.antigravity?.systemPrompt?.append ?? "", [
        /Prefer native built-in tools/u,
        /## Attached Environments/u,
        /`gpu-box`: workspace=\/work/u,
        /`staging`/u,
        /tool_search/u,
        /ds_code_eval/u,
    ]);
    const defOnly = await runMode({
        thread: mkThread({ id: "t-deferred", executionMode: "local-hybrid" }),
        mcpBridge: { ...BASE_MCP, serverName: "devshell-harness", exposureMode: "deferred" },
    });
    eq((defOnly._meta as AgyMeta)?.antigravity?.eagerMcpServers, undefined);
    await driver.dispose();
});

test("extractAcpToolIdentity and session/update enrich invoke_subagent and swarm summaries", async () => {
    const idCases: Array<[Parameters<typeof extractAcpToolIdentity>[0], string, string]> = [
        [
            {
                title: "Running invoke_subagent",
                rawInput: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Scan" },
            },
            "invoke_subagent",
            "Subagent: Codebase Researcher",
        ],
        [
            { toolName: "invoke_subagent", rawInput: { TypeName: "browser" } },
            "invoke_subagent",
            "Subagent: browser",
        ],
        [
            {
                title: "Run swarm?",
                rawInput: { action: "add", name: "worker-1", brief: "Fix tests" },
            },
            "swarm",
            "Swarm add: worker-1",
        ],
        [{ toolName: "swarm", rawInput: { action: "status" } }, "swarm", "Swarm status"],
    ];
    for (const [inp, n, s] of idCases) {
        const id = extractAcpToolIdentity(inp);
        deq([id.toolName, id.summary], [n, s]);
    }
    const subTc = tcObj("tc-sub-1", "Running invoke_subagent", {
        rawInput: { Role: "Security Auditor", TypeName: "research" },
    });
    const spawner = mockAcp({
        sid: "subagent-sess-1",
        onPrompt: (_m, p, st) => p.upd(st.sid, "tool_call", subTc),
        chain: [
            pi("perm-swarm", "tc-swarm-1", "Run swarm?", [opt("allow-1", "allow_once")], {
                rawInput: { action: "add", name: "reviewer" },
            }),
        ],
    });
    const { res, events, approvals } = await runAcp(spawner, {}, agyInst());
    const sub = evOf(events, "tool_start").find((e) => e.callId === "tc-sub-1");
    deq(
        [res.status, sub?.toolName, isRecord(sub?.input) ? sub.input.agent : undefined],
        ["completed", "invoke_subagent", "Subagent: Security Auditor"],
    );
    deq(
        [approvals.length, approvals[0]?.toolName, approvals[0]?.summary],
        [1, "swarm", "Swarm add: reviewer"],
    );
});

test("AcpDriver WarmProcessPool reuses live process on same thread, evicts on executionMode change, and closes on dispose", async (t) => {
    const tempHome = await mkTmp(t, "devshell-acp-warm-home-");
    const procs: FakeProcess[] = [];
    const methodsByProc: Array<string[]> = [];
    const driver = new AcpDriver({
        spawner: mockAcp({
            init: agyInit({ loadSession: true, sessionCapabilities: { resume: {} } }),
            sid: (n) => `warm-sess-${n}`,
            onSpawn: (_c, _a, _e, proc) => {
                procs.push(proc);
                methodsByProc.push([]);
            },
            onMethod: (m, _msg, _p, st) => void methodsByProc[st.spawnIndex - 1]?.push(m),
            onPrompt: (msg, p, st) => p.msg(st.sid, `reply:${promptText(msg)}`),
        }),
        baseEnv: { PATH: "/usr/bin", HOME: tempHome },
        warmProcessIdleTtlMs: 60_000,
    });
    const warm = (turnId: string, inputText: string, ov: Partial<ThreadRecord> = {}) =>
        runOn(
            driver,
            {
                thread: mkThread({ id: "thread-warm-1", executionMode: "local-hybrid", ...ov }),
                turnId,
                inputText,
            },
            agyInst(),
        );
    const r1 = await warm("turn-1", "first");
    deq(
        [r1.res.status, r1.res.externalSessionId, procs.length, procs[0]?.killed],
        ["completed", "warm-sess-1", 1, false],
    );
    const r2 = await warm("turn-2", "second", { externalSessionId: "warm-sess-1" });
    deq([r2.res.status, r2.res.assistantText, procs.length], ["completed", "reply:second", 1]);
    deq(methodsByProc[0], ["initialize", "session/new", "session/prompt", "session/prompt"]);
    ok(r2.events.some((e) => e.type === "startup_phase" && e.phase === "reusing_acp"));
    const r3 = await warm("turn-3", "third", {
        executionMode: "devshell-strict",
        externalSessionId: "warm-sess-1",
    });
    deq(
        [r3.res.status, procs.length, procs[0]?.killed, procs[1]?.killed],
        ["completed", 2, true, false],
    );
    // Clearing externalSessionId (e.g. portable handoff / session reset) must close the stale warm handle and start fresh
    const r4 = await warm("turn-4", "fresh after handoff", {
        executionMode: "devshell-strict",
        externalSessionId: undefined,
    });
    deq(
        [r4.res.status, r4.res.externalSessionId, procs.length, procs[1]?.killed, procs[2]?.killed],
        ["completed", "warm-sess-3", 3, true, false],
    );
    deq(methodsByProc[2], ["initialize", "session/new", "session/prompt"]);
    ok(!r4.events.some((e) => e.type === "startup_phase" && e.phase === "reusing_acp"));
    await driver.dispose();
    eq(procs[2]?.killed, true);
});

test("AcpDriver routes ask_question (interaction_*) and elicitation/create through context.requestUserInput and handles mid-turn token_usage updates", async () => {
    const outcomes = new Map<string, Rec>();
    const envSchema = {
        env: {
            title: "Target environment?",
            enum: ["staging", "prod"],
            enumNames: ["Staging", "Production"],
        },
    };
    const chain: ChainItem[] = [
        pi("q-interaction", "interaction_99", "Pick a test runner", [
            opt("opt-node", undefined, "node:test"),
            opt("opt-vitest", undefined, "Vitest"),
        ]),
        pi(
            "q-ask",
            "tc-ask-1",
            "Deploy now?",
            [opt("opt-yes", undefined, "Yes"), opt("opt-no", undefined, "No")],
            { toolName: "ask_question" },
        ),
        elicit("elicit-accept", "Select target environment", envSchema),
        elicit("elicit-cancel", "Optional notes?"),
    ];
    const tok = { inputTokens: 420, outputTokens: 85, cachedTokens: 120 };
    const spawner = mockAcp({
        init: agyInit(),
        sid: "ui-sess-1",
        outcomes,
        chain,
        onPrompt: (_m, p, st) => p.upd(st.sid, "usage_update", { tokenUsage: tok }),
    });
    const received: DriverUserInputRequest[] = [];
    const answers = [
        { cancelled: false, selectedOptionIds: ["opt-vitest"] },
        { cancelled: false, answer: "No" },
        { cancelled: false, selectedOptionIds: ["prod"] },
        { cancelled: true },
    ];
    const { res, events, approvals } = await runAcp(
        spawner,
        { requestUserInput: async (req) => (received.push(req), answers[received.length - 1]!) },
        agyInst(),
        { warmProcessIdleTtlMs: 0 },
    );
    const o = (id: string, label: string) => ({ id, label });
    deq([res.status, approvals.length, received.length], ["completed", 0, 4]);
    deq(received[0]?.source, "driver");
    eq(received[0]?.prompt, "Pick a test runner");
    deq(received[0]?.options, [o("opt-node", "node:test"), o("opt-vitest", "Vitest")]);
    eq(received[1]?.source, "driver");
    eq(received[2]?.source, "driver");
    eq(received[2]?.prompt, "Target environment?");
    eq(received[2]?.header, "Select target environment");
    deq(received[2]?.options, [o("staging", "Staging"), o("prod", "Production")]);
    deq(outMap(outcomes, "q-interaction q-ask elicit-accept elicit-cancel"), [
        sel("opt-vitest"),
        sel("opt-no"),
        { action: "accept", content: { answer: "prod" } },
        { action: "cancel" },
    ]);
    const tokEvs = evOf(events, "token_usage");
    eq(tokEvs.length, 1);
    ok(
        tokEvs[0]?.promptCacheExpiresAt &&
            Number.isFinite(Date.parse(tokEvs[0].promptCacheExpiresAt)),
    );
    deq(
        tokEvs.map(({ promptCacheExpiresAt: _e, ...rest }) => rest),
        [{ type: "token_usage", ...tok }],
    );
    const { promptCacheExpiresAt: tokExp, ...tokRes } = res.tokenUsage ?? {};
    ok(tokExp && Number.isFinite(Date.parse(tokExp)));
    deq(tokRes, tok);
});

test("AcpDriver streams deduplicated incremental tool_progress deltas and emits plan_updated from plan updates and update_steps", async () => {
    const entries = [
        { content: "Read AcpDriver.ts", status: "completed", priority: "high" },
        { content: "Track emitted progress length", status: "in_progress" },
        { content: "Run tests", status: "pending" },
    ];
    const txt = (text: string) => ({ type: "content", content: { type: "text", text } });
    const snapshots = [
        [txt("line 1\n")],
        [txt("line 1\nline 2\n")],
        [txt("line 1\nline 2\n")],
        [txt("line 1\nline 2\n"), { type: "text", text: "line 3" }],
    ];
    const step = (id: string, title: string, status: string) => ({ id, title, status });
    const stepsInput = {
        steps: [
            step("a", "Read AcpDriver.ts", "done"),
            step("b", "Track emitted progress length", "done"),
            step("c", "Run tests", "inProgress"),
        ],
    };
    const bashTc = tcObj("tc-stream-1", "Run ds_bash_run", {
        toolName: "mcp__devshell__ds_bash_run",
        rawInput: { command: "pnpm test" },
    });
    const spawner = mockAcp({
        init: agyInit(),
        sid: "acp-plan-prog-1",
        onPrompt: (_m, p, st) => {
            p.upd(st.sid, "plan", { entries });
            p.upd(st.sid, "tool_call", bashTc);
            for (const content of snapshots)
                p.tcu(st.sid, "tc-stream-1", { status: "in_progress", content });
            p.tcu(st.sid, "tc-stream-1", {
                status: "completed",
                rawOutput: "line 1\nline 2\n\nline 3",
            });
            p.tcu(st.sid, "tc-orphan-prog", {
                title: "Run build",
                status: "in_progress",
                content: [{ type: "text", text: "building...\n" }],
            });
            p.tcu(st.sid, "tc-orphan-prog", {
                status: "completed",
                rawOutput: "building...\ndone\n",
            });
            p.upd(
                st.sid,
                "tool_call",
                tcObj("tc-steps-1", "Running update_steps", { rawInput: stepsInput }),
            );
            p.tcu(st.sid, "tc-steps-1", {
                status: "completed",
                rawInput: stepsInput,
                rawOutput: "Steps updated",
            });
        },
    });
    const { res, events, driver } = await runAcp(spawner, {}, agyInst(), {
        warmProcessIdleTtlMs: 0,
    });
    eq(res.status, "completed");
    const prog = evOf(events, "tool_progress").filter((e) => e.callId === "tc-stream-1");
    deq(
        prog,
        ["line 1\n", "line 2\n", "\nline 3"].map((chunk) => ({
            type: "tool_progress",
            callId: "tc-stream-1",
            chunk,
        })),
    );
    const idxOf = (type: string) =>
        events.findIndex((e) => e.type === type && "callId" in e && e.callId === "tc-orphan-prog");
    const [iStart, iProg, iEnd] = ["tool_start", "tool_progress", "tool_end"].map(idxOf);
    ok(iStart >= 0 && iProg > iStart && iEnd > iProg);
    deq(
        evOf(events, "plan_updated").map((e) => e.steps),
        [
            [
                step("step-1", "Read AcpDriver.ts", "done"),
                step("step-2", "Track emitted progress length", "in_progress"),
                step("step-3", "Run tests", "pending"),
            ],
            [
                step("a", "Read AcpDriver.ts", "done"),
                step("b", "Track emitted progress length", "done"),
                step("c", "Run tests", "in_progress"),
            ],
        ],
    );
    await driver.dispose();
});

test("AcpDriver forkSession uses warm session/fork when advertised and falls back cleanly otherwise", async () => {
    const cases: ReadonlyArray<
        [
            string,
            boolean,
            boolean,
            string | undefined,
            { forked: boolean; externalSessionId?: string },
        ]
    > = [
        [
            "advertised fork succeeds",
            true,
            false,
            undefined,
            { forked: true, externalSessionId: "acp-fork-2" },
        ],
        ["advertised fork RPC error falls back", true, true, undefined, { forked: false }],
        ["unadvertised fork falls back", false, false, undefined, { forked: false }],
        ["fromTurnId falls back", true, false, "turn-1", { forked: false }],
    ];
    for (const [label, adv, failRpc, fromTurnId, expected] of cases) {
        let forkCalls = 0;
        const driver = mkDriver(
            mockAcp({
                init: initRes({ sessionCapabilities: adv ? { fork: {} } : {} }),
                sid: "acp-src-1",
                onMethod: (m, msg, p) => {
                    if (m !== "session/fork") return;
                    forkCalls += 1;
                    if (failRpc)
                        p.send({
                            jsonrpc: "2.0",
                            id: msg.id,
                            error: { code: -32601, message: "not supported" },
                        });
                    else p.reply(msg.id, { sessionId: "acp-fork-2" });
                    return true;
                },
            }),
            { warmProcessIdleTtlMs: 60_000 },
        );
        const inst = mkInst({ id: "acp-fork-test", command: "acp-agent", args: [] });
        const thr = mkThread({ id: "thr-acp-fork", driverInstanceId: inst.id });
        eq(
            (await runOn(driver, { thread: thr, turnId: "t1", inputText: "hi" }, inst)).res
                .externalSessionId,
            "acp-src-1",
            label,
        );
        deq(
            await driver.forkSession(
                inst,
                { ...thr, externalSessionId: "acp-src-1" },
                { ...thr, id: "thr-acp-fork-2" },
                fromTurnId,
            ),
            expected,
            label,
        );
        eq(forkCalls, adv && !fromTurnId ? 1 : 0, label);
        await driver.dispose();
    }
    const cold = mkDriver(() => new FakeProcess());
    const t = mkThread({ id: "thr-cold", runState: "idle", externalSessionId: "acp-cold-sid" });
    deq(await cold.forkSession(mkInst(), t, { ...t, id: "thr-cold-2" }), { forked: false });
    await cold.dispose();
});

test("AcpDriver emits thread_title_updated for session_info_update and session_title_update", async () => {
    const spawner = mockAcp({
        sid: "acp-title-sid",
        onPrompt: (_msg, p, st) => {
            p.upd(st.sid, "session_info_update", { title: "Inspect database migration" });
            p.upd(st.sid, "session_title_update", { title: "Fix migration rollback" });
            p.upd(st.sid, "tool_call", tcObj("tc-1", "Run psql"));
            p.tcu(st.sid, "tc-1", { status: "completed", rawOutput: "ok" });
            p.msg(st.sid, "Done.");
        },
    });
    const { res, events, driver } = await runAcp(spawner, {}, agyInst(), {
        warmProcessIdleTtlMs: 0,
    });
    eq(res.status, "completed");
    deq(
        evOf(events, "thread_title_updated").map((e) => e.title),
        ["Inspect database migration", "Fix migration rollback"],
    );
    await driver.dispose();
});

test("AcpDriver handles ACP usage_update used/size contextWindow reporting and preserves model contextWindow metadata", async () => {
    const spawner = mockAcp({
        sid: "acp-ctx-win-1",
        sessionNew: {
            models: {
                currentModelId: "gemini-4-custom-high",
                availableModels: [
                    {
                        modelId: "gemini-4-custom-high",
                        name: "Gemini Custom (High)",
                        contextWindow: 512000,
                    },
                    {
                        modelId: "gemini-4-custom-low",
                        name: "Gemini Custom (Low)",
                        contextWindow: 512000,
                    },
                ],
            },
        },
        onPrompt: (_msg, p, st) => {
            // Size-only and invalid negative/fractional updates must not clobber tokenUsage with 0 or negatives
            p.upd(st.sid, "usage_update", { size: 512000 });
            p.upd(st.sid, "usage_update", { used: -5, size: 0.5 });
            p.upd(st.sid, "usage_update", { used: 42000, size: 512000 });
            p.msg(st.sid, "Checked context window.");
        },
    });
    const { res, events, driver } = await runAcp(spawner, {}, agyInst(), {
        warmProcessIdleTtlMs: 0,
    });
    eq(res.status, "completed");
    const cwEvs = evOf(events, "token_usage");
    eq(cwEvs.length, 1);
    ok(
        cwEvs[0]?.promptCacheExpiresAt &&
            Number.isFinite(Date.parse(cwEvs[0].promptCacheExpiresAt)),
    );
    deq(
        cwEvs.map(({ promptCacheExpiresAt: _e, ...rest }) => rest),
        [{ type: "token_usage", inputTokens: 42000, outputTokens: 0, contextWindow: 512000 }],
    );
    const { promptCacheExpiresAt: cwExp, ...cwRes } = res.tokenUsage ?? {};
    ok(cwExp && Number.isFinite(Date.parse(cwExp)));
    deq(cwRes, { inputTokens: 42000, outputTokens: 0 });
    const discovered = evOf(events, "driver_metadata_discovered").find(
        (e) => e.models !== undefined,
    );
    ok(discovered?.models);
    eq(discovered.models[0]?.id, "gemini-4-custom");
    eq(discovered.models[0]?.contextWindow, 512000);
    await driver.dispose();
});

test("AcpDriver pauses idle timeout during in-flight tools and background subagents but still times out truly silent hangs", async () => {
    const subSpawner = mockAcp({
        sid: "acp-idle-sub",
        onPrompt: (msg, p, st) => {
            p.upd(
                st.sid,
                "tool_call",
                tcObj("tc-sub", "Running invoke_subagent", {
                    Role: "Reviewer",
                    TypeName: "research",
                }),
            );
            p.tcu(st.sid, "tc-sub", {
                status: "completed",
                rawOutput: JSON.stringify({ conversationId: "sub-1" }),
            });
            setTimeout(() => {
                p.msg(st.sid, "Subagent finished.");
                p.reply(msg.id, { stopReason: "end_turn" });
            }, 130);
            return true;
        },
    });
    const rSub = await runAcp(subSpawner, {}, agyInst(), {
        promptIdleTimeoutMs: 55,
        promptMaxTimeoutMs: 2_000,
        warmProcessIdleTtlMs: 0,
    });
    eq(rSub.res.status, "completed");
    eq(rSub.res.assistantText, "Subagent finished.");
    await rSub.driver.dispose();

    // Regular in-flight tool pauses idle timeout while running, then resumes idle timer on completion
    const inflightSpawner = mockAcp({
        sid: "acp-idle-inflight",
        onPrompt: (msg, p, st) => {
            p.upd(st.sid, "tool_call", tcObj("tc-slow", "Running ds_event_wait"));
            setTimeout(() => {
                p.tcu(st.sid, "tc-slow", { status: "completed", rawOutput: "ok" });
                p.msg(st.sid, "Wait resolved.");
                p.reply(msg.id, { stopReason: "end_turn" });
            }, 130);
            return true;
        },
    });
    const rInflight = await runAcp(inflightSpawner, {}, agyInst(), {
        promptIdleTimeoutMs: 55,
        promptMaxTimeoutMs: 2_000,
        warmProcessIdleTtlMs: 0,
    });
    eq(rInflight.res.status, "completed");
    eq(rInflight.res.assistantText, "Wait resolved.");
    await rInflight.driver.dispose();

    // Failed invoke_subagent must NOT disable idle timeout for the remainder of the turn
    const failedSubSpawner = mockAcp({
        sid: "acp-idle-failed-sub",
        onPrompt: (_msg, p, st) => {
            p.upd(
                st.sid,
                "tool_call",
                tcObj("tc-sub-fail", "Running invoke_subagent", { Role: "Denied" }),
            );
            p.tcu(st.sid, "tc-sub-fail", { status: "failed", rawOutput: "permission denied" });
            return true;
        },
    });
    const rFailedSub = await runAcp(failedSubSpawner, {}, agyInst(), {
        promptIdleTimeoutMs: 55,
        promptMaxTimeoutMs: 2_000,
        abortGraceMs: 15,
        warmProcessIdleTtlMs: 0,
    });
    eq(rFailedSub.res.status, "failed");
    match(rFailedSub.res.error ?? "", /idle timed out/u);
    await rFailedSub.driver.dispose();

    const silentSpawner = mockAcp({
        sid: "acp-idle-hang",
        onPrompt: () => true,
    });
    const rHang = await runAcp(silentSpawner, {}, agyInst(), {
        promptIdleTimeoutMs: 55,
        promptMaxTimeoutMs: 2_000,
        abortGraceMs: 15,
        warmProcessIdleTtlMs: 0,
    });
    eq(rHang.res.status, "failed");
    match(rHang.res.error ?? "", /idle timed out/u);
    await rHang.driver.dispose();
});

test("AcpDriver preserves usage_update context fill and parses cachedReadTokens from PromptResponse", async () => {
    const spawner = mockAcp({
        sid: "acp-usage-cache",
        onPrompt: (msg, p, st) => {
            p.upd(st.sid, "usage_update", { used: 433_721, size: 512_000 });
            p.msg(st.sid, "Done.");
            p.reply(msg.id, {
                stopReason: "end_turn",
                usage: {
                    inputTokens: 23_967,
                    outputTokens: 6_826,
                    cachedReadTokens: 1_772_136,
                    cachedWriteTokens: 0,
                },
            });
            return true;
        },
    });
    const { res, events, driver } = await runAcp(spawner, {}, agyInst(), {
        warmProcessIdleTtlMs: 0,
    });
    eq(res.status, "completed");
    // Turn billable usage includes cachedReadTokens inside inputTokens
    eq(res.tokenUsage?.inputTokens, 23_967 + 1_772_136);
    eq(res.tokenUsage?.cachedTokens, 1_772_136);
    eq(res.tokenUsage?.outputTokens, 6_826);

    // Final token_usage event keeps authoritative usage_update context occupancy (433,721 / 512,000)
    // and projects the ~99% cache hit ratio onto it rather than clobbering with 23,967.
    const usageEvs = evOf(events, "token_usage");
    const last = usageEvs[usageEvs.length - 1];
    ok(last);
    eq(last.inputTokens, 433_721);
    eq(last.contextWindow, 512_000);
    eq(last.outputTokens, 6_826);
    ok(
        last.cachedTokens !== undefined &&
            last.cachedTokens > 420_000 &&
            last.cachedTokens <= 433_721,
    );
    await driver.dispose();
});

test("AcpDriver emits cachedTokens: 0 when PromptResponse reports cachedReadTokens: 0 after usage_update", async () => {
    const spawner = mockAcp({
        sid: "acp-usage-cache-zero",
        onPrompt: (msg, p, st) => {
            p.upd(st.sid, "usage_update", {
                used: 120_000,
                size: 512_000,
                cachedReadTokens: 90_000,
            });
            p.msg(st.sid, "Cache miss turn.");
            p.reply(msg.id, {
                stopReason: "end_turn",
                usage: {
                    inputTokens: 120_000,
                    outputTokens: 1_200,
                    cachedReadTokens: 0,
                    cachedWriteTokens: 0,
                },
            });
            return true;
        },
    });
    const { res, events, driver } = await runAcp(spawner, {}, agyInst(), {
        warmProcessIdleTtlMs: 0,
    });
    eq(res.status, "completed");
    eq(res.tokenUsage?.cachedTokens, 0);
    const usageEvs = evOf(events, "token_usage");
    const last = usageEvs[usageEvs.length - 1];
    ok(last);
    eq(last.inputTokens, 120_000);
    eq(last.cachedTokens, 0);
    await driver.dispose();
});

test("AcpDriver reads authoritative agy effective contextWindow from gen_metadata SQLite protobuf and emits promptCacheExpiresAt", async (t) => {
    const encVarint = (n: number): number[] => {
        const out: number[] = [];
        let v = BigInt(n);
        while (v >= 0x80n) {
            out.push(Number((v & 0x7fn) | 0x80n));
            v >>= 7n;
        }
        out.push(Number(v));
        return out;
    };
    const pbVarintField = (field: number, val: number) =>
        Buffer.from([...encVarint((field << 3) | 0), ...encVarint(val)]);
    const pbBytesField = (field: number, payload: Buffer) =>
        Buffer.concat([
            Buffer.from([...encVarint((field << 3) | 2), ...encVarint(payload.length)]),
            payload,
        ]);

    // Encode f1 (chat_model) -> f9 (start) -> f10 (context_window_metadata) -> f4 (max_context_tokens = 512000)
    const f10 = Buffer.concat([pbVarintField(1, 42_000), pbVarintField(4, 512_000)]);
    const f9 = Buffer.concat([pbVarintField(2, 12345), pbBytesField(10, f10)]);
    const f1 = Buffer.concat([pbBytesField(2, Buffer.from("noise")), pbBytesField(9, f9)]);
    const blob = pbBytesField(1, f1);

    const fakeHome = await mkTmp(t, "devshell-agy-home-");
    const convDir = join(fakeHome, ".gemini", "antigravity-cli", "conversations");
    await mkdir(convDir, { recursive: true });
    const sid = "agy-live-sess-1";
    const db = new DatabaseSync(join(convDir, `${sid}.db`));
    db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
    db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(1, blob);
    db.close();

    eq(readAgySessionContextWindow(sid, ["acp"], fakeHome), 512_000);
    eq(readAgySessionContextWindow("missing-sess", ["acp"], fakeHome), undefined);
    eq(readAgySessionContextWindow("../escape", ["acp"], fakeHome), undefined);

    const before = Date.now();
    const spawner = mockAcp({
        init: agyInit({ sessionCapabilities: { resume: {} } }),
        sid,
        onPrompt: (msg, p, st) => {
            // agy ACP usage_update reports raw 1,048,576; live gen_metadata 512,000 must override it!
            p.upd(st.sid, "usage_update", { used: 88_000, size: 1_048_576 });
            p.msg(st.sid, "Effective context verified.");
            p.reply(msg.id, {
                stopReason: "end_turn",
                usage: { inputTokens: 4_000, outputTokens: 500, cachedReadTokens: 84_000 },
            });
            return true;
        },
    });
    const { res, events, driver } = await runAcp(
        spawner,
        { thread: mkThread({ externalSessionId: sid }) },
        agyInst(),
        { baseEnv: { PATH: "/usr/bin", HOME: fakeHome }, warmProcessIdleTtlMs: 0 },
    );
    eq(res.status, "completed");
    const uEvs = evOf(events, "token_usage");
    ok(uEvs.length >= 1);
    for (const ev of uEvs) {
        eq(ev.contextWindow, 512_000);
        ok(ev.promptCacheExpiresAt);
        const delta = Date.parse(ev.promptCacheExpiresAt!) - before;
        ok(delta >= 4 * 60_000 && delta <= 6 * 60_000, `unexpected cache expiry delta ${delta}`);
    }
    const cwDisc = evOf(events, "driver_metadata_discovered").filter(
        (e) => e.contextWindow !== undefined,
    );
    ok(cwDisc.length >= 1 && cwDisc.every((e) => e.contextWindow === 512_000));
    await driver.dispose();
});
