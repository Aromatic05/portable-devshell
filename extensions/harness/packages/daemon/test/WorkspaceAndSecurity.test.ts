import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, it } from "node:test";

import {
    BridgeToolSurface,
    type BridgeToolResult,
} from "@portable-devshell/harness-bridge-devshell";
import type {
    DiffFileRecord,
    DirectoryBrowseResponse,
    DriverInstanceConfig,
    JsonObject,
    ProjectAttachedEnvironment,
    VcsMutationResult,
    VcsStatusResponse,
} from "@portable-devshell/harness-contracts";
import {
    NativeDriver,
    buildNativeSystemPrompt,
    type CompiledMessage,
    type ModelChannel,
    type ModelStreamChunk,
} from "@portable-devshell/harness-driver-native";
import { WebSocket } from "ws";

import {
    KeepAwake,
    McpHttpSseTransport,
    TOOL_CALL_NAME,
    TOOL_SEARCH_NAME,
    VcsService,
    WebhookChannelAdapter,
    generateLightweightText,
    isBinaryFormat,
    loadRepoConfig,
    parseGitDiffPatches,
    parsePerFilePatches,
    scanListeningPorts,
    validateGitCloneUrl,
    validateGitRefName,
    validateVcsRelativePath,
    type BridgeScopeGrant,
} from "../src/index.js";

import {
    apiFetch,
    createDaemonHarness,
    createFakeControlClient,
    createFakeToolSurface,
    createMockDriver,
    createScriptedChannel,
    deq,
    eq,
    exists,
    getJson,
    initGitRepo,
    isOrchCode,
    match,
    mkDirect,
    mkFiles,
    mkMcpReq,
    mkMsg,
    mkSampleThread,
    mkScope,
    mkThreadFixtures,
    ok,
    openWs,
    postJson,
    postMcpRpc,
    rejects,
    runGit,
    sleep,
    throws,
    waitFor,
} from "./DaemonTestSupport.js";

async function collectPty(url: string, needle: string, setup?: (ws: WebSocket) => void) {
    let out = "";
    const ws = await openWs(url);
    ws.on("message", (raw) => {
        const p = JSON.parse(String(raw)) as { type: string; data?: string };
        if (p.type === "output" && p.data) out += p.data;
    });
    setup?.(ws);
    await waitFor(() => out.includes(needle), 6_000);
    return ws;
}

