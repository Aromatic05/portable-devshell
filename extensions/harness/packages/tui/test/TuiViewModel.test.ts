import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import stringWidth from "string-width";
import WebSocket from "ws";
import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import {
    createInitialHarnessClientState,
    type HarnessClientState,
} from "@portable-devshell/harness-client-runtime";
import * as VM from "../src/index.js";
import { NodeWebSocketAdapter, buildAuthHeaders } from "../src/terminal/NodeSocketAdapter.js";
import * as Cli from "../src/Cli.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const match: typeof assert.match = assert.match;
const T0 = "2026-01-01T00:00:00.000Z";
const ts = (s: number) => `2026-01-01T00:00:${String(s).padStart(2, "0")}.000Z`;
const byId = <T extends { id: string }>(xs: readonly T[]) =>
    Object.fromEntries(xs.map((x) => [x.id, x]));
const mkP = (id: string, name: string, path = "/workspace/repo", instance = "local") =>
    ({ id, name, target: { instance, path }, createdAt: T0, updatedAt: T0 }) as C.ProjectRecord;
const mkT = (id: string, projectId: string, path: string, ov: Partial<C.ThreadRecord> = {}) =>
    ({
        id,
        sid: path.split("/")[1] ?? "s00000",
        projectId,
        path,
        origin: "user",
        lifecycle: "alive",
        runState: "idle",
        driverInstanceId: "drv-native",
        driverKind: "native",
        executionMode: "local-hybrid",
        target: { instance: "local", path: "/workspace/repo" },
        title: path,
        pendingApprovalCount: 0,
        createdAt: T0,
        updatedAt: T0,
        ...ov,
    }) as C.ThreadRecord;
const mkA = (id: string, threadId: string, toolName: string, ov: Partial<C.ApprovalRecord> = {}) =>
    ({
        id,
        threadId,
        threadPath: "/a7k2m9/main",
        toolName,
        source: "bridge",
        summary: `Execute ${toolName}`,
        status: "pending",
        createdAt: "2026-01-01T00:01:00.000Z",
        ...ov,
    }) as C.ApprovalRecord;
const mkSt = (
    p: Partial<HarnessClientState> & {
        ps?: C.ProjectRecord[];
        ts?: C.ThreadRecord[];
        as?: C.ApprovalRecord[];
    } = {},
): HarnessClientState => ({
    ...createInitialHarnessClientState(),
    ...p,
    ...(p.ps ? { projects: byId(p.ps) } : {}),
    ...(p.ts ? { threads: byId(p.ts) } : {}),
    ...(p.as ? { pendingApprovals: byId(p.as) } : {}),
});
const CAPS = Object.fromEntries(
    "streaming,thinking,resume,steer,followUp,fork,rollbackConversation,approvalInterception,mcpInjection,disableBuiltinTools,modelSelection"
        .split(",")
        .map((k) => [k, true]),
) as unknown as C.DriverStatusEntry["capabilities"];
const mkD = (
    id: string,
    ov: Partial<{
        name: string;
        driver: C.DriverStatusEntry["config"]["driver"];
        disableBuiltinTools: boolean;
        models: C.DriverStatusEntry["models"];
        quotaSummary: string;
    }> = {},
): C.DriverStatusEntry => ({
    config: { id, name: ov.name ?? id, driver: ov.driver ?? "native", enabled: true },
    capabilities: { ...CAPS, disableBuiltinTools: ov.disableBuiltinTools ?? true },
    available: true,
    ...(ov.models ? { models: ov.models } : {}),
    ...(ov.quotaSummary ? { quotaSummary: ov.quotaSummary } : {}),
});
const mkB = (
    id: string,
    name: string,
    kind: C.BotStatusEntry["config"]["kind"],
    connected: boolean,
) =>
    ({
        config: {
            id,
            name,
            kind,
            enabled: connected,
            eventSubscriptions: ["turn.completed"],
            createdAt: T0,
            updatedAt: T0,
        },
        status: connected ? "running" : "stopped",
        connected,
    }) as C.BotStatusEntry;
const mkTC = (toolName: string, ov: Partial<C.ToolCallStepItem> = {}): C.ToolCallStepItem => ({
    kind: "tool_call",
    id: "tc-1",
    threadId: "t-1",
    turnId: "turn-1",
    seq: 1,
    callId: "call-1",
    source: "bridge",
    toolName,
    input: {},
    status: "completed",
    createdAt: T0,
    ...ov,
});
const sl = (text: string, s: HarnessClientState) => VM.parseTuiSlashCommand(text, s);
const matchAll = (s: string, res: readonly RegExp[]) => res.forEach((re) => match(s, re));
const hasAll = (ls: readonly string[], subs: readonly string[]) =>
    subs.forEach((sub) => ok(ls.some((l) => l.includes(sub))));

describe("buildTreeRows", () => {
    it("orders projects, nests threads, handles orphans, and filters collapsed subagents", () => {
        const [pA, pB] = [mkP("proj-a", "Alpha"), mkP("proj-b", "Beta")];
        const tMain = mkT("t-main", pA.id, "/a7k2m9/main", {
            runState: "running",
            createdAt: ts(1),
        });
        const tCl = mkT("t-claude", pA.id, "/a7k2m9/main/claude-impl", {
            parentThreadId: "t-main",
            parentPath: "/a7k2m9/main",
            driverKind: "claude",
            runState: "waiting_approval",
            pendingApprovalCount: 1,
            createdAt: ts(2),
        });
        // Omit parentThreadId to verify canonical path-based nesting fallback
        const tCx = mkT("t-codex", pA.id, "/a7k2m9/main/claude-impl/codex-review", {
            driverKind: "codex",
            runState: "completed",
            createdAt: ts(3),
        });
        const tRes = mkT("t-research", pA.id, "/a7k2m9/main/research", {
            parentThreadId: "t-main",
            driverKind: "acp",
            runState: "failed",
            lifecycle: "terminated",
            createdAt: ts(4),
        });
        const tBe = mkT("t-beta", pB.id, "/b3x9q1/main", { createdAt: ts(5) });
        const a1 = mkA("apr-1", "t-claude", "ds_bash_run", { threadPath: tCl.path });
        const a2 = mkA("apr-2", "t-claude", "ds_file_edit", {
            threadPath: tCl.path,
            createdAt: "2026-01-01T00:02:00.000Z",
        });
        const rows = VM.buildTreeRows(
            mkSt({
                activeThreadId: "t-claude",
                ps: [pB, pA],
                ts: [tCx, tBe, tRes, tCl, tMain],
                as: [a1, a2],
            }),
        );
        eq(rows.length, 7);
        const [r0, , , , , r5, r6] = rows;
        ok(r0.kind === "project" && r0.name === "Alpha" && r0.threadCount === 4);
        eq(r0.pendingApprovalCount, 2);
        const fmt = (r: (typeof rows)[number]) =>
            r.kind === "thread"
                ? `${r.threadId}|${r.depth}|${r.label}|${r.driverTag}|${r.statusGlyph}|${r.pendingApprovalCount}|${r.selected}`
                : "";
        deq(rows.slice(1, 5).map(fmt), [
            "t-main|0|/a7k2m9/main|[native]|●|0|false",
            "t-claude|1|claude-impl|[claude]|!|2|true",
            "t-codex|2|codex-review|[codex]|✓|0|false",
            "t-research|1|research|[acp]|×|0|false",
        ]);
        ok(r5.kind === "project" && r5.name === "Beta" && r5.threadCount === 1);
        eq(r5.pendingApprovalCount, 0);
        ok(r6.kind === "thread" && r6.threadId === "t-beta" && r6.depth === 0);
        eq(r6.statusGlyph, "○");
        const oRows = VM.buildTreeRows(
            mkSt({
                ts: [mkT("t-orphan", "proj-missing", "/z9y8x7/main", { runState: "aborted" })],
            }),
        );
        ok(oRows.length === 2 && oRows[0].kind === "project" && oRows[1].kind === "thread");
        eq(oRows[1].statusGlyph, "⊘");
        const sub = (id: string, path: string, sec: number, pid?: string) =>
            mkT(id, pA.id, path, { createdAt: ts(sec), ...(pid ? { parentThreadId: pid } : {}) });
        const subs = [
            sub("t-main-1", "/a7k2m9/main", 1),
            sub("t-sub-1", "/a7k2m9/main/worker-a", 2, "t-main-1"),
            sub("t-grand-1", "/a7k2m9/main/worker-a/review", 3, "t-sub-1"),
            sub("t-sub-2", "/a7k2m9/main/worker-b", 4, "t-main-1"),
            sub("t-main-2", "/b3x9q1/main", 5),
        ];
        const cSt = mkSt({ activeThreadId: "t-main-1", ps: [pA], ts: subs });
        const sel = (col?: Set<string>) =>
            VM.getSelectableThreadRows(VM.buildTreeRows(cSt, col)).map(
                (r) => `${r.threadId}:${r.childCount}:${r.collapsed}`,
            );
        deq(sel(), [
            "t-main-1:3:false",
            "t-sub-1:1:false",
            "t-grand-1:0:false",
            "t-sub-2:0:false",
            "t-main-2:0:false",
        ]);
        deq(sel(new Set(["t-main-1"])), ["t-main-1:3:true", "t-main-2:0:false"]);
        deq(sel(new Set(["t-sub-1"])), [
            "t-main-1:3:false",
            "t-sub-1:1:true",
            "t-sub-2:0:false",
            "t-main-2:0:false",
        ]);
    });
});

