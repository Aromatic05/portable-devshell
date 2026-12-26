import assert from "node:assert/strict";
import { describe, it } from "node:test";
import stringWidth from "string-width";
import type * as C from "@portable-devshell/harness-contracts";
import {
    createInitialHarnessClientState,
    type HarnessClientState,
} from "@portable-devshell/harness-client-runtime";
import * as VM from "../src/ViewModel.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const T0 = "2026-01-01T00:00:00.000Z";
const mkT = (id = "t-1", ov: Partial<C.ThreadRecord> = {}): C.ThreadRecord => ({
    id,
    sid: "a7k2m9",
    projectId: "p-1",
    path: "/a7k2m9/main",
    origin: "user",
    lifecycle: "alive",
    runState: "idle",
    driverInstanceId: "drv-1",
    driverKind: "native",
    executionMode: "local-hybrid",
    target: { instance: "local", path: "/repo" },
    title: "Main",
    pendingApprovalCount: 0,
    createdAt: T0,
    updatedAt: T0,
    ...ov,
});
const mkState = (ov: Partial<HarnessClientState> = {}): HarnessClientState => ({
    ...createInitialHarnessClientState(),
    activeThreadId: "t-1",
    threads: { "t-1": mkT() },
    ...ov,
});

describe("TUI enhanced slash commands & status badges", () => {
    it("parses /side, /btw, /settle, /snooze, /title, /fork [turnId], and /rollback --keep-files", () => {
        const st = mkState({
            threadDetails: {
                "t-1": {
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
                    queuedTurns: [],
                    items: [],
                    diff: [],
                    diffComments: [],
                    permissionRules: [],
                    availableCommands: [],
                    pendingQuestions: [],
                    triggers: [],
                    channelBindings: [],
                    planSteps: [],
                },
            },
        });
        const cases: readonly (readonly [string, VM.TuiSlashCommand])[] = [
            [
                "/side How does auth work?",
                { kind: "side_chat", threadId: "t-1", question: "How does auth work?" },
            ],
            [
                "/btw Explain cache TTL",
                { kind: "side_chat", threadId: "t-1", question: "Explain cache TTL" },
            ],
            ["/settle", { kind: "settle_thread", threadId: "t-1", unsettle: false }],
            ["/settle reopen", { kind: "settle_thread", threadId: "t-1", unsettle: true }],
            ["/snooze 30", { kind: "snooze_thread", threadId: "t-1", minutes: 30 }],
            ["/snooze 2h", { kind: "snooze_thread", threadId: "t-1", minutes: 120 }],
            ["/snooze off", { kind: "snooze_thread", threadId: "t-1", minutes: null }],
            ["/title", { kind: "regenerate_title", threadId: "t-1" }],
            ["/fork", { kind: "fork_thread", threadId: "t-1" }],
            ["/fork turn_42", { kind: "fork_thread", threadId: "t-1", fromTurnId: "turn_42" }],
            ["/fork custom-t1", { kind: "fork_thread", threadId: "t-1", fromTurnId: "custom-t1" }],
            ["/fork My Branch", { kind: "fork_thread", threadId: "t-1", title: "My Branch" }],
            ["/rollback", { kind: "rollback_thread", threadId: "t-1" }],
            [
                "/rollback --keep-files",
                { kind: "rollback_thread", threadId: "t-1", restoreFiles: false },
            ],
        ];
        for (const [cmd, expected] of cases) deq(VM.parseTuiSlashCommand(cmd, st), expected, cmd);
        for (const bad of ["/side", "/btw   ", "/settle bogus", "/snooze", "/snooze -5"])
            eq(VM.parseTuiSlashCommand(bad, st)?.kind, "error", bad);
        const term = mkState({ threads: { "t-1": mkT("t-1", { lifecycle: "terminated" }) } });
        for (const ro of ["/settle", "/snooze 10", "/title", "/rollback --keep-files"])
            eq(VM.parseTuiSlashCommand(ro, term)?.kind, "error", ro);
        for (const name of ["/side", "/btw", "/settle", "/snooze", "/title"])
            ok(
                VM.BUILTIN_TUI_SLASH_COMMANDS.some((c) => c.name === name),
                `missing ${name}`,
            );
    });

    it("renders compact settled, snoozed, side, and cache TTL badges", () => {
        const now = Date.parse(T0);
        const thr = mkT("t-1", {
            lifecycle: "settled",
            isSideChat: true,
            snoozedUntil: "2026-01-01T00:30:00.000Z",
            promptCacheExpiresAt: "2026-01-01T00:04:30.000Z",
        });
        const badges = ["side", "settled", "snoozed 30m", "cache TTL 4m30s"];
        deq(VM.formatThreadStatusBadges(thr, now), badges);
        eq(VM.getThreadRunStatusGlyph("idle", "settled", 0), "✓");
        deq(
            VM.formatThreadStatusBadges(
                mkT("t-2", {
                    snoozedUntil: "2025-12-31T23:50:00.000Z",
                    promptCacheExpiresAt: "2025-12-31T23:59:00.000Z",
                }),
                now,
            ),
            [],
        );
        const footer = VM.formatTelemetryFooter({
            columns: 160,
            thread: thr,
            executionMode: "local-hybrid",
            approvalProfile: "workspace-auto",
            bots: [],
            nowMs: now,
        });
        for (const sub of badges)
            ok(footer.includes(sub), `Expected footer to include "${sub}": ${footer}`);
    });
});

describe("renderUiSpecLines & ui_render step formatting", () => {
    it("renders rich UiRenderSpec nodes natively within width bounds", () => {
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
        for (const expected of [
            "◈ Bench prod — v3",
            "## Metrics — live",
            "Env=prod · double=6",
            "[HEALTHY]",
            "┃ Tip: Cache warm",
            "const x = 1;",
            "QPS: 1200 (▲+12%) ▁▃▂█",
            "Service | P95",
            "api     | 14ms",
            "📊 Regions",
            "100k",
            "s1:",
            "Deploy [███████░░░] 72%",
            "Info | [Config]",
            "[slider rate] Rate: 50% (0..100)",
            "[input query] Query: latency",
            "[select mode] Mode: Fast",
            "[x] Enabled (enabled)",
            "[btn: Apply]",
            "▾ Embeds",
            "[html: Card] Hello World",
            "[svg: Logo]",
        ])
            ok(joined.includes(expected), `Expected rendered UI to include "${expected}"`);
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