describe("Workspace, Security Invariants, MCP Bridge, Execution Modes, Locality & VCS/PTY", () => {
    it("1. B-1 & Iter-C1 HTTP Security: fail-closed webhooks, CSRF 415, attachment XSS/HMAC, /api/fs/dirs & file confinement", async (t) => {
        const tok = "sec-gw-token";
        const h = await createDaemonHarness(t, {
            drivers: [createMockDriver("native")],
            server: { gatewayToken: tok },
            start: false,
        });
        const [workDir, outDir] = [join(h.tempDir, "workspace"), join(h.tempDir, "outside")];
        await mkFiles(h.tempDir, {
            "outside/secret.txt": "top-secret\n",
            "workspace/hello.ts": "export const answer = 42;\n",
            "workspace/escape-link.txt": { symlink: join(outDir, "secret.txt") },
        });
        h.orch.channels.registerAdapter(
            new WebhookChannelAdapter({ id: "no-secret-hook", name: "NoSec" }),
        );
        h.orch.channels.registerAdapter(
            new WebhookChannelAdapter({ id: "auth-hook", name: "Auth", secret: "wh-key" }),
        );
        await h.orch.start();
        const url = h.started!.url;
        const auth = { authorization: `Bearer ${tok}`, "content-type": "application/json" };
        const pid = await h.mkProj("SecProj", workDir);
        const { threadId: tid } = await h.mkThread(pid);
        const body = JSON.stringify({ projectId: pid, message: "x" });
        const jh = { "content-type": "application/json" };
        for (const [ep, hdrs, b, code] of [
            ["/api/webhooks/default-webhook", jh, body, 403],
            ["/api/webhooks/no-secret-hook", jh, body, 403],
            [
                "/api/webhooks/auth-hook",
                { "content-type": "text/plain", "x-webhook-secret": "wh-key" },
                body,
                415,
            ],
            [
                "/api/commands",
                {
                    "content-type": "application/x-www-form-urlencoded",
                    authorization: `Bearer ${tok}`,
                },
                "type=project.create",
                415,
            ],
            ["/api/webhooks/auth-hook", { ...jh, "x-webhook-secret": "wrong" }, body, 403],
            ["/api/webhooks/auth-hook", { ...jh, "x-webhook-secret": "wh-key" }, body, 200],
        ] as const)
            eq(
                (await fetch(`${url}${ep}`, { method: "POST", headers: hdrs, body: b })).status,
                code,
            );
        type Att = { id: string; url: string; mimeType: string; previewDataUrl?: string };
        const upAtt = async (name: string, mimeType: string, buf: Buffer) => {
            const r = await postJson<{ attachment: Att }>(
                `${url}/api/attachments`,
                { name, mimeType, dataBase64: buf.toString("base64") },
                auth,
            );
            return r.json.attachment;
        };
        const svg = await upAtt(
            'evil"x.svg',
            "image/svg+xml\r\nX-Inj: 1",
            Buffer.from("<svg onload=alert(1)></svg>"),
        );
        deq(
            [svg.previewDataUrl, svg.mimeType, svg.url.includes("?att=")],
            [undefined, "application/octet-stream", true],
        );
        const svgGet = await fetch(`${url}${svg.url}`);
        deq(
            [
                svgGet.headers.get("x-content-type-options"),
                svgGet.headers.get("content-security-policy"),
            ],
            ["nosniff", "sandbox"],
        );
        match(svgGet.headers.get("content-disposition") ?? "", /^attachment;/u);
        eq((await fetch(`${url}/api/attachments/${svg.id}?att=9999999999999.bad`)).status, 401);
        const htmlAtt = await upAtt(
            "p.html",
            "text/html",
            Buffer.from("<script>alert(1)</script>"),
        );
        const htmlGet = await fetch(`${url}${htmlAtt.url}`);
        eq(htmlGet.headers.get("content-security-policy"), "sandbox");
        match(htmlGet.headers.get("content-disposition") ?? "", /^attachment;/u);
        const png = await upAtt("big.png", "image/png", Buffer.alloc(600 * 1024, 0x42));
        const pngGet = await fetch(`${url}${png.url}`);
        deq(
            [
                png.previewDataUrl,
                pngGet.headers.get("content-type"),
                pngGet.headers.get("content-disposition"),
            ],
            [undefined, "image/png", null],
        );
        for (const bad of ["/etc", join(homedir(), ".ssh")])
            eq(
                (
                    await fetch(`${url}/api/fs/dirs?path=${encodeURIComponent(bad)}`, {
                        headers: auth,
                    })
                ).status,
                403,
            );
        const fl = await getJson<{ files: string[] }>(
            `${url}/api/threads/${tid}/files?q=hello`,
            auth,
        );
        deq(fl.json.files, ["hello.ts"]);
        const fRes = (
            await getJson<{ content: string; truncated: boolean }>(
                `${url}/api/threads/${tid}/file?path=hello.ts`,
                auth,
            )
        ).json;
        deq([fRes.content, fRes.truncated], ["export const answer = 42;\n", false]);
        for (const p of ["escape-link.txt", "../outside/secret.txt"])
            eq(
                (await fetch(`${url}/api/threads/${tid}/file?path=${p}`, { headers: auth })).status,
                403,
            );
        const note = await upAtt("note.txt", "text/plain", Buffer.from("hello attachment"));
        eq(await (await fetch(`${url}${note.url}`, { headers: auth })).text(), "hello attachment");
        const ex = (
            await postJson<{ stdout: string; exitCode: number }>(
                `${url}/api/threads/${tid}/exec`,
                { command: "printf 'hello-term'" },
                auth,
            )
        ).json;
        deq([ex.stdout, ex.exitCode], ["hello-term", 0]);
    });

    it("2. B-2 & Iter-C1 Bridge Approval Gating (plan/workspace-auto/full-auto, rule persistence) & Workspace Scope Confinement", async (t) => {
        const control = createFakeControlClient();
        const h = await createDaemonHarness(t, { orchestrator: { controlClient: control } });
        const { orch } = h;
        const [workDir, outDir] = [join(h.tempDir, "workspace"), join(h.tempDir, "outside")];
        await mkFiles(h.tempDir, {
            "outside/secret.txt": "top-secret",
            "workspace/escape-link.txt": { symlink: join(outDir, "secret.txt") },
        });
        const pid = await h.mkProj("ApprProj", workDir, { allowedInstances: ["local"] });
        const tPlan = await h.mkThread(pid, { approvalProfile: "plan" });
        const tWs = await h.mkThread(pid, { approvalProfile: "workspace-auto" });
        const sess = await control.openWorkspaceSession({
            instance: "local",
            workspace: workDir,
            remoteManagement: true,
        });
        const surface = new BridgeToolSurface({
            client: control,
            session: sess,
            executionMode: "devshell-strict",
            allowedInstances: ["local"],
        });
        const sig = new AbortController().signal;
        const call = (sc: BridgeScopeGrant, n: string, a: JsonObject) =>
            orch.bridge.callToolForScope(sc, n, a, sig);
        const mkS = (th: typeof tPlan, approvalProfile: BridgeScopeGrant["approvalProfile"]) =>
            mkScope(orch, th, pid, {
                executionMode: "devshell-strict",
                approvalProfile,
                workspacePath: workDir,
                primaryInstance: "local",
                isLocalHost: true,
                allowedInstances: ["local"],
                toolSurface: surface,
            }).scope;
        const planSc = mkS(tPlan, "plan");
        const pTools = orch.bridge.listToolsForScope(planSc).map((x) => x.name);
        ok(
            pTools.includes("ds_file_read") &&
                !pTools.includes("ds_file_edit") &&
                !pTools.includes("ds_bash_run"),
        );
        const pCall = await call(planSc, "ds_bash_run", { command: "echo hi" });
        ok(
            pCall.isError &&
                /Plan mode is read-only/u.test(pCall.output) &&
                control.toolCalls.length === 0,
        );
        const wsSc = mkS(tWs, "workspace-auto");
        eq((await call(wsSc, "ds_file_edit", { path: "src/app.ts" })).isError, undefined);
        const wPerm = h.watch("permissions.updated");
        const bashP = call(wsSc, "ds_bash_run", { command: "pnpm test" });
        const a1 = await h.approveNext(tWs.threadId, "approve_rule");
        wPerm.unsub();
        eq(a1.suggestedRule?.pattern, "pnpm *");
        eq((await bashP).isError, undefined);
        ok(
            wPerm.list.some(
                (e) => e.event.type === "permissions.updated" && e.event.threadId === tWs.threadId,
            ),
        );
        eq((await call(wsSc, "ds_bash_run", { command: "pnpm build" })).isError, undefined);
        const gitP = call(wsSc, "ds_bash_run", { command: "git status" });
        await h.approveNext(tWs.threadId, "approve_project_rule");
        eq((await gitP).isError, undefined);
        const tSup = await h.mkThread(pid, { approvalProfile: "supervised" });
        eq(
            (await call(mkS(tSup, "supervised"), "ds_bash_run", { command: "git diff" })).isError,
            undefined,
        );
        await h.run({
            type: "thread.update",
            threadId: tWs.threadId,
            approvalProfile: "full-auto",
        });
        const fullSc = { ...wsSc, approvalProfile: "full-auto" as const };
        const badPatch =
            "*** Begin Patch\n*** Update File: ../outside/secret.txt\n@@\n-a\n+b\n*** End Patch";
        for (const [tool, args, re] of [
            ["ds_file_edit", { path: "../../etc/passwd" }, /escapes/u],
            [
                "ds_file_read",
                { files: [{ path: "escape-link.txt", view: "raw" }] },
                /escapes the permitted/u,
            ],
            ["ds_file_edit", { changes: badPatch }, /escapes the permitted/u],
            ["ds_file_glob", { patterns: ["../outside/**/*"] }, /escapes the permitted/u],
            [
                "ds_file_grep",
                { pattern: "secret", paths: ["../outside"] },
                /escapes the permitted/u,
            ],
            ["ds_bash_run", { command: "ls", instance: "ssh-forbidden" }, /instance/iu],
        ] as Array<[string, JsonObject, RegExp]>) {
            const res = await call(fullSc, tool, args);
            ok(res.isError && re.test(res.output));
        }
    });

    it("3. B-5, B-6 & Iter-C1 Multi-Agent MCP Bridge: HTTP/SSE, progressive list, IDOR/ACL, attenuation, wakeup, flood poll, transcript, & 24KB cap", async (t) => {
        const parentMsgs: string[] = [];
        const fakeCodex = createMockDriver("codex");
        const control = createFakeControlClient({
            toolHandler: async (req) => {
                req.onProgress?.("chunk-1\n");
                req.onProgress?.("chunk-2\n");
                return { text: "done-progress" };
            },
        });
        const h = await createDaemonHarness(t, {
            drivers: [
                new NativeDriver({
                    channelFactory: () => ({
                        async *stream(req) {
                            const last = [...req.messages].reverse().find((m) => m.role === "user");
                            if (last) parentMsgs.push(last.content);
                            yield { type: "text_delta", delta: "Ack." };
                            yield { type: "done" };
                        },
                    }),
                }),
                fakeCodex,
            ],
            orchestrator: { controlClient: control },
            server: true,
        });
        const { orch, store, tempDir } = h;
        store.upsertDriverConfig({ ...store.getDriverConfig("native-default")!, model: "gpt-5.4" });
        const mcpUrl = h.started!.mcpBridgeUrl;
        const sig = new AbortController().signal;
        const [projA, projB] = [
            await h.mkProj("Collab", tempDir, { allowedInstances: ["local"] }),
            await h.mkProj("Other", tempDir),
        ];
        const otherMem = await h.run<{ memoryId: string }>({
            type: "memory.upsert",
            scope: "project",
            projectId: projB,
            key: "sec",
            title: "S",
            content: "Keep",
        });
        const tA = await h.mkThread(projA, { sid: "aaaa1111", approvalProfile: "full-auto" });
        const tB = await h.mkThread(projA, { sid: "bbbb2222" });
        deq([tA.path, tB.path], ["/aaaa1111/main", "/bbbb2222/main"]);
        const sess = await control.openWorkspaceSession({ instance: "local", workspace: tempDir });
        const { token, exec: direct } = mkDirect(orch, tA, projA, {
            approvalProfile: "full-auto",
            workspacePath: tempDir,
            primaryInstance: "local",
            isLocalHost: true,
            exposureMode: "eager",
            toolSurface: new BridgeToolSurface({
                client: control,
                session: sess,
                executionMode: "devshell-strict",
            }),
        });
        const dc = (n: string, a: JsonObject, cb?: (c: string) => void) =>
            direct.callTool(n, a, sig, cb);
        const prog: string[] = [];
        eq(
            (await dc("ds_bash_run", { command: "echo hi" }, (c) => prog.push(c))).output,
            "done-progress",
        );
        deq(prog, ["chunk-1\n", "chunk-2\n"]);
        const sid = (await postMcpRpc(mcpUrl, token, "initialize")).res.headers.get(
            "mcp-session-id",
        )!;
        ok(sid.length >= 16);
        const sseChunks: string[] = [];
        const u = new URL(mcpUrl);
        const sseReq = httpRequest(
            {
                hostname: u.hostname,
                port: u.port,
                path: u.pathname,
                method: "GET",
                headers: { authorization: `Bearer ${token}`, "mcp-session-id": sid },
            },
            (res) => res.on("data", (c: Buffer) => sseChunks.push(c.toString("utf8"))),
        );
        sseReq.end();
        try {
            await waitFor(() => sseChunks.join("").includes(": connected"));
            const rpc = (m: string, p?: Record<string, unknown>, id = 2) =>
                postMcpRpc(mcpUrl, token, m, p, id, sid);
            const listTools = async (id: number) =>
                (
                    (await rpc("tools/list", undefined, id)).body.result as {
                        tools: Array<{ name: string }>;
                    }
                ).tools.map((x) => x.name);
            const callRpcText = async (name: string, args: Record<string, unknown>, id: number) =>
                (
                    (await rpc("tools/call", { name, arguments: args }, id)).body.result as {
                        content: Array<{ text: string }>;
                    }
                ).content[0]!.text;
            const before = await listTools(2);
            ok(
                before.includes("memory") &&
                    before.includes("agent_inspect") &&
                    before.includes("agent_interact") &&
                    before.includes("agent_spawn") &&
                    !before.includes("agent_poll"),
            );
            await callRpcText(
                "memory",
                {
                    action: "upsert",
                    scope: "project",
                    key: "acl",
                    title: "ACL",
                    content: "Unknown Agent.",
                },
                3,
            );
            ok(
                (
                    await callRpcText("memory", { action: "search", query: "Unknown Agent" }, 4)
                ).includes("acl"),
            );
            eq(
                (
                    await dc("memory", {
                        action: "upsert",
                        id: otherMem.memoryId,
                        scope: "project",
                        key: "x",
                        title: "X",
                        content: "Bad",
                    })
                ).isError,
                true,
            );
            eq(store.getMemory(otherMem.memoryId)?.content, "Keep");
            const spawned = JSON.parse(
                await callRpcText(
                    "agent_spawn",
                    {
                        name: "codex-review",
                        task: "Audit ACL",
                        driver: "codex",
                        reasoningEffort: "max",
                    },
                    5,
                ),
            ) as { agent: string; driver: string };
            deq([spawned.agent, spawned.driver], ["/aaaa1111/main/codex-review", "codex"]);
            await waitFor(() => sseChunks.join("").includes("notifications/tools/list_changed"));
            const after = await listTools(6);
            ok(
                after.includes("agent_poll") &&
                    after.includes("agent_interact") &&
                    after.includes("agent_manage"),
            );
            await orch.effects.drain();
            eq(fakeCodex.receivedPrompts.length, 1);
            ok(
                parentMsgs.some((m) =>
                    m.includes("[Reactive Wakeup from /aaaa1111/main/codex-review (completed)]"),
                ),
            );
            ok(
                store
                    .listItems(tA.threadId)
                    .some(
                        (i) =>
                            i.kind === "agent_event" &&
                            i.targetPath === "/aaaa1111/main/codex-review" &&
                            i.eventKind === "completed",
                    ),
            );
            match(
                (await dc("agent_poll", { cursor: 0, timeoutMs: 0 })).output,
                /ok:codex:Audit ACL/u,
            );
            match(
                (
                    await dc("agent_inspect", {
                        view: "transcript",
                        agent: "codex-review",
                        limit: 10,
                    })
                ).output,
                /ok:codex:Audit ACL/u,
            );
            // Cross-project thread must remain invisible/denied
            const tOtherProj = await h.mkThread(projB, { sid: "cccc3333" });
            eq(
                (await dc("agent_interact", { agent: tOtherProj.path, message: "peek" })).output,
                "Unknown Agent",
            );
            eq(
                (await dc("agent_inspect", { view: "transcript", agent: tOtherProj.path })).output,
                "Unknown Agent",
            );
            eq(
                (await dc("agent_inspect", { view: "transcript", agent: "/99999999/main" })).output,
                "Unknown Agent",
            );
            // Interrupt across same-project sessions remains forbidden (descendant-only)
            eq(
                (
                    await dc("agent_interact", {
                        agent: "/bbbb2222/main",
                        message: "stop",
                        mode: "interrupt",
                    })
                ).isError,
                true,
            );
            const spP = await h.mkT(projA, "native-default", "devshell-strict", {
                sid: "sec12345",
                approvalProfile: "workspace-auto",
            });
            const sSc = mkScope(orch, spP, projA, {
                executionMode: "devshell-strict",
                approvalProfile: "workspace-auto",
                allowedInstances: ["local"],
            }).scope;
            const callS = (sc: BridgeScopeGrant, n: string, a: JsonObject) =>
                orch.bridge.callToolForScope(sc, n, a, sig);
            const attSp = await callS(sSc, "agent_spawn", {
                name: "w1",
                task: "Check",
                driver: "codex",
                executionMode: "local-hybrid",
                approvalProfile: "full-auto",
            });
            const aCh = h.th((JSON.parse(attSp.output) as { threadId: string }).threadId)!;
            deq(
                [
                    aCh.executionMode,
                    aCh.approvalProfile,
                    aCh.capabilityBoundary?.maxDepth,
                    aCh.capabilityBoundary?.allowedInstances,
                ],
                ["devshell-strict", "workspace-auto", 1, ["local"]],
            );
            eq(
                (await callS(sSc, "agent_spawn", { name: "bad", task: "x", driver: "invalid" }))
                    .isError,
                true,
            );
            eq(
                (await callS(sSc, "agent_interact", { agent: spP.path, message: "self" })).isError,
                true,
            );
            const cSc = mkScope(orch, { threadId: aCh.id, sid: aCh.sid, path: aCh.path }, projA, {
                parentThreadId: spP.threadId,
                parentPath: spP.path,
                executionMode: "devshell-strict",
                approvalProfile: "plan",
                currentDepth: 1,
            }).scope;
            eq(
                (
                    await callS(cSc, "agent_interact", {
                        agent: "parent",
                        message: "stop",
                        mode: "interrupt",
                    })
                ).isError,
                true,
            );
            eq(
                (await callS(cSc, "agent_manage", { agent: "parent", action: "terminate" })).output,
                "Unknown Agent",
            );
            await orch.effects.drain();
            const noisy = await h.mkThread(projA, { parentThreadId: tA.threadId, name: "noisy" });
            const startCur = store.latestSeq;
            const now = new Date().toISOString();
            const nSc = { projectId: projA, sid: tA.sid, threadId: noisy.threadId };
            const turn = {
                id: "tn",
                threadId: noisy.threadId,
                state: "running" as const,
                inputText: "f",
                mode: "followUp" as const,
                startedAt: now,
            };
            store.appendEvent({ type: "turn.started", turn }, nSc);
            const msgItem = {
                kind: "assistant_message" as const,
                id: "in",
                threadId: noisy.threadId,
                turnId: "tn",
                seq: 1,
                text: "",
                streaming: true,
                createdAt: now,
            };
            store.appendEvent({ type: "item.appended", item: msgItem }, nSc);
            for (let i = 0; i < 250; i += 1)
                store.appendEvent(
                    {
                        type: "item.delta",
                        threadId: noisy.threadId,
                        turnId: "tn",
                        itemId: "in",
                        field: "text",
                        delta: "x",
                    },
                    nSc,
                );
            store.appendEvent(
                { type: "turn.completed", turn: { ...turn, state: "completed", finishedAt: now } },
                nSc,
            );
            const flood = JSON.parse(
                (await dc("agent_poll", { cursor: startCur, timeoutMs: 0 })).output,
            ) as { cursor: number; events: Array<{ kind: string; threadId: string }> };
            ok(
                flood.events.some((e) => e.threadId === noisy.threadId && e.kind === "completed") &&
                    flood.cursor === store.latestSeq,
            );
            for (let i = 0; i < 6; i += 1)
                await h.run({
                    type: "memory.upsert",
                    scope: "project",
                    projectId: projA,
                    key: `big-${i}`,
                    title: `B${i}`,
                    content: "X".repeat(6_000),
                });
            const big = await dc("memory", { action: "search", scope: "project", limit: 20 });
            ok(
                Buffer.byteLength(big.output, "utf8") <= 24 * 1024 + 256 &&
                    /\[truncated:/u.test(big.output),
            );
            const delRes = await fetch(mcpUrl, {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}`, "mcp-session-id": sid },
            });
            deq([delRes.status, (await rpc("ping", undefined, 7)).status], [204, 404]);
            const ttlTransport = new McpHttpSseTransport(
                {
                    resolveScope: (tk) => orch.bridge.resolveScope(tk),
                    listToolsForScope: (sc, opts) => orch.bridge.listToolsForScope(sc, opts),
                    callToolForScope: (sc, n, inp, sg, onP, opts) =>
                        orch.bridge.callToolForScope(sc, n, inp, sg, onP, opts),
                },
                { sessionIdleTtlMs: 50, sweepIntervalMs: 0 },
            );
            try {
                const initRes = await ttlTransport.handleWebRequest(
                    mkMcpReq(token, { jsonrpc: "2.0", id: 1, method: "initialize" }),
                );
                const ttlSid = initRes.headers.get("mcp-session-id")!;
                deq(
                    [
                        ttlTransport.sessionCount,
                        ttlTransport.evictIdleSessions(Date.now() + 100),
                        ttlTransport.sessionCount,
                    ],
                    [1, 1, 0],
                );
                eq(
                    (
                        await ttlTransport.handleWebRequest(
                            mkMcpReq(
                                token,
                                { jsonrpc: "2.0", id: 2, method: "ping" },
                                { sid: ttlSid },
                            ),
                        )
                    ).status,
                    404,
                );
                const bigStream = new ReadableStream<Uint8Array>({
                    start(ctrl) {
                        const chunk = new Uint8Array(512 * 1024).fill(65);
                        for (let i = 0; i < 5; i += 1) ctrl.enqueue(chunk);
                        ctrl.close();
                    },
                });
                eq(
                    (
                        await ttlTransport.handleWebRequest(
                            mkMcpReq(token, undefined, { rawBody: bigStream }),
                        )
                    ).status,
                    413,
                );
            } finally {
                ttlTransport.close();
            }
            const seenSignals = new Map<string, AbortSignal>();
            const resolvers = new Map<string, () => void>();
            const isoTransport = new McpHttpSseTransport(
                {
                    resolveScope: (tk) => orch.bridge.resolveScope(tk),
                    listToolsForScope: () => [
                        {
                            name: "slow_iso",
                            description: "slow",
                            inputSchema: { type: "object" },
                            source: "bridge",
                        },
                    ],
                    callToolForScope: (_sc, _n, inp, sig) =>
                        new Promise((resolve) => {
                            const tag = String((inp as Record<string, unknown>).tag ?? "");
                            seenSignals.set(tag, sig);
                            resolvers.set(tag, () => resolve({ output: `done:${tag}` }));
                            sig.addEventListener(
                                "abort",
                                () => resolve({ output: `aborted:${tag}` }),
                                { once: true },
                            );
                        }),
                },
                { sweepIntervalMs: 0 },
            );
            try {
                const isoSid = (
                    await isoTransport.handleWebRequest(
                        mkMcpReq(token, { jsonrpc: "2.0", id: 1, method: "initialize" }),
                    )
                ).headers.get("mcp-session-id")!;
                const [acA, acB] = [new AbortController(), new AbortController()];
                const [callA, callB] = (
                    [
                        [10, "A", acA],
                        [11, "B", acB],
                    ] as const
                ).map(([id, tag, ac]) =>
                    isoTransport.handleWebRequest(
                        mkMcpReq(
                            token,
                            {
                                jsonrpc: "2.0",
                                id,
                                method: "tools/call",
                                params: { name: "slow_iso", arguments: { tag } },
                            },
                            { sid: isoSid, signal: ac.signal },
                        ),
                    ),
                );
                await sleep(20);
                acA.abort();
                await sleep(10);
                deq([seenSignals.get("A")?.aborted, seenSignals.get("B")?.aborted], [true, false]);
                resolvers.get("B")?.();
                const [resA, resB] = await Promise.all([callA!, callB!]);
                deq([resA.status, resB.status], [200, 200]);
                match(await resB.text(), /done:B/);
            } finally {
                isoTransport.close();
            }
            // Malformed percent-encoding in attachment route returns HTTP 400 (not 500)
            const badAttRes = await fetch(`${h.started!.url}/api/attachments/%E0%A4%A`);
            eq(badAttRes.status, 400);
            await orch.effects.drain();
        } finally {
            sseReq.destroy();
        }
    });

    it("4. 3-Tier Execution Modes, Attached Environments, Exposure Modes, Remote Instances & PTC", async (t) => {
        const control = createFakeControlClient({
            instances: [
                { name: "local", ready: true, kind: "local", homeDirectory: tmpdir() },
                {
                    name: "gpu-box",
                    ready: true,
                    kind: "ssh",
                    homeDirectory: "/home/gpu",
                    remoteAllowed: true,
                },
                { name: "staging", ready: true, kind: "remote" },
                { name: "offline-node", ready: false, kind: "remote" },
            ],
        });
        const [native, claude, codex, acp] = [
            createMockDriver("native", { capabilities: { disableBuiltinTools: true } }),
            createMockDriver("claude", { capabilities: { disableBuiltinTools: true } }),
            createMockDriver("codex", { capabilities: { disableBuiltinTools: false } }),
            createMockDriver("acp"),
        ];
        const h = await createDaemonHarness(t, {
            drivers: [native, claude, codex, acp],
            orchestrator: {
                controlClient: control,
                bridgeEndpointUrl: "http://127.0.0.1:4399/mcp/bridge",
            },
        });
        const { orch, store, tempDir } = h;
        store.upsertDriverConfig({ ...store.getDriverConfig("native-default")!, model: "gpt-5.4" });
        const attached: ProjectAttachedEnvironment[] = [
            { instance: "gpu-box", workspace: "/data/ml", label: "GPU" },
        ];
        const attP = await h.mkProj("Multi", tempDir, { attachedEnvironments: attached });
        await h.run({ type: "project.update", projectId: attP, name: "MultiRenamed" });
        deq(store.getProject(attP)?.attachedEnvironments, attached);
        const tAtt = await h.mkThread(attP);
        deq(h.permInstances(tAtt.threadId), ["local", "gpu-box"]);
        const tNarrow = await h.mkThread(attP, {
            capabilityBoundary: { allowedInstances: ["local", "rogue"] },
        });
        deq(h.permInstances(tNarrow.threadId), ["local"]);
        await h.sendWait(tAtt.threadId, "hi");
        deq(
            [control.openCalls[0]?.attachedEnvironments, control.openCalls[0]?.allowedInstances],
            [attached, ["local", "gpu-box"]],
        );
        deq(native.contexts[0]?.attachedEnvironments, attached);
        await h.run({ type: "project.update", projectId: attP, attachedEnvironments: null });
        deq(
            [store.getProject(attP)?.attachedEnvironments, h.permInstances(tAtt.threadId)],
            [undefined, undefined],
        );
        const locOnlyP = await h.mkProj("LocalOnly", tempDir, {
            attachedEnvironments: [{ instance: "local", workspace: tempDir }],
        });
        await h.sendWait((await h.mkThread(locOnlyP)).threadId, "loc");
        eq(native.contexts[1]?.availableRemoteInstances, undefined);
        const openP = await h.mkProj("Modes", tempDir);
        const opensBefore = control.openCalls.length;
        const tDis = await h.mkT(openP, "claude-cli", "devshell-disabled");
        const preDis = await h.stats(tDis.threadId);
        deq([preDis?.devshellEnabled, preDis?.exposureMode], [false, "eager"]);
        await h.sendWait(tDis.threadId, "dis");
        const c0 = claude.contexts[0];
        deq(
            [control.openCalls.length, c0?.mcpBridge, c0?.availableRemoteInstances],
            [opensBefore, undefined, undefined],
        );
        deq([c0?.toolDiscoveryMode, c0?.strictKeepWebSearch], ["progressive", true]);
        const tHybC = await h.mkT(openP, "codex-cli", "local-hybrid");
        codex.onRunTurn = async (_i, ctx) => {
            deq(
                [ctx.mcpBridge?.exposureMode, ctx.availableRemoteInstances],
                ["deferred-proxy", ["gpu-box", "staging"]],
            );
            const names = (await ctx.toolExecutor!.listTools()).map((x) => x.name);
            ok(
                names.includes(TOOL_SEARCH_NAME) &&
                    names.includes(TOOL_CALL_NAME) &&
                    !names.includes("ds_file_read") &&
                    !names.includes("ds_bash_run"),
            );
            const sr = await ctx.toolExecutor!.callTool(
                TOOL_SEARCH_NAME,
                { query: "code_eval" },
                ctx.signal,
            );
            ok(sr.output.includes("ds_code_eval") && !sr.output.includes("ds_environ_info"));
            return { status: "completed", assistantText: "ok" };
        };
        await h.sendWait(tHybC.threadId, "hyb");
        ok(((await h.stats(tHybC.threadId))?.searchableCount ?? 0) > 0);
        await h.sendWait((await h.mkT(openP, "agy-acp", "local-hybrid")).threadId, "acp");
        deq(
            [acp.contexts[0]?.mcpBridge?.exposureMode, acp.contexts[0]?.availableRemoteInstances],
            ["deferred-proxy", ["gpu-box", "staging"]],
        );
        const tStrictCl = await h.mkT(openP, "claude-cli", "devshell-strict");
        claude.onRunTurn = async (_i, ctx) => {
            deq(
                [ctx.mcpBridge?.exposureMode, ctx.availableRemoteInstances],
                ["eager", ["gpu-box", "staging"]],
            );
            const names = (await ctx.toolExecutor!.listTools()).map((x) => x.name);
            ok(
                names.includes("ds_file_read") &&
                    names.includes("ds_bash_run") &&
                    !names.includes(TOOL_SEARCH_NAME),
            );
            return { status: "completed", assistantText: "ok" };
        };
        await h.sendWait(tStrictCl.threadId, "strict");
        eq((await h.stats(tStrictCl.threadId))?.searchableCount, 0);
        let natOut = "";
        native.onRunTurn = async (_i, ctx) => {
            const names = (await ctx.toolExecutor!.listTools()).map((x) => x.name);
            ok(
                names.includes("ds_file_read") &&
                    names.includes("agent_inspect") &&
                    names.includes("agent_interact") &&
                    names.includes("ui_render") &&
                    names.includes(TOOL_SEARCH_NAME) &&
                    !names.includes("ds_code_eval") &&
                    !names.includes("memory"),
            );
            const sr = await ctx.toolExecutor!.callTool(
                TOOL_SEARCH_NAME,
                { query: "code_eval" },
                ctx.signal,
            );
            ok(sr.output.includes("ds_code_eval"));
            natOut = (
                await ctx.toolExecutor!.callTool(
                    TOOL_CALL_NAME,
                    { name: "ds_task_inspect", arguments: { taskId: "t1" } },
                    ctx.signal,
                )
            ).output;
            return { status: "completed", assistantText: "ok" };
        };
        await h.sendWait((await h.mkT(openP, "native-default", "local-hybrid")).threadId, "prog");
        eq(natOut, "executed:ds_task_inspect@local");
        const remP = await h.mkProj("Rem", "/home/gpu/app", {
            target: { instance: "gpu-box", path: "/home/gpu/app" },
        });
        codex.onRunTurn = async (_i, ctx) => {
            const sr = await ctx.toolExecutor!.callTool(
                TOOL_SEARCH_NAME,
                { query: "file_read" },
                ctx.signal,
            );
            ok(sr.output.includes("ds_file_read"));
            return { status: "completed", assistantText: "ok" };
        };
        await h.sendWait((await h.mkT(remP, "codex-cli", "local-hybrid")).threadId, "rem");
        await h.run({ type: "settings.update", patch: { toolDiscoveryMode: "eager" } });
        const eagerTh = await h.mkT(openP, "codex-cli", "local-hybrid");
        eq((await h.stats(eagerTh.threadId))?.exposureMode, "eager");
        const ptcTools = [
            "ds_file_read",
            "ds_file_edit",
            "ds_file_glob",
            "ds_file_grep",
            "ds_bash_run",
            "ds_code_eval",
            "ds_task_inspect",
        ];
        const ptcScope = mkScope(
            orch,
            { threadId: "t-ptc", sid: "s-ptc", path: "/s-ptc/main" },
            "p-ptc",
            {
                exposureMode: "deferred-proxy",
                approvalProfile: "workspace-auto",
                toolSurface: createFakeToolSurface(ptcTools),
            },
        ).scope;
        eq(
            orch.bridge
                .listToolsForScope({ ...ptcScope, enableProgrammaticToolCalling: false })
                .some((x) => x.name === "ds_code_eval"),
            false,
        );
        const withPtc = orch.bridge.listToolsForScope({
            ...ptcScope,
            enableProgrammaticToolCalling: true,
        });
        ok(
            withPtc.some((x) => x.name === "ds_code_eval") &&
                !withPtc.some((x) => x.name === "ds_task_inspect"),
        );
        ok(
            orch.bridge
                .listToolsForScope(ptcScope, { enableProgrammaticToolCalling: true })
                .some((x) => x.name === "ds_code_eval"),
        );
        const sampleTh = mkSampleThread({
            id: "t-ptc",
            target: { instance: "local", path: tempDir },
        });
        const pOff = await buildNativeSystemPrompt({
            thread: sampleTh,
            tools: withPtc,
            discoverWorkspaceFiles: false,
            enableProgrammaticToolCalling: false,
        });
        const pOn = await buildNativeSystemPrompt({
            thread: sampleTh,
            tools: withPtc,
            discoverWorkspaceFiles: false,
            enableProgrammaticToolCalling: true,
        });
        ok(
            !pOff.includes("Batch / Programmatic Tool Calling (PTC)") &&
                pOn.includes("Batch / Programmatic Tool Calling (PTC)") &&
                pOn.includes("ds_code_eval"),
        );
        let capSys = "";
        const chan: ModelChannel = {
            async *stream(req): AsyncGenerator<ModelStreamChunk> {
                const sys = req.messages.find((m: CompiledMessage) => m.role === "system");
                capSys = typeof sys?.content === "string" ? sys.content : "";
                yield { type: "text_delta", delta: "Done." };
                yield { type: "done" };
            },
        };
        const ptcCfg: DriverInstanceConfig = {
            id: "native-default",
            name: "Native",
            driver: "native",
            enabled: true,
            apiProtocol: "openai-responses",
            model: "gpt-5.4",
        };
        await new NativeDriver({ channelFactory: () => chan }).runTurn(ptcCfg, {
            thread: sampleTh,
            turnId: "t1",
            inputText: "Inspect",
            mode: "followUp",
            history: [],
            toolExecutor: orch.bridge.createDirectToolExecutor({
                ...ptcScope,
                enableProgrammaticToolCalling: true,
            }),
            enableProgrammaticToolCalling: true,
            requestApproval: async () => "approve",
            emit: () => undefined,
            signal: new AbortController().signal,
        });
        ok(capSys.includes("Batch / Programmatic Tool Calling (PTC)"));
    });

    it("5. P0-1 & Iter-C1: locality, Control auto-recovery, instances.updated, remote IPC schemas, & remote approval", async (t) => {
        const control = createFakeControlClient({
            connected: false,
            instances: [
                {
                    name: "aromatic-pc",
                    ready: true,
                    kind: "local",
                    homeDirectory: homedir(),
                    remoteAllowed: true,
                },
                {
                    name: "gpu-box",
                    ready: true,
                    kind: "ssh",
                    homeDirectory: "/home/gpu",
                    remoteAllowed: true,
                },
            ],
            toolHandler: async (req): Promise<BridgeToolResult> => {
                if (req.toolName === "ds_file_glob")
                    return {
                        text: "",
                        structured: {
                            entries: [
                                { path: "src", type: "directory" },
                                { path: "src/app.ts", type: "file" },
                            ],
                        },
                    };
                if (req.toolName === "ds_file_read")
                    return {
                        text: "",
                        structured: { files: [{ path: "src/app.ts", content: "remote gpu" }] },
                    };
                if (req.toolName === "ds_bash_run") {
                    const c = String((req.input as { command?: string }).command ?? "");
                    if (c.includes("git -c core.quotepath=false diff")) {
                        const d =
                            "diff --git a/src/app.ts b/src/app.ts\nindex 111..222 100644\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1,2 @@\n export const x = 1;\n+export const y = 2;";
                        return { text: d, structured: { stdout: d, exitCode: 0 } };
                    }
                    if (c.includes("SHOW_HIDDEN=")) {
                        const out = "EXISTS\nD\tprojects\nF\tnotes.md\n";
                        return { text: out, structured: { stdout: out, exitCode: 0 } };
                    }
                    return {
                        text: "gpu-ok",
                        structured: { stdout: "gpu-ok\n", stderr: "", exitCode: 0 },
                    };
                }
                return { text: "ok" };
            },
        });
        const h = await createDaemonHarness(t, {
            drivers: [createMockDriver("native")],
            orchestrator: { controlClient: control },
            server: true,
        });
        const { orch } = h;
        const repoDir = join(h.tempDir, "repo");
        await initGitRepo(repoDir, { "README.md": "hello\n", "notes.txt": "local-file-content\n" });
        const url = h.started!.url;
        const offLoc = await orch.resolveInstanceLocality("");
        deq(
            [
                offLoc.isLocalHost,
                offLoc.resolvedName,
                (await orch.resolveInstanceLocality("gpu-box")).isLocalHost,
            ],
            [true, "local", false],
        );
        const wInst = h.watch("instances.updated");
        eq((await orch.getInstanceStatuses())[0]?.name, "local");
        control.reprobeResult = true;
        const rec = await orch.getInstanceStatuses();
        wInst.unsub();
        ok(
            control.reprobeCalls >= 2 &&
                rec.length === 2 &&
                rec[0]?.name === "aromatic-pc" &&
                wInst.list.length >= 1,
        );
        eq((await orch.resolveInstanceLocality("")).resolvedName, "aromatic-pc");
        eq((await orch.resolveInstanceLocality("gpu-box")).homeDirectory, "/home/gpu");
        const locT = await h.mkThread(
            await h.mkProj("LocalPC", repoDir, {
                target: { instance: "aromatic-pc", path: repoDir },
            }),
        );
        ok(
            (
                await getJson<{ files: string[] }>(`${url}/api/threads/${locT.threadId}/files`)
            ).json.files.includes("notes.txt"),
        );
        eq(
            (
                await getJson<{ content: string }>(
                    `${url}/api/threads/${locT.threadId}/file?path=notes.txt`,
                )
            ).json.content,
            "local-file-content\n",
        );
        const lExec = (
            await postJson<{ stdout: string; exitCode: number }>(
                `${url}/api/threads/${locT.threadId}/exec`,
                { command: "echo hi-pc" },
            )
        ).json;
        ok(lExec.exitCode === 0 && /hi-pc/u.test(lExec.stdout));
        await h.send(locT.threadId, "hi");
        await h.drain(locT.threadId);
        ok(
            control.openCalls.some((s) => s.instance === "aromatic-pc") &&
                control.openCalls.every((s) => s.instance !== ""),
        );
        const remP = await h.mkProj("RemGPU", "/home/gpu/work", {
            target: { instance: "gpu-box", path: "/home/gpu/work" },
        });
        const remT = await h.mkThread(remP);
        eq(h.th(remT.threadId)?.executionMode, "devshell-strict");
        deq(await orch.listThreadFiles(remT.threadId, "", 50), ["src/app.ts"]);
        deq(await orch.listThreadFiles(remT.threadId, "", 50, { includeDirs: true }), [
            "src/",
            "src/app.ts",
        ]);
        deq(control.toolCalls.find((c) => c.toolName === "ds_file_glob")?.input, {
            patterns: ["**/*"],
        });
        eq((await orch.readThreadFile(remT.threadId, "src/app.ts")).content, "remote gpu");
        deq(control.toolCalls.find((c) => c.toolName === "ds_file_read")?.input, {
            files: [{ path: "src/app.ts", view: "raw" }],
        });
        eq((await orch.execThreadCommand(remT.threadId, "nvidia-smi")).stdout, "gpu-ok\n");
        eq((await orch.getThreadDiff(remT.threadId))[0]?.additions, 1);
        const rBrowse = (
            await getJson<DirectoryBrowseResponse>(
                `${url}/api/fs/dirs?instance=gpu-box&path=${encodeURIComponent("~/")}`,
            )
        ).json;
        eq(rBrowse.path, "/home/gpu");
        deq(
            rBrowse.entries.map((e) => `${e.kind}:${e.name}`),
            ["directory:projects", "file:notes.md"],
        );
        const rSess = await control.openWorkspaceSession({
            instance: "gpu-box",
            workspace: "/home/gpu/work",
        });
        const rScope = mkScope(orch, remT, remP, {
            executionMode: "devshell-strict",
            approvalProfile: "workspace-auto",
            workspacePath: "/home/gpu/work",
            primaryInstance: "gpu-box",
            isLocalHost: false,
            toolSurface: new BridgeToolSurface({
                client: control,
                session: rSess,
                executionMode: "devshell-strict",
            }),
        }).scope;
        const editP = orch.bridge.callToolForScope(
            rScope,
            "ds_file_edit",
            { path: "src/app.ts", old_str: "1", new_str: "2" },
            new AbortController().signal,
        );
        await h.approveNext(remT.threadId, "approve");
        eq((await editP).isError, undefined);
    });

    it("6. VCS, Worktrees (B-7 & confinement), Diff (ignoreWhitespace, baseRef, mnemonicPrefix, comments), Mutations, Exec Guard & /terminal PTY", async (t) => {
        const tok = "vcs-pty-secret";
        const h = await createDaemonHarness(t, {
            drivers: [
                new NativeDriver({
                    channelFactory: () =>
                        createScriptedChannel([
                            [{ type: "text_delta", delta: "ok" }, { type: "done" }],
                        ]),
                }),
            ],
            server: { gatewayToken: tok },
        });
        const { orch, store, tempDir: dir, dataDir } = h;
        const vcs = new VcsService({ worktreesRoot: join(dataDir, "worktrees") });
        const [repoDir, bareDir, outSec] = [
            join(dir, "repo-main"),
            join(dir, "source.git"),
            join(dir, "outside-secret.txt"),
        ];
        await writeFile(outSec, "TOP_SECRET_DATA\n");
        await initGitRepo(repoDir, {
            "a.txt": "hello world\nsecond line\n",
            "b.txt": "beta\n",
            "README.md": "# Test\n",
        });
        await runGit(repoDir, ["config", "diff.mnemonicPrefix", "true"]);
        await runGit(dir, ["clone", "--bare", repoDir, bareDir]);
        const url = h.started!.url;
        const auth = { authorization: `Bearer ${tok}`, "content-type": "application/json" };
        const browse = (
            await getJson<DirectoryBrowseResponse>(
                `${url}/api/fs/dirs?path=${encodeURIComponent(dir)}`,
                auth,
            )
        ).json;
        ok(
            browse.exists &&
                browse.entries.some((e) => e.name === "repo-main" && e.kind === "directory"),
        );
        eq(
            (
                await getJson<DirectoryBrowseResponse>(
                    `${url}/api/fs/dirs?path=${encodeURIComponent("~")}`,
                    auth,
                )
            ).json.path,
            homedir(),
        );
        const initP = await h.run<{ projectId: string; path: string }>({
            type: "project.init_git",
            name: "fresh-git",
            parentDir: dir,
        });
        eq(await vcs.isGitRepo(initP.path), true);
        for (const badUrl of [bareDir, `file://${bareDir}`, "--upload-pack=evil", "ext::sh -c id"])
            await rejects(() =>
                h.run({ type: "project.clone_git", url: badUrl, parentDir: dir, name: "cloned" }),
            );
        for (const [fn, re] of [
            [
                () => vcs.createWorktree(repoDir, "-bad-branch", join(dataDir, "wt1")),
                /Invalid branchName/u,
            ],
            [
                () => vcs.restoreCheckpoint(repoDir, "HEAD"),
                /must start with "refs\/harness\/checkpoints\/"/u,
            ],
            [() => vcs.removeWorktree(repoDir, dir, "evil"), /outside allowed worktrees root/iu],
        ] as const)
            await rejects(fn, re);
        const pid = await h.mkProj("VcsRepo", repoDir);
        const { threadId: tid } = await h.mkThread(pid);
        await rejects(
            () =>
                h.mkThread(pid, {
                    target: {
                        instance: "local",
                        path: repoDir,
                        worktree: { path: dir, branch: "evil" },
                    },
                }),
            isOrchCode("workspace.path_forbidden"),
        );
        const wt = await h.mkThread(pid, { worktree: true });
        const wtPath = h.th(wt.threadId)?.target.worktree?.path;
        ok(
            wtPath &&
                wtPath.startsWith(join(dataDir, "worktrees", pid)) &&
                relative(repoDir, wtPath).startsWith(".."),
        );
        await h.run({ type: "thread.terminate", threadId: wt.threadId });
        await rejects(() => stat(wtPath!));
        const cmt = await h.run<{ commentId: string }>({
            type: "diff.add_comment",
            threadId: tid,
            filePath: "a.txt",
            line: 1,
            body: "Init",
        });
        await h.run({
            type: "diff.edit_comment",
            threadId: tid,
            commentId: cmt.commentId,
            body: "Updated",
        });
        eq(store.listDiffComments(tid)[0]?.body, "Updated");
        await h.run({ type: "diff.delete_comment", threadId: tid, commentId: cmt.commentId });
        eq(store.listDiffComments(tid).length, 0);
        await symlink(outSec, join(repoDir, "leak-link.txt"));
        await writeFile(join(repoDir, "a.txt"), "hello   world\nsecond line\n");
        await writeFile(join(repoDir, "b.txt"), "beta updated\n");
        const getDiff = async (qs = "") =>
            (
                await getJson<{ files: DiffFileRecord[] }>(
                    `${url}/api/threads/${tid}/diff${qs}`,
                    auth,
                )
            ).json.files;
        const vcsPost = (op: string, body: unknown) =>
            postJson<VcsMutationResult>(`${url}/api/threads/${tid}/vcs/${op}`, body, auth);
        const dNorm = await getDiff();
        const bNorm = dNorm.find((f) => f.path === "b.txt");
        ok(
            dNorm.some((f) => f.path === "a.txt") &&
                bNorm?.staged === false &&
                /diff --git a\/b\.txt b\/b\.txt/u.test(bNorm?.patch ?? ""),
        );
        ok(
            !(dNorm.find((f) => f.path === "leak-link.txt")?.patch ?? "").includes(
                "TOP_SECRET_DATA",
            ),
        );
        await rm(join(repoDir, "leak-link.txt"));
        const dWs = await getDiff("?ignoreWhitespace=1");
        ok(!dWs.some((f) => f.path === "a.txt") && dWs.some((f) => f.path === "b.txt"));
        for (const badPath of ["../escape.txt", "/etc/passwd", "-rf"]) {
            eq((await vcsPost("stage", { paths: [badPath] })).status, 400);
            eq((await vcsPost("discard", { paths: [badPath] })).status, 400);
        }
        eq((await vcsPost("stage", { paths: ["b.txt"] })).json.ok, true);
        eq((await getDiff()).find((f) => f.path === "b.txt")?.staged, true);
        await vcsPost("unstage", { paths: ["b.txt"] });
        eq((await getDiff()).find((f) => f.path === "b.txt")?.staged, false);
        await writeFile(join(repoDir, "temp1.txt"), "discard\n");
        await writeFile(join(repoDir, "temp2.txt"), "keep\n");
        await vcsPost("discard", { paths: ["a.txt", "temp1.txt"] });
        eq(await readFile(join(repoDir, "a.txt"), "utf8"), "hello world\nsecond line\n");
        eq(await readFile(join(repoDir, "temp2.txt"), "utf8"), "keep\n");
        await rejects(() => stat(join(repoDir, "temp1.txt")));
        eq(
            (await getJson<VcsStatusResponse>(`${url}/api/threads/${tid}/vcs`, auth)).json
                .currentBranch,
            "main",
        );
        await h.run({
            type: "vcs.switch_branch",
            threadId: tid,
            branch: "feat/wave2b",
            create: true,
            baseRef: "main",
        });
        eq((await orch.getThreadVcsStatus(tid)).currentBranch, "feat/wave2b");
        await rejects(() =>
            h.run({ type: "vcs.switch_branch", threadId: tid, branch: "--orphan" }),
        );
        const cRes = (await vcsPost("commit", { message: "feat(vcs): commit", stageAll: true }))
            .json;
        ok(cRes.ok && cRes.commitHash && cRes.commitHash.length >= 7);
        eq((await runGit(repoDir, ["log", "-1", "--pretty=%s"])).trim(), "feat(vcs): commit");
        eq((await getDiff()).length, 0);
        const bDiff = await getDiff("?baseRef=main");
        ok(bDiff.some((f) => f.path === "b.txt") && bDiff.some((f) => f.path === "temp2.txt"));
        const ac = new AbortController();
        const slow = orch.execThreadCommand(tid, "sleep 10", ac.signal);
        await sleep(80);
        await rejects(() => orch.execThreadCommand(tid, "echo 2"), isOrchCode("exec.busy"));
        ac.abort();
        const ab = await slow;
        ok(
            ab.exitCode === 124 &&
                /aborted/iu.test(ab.stderr) &&
                (await orch.execThreadCommand(tid, "echo ok")).exitCode === 0,
        );
        const termUrl = `${h.started!.terminalUrl}?threadId=${encodeURIComponent(tid)}`;
        eq(await new Promise<number>((r) => new WebSocket(termUrl).on("close", r)), 4401);
        const authedTerm = `${termUrl}&token=${encodeURIComponent(tok)}`;
        const ws1 = await collectPty(authedTerm, "WAVE2B_PTY_OK", (w) => {
            w.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
            w.send(JSON.stringify({ type: "input", data: "echo WAVE2B_PTY_OK\n" }));
        });
        ws1.close();
        const ws2 = await collectPty(authedTerm, "WAVE2B_PTY_OK");
        const closed = new Promise<number>((r) => ws2.once("close", r));
        await h.run({ type: "thread.delete", threadId: tid });
        eq(await closed, 1001);
    });

    it("7. Fast binary attachment upload round-trip & smart workspace file path resolution", async (t) => {
        const tok = "bin-att-token";
        const h = await createDaemonHarness(t, {
            drivers: [createMockDriver("native")],
            server: { gatewayToken: tok },
        });
        const [workDir, outDir] = [join(h.tempDir, "workspace"), join(h.tempDir, "outside")];
        await mkFiles(h.tempDir, {
            "outside/secret.txt": "top-secret\n",
            "workspace/project/optimize.py": "def optimize():\n    return 1\n",
            "workspace/project/data/table.csv": "id,val\n1,42\n",
            "workspace/project/my file.txt": "spaced content\n",
            "workspace/a/dup.py": "a = 1\n",
            "workspace/b/dup.py": "b = 2\n",
            "workspace/project/escape.txt": { symlink: join(outDir, "secret.txt") },
        });
        const url = h.started!.url;
        const pid = await h.mkProj("SmartResolveProj", workDir);
        const { threadId: tid } = await h.mkThread(pid);

        const rawBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad]);
        const binRes = await apiFetch<{
            attachment: {
                id: string;
                name: string;
                mimeType: string;
                size: number;
                url: string;
                previewDataUrl?: string;
            };
        }>(
            url,
            `/api/attachments?name=${encodeURIComponent("chart.png")}&mimeType=${encodeURIComponent("image/png")}`,
            {
                token: tok,
                headers: { "content-type": "image/png" },
                rawBody: rawBytes,
            },
        );
        eq(binRes.status, 200);
        const binAtt = binRes.json.attachment;
        deq(
            [binAtt.name, binAtt.mimeType, binAtt.size, binAtt.previewDataUrl],
            ["chart.png", "image/png", rawBytes.byteLength, undefined],
        );
        const dlRes = await fetch(`${url}${binAtt.url}`);
        deq(
            [
                dlRes.status,
                dlRes.headers.get("content-type"),
                Buffer.from(await dlRes.arrayBuffer()),
            ],
            [200, "image/png", rawBytes],
        );

        const hdrRes = await apiFetch<{
            attachment: { name: string; mimeType: string; url: string };
        }>(url, "/api/attachments", {
            token: tok,
            headers: {
                "content-type": "application/octet-stream",
                "x-attachment-name": encodeURIComponent("weights.bin"),
            },
            rawBody: Buffer.from("binary-payload"),
        });
        deq(
            [hdrRes.status, hdrRes.json.attachment.name, hdrRes.json.attachment.mimeType],
            [200, "weights.bin", "application/octet-stream"],
        );
        eq((await apiFetch(url, hdrRes.json.attachment.url)).text, "binary-payload");

        eq(
            (
                await apiFetch(url, "/api/attachments", {
                    token: tok,
                    headers: { "content-type": "application/x-www-form-urlencoded" },
                    rawBody: "a=b",
                })
            ).status,
            415,
        );
        const hugeRes = await apiFetch<{ code: string }>(url, "/api/attachments?name=huge.bin", {
            token: tok,
            headers: { "content-type": "application/octet-stream" },
            rawBody: Buffer.alloc(8 * 1024 * 1024 + 64, 0x61),
        });
        deq([hugeRes.status, hugeRes.json.code], [413, "attachment_too_large"]);

        for (const [query, expected] of [
            [
                "optimize.py",
                {
                    path: "project/optimize.py",
                    content: "def optimize():\n    return 1\n",
                    truncated: false,
                },
            ],
            [
                "data/table.csv:2",
                { path: "project/data/table.csv", content: "id,val\n1,42\n", truncated: false },
            ],
            [
                `file://${join(workDir, "project", "my%20file.txt")}#L1-L2`,
                { path: "project/my file.txt", content: "spaced content\n", truncated: false },
            ],
        ] as const) {
            const r = await apiFetch(
                url,
                `/api/threads/${tid}/file?path=${encodeURIComponent(query)}`,
                { token: tok },
            );
            deq([r.status, r.json], [200, expected]);
        }

        const amb = await apiFetch<{ code: string; message: string }>(
            url,
            `/api/threads/${tid}/file?path=${encodeURIComponent("dup.py")}`,
            { token: tok },
        );
        deq([amb.status, amb.json.code], [409, "workspace.file_ambiguous"]);
        ok(amb.json.message.includes("a/dup.py") && amb.json.message.includes("b/dup.py"));

        for (const badPath of [
            "../outside/secret.txt",
            `file://${join(outDir, "secret.txt")}`,
            "project/escape.txt",
        ])
            eq(
                (
                    await apiFetch(
                        url,
                        `/api/threads/${tid}/file?path=${encodeURIComponent(badPath)}`,
                        { token: tok },
                    )
                ).status,
                403,
            );
    });

    it("8. Streamlined MCP surface: agent_inspect, cross-thread handoff, strict agent_spawn, consolidated CRUD & deferred-proxy", async (t) => {
        const receivedByThread = new Map<string, string[]>();
        const native = createMockDriver("native");
        const claude = createMockDriver("claude");
        const codex = createMockDriver("codex");
        for (const drv of [native, claude, codex]) {
            drv.onRunTurn = async (_inst, ctx) => {
                const list = receivedByThread.get(ctx.thread.id) ?? [];
                list.push(ctx.inputText);
                receivedByThread.set(ctx.thread.id, list);
                return {
                    status: "completed",
                    assistantText: `reply:${drv.kind}:${ctx.inputText}`,
                    externalSessionId: drv.kind === "claude" ? `ext-${ctx.turnId}` : undefined,
                };
            };
        }
        const h = await createDaemonHarness(t, { drivers: [native, claude, codex] });
        const { orch, store } = h;
        // Disable codex, add secret to claude config to verify drivers view never leaks secrets
        const codexCfg = store.getDriverConfig("codex-cli")!;
        store.upsertDriverConfig({ ...codexCfg, enabled: false });
        const claudeCfg = store.getDriverConfig("claude-cli")!;
        store.upsertDriverConfig({
            ...claudeCfg,
            enabled: true,
            model: "claude-sonnet-4-6",
            extraEnv: { ANTHROPIC_API_KEY: "sk-ant-super-secret-value" },
        });
        await orch.providerStatus.probeAllEnabled();

        const [projA, projB] = [await h.mkProj("StreamProjA"), await h.mkProj("StreamProjB")];
        const futureIso = new Date(Date.now() + 300_000).toISOString();
        const pastIso = new Date(Date.now() - 60_000).toISOString();
        const { tMain, tWarm, tExpired, tSettled, tOther } = await mkThreadFixtures(h, projA, {
            tMain: { sid: "st111111", title: "Main Coord" },
            tWarm: {
                driver: "claude-cli",
                mode: "local-hybrid",
                sid: "st222222",
                title: "Warm Worker",
                send: "warm initial",
                patch: { promptCacheExpiresAt: futureIso },
            },
            tExpired: {
                driver: "claude-cli",
                mode: "local-hybrid",
                sid: "st333333",
                title: "Expired Worker",
                send: "expired original goal",
                patch: { latestInputTokens: 120_000, promptCacheExpiresAt: pastIso },
            },
            tSettled: {
                sid: "st444444",
                title: "Settled Notes",
                send: "settled historical fact",
                settle: true,
            },
            tOther: { projectId: projB, sid: "st555555", title: "Other Proj Thread" },
        });
        ok(store.getThread(tExpired.threadId)!.externalSessionId?.startsWith("ext-"));

        const sig = new AbortController().signal;
        const { exec: proxyExec } = mkDirect(orch, tMain, projA, {
            exposureMode: "deferred-proxy",
        });
        const proxyNames = (await proxyExec.listTools()).map((x) => x.name);
        for (const req of [
            "agent_inspect",
            "agent_interact",
            "agent_spawn",
            "ui_render",
            TOOL_SEARCH_NAME,
            TOOL_CALL_NAME,
        ])
            ok(proxyNames.includes(req), `expected direct tool ${req} in deferred-proxy`);
        for (const def of ["memory", "board", "trigger_manage", "channel", "event_wait"])
            ok(!proxyNames.includes(def), `expected ${def} to be deferred`);

        const call = (n: string, a: JsonObject) => proxyExec.callTool(n, a, sig);

        // 1. agent_inspect(view="threads"): empty query, "*", threadId match, lifecycle filter, cacheStatus
        const allTh = (await call("agent_inspect", { view: "threads" })).raw as {
            threads: Array<{
                id: string;
                sid: string;
                isSelf: boolean;
                isActive: boolean;
                cacheStatus: string;
                lifecycle: string;
            }>;
        };
        ok(allTh.threads.some((x) => x.id === tMain.threadId && x.isSelf));
        ok(allTh.threads.some((x) => x.id === tWarm.threadId && x.cacheStatus === "warm"));
        ok(allTh.threads.some((x) => x.id === tExpired.threadId && x.cacheStatus === "expired"));
        ok(allTh.threads.some((x) => x.id === tSettled.threadId && x.lifecycle === "settled"));
        ok(!allTh.threads.some((x) => x.id === tOther.threadId));

        const starTh = (await call("agent_inspect", { view: "threads", query: "*" })).raw as {
            threads: Array<{ id: string }>;
        };
        eq(starTh.threads.length, allTh.threads.length);

        const byId = (await call("agent_inspect", { view: "threads", query: tExpired.threadId }))
            .raw as { threads: Array<{ id: string }> };
        deq(
            byId.threads.map((x) => x.id),
            [tExpired.threadId],
        );

        const aliveOnly = (await call("agent_inspect", { view: "threads", lifecycle: "alive" }))
            .raw as { threads: Array<{ id: string }> };
        ok(!aliveOnly.threads.some((x) => x.id === tSettled.threadId));

        // 2. agent_inspect(view="drivers"): enabled filtering, driver filter, no secret leakage
        const drvs = await call("agent_inspect", { view: "drivers" });
        ok(!drvs.output.includes("sk-ant-super-secret-value") && !drvs.output.includes("extraEnv"));
        const drvList = (
            drvs.raw as { drivers: Array<{ driver: string; driverInstanceId: string }> }
        ).drivers;
        ok(drvList.some((d) => d.driver === "native"));
        ok(drvList.some((d) => d.driver === "claude"));
        ok(!drvList.some((d) => d.driver === "codex"));
        const claudeOnly = (await call("agent_inspect", { view: "drivers", driver: "claude" }))
            .raw as { drivers: Array<{ driver: string }> };
        ok(claudeOnly.drivers.length > 0 && claudeOnly.drivers.every((d) => d.driver === "claude"));

        // 3. agent_inspect(view="transcript"): cross-thread including inactive settled thread, cross-project denied
        const settledTr = await call("agent_inspect", {
            view: "transcript",
            agent: tSettled.threadId,
        });
        ok(!settledTr.isError && settledTr.output.includes("settled historical fact"));
        eq(
            (await call("agent_inspect", { view: "transcript", agent: tOther.threadId })).output,
            "Unknown Agent",
        );

        // 4. Cross-thread agent_interact: warm target (no handoff) vs idle cache-expired target (Portable Handoff)
        const warmRes = (
            await call("agent_interact", { agent: tWarm.threadId, message: "ping warm" })
        ).raw as { threadId: string; handoffApplied?: boolean };
        deq([warmRes.threadId, warmRes.handoffApplied], [tWarm.threadId, undefined]);
        await h.drain(tWarm.threadId);
        ok(
            receivedByThread
                .get(tWarm.threadId)
                ?.some((m) => m.includes("[Message from /st111111/main]\nping warm")),
        );

        const expRes = (
            await call("agent_interact", { agent: tExpired.path, message: "ping expired" })
        ).raw as { threadId: string; handoffApplied?: boolean };
        deq([expRes.threadId, expRes.handoffApplied], [tExpired.threadId, true]);
        await h.drain(tExpired.threadId);
        const expAfter = store.getThread(tExpired.threadId)!;
        eq(expAfter.compactionSummary, undefined);
        ok(
            store
                .listItems(tExpired.threadId)
                .some(
                    (i) =>
                        i.kind === "system_notice" &&
                        i.id.startsWith("notice:handoff:") &&
                        i.handoff?.reason === "cache_expired",
                ),
        );
        // Fresh Claude turn received one-shot [Context Handoff] because externalSessionId was reset
        const expLastPrompt = receivedByThread.get(tExpired.threadId)?.at(-1) ?? "";
        ok(
            expLastPrompt.includes("[Context Handoff]") &&
                expLastPrompt.includes("expired original goal") &&
                expLastPrompt.includes("ping expired"),
        );

        // Cross-project denied & interrupt across sessions denied
        eq(
            (await call("agent_interact", { agent: tOther.threadId, message: "nope" })).output,
            "Unknown Agent",
        );
        eq(
            (
                await call("agent_interact", {
                    agent: tWarm.path,
                    message: "abort!",
                    mode: "interrupt",
                })
            ).isError,
            true,
        );

        // 5. Strict agent_spawn: NO silent fallback when requested driver is disabled/unavailable or mismatched
        for (const [args, needles] of [
            [
                { name: "need-codex", task: "run", driver: "codex" },
                ['No enabled "codex"', "agent_inspect"],
            ],
            [
                { name: "mismatch", task: "run", driver: "native", driverInstanceId: "claude-cli" },
                ['uses driver "claude", not "native"'],
            ],
        ] as const) {
            const res = await call("agent_spawn", args);
            eq(res.isError, true);
            for (const n of needles) ok(res.output.includes(n), `missing ${n}`);
        }

        // 6. Consolidated memory CRUD (including delete by id & by key + cross-project denial) & board via tool_call
        const memUp = async (key: string, title: string, content: string) =>
            (
                await call(TOOL_CALL_NAME, {
                    name: "memory",
                    arguments: { action: "upsert", scope: "project", key, title, content },
                })
            ).raw as { memory: { id: string } };
        const [up1, up2] = [await memUp("k1", "T1", "Body1"), await memUp("k2", "T2", "Body2")];
        const otherProjMem = await h.run<{ memoryId: string }>({
            type: "memory.upsert",
            scope: "project",
            projectId: projB,
            key: "secret-b",
            title: "B",
            content: "KeepB",
        });
        for (const [delArgs, checkId] of [
            [{ action: "delete", id: up1.memory.id }, up1.memory.id],
            [{ action: "delete", scope: "project", key: "k2" }, up2.memory.id],
        ] as const) {
            const d = (await call(TOOL_CALL_NAME, { name: "memory", arguments: delArgs })).raw as {
                deleted: boolean;
            };
            deq([d.deleted, store.getMemory(checkId)], [true, undefined]);
        }
        eq(
            (
                await call(TOOL_CALL_NAME, {
                    name: "memory",
                    arguments: { action: "delete", id: otherProjMem.memoryId },
                })
            ).isError,
            true,
        );
        eq(store.getMemory(otherProjMem.memoryId)?.content, "KeepB");

        for (const [args, needle] of [
            [{ action: "post", title: "Status", content: "Green" }, "Status"],
            [{ action: "read", limit: 5 }, "Green"],
        ] as const) {
            const r = await call(TOOL_CALL_NAME, { name: "board", arguments: args });
            ok(!r.isError && r.output.includes(needle));
        }
    });

    it("9. Stale background compaction never drops newer turns during cache-expired agent_interact handoff", async (t) => {
        const receivedByThread = new Map<string, string[]>();
        const claude = createMockDriver("claude");
        let nextTokens = 120_000;
        claude.onRunTurn = async (_inst, ctx) => {
            const list = receivedByThread.get(ctx.thread.id) ?? [];
            list.push(ctx.inputText);
            receivedByThread.set(ctx.thread.id, list);
            const inputTokens = nextTokens;
            return {
                status: "completed",
                assistantText: `reply:${ctx.inputText}`,
                externalSessionId: `ext-${ctx.turnId}`,
                tokenUsage: { inputTokens, outputTokens: 200, totalTokens: inputTokens + 200 },
            };
        };
        const h = await createDaemonHarness(t, { drivers: [claude] });
        const { orch, store } = h;
        const claudeCfg = store.getDriverConfig("claude-cli")!;
        store.upsertDriverConfig({
            ...claudeCfg,
            enabled: true,
            model: "claude-sonnet-4-6",
        });
        await orch.providerStatus.probeAllEnabled();
        await h.run({
            type: "settings.update",
            patch: {
                backgroundCompactionEnabled: true,
                autoCompactThresholdPct: 80,
                handoffMinTokens: 500,
            },
        });

        const proj = await h.mkProj("StaleBgProj");
        const { tMain, tMultiTurn, tPostPrep } = await mkThreadFixtures(h, proj, {
            tMain: { driver: "claude-cli", mode: "local-hybrid", sid: "bg111111" },
            tMultiTurn: { driver: "claude-cli", mode: "local-hybrid", sid: "bg222222" },
            tPostPrep: { driver: "claude-cli", mode: "local-hybrid", sid: "bg333333" },
        });
        for (const tid of [tMultiTurn.threadId, tPostPrep.threadId]) {
            store.appendEvent({
                type: "thread.usage_updated",
                threadId: tid,
                contextWindow: 100_000,
            });
        }

        const expireCache = (threadId: string, sid: string) => {
            const th = store.getThread(threadId)!;
            store.appendEvent(
                {
                    type: "thread.updated",
                    thread: {
                        ...th,
                        promptCacheExpiresAt: new Date(Date.now() - 60_000).toISOString(),
                        updatedAt: new Date().toISOString(),
                    },
                },
                { projectId: proj, sid, threadId },
            );
        };

        const sig = new AbortController().signal;
        const { exec } = mkDirect(orch, tMain, proj, { exposureMode: "deferred-proxy" });

        // Case A: Turn 1 prepares bg compaction -> Turn 2 invalidates it on start -> cache-expired handoff includes Turn 2
        nextTokens = 60_000;
        await h.sendWait(tMultiTurn.threadId, "turn1_initial_goal");
        await orch.effects.drain();
        eq((await orch.getThreadDetail(tMultiTurn.threadId))?.preparedCompactionReady, true);

        nextTokens = 1_000;
        await h.sendWait(tMultiTurn.threadId, "turn2_newer_critical_work");
        await orch.effects.drain();
        eq(
            Boolean((await orch.getThreadDetail(tMultiTurn.threadId))?.preparedCompactionReady),
            false,
        );

        expireCache(tMultiTurn.threadId, tMultiTurn.sid);
        const rA = (
            await exec.callTool(
                "agent_interact",
                { agent: tMultiTurn.threadId, message: "deliver_turn3_a" },
                sig,
            )
        ).raw as { handoffApplied?: boolean };
        eq(rA.handoffApplied, true);
        await h.drain(tMultiTurn.threadId);
        const promptA = receivedByThread.get(tMultiTurn.threadId)?.at(-1) ?? "";
        ok(
            promptA.includes("turn1_initial_goal") &&
                promptA.includes("turn2_newer_critical_work") &&
                promptA.includes("deliver_turn3_a"),
        );

        // Case B: Even if a stale prepared bg compaction remains cached when newer items exist (seq > compactedUpToSeq),
        // #bridgeInteractAgent must reject it and fall through to #applyPortableHandoff so newer history is preserved
        nextTokens = 60_000;
        await h.sendWait(tPostPrep.threadId, "prep_turn1_goal");
        await orch.effects.drain();
        eq((await orch.getThreadDetail(tPostPrep.threadId))?.preparedCompactionReady, true);

        const newerSeq = store.nextItemSeq(tPostPrep.threadId);
        store.appendEvent(
            {
                type: "item.appended",
                item: mkMsg(newerSeq, "user_message", "post_prep_newer_history_item", {
                    id: `user:post-prep-${newerSeq}`,
                    threadId: tPostPrep.threadId,
                    turnId: `turn-post-prep-${newerSeq}`,
                }),
            },
            { projectId: proj, sid: tPostPrep.sid, threadId: tPostPrep.threadId },
        );
        expireCache(tPostPrep.threadId, tPostPrep.sid);

        const rB = (
            await exec.callTool(
                "agent_interact",
                { agent: tPostPrep.threadId, message: "deliver_after_post_prep" },
                sig,
            )
        ).raw as { handoffApplied?: boolean };
        eq(rB.handoffApplied, true);
        await h.drain(tPostPrep.threadId);
        const promptB = receivedByThread.get(tPostPrep.threadId)?.at(-1) ?? "";
        const thBAfter = store.getThread(tPostPrep.threadId)!;
        eq(thBAfter.compactionSummary, undefined);
        ok(
            promptB.includes("[Context Handoff]") &&
                promptB.includes("prep_turn1_goal") &&
                promptB.includes("post_prep_newer_history_item") &&
                promptB.includes("deliver_after_post_prep"),
        );
    });

    it("10. Bridge Hardening: non-ds_* policy gating (plan/supervised vs read-only) & >24KB disk offloading with 0o600 perms", async (t) => {
        const h = await createDaemonHarness(t, { drivers: [createMockDriver("native")] });
        const { orch, store } = h;
        const pid = await h.mkProj("BridgeHardeningProj");
        const planTh = await h.mkThread(pid, { approvalProfile: "plan" });
        const supTh = await h.mkThread(pid, { approvalProfile: "supervised" });
        const sig = new AbortController().signal;

        const planSc = mkScope(orch, planTh, pid, { approvalProfile: "plan" }).scope;
        const supSc = mkScope(orch, supTh, pid, { approvalProfile: "supervised" }).scope;
        const call = (sc: BridgeScopeGrant, n: string, a: JsonObject) =>
            orch.bridge.callToolForScope(sc, n, a, sig);

        // 1. Plan mode blocks all mutating bridge-native actions while keeping read-only actions allowed
        const planChild = await h.mkThread(pid, {
            parentThreadId: planTh.threadId,
            name: "plan-child",
        });
        const planToolNames = orch.bridge.listToolsForScope(planSc).map((d) => d.name);
        ok(
            !planToolNames.includes("agent_spawn") &&
                !planToolNames.includes("agent_interact") &&
                !planToolNames.includes("agent_manage"),
        );
        for (const [tool, args] of [
            ["agent_spawn", { name: "child", task: "do work" }],
            ["agent_interact", { agent: planChild.threadId, message: "hello" }],
            ["agent_manage", { agent: planChild.threadId, action: "interrupt" }],
            ["agent_manage", { agent: planChild.threadId, action: "terminate" }],
            ["memory", { action: "upsert", scope: "project", key: "k", title: "t", content: "c" }],
            ["memory", { action: "delete", key: "k", scope: "project" }],
            ["board", { action: "post", title: "hi", content: "body" }],
            [
                "trigger_manage",
                { action: "upsert", label: "t", matchers: [{ kind: "timer", afterMs: 1000 }] },
            ],
            ["trigger_manage", { action: "delete", triggerId: "tr-1" }],
            ["channel", { action: "send", text: "hello" }],
            ["channel", { action: "reply", text: "hello" }],
        ] as const) {
            const res = await call(planSc, tool, args as JsonObject);
            eq(res.isError, true, `plan mode should block ${tool}`);
            match(res.output, /Plan mode is read-only/u);
        }

        // Read-only actions stay allowed in plan AND approval-free in supervised mode
        for (const sc of [planSc, supSc]) {
            for (const [tool, args] of [
                ["agent_inspect", { view: "threads" }],
                ["memory", { action: "search", query: "" }],
                ["board", { action: "read" }],
                ["trigger_manage", { action: "list" }],
                ["channel", { action: "list" }],
            ] as const) {
                const res = await call(sc, tool, args as JsonObject);
                eq(res.isError, undefined, `read-only ${tool} should succeed`);
            }
        }
        eq(store.listPendingApprovals(supTh.threadId).length, 0);

        const supChild = await h.mkThread(pid, {
            parentThreadId: supTh.threadId,
            name: "sup-child",
        });
        for (const [tool, args, decision, expErr, check] of [
            [
                "memory",
                {
                    action: "upsert",
                    scope: "project",
                    key: "sup-k",
                    title: "Sup",
                    content: "secret",
                },
                "deny",
                true,
                () => eq(store.searchMemories({ projectId: pid, query: "secret" }).length, 0),
            ],
            [
                "board",
                { action: "post", title: "Approved Post", content: "Body" },
                "approve",
                undefined,
                () => eq(store.listBoardPosts(supTh.sid).length, 1),
            ],
            ["agent_spawn", { name: "sub", task: "check" }, "deny", true, () => undefined],
            [
                "agent_interact",
                { agent: supChild.threadId, message: "ping child" },
                "deny",
                true,
                () => eq(store.listItems(supChild.threadId).length, 0),
            ],
            [
                "agent_manage",
                { agent: supChild.threadId, action: "terminate" },
                "deny",
                true,
                () => eq(store.getThread(supChild.threadId)?.lifecycle, "alive"),
            ],
            [
                "agent_manage",
                { agent: supChild.threadId, action: "terminate" },
                "approve",
                undefined,
                () => eq(store.getThread(supChild.threadId)?.lifecycle, "terminated"),
            ],
        ] as const) {
            const p = call(supSc, tool, args as JsonObject);
            eq((await h.approveNext(supTh.threadId, decision)).toolName, tool);
            const res = await p;
            eq(res.isError, expErr, `${tool}:${decision}`);
            if (expErr && tool !== "agent_spawn") match(res.output, /denied by approval policy/u);
            check();
        }

        // 3. Oversized (>24KB) bridge JSON output offloads to 0o600 scratch file with head+tail preview
        const bigBody = `START_PAYLOAD_${"A".repeat(32_000)}_END_PAYLOAD`;
        const wsTh = await h.mkThread(pid, { approvalProfile: "workspace-auto" });
        const wsSc = mkScope(orch, wsTh, pid, { approvalProfile: "workspace-auto" }).scope;
        await call(wsSc, "memory", {
            action: "upsert",
            scope: "project",
            key: "huge-mem",
            title: "Huge Memory",
            content: bigBody,
        });
        const searchRes = await call(wsSc, "memory", { action: "search", query: "Huge" });
        eq(searchRes.isError, undefined);
        ok(Buffer.byteLength(searchRes.output, "utf8") <= 24 * 1024);
        match(searchRes.output, /START_PAYLOAD_/u);
        match(searchRes.output, /_END_PAYLOAD/u);
        const pathMatch = /full output saved to ([^\]]+?\.json)\]/u.exec(searchRes.output);
        ok(pathMatch?.[1], `Expected offloaded file path hint in output: ${searchRes.output}`);
        const offloadedPath = pathMatch[1];
        t.after(() => rm(offloadedPath, { force: true }).catch(() => {}));
        const st = await stat(offloadedPath);
        eq(st.mode & 0o777, 0o600);
        const fullJson = JSON.parse(await readFile(offloadedPath, "utf8")) as {
            memories: Array<{ content: string }>;
        };
        eq(fullJson.memories[0]?.content, bigBody);
    });

    it("11. HarnessOps: loadRepoConfig, generateLightweightText, KeepAwake ref-counting, & scanListeningPorts", async (t) => {
        const dir = await mkdtemp(join(tmpdir(), "harness-ops-"));
        t.after(() => rm(dir, { recursive: true, force: true }));
        eq(await loadRepoConfig(dir), undefined);
        await mkFiles(dir, {
            "harness.json": JSON.stringify({
                defaultThreadEnvMode: "local-hybrid",
                worktreeSubmodules: "top-level",
                worktreeRetentionLimit: 3,
                scripts: [
                    {
                        name: "Setup",
                        command: "pnpm i",
                        runOnWorktreeCreate: true,
                        previewUrl: "http://127.0.0.1:5173",
                    },
                ],
            }),
        });
        const c1 = await loadRepoConfig(dir);
        deq(
            [
                c1?.sourceFile,
                c1?.worktreeSubmodules,
                c1?.worktreeRetentionLimit,
                c1?.scripts?.[0]?.runOnWorktreeCreate,
                c1?.scripts?.[0]?.previewUrl,
            ],
            ["harness.json", "top-level", 3, true, "http://127.0.0.1:5173"],
        );
        await mkFiles(dir, {
            ".devshell-harness.json": JSON.stringify({ worktreeSubmodules: "recursive" }),
        });
        const c2 = await loadRepoConfig(dir);
        deq([c2?.sourceFile, c2?.worktreeSubmodules], [".devshell-harness.json", "recursive"]);

        for (const [kind, text, expected] of [
            [
                "thread_title",
                "Fix login redirect loop in auth middleware. Extra details.",
                "Fix login redirect loop in auth middleware",
            ],
            [
                "commit_message",
                "diff --git a/src/a.ts b/src/a.ts\n+hi\ndiff --git a/src/b.ts b/src/b.ts\n+yo",
                "chore: update src/a.ts, src/b.ts",
            ],
            ["branch_name", "Add OAuth PKCE", "feat/add-oauth-pkce"],
        ] as const)
            eq(await generateLightweightText(kind, { text }), expected);
        match(
            await generateLightweightText("pr_description", { text: "Added parser\nAdded tests" }),
            /- Added parser/,
        );
        eq(
            await generateLightweightText(
                "thread_title",
                { text: "hello" },
                async () => '"Clean LLM Title"\nsecond line',
            ),
            "Clean LLM Title",
        );

        const ka = new KeepAwake({ enabled: true });
        ka.acquire("run-1");
        ka.acquire("run-2");
        eq(ka.activeCount, 2);
        ka.release("run-1");
        eq(ka.activeCount, 1);
        ka.dispose();
        eq(ka.activeCount, 0);
        deq(await scanListeningPorts([]), []);
    });

    it("12. VcsService: binary format filter (not .svg/.db), index.lock retry, targeted checkpoint restore & missing worktree restore", async (t) => {
        for (const [p, expected] of [
            ["logo.png", true],
            ["doc.PDF", true],
            ["app.wasm", true],
            ["data.sqlite3", true],
            ["icon.svg", false],
            ["local.db", false],
            ["main.ts", false],
        ] as const)
            eq(isBinaryFormat(p), expected, `isBinaryFormat(${p})`);

        const dir = await mkdtemp(join(tmpdir(), "harness-vcs-enh-"));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const repoDir = join(dir, "repo");
        await initGitRepo(repoDir, {
            "keep.txt": "keep\n",
            "mod.txt": "v1\n",
            "icon.svg": "<svg>v1</svg>\n",
            "pic.png": "raw-png-v1",
        });
        const vcs = new VcsService({ worktreesRoot: join(dir, "wt") });
        await mkFiles(repoDir, {
            "pic.png": "raw-png-v2",
            "new.pdf": "%PDF-1.7",
            "icon.svg": "<svg>v2</svg>\n",
        });
        const byPath = new Map((await vcs.getWorkingDiff(repoDir)).map((d) => [d.path, d]));
        deq(
            [
                byPath.get("pic.png")?.patch,
                byPath.get("pic.png")?.additions,
                byPath.get("new.pdf")?.patch,
                byPath.get("new.pdf")?.additions,
            ],
            ["Binary file", 0, "Binary file", 0],
        );
        ok(
            (byPath.get("icon.svg")?.additions ?? 0) > 0 &&
                byPath.get("icon.svg")?.patch !== "Binary file",
        );

        let lockCalls = 0;
        const retryVcs = vcs.withExecutor(async () => {
            if (++lockCalls < 3)
                throw Object.assign(
                    new Error("fatal: Unable to create '.git/index.lock': File exists."),
                    { stderr: "index.lock" },
                );
            return { stdout: "true\n", stderr: "" };
        });
        deq([await retryVcs.isGitRepo(repoDir), lockCalls], [true, 3]);

        await writeFile(join(repoDir, "mod.txt"), "v2-cp\n");
        const cp = await vcs.captureCheckpoint(repoDir, "th1", "turn1");
        ok(cp?.startsWith("refs/harness/checkpoints/"));
        await mkFiles(repoDir, { "mod.txt": "v3-dirty\n", "extra.txt": "delete-me\n" });
        deq(
            [
                await vcs.restoreCheckpoint(repoDir, cp!),
                await readFile(join(repoDir, "mod.txt"), "utf8"),
                await exists(join(repoDir, "extra.txt")),
            ],
            [true, "v2-cp\n", false],
        );

        const wt = await vcs.createWorktree(repoDir, "harness/test/wt1", join(dir, "wt", "wt1"));
        await rm(wt.path, { recursive: true, force: true });
        deq(
            [
                await vcs.restoreMissingWorktree(repoDir, wt),
                await stat(wt.path).then(
                    (s) => s.isDirectory(),
                    () => false,
                ),
            ],
            [true, true],
        );
    });

    it("13. GitParsers (diff parsePatch): preserves literal `diff --git` inside hunk, paths containing ` b/`, deleted/renamed/binary, & security validators", () => {
        const rawDiff = [
            "diff --git a/docs/notes.md b/docs/notes.md",
            "index 1111111..2222222 100644",
            "--- a/docs/notes.md",
            "+++ b/docs/notes.md",
            "@@ -1,2 +1,4 @@",
            " Intro",
            "+diff --git a/fake b/fake",
            "+--- a/fake",
            " Outro",
            "diff --git a/dir b/file.ts b/dir b/file.ts",
            "index 3333333..4444444 100644",
            "--- a/dir b/file.ts",
            "+++ b/dir b/file.ts",
            "@@ -1 +1 @@",
            "-const x = 1;",
            "+const x = 2;",
            "diff --git a/old.txt b/old.txt",
            "deleted file mode 100644",
            "--- a/old.txt",
            "+++ /dev/null",
            "@@ -1 +0,0 @@",
            "-removed",
            "diff --git a/before.txt b/after.txt",
            "similarity index 100%",
            "rename from before.txt",
            "rename to after.txt",
            "",
        ].join("\n");

        const perFile = parsePerFilePatches(rawDiff);
        deq([...perFile.keys()], ["docs/notes.md", "dir b/file.ts", "old.txt", "after.txt"]);
        ok(
            !perFile.has("fake") &&
                perFile.get("docs/notes.md")?.includes("+diff --git a/fake b/fake"),
        );

        const byPath = new Map(parseGitDiffPatches(rawDiff).map((r) => [r.path, r]));
        deq(
            [byPath.get("docs/notes.md")?.additions, byPath.get("docs/notes.md")?.deletions],
            [2, 0],
        );
        deq(
            [byPath.get("dir b/file.ts")?.additions, byPath.get("dir b/file.ts")?.deletions],
            [1, 1],
        );
        deq(
            [byPath.get("old.txt")?.status, byPath.get("after.txt")?.status],
            ["deleted", "renamed"],
        );

        eq(validateGitRefName("branch", "feat/ok-1"), "feat/ok-1");
        throws(() => validateGitRefName("branch", "--orphan"));
        eq(validateVcsRelativePath("src/app.ts"), "src/app.ts");
        throws(() => validateVcsRelativePath("../etc/passwd"));
        eq(
            validateGitCloneUrl("https://github.com/org/repo.git"),
            "https://github.com/org/repo.git",
        );
        for (const bad of ["ext::sh -c id", "file:///etc/passwd"])
            throws(() => validateGitCloneUrl(bad));
    });

    it("14. Plan A diff_summary attribution: incremental worktree diff, read-only suppression, local-mode opt-out & edge cases", async (t) => {
        let onTurnAction: ((workPath: string) => Promise<void>) | undefined;
        const driver = createMockDriver("native", {
            onRunTurn: async (_inst, ctx) => {
                const wp = ctx.thread.target.worktree?.path ?? ctx.thread.target.path;
                if (onTurnAction) await onTurnAction(wp);
                ctx.emit({ type: "assistant_delta", itemId: `asst:${ctx.turnId}`, delta: "done" });
                return { status: "completed", assistantText: "done" };
            },
        });
        const control = createFakeControlClient({
            connected: true,
            instances: [
                { name: "local", ready: true, kind: "local", homeDirectory: tmpdir() },
                { name: "remote-1", ready: true, kind: "ssh", homeDirectory: "/home/r1" },
            ],
            toolHandler: async (req) => {
                if (req.toolName === "ds_bash_run") {
                    const cmd = String((req.input as { command?: string }).command ?? "");
                    if (cmd.includes("diff"))
                        return {
                            isError: false,
                            text: [
                                "diff --git a/dirty.txt b/dirty.txt",
                                "index 1111111..2222222 100644",
                                "--- a/dirty.txt",
                                "+++ b/dirty.txt",
                                "@@ -1 +1,2 @@",
                                " line1",
                                "+preexisting-remote-dirty",
                                "",
                            ].join("\n"),
                        };
                }
                return { isError: false, text: "" };
            },
        });
        const h = await createDaemonHarness(t, {
            drivers: [driver],
            orchestrator: { vcs: new VcsService(), controlClient: control },
        });
        const { orch, store } = h;
        store.updateGlobalSettings({
            autoTitleEnabled: false,
            suggestedNextPromptEnabled: false,
        });
        const repoDir = join(h.tempDir, "plan-a-repo");
        await initGitRepo(repoDir, {
            "preexisting.txt": "base\n",
            "shared.txt": "line1\n",
            "target.txt": "a\n",
        });
        const projId = await h.mkProj("PlanA", repoDir);
        const diffItemsForTurn = (tid: string, turnId: string) =>
            store.listItems(tid).filter((i) => i.kind === "diff_summary" && i.turnId === turnId);

        // 1. Isolated worktree: incremental per-turn diff ignores untouched pre-existing dirty files
        const { threadId: wtId } = await h.mkThread(projId, { worktree: true });
        const wtPath = h.th(wtId)!.target.worktree!.path;
        await mkFiles(wtPath, {
            "preexisting.txt": "base\ndirty-before-turn\n",
            "preexisting-untracked.txt": "untouched-untracked\n",
            "shared.txt": "line1\ndirty-before-turn\n",
        });
        onTurnAction = async (wp) => {
            await mkFiles(wp, {
                "target.txt": "a\nb\nc\n",
                "shared.txt": "line1\ndirty-before-turn\nadded-in-turn\n",
                "turn1-new.txt": "fresh-file\n",
            });
        };
        const { turnId: wtT1 } = await h.send(wtId, "Modify files in isolated worktree");
        await orch.effects.drain();
        ok(store.getTurn(wtT1)?.checkpointRef?.startsWith("refs/harness/checkpoints/"));
        const t1Summaries = diffItemsForTurn(wtId, wtT1);
        eq(t1Summaries.length, 1);
        const t1Item = t1Summaries[0]!;
        ok(t1Item.kind === "diff_summary");
        eq(t1Item.checkpointRef, store.getTurn(wtT1)?.checkpointRef);
        const t1ByPath = new Map(t1Item.files.map((f) => [f.path, f]));
        deq([...t1ByPath.keys()].sort(), ["shared.txt", "target.txt", "turn1-new.txt"]);
        deq(t1ByPath.get("shared.txt"), { path: "shared.txt", additions: 1, deletions: 0 });
        deq(t1ByPath.get("target.txt"), { path: "target.txt", additions: 2, deletions: 0 });
        deq(t1ByPath.get("turn1-new.txt"), { path: "turn1-new.txt", additions: 1, deletions: 0 });
        // Live Changes panel diff still includes pre-existing dirty files
        const liveWtPaths = (await orch.getThreadDiff(wtId)).map((f) => f.path);
        ok(liveWtPaths.includes("preexisting.txt"));
        ok(liveWtPaths.includes("preexisting-untracked.txt"));

        // 2. Isolated worktree read-only turn (with pre-existing dirty files): emits NO diff_summary
        onTurnAction = undefined;
        const { turnId: wtT2 } = await h.send(wtId, "Read-only inspection turn");
        await orch.effects.drain();
        ok(store.getTurn(wtT2)?.checkpointRef?.startsWith("refs/harness/checkpoints/"));
        eq(diffItemsForTurn(wtId, wtT2).length, 0);

        // 3. Isolated worktree turn that commits its changes during the turn still attributes incremental diff
        onTurnAction = async (wp) => {
            await writeFile(join(wp, "committed.txt"), "hello\nworld\n", "utf8");
            await runGit(wp, ["add", "committed.txt"]);
            await runGit(wp, ["commit", "--no-verify", "-m", "feat: commit in turn"]);
        };
        const { turnId: wtT3 } = await h.send(wtId, "Edit and commit inside worktree");
        await orch.effects.drain();
        const t3Summaries = diffItemsForTurn(wtId, wtT3);
        eq(t3Summaries.length, 1);
        ok(t3Summaries[0]?.kind === "diff_summary");
        deq(t3Summaries[0].files, [{ path: "committed.txt", additions: 2, deletions: 0 }]);

        // 4. Clean isolated worktree read-only turn: emits NO diff_summary
        const { threadId: cleanWtId } = await h.mkThread(projId, { worktree: true });
        onTurnAction = undefined;
        const { turnId: cleanWtT1 } = await h.send(cleanWtId, "Clean read-only turn");
        await orch.effects.drain();
        ok(store.getTurn(cleanWtT1)?.checkpointRef?.startsWith("refs/harness/checkpoints/"));
        eq(diffItemsForTurn(cleanWtId, cleanWtT1).length, 0);

        // 5. Shared local copy mode: dirty repo + edits do NOT emit diff_summary, but preserve checkpoint & live diff
        const { threadId: localId } = await h.mkThread(projId, { worktree: false });
        await writeFile(join(repoDir, "preexisting.txt"), "base\nlocal-dirty\n", "utf8");
        onTurnAction = async (wp) => {
            await writeFile(join(wp, "target.txt"), "a\nlocal-edit\n", "utf8");
        };
        const wLocalDiff = h.watch("diff.updated");
        const { turnId: localT1 } = await h.send(localId, "Edit in shared local copy");
        await orch.effects.drain();
        ok(store.getTurn(localT1)?.checkpointRef?.startsWith("refs/harness/checkpoints/"));
        eq(store.listItems(localId).filter((i) => i.kind === "diff_summary").length, 0);
        ok(
            wLocalDiff.list.some(
                (env) =>
                    env.event.type === "diff.updated" &&
                    env.event.threadId === localId &&
                    env.event.files.length >= 2,
            ),
        );
        wLocalDiff.unsub();

        // 6. Non-git directory & remote worktree edge cases: no crash, no false-positive diff_summary
        const nonGitDir = join(h.tempDir, "non-git");
        await mkFiles(nonGitDir, { "notes.txt": "plain\n" });
        const nonGitProj = await h.mkProj("NonGit", nonGitDir);
        const { threadId: nonGitId } = await h.mkThread(nonGitProj, { worktree: false });
        onTurnAction = undefined;
        const { turnId: nonGitT1 } = await h.send(nonGitId, "Hello non-git");
        await orch.effects.drain();
        eq(store.getTurn(nonGitT1)?.state, "completed");
        eq(diffItemsForTurn(nonGitId, nonGitT1).length, 0);

        const remoteProj = await h.mkProj("RemoteProj", "/home/r1/repo", {
            target: { instance: "remote-1", path: "/home/r1/repo" },
        });
        const { threadId: remoteWtId } = await h.mkThread(remoteProj, {
            target: {
                instance: "remote-1",
                path: "/home/r1/repo",
                worktree: { branch: "harness/remote/wt", path: "/home/r1/wt" },
            },
        });
        const wRemoteDiff = h.watch("diff.updated");
        const { turnId: remoteT1 } = await h.send(remoteWtId, "Remote worktree read-only");
        await orch.effects.drain();
        eq(store.getTurn(remoteT1)?.state, "completed");
        eq(diffItemsForTurn(remoteWtId, remoteT1).length, 0);
        ok(
            wRemoteDiff.list.some(
                (env) =>
                    env.event.type === "diff.updated" &&
                    env.event.threadId === remoteWtId &&
                    env.event.files.some((f) => f.path === "dirty.txt"),
            ),
        );
        wRemoteDiff.unsub();

        // 7. VcsService captureTreeSnapshot + getDiffBetweenRefs (binary, delete, rename, patch, validation)
        const vcs = new VcsService();
        const snap0 = await vcs.captureTreeSnapshot(wtPath);
        ok(Boolean(snap0));
        deq(await vcs.getDiffBetweenRefs(wtPath, snap0!, snap0!), []);
        await writeFile(join(wtPath, "pic.png"), "png-bytes", "utf8");
        await rm(join(wtPath, "turn1-new.txt"));
        const snap1 = await vcs.captureTreeSnapshot(wtPath);
        ok(Boolean(snap1) && snap1 !== snap0);
        const vcsDiff = new Map(
            (await vcs.getDiffBetweenRefs(wtPath, snap0!, snap1!)).map((f) => [f.path, f]),
        );
        deq(
            [
                vcsDiff.get("pic.png")?.status,
                vcsDiff.get("pic.png")?.additions,
                vcsDiff.get("pic.png")?.patch,
            ],
            ["added", 0, "Binary file"],
        );
        deq(
            [vcsDiff.get("turn1-new.txt")?.status, vcsDiff.get("turn1-new.txt")?.deletions],
            ["deleted", 1],
        );
        ok(vcsDiff.get("turn1-new.txt")?.patch.includes("-fresh-file"));
        await rejects(() => vcs.getDiffBetweenRefs(wtPath, "--bad", snap1!));
    });
});