describe("formatStepLine", () => {
    it("formats all StepItem kinds including failed tools and resolved approvals", () => {
        const b = { threadId: "t-1", turnId: "turn-1", seq: 1, createdAt: T0 };
        const files = [
            { path: "src/App.tsx", additions: 40, deletions: 5 },
            { path: "src/ViewModel.ts", additions: 20, deletions: 2 },
        ];
        const stepCases: ReadonlyArray<readonly [string, Record<string, unknown>, string, RegExp]> =
            [
                [
                    "user_message",
                    { text: "Implement harness TUI", attachments: [{ name: "spec.md" }] },
                    "accent",
                    /^> \[user\] \(1 attachment\) Implement harness TUI$/,
                ],
                [
                    "assistant_message",
                    { text: "Working on it", streaming: true },
                    "default",
                    /^< \[assistant…\] Working on it$/,
                ],
                [
                    "thinking",
                    { text: "Checking contracts and state projection", streaming: false },
                    "muted",
                    /^~ \[thinking\] Checking contracts and state projection$/,
                ],
                [
                    "agent_event",
                    {
                        targetPath: "/a7k2m9/main/codex-review",
                        eventKind: "spawned",
                        summary: "Reviewing diff",
                    },
                    "accent",
                    /^@ \[agent:spawned\] \/a7k2m9\/main\/codex-review — Reviewing diff$/,
                ],
                [
                    "diff_summary",
                    { files, checkpointRef: "refs/harness/checkpoints/t-1/turn-1" },
                    "accent",
                    /^± \[diff\] 2 files \(\+60 -7\) \[refs\/harness\/checkpoints\/t-1\/turn-1\]: src\/App\.tsx, src\/ViewModel\.ts$/,
                ],
                [
                    "approval",
                    {
                        approvalId: "apr-1",
                        source: "driver",
                        toolName: "bash",
                        summary: "Run rm -rf dist",
                        status: "pending",
                    },
                    "warning",
                    /^! \[approval:pending\] driver:bash — Run rm -rf dist$/,
                ],
                [
                    "system_notice",
                    { level: "warning", text: "Reconnecting to daemon" },
                    "warning",
                    /^# \[notice:warning\] Reconnecting to daemon$/,
                ],
                [
                    "approval",
                    {
                        approvalId: "apr-2",
                        source: "bridge",
                        toolName: "ds_bash_run",
                        summary: "Run tests",
                        status: "approved",
                        decision: "approve",
                    },
                    "success",
                    /\(approve\)/,
                ],
            ];
        for (const [kind, f, tone, re] of stepCases) {
            const r = VM.formatStepLine({ ...b, id: kind, kind, ...f } as unknown as C.StepItem);
            eq(r.tone, tone);
            match(r.line, re);
        }
        const okT = VM.formatStepLine(
            mkTC("ds_bash_run", {
                input: { command: "pnpm test" },
                output: "12 tests passed",
                durationMs: 420,
            }),
        );
        eq(okT.tone, "success");
        match(okT.line, /^\* \[tool:bridge:completed\] ds_bash_run \(420ms\) — 12 tests passed$/);
        const badT = VM.formatStepLine(
            mkTC("ds_file_edit", { status: "failed", error: "Permission denied" }),
        );
        eq(badT.tone, "error");
        match(badT.line, /Permission denied/);
        deq(VM.APPROVAL_DECISION_PAST_TENSE, {
            approve: "approved",
            approve_session: "approved for session",
            approve_rule: "approved with rule",
            approve_project_rule: "approved with project rule",
            deny: "denied",
        });
        let tab: VM.DetailTab = "transcript";
        deq(
            Array.from({ length: 4 }, () => (tab = VM.cycleDetailTab(tab))),
            ["approvals", "memory", "diff", "transcript"],
        );
        eq(VM.cycleDetailTab("transcript", true), "diff");
        for (const lc of ["terminated", "archived"] as const)
            eq(VM.formatReadOnlyThreadMessage({ lifecycle: lc }), `Thread is ${lc} (read-only).`);
    });
});

describe("NodeSocketAdapter auth headers and CLI args", () => {
    it("builds auth headers, parses CLI flags/env/--inline, discovers runtime.json, and rotates tokens", () => {
        deq(buildAuthHeaders({ token: "secret-1" }), {
            Authorization: "Bearer secret-1",
            "x-devshell-gateway-token": "secret-1",
        });
        const hdr = buildAuthHeaders({
            token: "bearer-1",
            gatewayToken: "gw-2",
            headers: { "X-Custom": "yes" },
        });
        deq(hdr, {
            "X-Custom": "yes",
            Authorization: "Bearer bearer-1",
            "x-devshell-gateway-token": "gw-2",
        });
        const opt = (url: string, token?: string, thread?: string, extra = {}) => ({
            url,
            token,
            thread,
            help: false,
            ...extra,
        });
        deq(Cli.parseCliArgs([], {}), opt(Cli.DEFAULT_HARNESS_URL));
        const fArgs = [
            "--url",
            "http://127.0.0.1:19999",
            "--token=tok123",
            "--thread",
            "/a7k2m9/main",
        ];
        deq(Cli.parseCliArgs(fArgs, {}), opt("http://127.0.0.1:19999", "tok123", "/a7k2m9/main"));
        const eArgs = {
            DEVSHELL_HARNESS_URL: "http://127.0.0.1:18080",
            DEVSHELL_HARNESS_TOKEN: "env-token",
        };
        deq(Cli.parseCliArgs([], eArgs), opt("http://127.0.0.1:18080", "env-token"));
        const inl = Cli.parseCliArgs(["--inline", "--url", "http://127.0.0.1:17920"], {});
        deq(inl, opt("http://127.0.0.1:17920", undefined, undefined, { inline: true }));
        match(Cli.formatCliUsage(), /--inline/);
        eq(Cli.formatCliHelp, Cli.formatCliUsage);
        const dsExt = join(homedir(), ".devshell", "extensions", "harness");
        deq(Cli.resolveDefaultDataDirs({}), [
            join(homedir(), ".devshell", "control", "extensions", "state", "harness"),
            dsExt,
            join(homedir(), ".local", "share", "portable-devshell", "extension-data", "harness"),
        ]);
        const cEnv = {
            PORTABLE_DEVSHELL_HOME: "/tmp/custom-portable-home",
            XDG_DATA_HOME: "/tmp/custom-xdg",
        };
        deq(Cli.resolveDefaultDataDirs(cEnv), [
            join(resolve("/tmp/custom-portable-home"), "control", "extensions", "state", "harness"),
            dsExt,
            join("/tmp/custom-xdg", "portable-devshell", "extension-data", "harness"),
        ]);

        const dir = mkdtempSync(join(tmpdir(), "harness-tui-rt-"));
        const putRt = (v: unknown) =>
            writeFileSync(join(dir, "runtime.json"), typeof v === "string" ? v : JSON.stringify(v));
        try {
            const env = { DEVSHELL_HARNESS_DATA_DIR: dir };
            const noD = { ok: false, error: Cli.NO_RUNNING_DAEMON_MESSAGE };
            eq(Cli.discoverLocalRuntime(dir), undefined);
            deq(Cli.resolveCliConnection([], env), noD);
            const live = {
                url: "http://127.0.0.1:4588",
                wsUrl: "ws://127.0.0.1:4588/ws",
                token: "tok-live",
            };
            putRt({ pid: process.pid, ...live });
            deq(Cli.discoverLocalRuntime(dir), live);
            deq(Cli.discoverLocalRuntime(undefined, env), live);
            const res = Cli.resolveCliConnection([], env);
            deq(res, { ok: true, discovered: true, options: opt(live.url, "tok-live") });
            const expUrl = Cli.resolveCliConnection(["--url", "http://127.0.0.1:19000"], env);
            deq(expUrl, { ok: true, discovered: false, options: opt("http://127.0.0.1:19000") });
            ok(res.ok);
            const getTok = Cli.createDynamicTokenResolver(res.options, true, dir);
            ok(getTok !== undefined);
            eq(getTok(), "tok-live");
            putRt({ pid: process.pid, url: live.url, token: "tok-rotated" });
            eq(getTok(), "tok-rotated");
            eq(Cli.createDynamicTokenResolver(res.options, false, dir), undefined);
            putRt({ pid: process.pid, url: "http://127.0.0.1:5000", gatewayToken: "gw-live" });
            deq(Cli.discoverLocalRuntime(dir), {
                url: "http://127.0.0.1:5000",
                wsUrl: "ws://127.0.0.1:5000/ws",
                token: "gw-live",
            });
            putRt({ pid: 999_999_999, ...live, token: "tok-stale" });
            eq(Cli.discoverLocalRuntime(dir), undefined);
            deq(Cli.resolveCliConnection([], env), noD);
            putRt("{not-json");
            eq(Cli.discoverLocalRuntime(dir), undefined);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("safely terminates a CONNECTING NodeWebSocketAdapter without crashing on detached error listeners", async () => {
        const srv = net.createServer((s) => s.resume());
        await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
        const addr = srv.address();
        ok(addr !== null && typeof addr !== "string");
        const ws = new NodeWebSocketAdapter(`ws://127.0.0.1:${addr.port}/ws`, {
            handshakeTimeoutMs: 5000,
        });
        eq(ws.readyState, WebSocket.CONNECTING);
        const noop = () => {};
        ws.addEventListener("error", noop);
        ws.removeEventListener("error", noop);
        let closed = false;
        const done = new Promise<void>((r) =>
            ws.addEventListener("close", () => ((closed = true), r())),
        );
        assert.doesNotThrow(() => ws.close(1000, "client disconnect"));
        await done;
        eq(closed, true);
        await new Promise<void>((r) => srv.close(() => r()));
    });
});

describe("computeTreeWindow, Unicode width helpers, and scroll windows", () => {
    it("anchors computeTreeWindow and handles Unicode truncation, wrapping, detail scroll, and approval previews", () => {
        const many = (n: number) => {
            const p = mkP("p-1", "BigProject");
            const tl = Array.from({ length: n }, (_, i) => {
                const s = String(i).padStart(2, "0");
                return mkT(`t-${s}`, p.id, `/s000${s}/main`, { createdAt: ts(i) });
            });
            return VM.buildTreeRows(mkSt({ ps: [p], ts: tl }));
        };
        const fit = VM.computeTreeWindow(many(3), "t-01", 6);
        deq([fit.rows.length, fit.startIndex, fit.hasAbove, fit.hasBelow], [4, 0, false, false]);
        const rows = many(10);
        for (const [id, ab, be, st] of [
            ["t-00", false, true, 0],
            ["t-05", true, true, undefined],
            ["t-09", true, false, 6],
        ] as const) {
            const w = VM.computeTreeWindow(rows, id, 5);
            deq([w.rows.length, w.hasAbove, w.hasBelow], [5, ab, be]);
            if (st !== undefined) eq(w.startIndex, st);
            ok(w.rows.some((r) => r.kind === "thread" && r.threadId === id));
        }
        const empty = { rows: [], startIndex: 0, hasAbove: false, hasBelow: false };
        deq(VM.computeTreeWindow([], "t-01", 5), empty);
        deq(VM.computeTreeWindow(many(2), "t-00", 0), empty);
        const heads: Array<[string, number, string]> = [
            ["hello", 10, "hello"],
            ["abcdefghij", 6, "…fghij"],
            ["你好世界测试", 7, "…界测试"],
            ["abc👨‍👩‍👧‍👦🚀𠮷", 5, "…🚀𠮷"],
            ["hello👨‍👩‍👧‍👦", 5, "…lo👨‍👩‍👧‍👦"],
            ["hello👨‍👩‍👧‍👦", 4, "…o👨‍👩‍👧‍👦"],
        ];
        for (const [inp, w, exp] of heads) {
            const out = VM.truncateHeadToWidth(inp, w);
            ok(out === exp && stringWidth(out) <= w);
        }
        const zwj = VM.truncateToWidth("👨‍👩‍👧‍👦hello", 4);
        ok(zwj === "👨‍👩‍👧‍👦h…" && stringWidth(zwj) <= 4);
        eq(VM.deleteLastGrapheme("hi👨‍👩‍👧‍👦"), "hi");
        eq(VM.deleteLastGrapheme("a𠮷"), "a");
        eq(VM.deleteLastGrapheme("x"), "");
        eq(VM.deleteLastGrapheme(""), "");
        deq(VM.wrapLinesToWidth(["hello world from tui"], 11), ["hello world", "from tui"]);
        const multi = VM.wrapLinesToWidth(
            ["first line\n\n@@ -1,2 +1,2 @@\n+const x = 123456;"],
            12,
        );
        deq([multi[0], multi[1]], ["first line", ""]);
        for (const l of multi) ok(stringWidth(l) <= 12);
        deq(VM.wrapLinesToWidth(["你好世界测试"], 5), ["你好", "世界", "测试"]);
        deq(VM.wrapLinesToWidth(["👨‍👩‍👧‍👦🎉🚀"], 4), ["👨‍👩‍👧‍👦🎉", "🚀"]);
        const ls = ["l0", "l1", "l2", "l3", "l4", "l5"];
        const win = (o: number, a: "bottom" | "top") => VM.computeDetailScrollWindow(ls, 3, o, a);
        const b0 = win(0, "bottom");
        const b2 = win(2, "bottom");
        const t0 = win(0, "top");
        const tc = win(99, "top");
        deq([b0.items, b0.hasAbove, b0.hasBelow], [["l3", "l4", "l5"], true, false]);
        deq([b2.items, b2.hasAbove, b2.hasBelow], [["l1", "l2", "l3"], true, true]);
        deq([t0.items, t0.hasAbove, t0.hasBelow], [["l0", "l1", "l2"], false, true]);
        deq([tc.items, tc.clampedOffset], [["l3", "l4", "l5"], 3]);

        eq(VM.formatApprovalInputPreview(undefined), "");
        eq(VM.formatApprovalInputPreview({}), "");
        eq(VM.formatApprovalInputPreview({ command: "pnpm test" }), '{"command":"pnpm test"}');
    });
});

describe("3-tier ExecutionMode, globalSettings defaults, and /bots status", () => {
    it("formats, parses, and cycles 3-tier ExecutionMode, honors globalSettings, and handles /bots + slash commands", () => {
        deq(VM.EXECUTION_MODES, ["local-hybrid", "devshell-strict", "devshell-disabled"]);
        for (const [m, s, l] of [
            ["local-hybrid", "Hybrid", "Hybrid"],
            ["devshell-strict", "Strict", "Full DevShell"],
            ["devshell-disabled", "Off", "No DevShell"],
        ] as const) {
            eq(VM.formatExecutionModeLabel(m), s);
            eq(VM.formatExecutionModeLabel(m, "long"), l);
        }
        const mPairs =
            "hybrid=local-hybrid,local-hybrid=local-hybrid,strict=devshell-strict,full-devshell=devshell-strict," +
            "devshell-strict=devshell-strict,off=devshell-disabled,no-devshell=devshell-disabled,devshell-disabled=devshell-disabled";
        for (const kv of mPairs.split(",")) {
            const [k, v] = kv.split("=");
            eq(VM.parseExecutionModeInput(k), v);
        }
        eq(VM.parseExecutionModeInput("invalid"), undefined);

        const dS = mkD("drv-strict", { driver: "claude", disableBuiltinTools: true });
        const dAcp = mkD("drv-acp", {
            name: "ACP Agent",
            driver: "acp",
            disableBuiltinTools: false,
        });
        deq(VM.getAvailableExecutionModes(dS), VM.EXECUTION_MODES);
        deq(VM.getAvailableExecutionModes(undefined), VM.EXECUTION_MODES);
        deq(VM.getAvailableExecutionModes(dAcp), ["local-hybrid", "devshell-disabled"]);
        const cyc = VM.cycleExecutionMode;
        for (const [cur, drv, exp] of [
            ["local-hybrid", dS, "devshell-strict"],
            ["devshell-strict", dS, "devshell-disabled"],
            ["devshell-disabled", dS, "local-hybrid"],
            ["local-hybrid", dAcp, "devshell-disabled"],
            ["devshell-disabled", dAcp, "local-hybrid"],
            ["devshell-strict", dAcp, "devshell-disabled"],
        ] as const)
            eq(cyc(cur, drv), exp);
        const p = mkP("p-1", "Workspace");
        const dNat = mkD("drv-native", { disableBuiltinTools: true });
        const custom = {
            ...DEFAULT_GLOBAL_SETTINGS,
            defaultApprovalProfile: "supervised" as const,
            defaultExecutionMode: "devshell-disabled" as const,
            defaultWorktree: true,
            followUpBehavior: "queue" as const,
        };
        const st = mkSt({ ps: [p], drivers: [dNat], globalSettings: custom });
        eq(VM.resolveEffectiveApprovalProfile(st), "supervised");
        eq(VM.resolveEffectiveExecutionMode(st), "devshell-disabled");
        const defOf = (ap: C.ApprovalProfile, em: C.ExecutionMode, wt: boolean) => ({
            projectId: "p-1",
            driverInstanceId: "drv-native",
            approvalProfile: ap,
            executionMode: em,
            worktree: wt,
        });
        const expDef = defOf("supervised", "devshell-disabled", true);
        deq(VM.resolveNewThreadDefaults(st), expDef);
        const ovP: C.ProjectRecord = {
            ...p,
            defaultApprovalProfile: "full-auto",
            defaultExecutionMode: "devshell-strict",
            gitWorktreeDefault: false,
        };
        deq(
            VM.resolveNewThreadDefaults(mkSt({ ...st, ps: [ovP] })),
            defOf("full-auto", "devshell-strict", false),
        );
        const strictG = {
            ...DEFAULT_GLOBAL_SETTINGS,
            defaultExecutionMode: "devshell-strict" as const,
        };
        eq(
            VM.resolveNewThreadDefaults(mkSt({ ps: [p], drivers: [dAcp], globalSettings: strictG }))
                .executionMode,
            "local-hybrid",
        );
        const runT = mkT("t-run", "p-1", "/a1b2c3/main", { runState: "running" });
        eq(VM.resolveSendMode(st, runT), "followUp");
        eq(
            VM.resolveSendMode(
                { ...st, globalSettings: { ...custom, followUpBehavior: "steer" } },
                runT,
            ),
            "steer",
        );
        const bots = [
            mkB("bot-1", "TG Ops", "telegram", true),
            mkB("bot-2", "Feishu Alert", "feishu", false),
        ];
        const botsLine =
            "Bots (1/2 connected): TG Ops[telegram:connected], Feishu Alert[feishu:stopped]";
        eq(VM.countConnectedBots([]), 0);
        eq(VM.formatBotsStatusBadge([]), "");
        eq(VM.formatBotsSummary([]), "No bots configured.");
        eq(VM.countConnectedBots(bots), 1);
        eq(VM.formatBotsStatusBadge(bots), "Bots:1/2");
        eq(VM.formatBotsSummary(bots), botsLine);
        const t1 = mkT("t-1", "p-1", "/a1b2c3/main");
        const full = mkSt({
            activeThreadId: "t-1",
            ps: [p],
            ts: [t1],
            drivers: [dNat, dAcp],
            bots,
            globalSettings: { ...strictG, defaultApprovalProfile: "plan", defaultWorktree: true },
        });
        deq(sl("/bots", full), { kind: "bots", summary: botsLine });
        const help = sl("/help", full);
        ok(help?.kind === "help");
        matchAll(help.summary, [/\/bots/, /Defaults: Strict, plan, wt:on/, /Bots:1\/2/]);
        match(VM.formatTuiHelpSummary(full), /Bots:1\/2/);
        const slM = (m: string) => ({
            kind: "set_execution_mode",
            threadId: "t-1",
            executionMode: m,
        });
        deq(sl("/mode", full), slM("devshell-strict"));
        deq(sl("/mode off", full), slM("devshell-disabled"));
        const nonStrict = { ...full, threads: { "t-1": { ...t1, driverInstanceId: "drv-acp" } } };
        const err = sl("/mode strict", nonStrict);
        ok(err?.kind === "error" && /does not support Full DevShell/.test(err.message));
        const newCmd = {
            kind: "create_thread",
            ...defOf("plan", "devshell-strict", true),
            title: "Sprint planning",
        };
        deq(sl("/new Sprint planning", full), newCmd);
        deq(sl("/compact", full), { kind: "compact_thread", threadId: "t-1" });
        eq(sl("hello world", full), undefined);
    });
});

describe("Phase 2 Cockpit ViewModel: slash guard, remote projects, telemetry, questions", () => {
    it("guards unknown slash commands while passing provider/skill commands and paths through", () => {
        const p = mkP("p-1", "Workspace");
        const t = mkT("t-1", p.id, "/a1b2c3/main");
        const avail = [
            { name: "plan-mode", description: "Provider plan mode", source: "provider" as const },
        ];
        const skills = [
            { name: "/review-pr", description: "Review a pull request", source: "skill" as const },
        ];
        const emptyArrs = Object.fromEntries(
            "queuedTurns,items,diff,diffComments,permissionRules,pendingQuestions,triggers,channelBindings,planSteps"
                .split(",")
                .map((k) => [k, []]),
        );
        const detail = {
            seq: 1,
            eventLogId: "log-1",
            turns: [
                {
                    id: "custom-t1",
                    threadId: "t-1",
                    state: "completed",
                    inputText: "hi",
                    mode: "followUp",
                    startedAt: T0,
                },
            ],
            ...emptyArrs,
            availableCommands: avail,
        } as unknown as HarnessClientState["threadDetails"][string];
        const st = mkSt({
            activeThreadId: "t-1",
            ps: [p],
            ts: [t],
            skills,
            threadDetails: { "t-1": detail },
        });
        eq(VM.isUnknownSlashCommand("/mdoe"), true);
        eq(VM.isUnknownSlashCommand("/foo bar"), true);
        const typo = sl("/mdoe", st);
        ok(typo?.kind === "unknown" && typo.command === "/mdoe");
        match(typo.message, /Unknown slash/);
        ok(VM.BUILTIN_TUI_SLASH_COMMANDS.length >= 16);
        for (const name of ["/side", "/btw", "/settle", "/snooze", "/title"])
            ok(VM.BUILTIN_TUI_SLASH_COMMANDS.some((c) => c.name === name));
        eq(VM.parseApprovalProfileInput("workspace-auto"), "workspace-auto");
        const tCmd = (kind: string, extra: Record<string, unknown> = {}) =>
            ({ kind, threadId: "t-1", ...extra }) as VM.TuiSlashCommand;
        const slashCases: ReadonlyArray<readonly [string, VM.TuiSlashCommand]> = [
            ["/model claude", { kind: "open_model_picker", query: "claude" }],
            ["/approval full-auto", tCmd("set_approval_profile", { approvalProfile: "full-auto" })],
            ["/fork", tCmd("fork_thread")],
            ["/fork experiment", tCmd("fork_thread", { title: "experiment" })],
            ["/fork turn_42", tCmd("fork_thread", { fromTurnId: "turn_42" })],
            ["/fork custom-t1", tCmd("fork_thread", { fromTurnId: "custom-t1" })],
            ["/fork My Branch", tCmd("fork_thread", { title: "My Branch" })],
            ["/side How does auth work?", tCmd("side_chat", { question: "How does auth work?" })],
            ["/btw Explain cache TTL", tCmd("side_chat", { question: "Explain cache TTL" })],
            ["/settle", tCmd("settle_thread", { unsettle: false })],
            ["/settle reopen", tCmd("settle_thread", { unsettle: true })],
            ["/snooze 30", tCmd("snooze_thread", { minutes: 30 })],
            ["/snooze 2h", tCmd("snooze_thread", { minutes: 120 })],
            ["/snooze off", tCmd("snooze_thread", { minutes: null })],
            ["/title", tCmd("regenerate_title")],
            ["/rollback", tCmd("rollback_thread")],
            ["/rollback --keep-files", tCmd("rollback_thread", { restoreFiles: false })],
            ["/diff", { kind: "switch_tab", tab: "diff" }],
            ["/approvals", { kind: "switch_tab", tab: "approvals" }],
            ["/board", { kind: "switch_tab", tab: "memory" }],
            ["/copy", { kind: "copy_latest" }],
            ["/mouse on", { kind: "toggle_mouse", enabled: true }],
            ["/quit", { kind: "quit" }],
            ["/exit", { kind: "quit" }],
        ];
        for (const [cmd, exp] of slashCases) deq(sl(cmd, st), exp, cmd);
        for (const bad of ["/side", "/btw   ", "/settle bogus", "/snooze", "/snooze -5"])
            eq(sl(bad, st)?.kind, "error", bad);
        const term = mkSt({
            activeThreadId: "t-1",
            ts: [mkT("t-1", p.id, "/a1b2c3/main", { lifecycle: "terminated" })],
        });
        for (const ro of ["/settle", "/snooze 10", "/title", "/rollback --keep-files"])
            eq(sl(ro, term)?.kind, "error", ro);
        eq(VM.isUnknownSlashCommand("/review-pr 42", avail, skills), false);
        eq(sl("/review-pr 42", st), undefined);
        eq(sl("/plan-mode", st), undefined);
        eq(VM.isUnknownSlashCommand("/usr/local/bin/node"), false);
        eq(sl("/usr/local/bin/node", st), undefined);
        const merged = VM.filterSlashSuggestions("/", avail, skills);
        ok(merged.some((s) => s.name === "/model"));
        ok(merged.some((s) => s.name === "/plan-mode" && s.source === "provider"));
        ok(merged.some((s) => s.name === "/review-pr" && s.source === "skill"));
        eq(VM.filterSlashSuggestions("/rev", avail, skills)[0]?.name, "/review-pr");
    });

    it("supports 0-thread remote projects, friendly model labels, telemetry footers, mentions, and pending questions", () => {
        const gpu = mkP("proj-gpu", "gpu-training-worker", "/srv/train", "ssh-gpu-01");
        const api = mkP("proj-local", "api-server", "/workspace/api");
        const tApi = mkT("t-api", api.id, "/a1b2c3/main");
        const rows = VM.buildTreeRows(
            mkSt({ activeThreadId: "t-api", ps: [gpu, api], ts: [tApi] }),
        );
        const sel = VM.getSelectableTreeRows(rows);
        eq(sel.length, 3);
        const gpuR = sel.find((r) => r.kind === "project" && r.projectId === "proj-gpu");
        ok(gpuR?.kind === "project" && gpuR.instance === "ssh-gpu-01");
        deq([gpuR.targetLabel, gpuR.threadCount], ["ssh-gpu-01:/srv/train", 0]);
        const winG = VM.computeTreeWindow(rows, "project:proj-gpu", 2);
        ok(winG.rows.some((r) => r.key === "project:proj-gpu"));
        const models = [
            { id: "deepseek-r1", label: "DeepSeek R1", contextWindow: 200_000, isDefault: true },
            { id: "claude-sonnet-4", label: "Claude Sonnet 4", contextWindow: 200_000 },
        ];
        const acpD = mkD("drv-acp", {
            name: "ACP",
            driver: "acp",
            quotaSummary: "92% rem",
            models,
        });
        const t = mkT("t-1", "p-1", "/a1b2c3/main", {
            driverInstanceId: "drv-acp",
            driverKind: "acp",
            model: "claude-sonnet-4",
            reasoningEffort: "high",
            target: { instance: "ssh-gpu-01", path: "/srv/train" },
            latestInputTokens: 14_200,
            latestCachedTokens: 11_928,
            contextWindow: 200_000,
        });
        eq(VM.formatFriendlyModelLabel(t, acpD), "Claude Sonnet 4 (high)");
        const defT = { ...t, model: undefined, reasoningEffort: undefined };
        eq(VM.formatFriendlyModelLabel(defT, acpD), "DeepSeek R1");
        const bareD = mkD("drv-bare", { name: "ACP", driver: "acp" });
        eq(VM.formatFriendlyModelLabel(defT, bareD), "Agent");
        eq(VM.formatCacheHitRate(t), "cache 84%");
        const stats = {
            directCount: 3,
            searchableCount: 6,
            exposureMode: "deferred" as const,
            devshellEnabled: true,
        };
        eq(VM.formatToolSurfaceSummary(stats), "tools 3c/6d");
        const bots = [mkB("b1", "TG", "telegram", true), mkB("b2", "DC", "discord", false)];
        const baseF = { thread: t, driver: acpD, toolSurfaceStats: stats, bots };
        const f80 = VM.formatTelemetryFooter({
            ...baseF,
            columns: 80,
            executionMode: "local-hybrid",
            approvalProfile: "full-auto",
        });
        ok(stringWidth(f80) <= 78);
        matchAll(f80, [/ctx 14\.2k\/200\.0k \(7%\)/, /cache 84%/, /Hybrid/, /full-auto/]);
        const f160 = VM.formatTelemetryFooter({
            ...baseF,
            columns: 160,
            executionMode: "devshell-strict",
            approvalProfile: "workspace-auto",
            mouseEnabled: true,
        });
        ok(stringWidth(f160) <= 158);
        matchAll(f160, [/Full DevShell/, /\[ssh-gpu-01\]/, /tools 3c\/6d/, /Bots 1\/2/, /mouse/]);
        const now = Date.parse(T0);
        const badgeThr = mkT("t-b", "p-1", "/a1b2c3/main", {
            lifecycle: "settled",
            isSideChat: true,
            snoozedUntil: "2026-01-01T00:30:00.000Z",
            promptCacheExpiresAt: "2026-01-01T00:04:30.000Z",
        });
        const badges = ["side", "settled", "snoozed 30m", "cache TTL 4m30s"];
        deq(VM.formatThreadStatusBadges(badgeThr, now), badges);
        eq(VM.getThreadRunStatusGlyph("idle", "settled", 0), "✓");
        deq(
            VM.formatThreadStatusBadges(
                mkT("t-exp", "p-1", "/a1b2c3/main", {
                    snoozedUntil: "2025-12-31T23:50:00.000Z",
                    promptCacheExpiresAt: "2025-12-31T23:59:00.000Z",
                }),
                now,
            ),
            [],
        );
        const fBadge = VM.formatTelemetryFooter({
            columns: 160,
            thread: badgeThr,
            executionMode: "local-hybrid",
            approvalProfile: "workspace-auto",
            bots: [],
            nowMs: now,
        });
        for (const sub of badges) ok(fBadge.includes(sub));
        const fav = [{ driverInstanceId: "drv-acp", model: "deepseek-r1" }];
        const opts = VM.getModelPickerOptions(
            mkSt({ activeThreadId: "t-1", ts: [t], drivers: [acpD], favoriteModels: fav }),
            t,
        );
        ok(opts.length === 2 && opts[0].modelId === "claude-sonnet-4" && opts[0].isCurrent);
        ok(opts[1].modelId === "deepseek-r1" && opts[1].isFavorite);
        const item = mkTC("ds_bash_run", {
            id: "s-1",
            input: { command: "pnpm test" },
            output: "all 42 tests passed",
            durationMs: 120,
        });
        eq(VM.formatCollapsedStepSummary(item), "✓ $ pnpm test (120ms) — all 42 tests passed");
        const gen = mkTC("file_read", {
            id: "s-2",
            input: { path: "src/App.tsx" },
            output: "42 lines read",
            durationMs: 120,
        });
        eq(VM.formatCollapsedStepSummary(gen), "✓ file_read (120ms) — 42 lines read");
        const exp = VM.formatExpandedStepLines(item, 60);
        ok(exp.length >= 4);
        hasAll(exp, ["args:", "output:"]);
        const mention = { query: "src/App", startGrapheme: 6, endGrapheme: 14 };
        deq(VM.extractAtMentionContext("check @src/App", 14), mention);
        eq(VM.extractAtMentionContext("email foo@bar.com", 17), null);
        const q1: C.UserQuestionRecord = {
            id: "q-tui-1",
            threadId: "t-1",
            turnId: "turn-1",
            source: "driver",
            header: "Target",
            prompt: "Choose target environment",
            options: [
                { id: "dev", label: "Dev" },
                { id: "prod", label: "Prod" },
            ],
            allowFreeText: true,
            status: "pending",
            createdAt: ts(1),
        };
        const qSt = mkSt({
            activeThreadId: "t-1",
            pendingQuestions: [{ ...q1, id: "q-tui-2", threadId: "t-2" }, q1],
        });
        deq(
            VM.getPendingQuestionsForThread(qSt, "t-1").map((q) => q.id),
            ["q-tui-1"],
        );
        const qIn = VM.resolvePendingQuestionComposerInput;
        const ans = (payload: Record<string, unknown>, summary: string) => ({
            kind: "answer",
            payload,
            summary,
        });
        deq(qIn(q1, "2"), ans({ selectedOptionIds: ["prod"] }, 'Selected "Prod"…'));
        deq(qIn(q1, "staging-eu"), ans({ answer: "staging-eu" }, "Submitting answer…"));
        deq(qIn(q1, "/cancel"), ans({ cancelled: true }, "Dismissing question…"));
        const multiQ: C.UserQuestionRecord = { ...q1, multiSelect: true, allowFreeText: false };
        deq(
            qIn(multiQ, "1, 2"),
            ans({ selectedOptionIds: ["dev", "prod"] }, "Sending 2 selections…"),
        );
        eq(qIn(multiQ, "not-a-number").kind, "error");
    });
});

describe("Semantic tool rendering, streaming tail, plan progress, Bot Sessions, and /triggers", () => {
    it("renders shell/bash calls with live ANSI-safe streaming tail and semantic event/trigger/channel summaries", () => {
        const { formatCollapsedStepSummary: colSum, formatToolLiveTailLines: liveTail } = VM;
        for (const n of ["ds_bash_run", "mcp__devshell__bash_run", "run_command"])
            eq(VM.classifyTuiToolKind(n), "shell");
        const out =
            "\u001b[32mline 1\u001b[0m\nline 2\nloading 10%\rloading 50%\rloading 100%\nline 4\n" +
            "line 5 with a very long trailing message that must truncate cleanly\nline 6 final\n";
        const running = mkTC("ds_bash_run", {
            input: { command: "pnpm --filter @portable-devshell/harness-tui test" },
            status: "running",
            output: out,
        });
        eq(colSum(running), "● $ pnpm --filter @portable-devshell/harness-tui test");
        const tail = liveTail(running, 44, 3);
        eq(tail.length, 4);
        eq(tail[0], "  │ … (+3 earlier lines)");
        eq(tail[1], "  │ line 4");
        ok(tail[2].startsWith("  │ line 5"));
        eq(tail[3], "  │ line 6 final");
        for (const l of tail) ok(stringWidth(l) <= 44 && !l.includes("\u001b"));
        const prog = mkTC("bash", {
            input: { cmd: "curl -O https://example.com/archive.tgz" },
            status: "running",
            output: "0%\r50%\r\u001b[1m100% done\u001b[0m\n",
        });
        deq(liveTail(prog, 60, 4), ["  │ 100% done"]);
        const failed = mkTC("ds_bash_run", {
            input: { command: "pnpm build" },
            status: "failed",
            durationMs: 340,
            exitCode: 2,
            output: "compiling...\nerror TS2304: Cannot find name 'foo'\n",
        });
        eq(colSum(failed), "✗ $ pnpm build (340ms, exit 2) — error TS2304: Cannot find name 'foo'");
        deq(liveTail(failed, 80, 4), []);
        const huge = Array.from({ length: 100 }, (_, i) => `row-${i + 1}`).join("\n");
        const hugeTc = mkTC("ds_bash_run", { input: { command: "cat huge.log" }, output: huge });
        hasAll(VM.formatExpandedStepLines(hugeTc, 80), ["40 earlier lines omitted", "row-100"]);
        const evs: C.JsonValue = [
            { kind: "task", taskId: "build-1", on: "exit" },
            { kind: "timer", afterMs: 30_000 },
        ];
        const waitRun = mkTC("mcp__devshell__event_wait", {
            status: "running",
            input: { match: "any", timeoutMs: 120_000, events: evs },
            output: "[event_wait] waiting (15s elapsed, 0/2 matched)...\n",
        });
        eq(VM.classifyTuiToolKind(waitRun.toolName), "event_wait");
        const wExp = "● event_wait · waiting for any (task:build-1(exit), timer:30s) [timeout 2m]";
        eq(colSum(waitRun), wExp);
        deq(liveTail(waitRun, 80, 3), ["  │ [event_wait] waiting (15s elapsed, 0/2 matched)..."]);
        const tc = (n: string, d: number, input: C.JsonValue, exp: string, output?: string) =>
            eq(colSum(mkTC(n, { durationMs: d, input, ...(output ? { output } : {}) })), exp);
        tc(
            "trigger_manage",
            25,
            {
                action: "upsert",
                label: "Nightly Digest",
                matchers: [{ kind: "timer", cron: "0 9 * * *" }],
                deliveryMode: "followUp",
                once: true,
            },
            '✓ trigger_manage:upsert (25ms) · "Nightly Digest" [cron:0 9 * * *, followUp, once]',
        );
        tc(
            "ds_trigger_manage",
            8,
            { action: "list" },
            "✓ trigger_manage:list (8ms) · list triggers — 2 active triggers",
            "2 active triggers",
        );
        tc(
            "trigger_manage",
            11,
            { action: "delete", triggerId: "trg-99" },
            "✓ trigger_manage:delete (11ms) · delete trigger trg-99",
        );
        tc(
            "channel",
            95,
            {
                action: "send",
                channelId: "tg-ops",
                chatId: "-10042",
                text: "Release v1.4.0 deployed cleanly",
            },
            '✓ channel:send (95ms) · -> tg-ops (-10042): "Release v1.4.0 deployed cleanly"',
        );
        tc(
            "channel",
            40,
            { action: "reply", text: "Acknowledged, checking logs now." },
            '✓ channel:reply (40ms) · reply: "Acknowledged, checking logs now."',
        );
        tc(
            "channel",
            6,
            { action: "list" },
            "✓ channel:list (6ms) · list bound channels — 1 bound channel",
            "1 bound channel",
        );
    });

    it("formats plan progress badges, marks Bot Sessions in tree, and powers /triggers and enriched /bots", () => {
        const ps = (id: string, title: string, status: C.ThreadPlanStep["status"]) =>
            ({ id, title, status }) as C.ThreadPlanStep;
        const tS = [
            ps("p1", "Inspect codebase", "done"),
            ps("p2", "Implement TUI changes", "in_progress"),
            ps("p3", "Run verification", "pending"),
        ];
        const dS = [
            ps("p1", "Inspect codebase", "done"),
            ps("p2", "Implement TUI changes", "done"),
            ps("p3", "Run verification", "in_progress"),
        ];
        const {
            formatPlanProgressBadge: pB,
            formatPlanProgressLine: pL,
            getEffectivePlanSteps: effP,
        } = VM;
        eq(pB([]), "");
        eq(pB(tS), "Tasks 1/3");
        eq(pL(tS), "Tasks 1/3 · ▶ Implement TUI changes");
        const eff = effP({ planSteps: tS }, { planSteps: dS });
        eq(pB(eff), "Tasks 2/3");
        eq(pL(eff), "Tasks 2/3 · ▶ Run verification");
        eq(pB(effP({ planSteps: tS }, { planSteps: [] })), "Tasks 1/3");
        eq(pL([ps("1", "A", "done"), ps("2", "B", "done")]), "Tasks 2/2 · ✓ all done");
        const blk = [ps("1", "A", "done"), ps("2", "Waiting on credentials", "blocked")];
        eq(pL(blk), "Tasks 1/2 · ! blocked: Waiting on credentials");
        const foot = VM.formatTelemetryFooter({
            columns: 140,
            executionMode: "local-hybrid",
            approvalProfile: "workspace-auto",
            bots: [],
            planSteps: dS,
            channelBindingCount: 2,
            activeTriggerCount: 3,
        });
        ok(stringWidth(foot) <= 138);
        matchAll(foot, [/Tasks 2\/3/, /ch:2/, /trg:3/]);
        const p = mkP("proj-1", "Ops");
        const tU = mkT("t-user", p.id, "/u11111/main", { title: "Normal Chat", createdAt: ts(1) });
        const tB1 = mkT("t-bot-1", p.id, "/b22222/main", {
            title: "Ops Watchdog",
            isBot: true,
            botPersona: { name: "Ops Bot", enabled: true },
            runState: "running",
            createdAt: ts(2),
        });
        const tB2 = mkT("t-bot-2", p.id, "/b33333/main", {
            origin: "bot",
            title: "Alert Relay",
            createdAt: ts(3),
        });
        const mkTrg = (ov: Partial<C.TriggerRecord> = {}): C.TriggerRecord => ({
            id: "trg-1",
            threadId: "t-bot-1",
            label: "Health Check",
            enabled: true,
            once: false,
            match: "any",
            matchers: [{ kind: "timer", cron: "*/5 * * * *" }],
            deliveryMode: "followUp",
            contextMode: "shared",
            triggerCount: 4,
            nextFireAt: "2026-01-01T00:05:00.000Z",
            createdAt: T0,
            updatedAt: T0,
            ...ov,
        });
        const trg2 = mkTrg({
            id: "trg-2",
            label: "Deploy Hook",
            enabled: false,
            once: true,
            matchers: [{ kind: "callback", callbackId: "cb-deploy" }],
            deliveryMode: "steer",
            contextMode: "isolated",
            triggerCount: 0,
            nextFireAt: undefined,
        });
        const mkBind = (
            id: string,
            threadId: string,
            channelId: string,
            ov: Partial<C.SessionChannelBinding>,
        ) =>
            ({
                id,
                threadId,
                channelId,
                inboundEnabled: true,
                outboundEnabled: true,
                replyMode: "fallback",
                createdAt: T0,
                updatedAt: T0,
                ...ov,
            }) as C.SessionChannelBinding;
        const b1 = mkBind("bind-1", "t-bot-1", "bot-tg", { targetChatId: "chat-ops" });
        const b2 = mkBind("bind-2", "t-bot-2", "bot-feishu", {
            label: "Feishu OnCall",
            outboundEnabled: false,
            replyMode: "explicit_only",
        });
        const bots = [
            mkB("bot-tg", "TG Ops", "telegram", true),
            mkB("bot-feishu", "Feishu Alert", "feishu", false),
        ];
        const st = mkSt({
            activeThreadId: "t-bot-1",
            ps: [p],
            ts: [tU, tB1, tB2],
            bots,
            triggers: [mkTrg(), trg2],
            channelBindings: [b1, b2],
        });
        eq(VM.isBotSessionThread(tU), false);
        eq(VM.isBotSessionThread(tB1), true);
        eq(VM.isBotSessionThread(tB2), true);
        deq(
            VM.getBotSessionThreads(st).map((t) => t.id),
            ["t-bot-2", "t-bot-1"],
        );
        eq(VM.getTriggersForThread(st, "t-bot-1").length, 2);
        eq(VM.getChannelBindingsForThread(st, "t-bot-1").length, 1);
        const rows = VM.getSelectableThreadRows(VM.buildTreeRows(st));
        const byT = (id: string) => rows.find((r) => r.threadId === id);
        const [rU, rB1, rB2] = [byT("t-user"), byT("t-bot-1"), byT("t-bot-2")];
        deq([rU?.isBot, rU?.channelBindingCount, rU?.activeTriggerCount], [false, 0, 0]);
        const b1Meta = [
            rB1?.isBot,
            rB1?.botPersonaName,
            rB1?.channelBindingCount,
            rB1?.activeTriggerCount,
        ];
        deq(b1Meta, [true, "Ops Bot", 1, 1]);
        deq([rB2?.isBot, rB2?.channelBindingCount, rB2?.activeTriggerCount], [true, 1, 0]);
        ok(VM.BUILTIN_TUI_SLASH_COMMANDS.some((c) => c.name === "/triggers"));
        eq(VM.isUnknownSlashCommand("/triggers"), false);
        eq(
            VM.formatEventMatcherSummary({ kind: "timer", cron: "*/5 * * * *" }),
            "cron:*/5 * * * *",
        );
        const trgCmd = sl("/triggers", st);
        ok(trgCmd?.kind === "triggers" && trgCmd.threadId === "t-bot-1");
        matchAll(trgCmd.summary, [
            /Triggers \(1\/2 active\)/,
            /Health Check\[cron:\*\/5 \* \* \* \*:on\]/,
            /Deploy Hook\[callback:cb-deploy:off,once\]/,
            /Channels \(1 bound\): TG Ops\[telegram\]@chat-ops\[in\/out\]/,
        ]);
        const noTrg = "No triggers or bound channels for this thread.";
        eq(VM.formatTriggersSummary(st, "t-user"), noTrg);
        hasAll(VM.formatTriggersPanelLines(st, "t-bot-1"), [
            "[BOT] /b22222/main (Ops Bot)",
            "TRIGGERS (1/2 active)",
            "MOUNTED CHANNELS (1)",
        ]);
        const botsCmd = sl("/bots", st);
        ok(botsCmd?.kind === "bots");
        matchAll(botsCmd.summary, [
            /Bot Sessions \(2\):/,
            /Ops Bot\[ch:1,trg:1\/2\]/,
            /Alert Relay\[ch:1,trg:0\]/,
            /Channels \(1\/2 connected\): TG Ops\[telegram:connected\], Feishu Alert\[feishu:stopped\]/,
        ]);
        eq(VM.formatBotsAndSessionsSummary(st), botsCmd.summary);
        hasAll(VM.formatBotsPanelLines(st), [
            "BOT SESSIONS (2)",
            "Ops Bot (/b22222/main) · ch:1 · trg:1/2 [active]",
            "GLOBAL CHANNELS (1/2 connected)",
        ]);
        match(VM.formatTuiHelpSummary(st), /\/triggers/);
    });

    it("renders rich UiRenderSpec nodes natively within width bounds and formats ui_render steps", () => {
        const spec: C.UiRenderSpec = {
            title: "Bench {{env}}",
            summary: "v{{ver}}",
            state: {
                env: "prod",
                ver: 3,
                pct: 72,
                rate: 50,
                query: "latency",
                mode: "fast",
                enabled: true,
                showHidden: false,
            },
            root: {
                type: "box",
                border: true,
                children: [
                    { type: "heading", level: 2, text: "Metrics", subtitle: "live" },
                    { type: "text", text: "Env={{env}} · double={{ver * 2}}" },
                    { type: "text", text: "SHOULD_NOT_APPEAR", visible: "showHidden" },
                    { type: "badge", text: "HEALTHY" },
                    { type: "callout", title: "Tip", text: "Cache warm" },
                    { type: "divider" },
                    { type: "code", language: "ts", code: "const x = 1;\nreturn x;" },
                    {
                        type: "metric",
                        label: "QPS",
                        value: 1200,
                        delta: "+12%",
                        trend: "up",
                        sparkline: [1, 3, 2, 8],
                    },
                    {
                        type: "table",
                        columns: [
                            { key: "svc", label: "Service" },
                            { key: "ms", label: "P95" },
                        ],
                        rows: [
                            { svc: "api", ms: "14ms" },
                            { svc: "worker", ms: "28ms" },
                        ],
                    },
                    {
                        type: "grid",
                        children: [
                            {
                                type: "chart",
                                chartType: "bar",
                                title: "Regions",
                                labels: ["us", "eu"],
                                series: [{ name: "req", values: [100, 50] }],
                                unit: "k",
                            },
                            {
                                type: "chart",
                                chartType: "line",
                                title: "Multi",
                                series: [
                                    { name: "s1", values: [1, 4, 9] },
                                    { name: "s2", values: [2, 3, 5] },
                                ],
                            },
                        ],
                    },
                    { type: "progress", label: "Deploy", value: "{{pct}}", max: 100 },
                    {
                        type: "tabs",
                        defaultTab: "cfg",
                        tabs: [
                            { id: "info", label: "Info", children: [] },
                            {
                                id: "cfg",
                                label: "Config",
                                children: [
                                    {
                                        type: "slider",
                                        label: "Rate",
                                        bind: "rate",
                                        min: 0,
                                        max: 100,
                                        unit: "%",
                                    },
                                    { type: "input", label: "Query", bind: "query" },
                                    {
                                        type: "select",
                                        label: "Mode",
                                        bind: "mode",
                                        options: [
                                            { value: "safe", label: "Safe" },
                                            { value: "fast", label: "Fast" },
                                        ],
                                    },
                                    { type: "checkbox", label: "Enabled", bind: "enabled" },
                                    { type: "button", label: "Apply", action: { type: "reset" } },
                                ],
                            },
                        ],
                    },
                    {
                        type: "collapsible",
                        title: "Embeds",
                        defaultOpen: true,
                        children: [
                            {
                                type: "html",
                                title: "Card",
                                content: "<div><b>Hello</b> World</div>",
                            },
                            { type: "svg", title: "Logo", content: "<svg><circle r='5'/></svg>" },
                        ],
                    },
                ],
            },
        };
        const lines = VM.renderUiSpecLines(spec, 72);
        const joined = lines.join("\n");
        for (const l of lines) ok(stringWidth(l) <= 72, `Line exceeded width 72: ${l}`);
        const expectedUi =
            "◈ Bench prod — v3\n## Metrics — live\nEnv=prod · double=6\n[HEALTHY]\n┃ Tip: Cache warm\nconst x = 1;\n" +
            "QPS: 1200 (▲+12%) ▁▃▂█\nService | P95\napi     | 14ms\n📊 Regions\n100k\ns1:\nDeploy [███████░░░] 72%\n" +
            "Info | [Config]\n[slider rate] Rate: 50% (0..100)\n[input query] Query: latency\n[select mode] Mode: Fast\n" +
            "[x] Enabled (enabled)\n[btn: Apply]\n▾ Embeds\n[html: Card] Hello World\n[svg: Logo]";
        for (const sub of expectedUi.split("\n"))
            ok(joined.includes(sub), `Expected rendered UI to include "${sub}"`);
        ok(!joined.includes("SHOULD_NOT_APPEAR"));
        const step = VM.formatStepLine({
            kind: "ui_render",
            id: "ui-1",
            threadId: "t-1",
            turnId: "turn-1",
            seq: 5,
            createdAt: T0,
            spec,
            plainText: "Bench summary text",
        });
        eq(step.prefix, "◈");
        ok(step.line.includes("[ui] Bench {{env}}") && step.line.includes("Bench summary text"));
    });
});
