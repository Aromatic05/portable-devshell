import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
    evaluatePolicy,
    type AttachmentRef,
    type DriverKind,
    type StepItem,
} from "@portable-devshell/harness-contracts";
import type {
    DriverEventSink,
    DriverOpenOptions,
    HarnessDriver,
    HarnessHandle,
    TurnDispatchInput,
    TurnOutcome,
} from "@portable-devshell/harness-driver-core";

import { HarnessDaemon } from "../src/Daemon.js";
import { validateCloneUrl } from "../src/domains/workspace/Git.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

function createMockDriver(
    kind: DriverKind,
    hooks: {
        onSend?: (
            input: TurnDispatchInput,
            sink: DriverEventSink,
            signal: AbortSignal,
        ) => Promise<TurnOutcome>;
        onFork?: () => Promise<{ externalSessionId: string } | undefined>;
        onRollback?: (numTurns: number) => Promise<boolean>;
    } = {},
): { driver: HarnessDriver; inputs: TurnDispatchInput[]; rollbackCalls: number[] } {
    const inputs: TurnDispatchInput[] = [];
    const rollbackCalls: number[] = [];
    let openCount = 0;
    const driver: HarnessDriver = {
        kind,
        async open(_opts: DriverOpenOptions): Promise<HarnessHandle> {
            openCount += 1;
            const extId = `ext_${kind}_${openCount}`;
            return {
                driverKind: kind,
                externalSessionId: extId,
                async send(input, sink, signal) {
                    inputs.push(input);
                    if (hooks.onSend) return hooks.onSend(input, sink, signal);
                    sink.onTextDelta(`ok:${input.prompt}`, 0);
                    return { status: "completed", externalSessionId: extId };
                },
                async interrupt() {},
                ...(hooks.onFork ? { fork: hooks.onFork } : {}),
                ...(hooks.onRollback
                    ? {
                          rollback: async (n: number) => {
                              rollbackCalls.push(n);
                              return hooks.onRollback!(n);
                          },
                      }
                    : {}),
                async close() {},
            };
        },
        async listModels() {
            return [{ id: "m1", name: "Model 1" }];
        },
    };
    return { driver, inputs, rollbackCalls };
}

describe("Part 2 security, session, gateway & auxiliary domain regressions", () => {
    it("TurnRunner deduplicates tool_call updates & reasoning callbacks, and flushes streamed text on abort", async () => {
        const dataDir = makeTempDir("harness-p2-turn-");
        let releaseAbort!: () => void;
        let startedAbortTurn!: () => void;
        const abortStarted = new Promise<void>((r) => (startedAbortTurn = r));

        const mock = createMockDriver("codex", {
            async onSend(input, sink, signal) {
                if (input.prompt === "dedupe") {
                    sink.onReasoningDelta?.("thinking step 1");
                    sink.onToolCall({ callId: "c1", toolName: "ds_file_read", status: "running" });
                    // Duplicate onToolCall for same callId with populated input -> must UPDATE, not INSERT
                    sink.onToolCall({
                        callId: "c1",
                        toolName: "ds_file_read",
                        input: { path: "README.md" },
                        status: "running",
                    });
                    // Duplicate finalized reasoning matching flushed delta -> must skip
                    sink.onReasoning?.("thinking step 1");
                    sink.onToolResult({ callId: "c1", toolName: "ds_file_read", output: "ok" });
                    sink.onTextDelta("final answer", 0);
                    return { status: "completed" };
                }
                sink.onReasoningDelta?.("partial thought");
                sink.onTextDelta("partial streamed output before abort", 0);
                startedAbortTurn();
                await new Promise<void>((resolve) => {
                    releaseAbort = resolve;
                    signal.addEventListener("abort", () => resolve(), { once: true });
                });
                return { status: "aborted", error: "Aborted" };
            },
        });

        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [mock.driver],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            const drv = daemon.providers.createDriver({
                id: "codex-1",
                name: "Codex",
                kind: "codex",
                enabled: true,
            });
            const proj = daemon.projects.create({ name: "P", path: dataDir });
            const { thread } = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
                model: "m1",
            });

            const t1 = await daemon.sessions.sendMessage(thread.id, { prompt: "dedupe" });
            await daemon.sessions.waitForTurn(t1.turn.id);
            const items1 = daemon.store.listItems(thread.id).items;
            const toolCalls = items1.filter((i) => i.kind === "tool_call");
            const reasonings = items1.filter((i) => i.kind === "reasoning");
            assert.equal(toolCalls.length, 1, "tool_call with same callId must upsert in place");
            assert.deepEqual(toolCalls[0]!.input, { path: "README.md" });
            assert.equal(reasonings.length, 1, "duplicate reasoning must not persist twice");

            const t2 = await daemon.sessions.sendMessage(thread.id, { prompt: "abort-me" });
            await abortStarted;
            await daemon.sessions.abortThread(thread.id);
            releaseAbort?.();
            await daemon.sessions.waitForTurn(t2.turn.id);
            const items2 = daemon.store.listItems(thread.id).items;
            assert.ok(
                items2.some(
                    (i) =>
                        i.kind === "assistant_message" &&
                        i.text.includes("partial streamed output before abort"),
                ),
                "aborted turn must flush buffered assistant text",
            );
            assert.ok(
                items2.some((i) => i.kind === "reasoning" && i.text.includes("partial thought")),
                "aborted turn must flush buffered reasoning",
            );
        } finally {
            await daemon.stop();
        }
    });

    it("Codex fork never copies externalSessionId; rollback preserves memory via native rollback or ContextHandoff; shared-workspace restoreFiles refuses overwrite", async () => {
        const dataDir = makeTempDir("harness-p2-fork-");
        const repoDir = makeTempDir("harness-p2-repo-");
        execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
        execFileSync("git", ["config", "user.email", "test@test.local"], { cwd: repoDir });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
        writeFileSync(join(repoDir, "a.txt"), "v1\n");
        execFileSync("git", ["add", "."], { cwd: repoDir });
        execFileSync("git", ["commit", "--no-verify", "-m", "init"], { cwd: repoDir });

        const mockNoNativeRollback = createMockDriver("claude", {
            onFork: async () => undefined,
        });
        const mockWithNativeRollback = createMockDriver("codex", {
            onFork: async () => undefined,
            onRollback: async () => true,
        });

        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [mockNoNativeRollback.driver, mockWithNativeRollback.driver],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            const claudeDrv = daemon.providers.createDriver({
                id: "claude-1",
                name: "Claude",
                kind: "claude",
                enabled: true,
            });
            const codexDrv = daemon.providers.createDriver({
                id: "codex-1",
                name: "Codex",
                kind: "codex",
                enabled: true,
            });
            const proj = daemon.projects.create({ name: "Repo", path: repoDir });

            // Session 1 on Claude (no native rollback): two turns, then rollback turn 2
            const s1 = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: claudeDrv.id,
                model: "m1",
            });
            const turn1 = await daemon.sessions.sendMessage(s1.thread.id, {
                prompt: "remember secret=42",
            });
            await daemon.sessions.waitForTurn(turn1.turn.id);
            const turn2 = await daemon.sessions.sendMessage(s1.thread.id, {
                prompt: "second turn",
            });
            await daemon.sessions.waitForTurn(turn2.turn.id);

            // Automatic turn checkpoint must be visible under session scope!
            const cps = await daemon.workspace.listCheckpoints(
                { instance: "local", path: repoDir },
                { scope: s1.session.id },
            );
            assert.ok(cps.length >= 2, "automatic turn checkpoints must be scoped to session.id");

            // Fork when handle.fork() returns undefined -> must NOT copy externalSessionId, must set handoffPending
            const forked = await daemon.sessions.forkSession(s1.session.id);
            assert.equal(forked.thread.backing.kind, "owned");
            assert.equal(forked.thread.backing.externalSessionId, undefined);
            assert.equal(forked.thread.handoffPending, true);

            // Shared-workspace safety check: another active non-frozen thread shares repoDir!
            await assert.rejects(
                () =>
                    daemon.sessions.rollbackThread(
                        s1.thread.id,
                        { turnId: turn2.turn.id },
                        { restoreFiles: true },
                    ),
                /shared path|isolated worktree/iu,
            );

            // Conversation-only rollback on non-native driver builds handoff & sets handoffPending=true
            const rolled = await daemon.sessions.rollbackThread(
                s1.thread.id,
                { turnId: turn2.turn.id },
                { restoreFiles: false },
            );
            assert.ok(rolled.handoff?.summary.includes("secret=42"));
            assert.equal(rolled.handoffPending, true);

            // Next turn injects handoff and then clears handoffPending
            const turn3 = await daemon.sessions.sendMessage(s1.thread.id, {
                prompt: "what was secret?",
            });
            await daemon.sessions.waitForTurn(turn3.turn.id);
            assert.ok(
                mockNoNativeRollback.inputs.at(-1)?.handoff?.summary.includes("secret=42"),
                "post-rollback turn must receive ContextHandoff",
            );
            assert.equal(daemon.sessions.getThread(s1.thread.id)?.handoffPending, undefined);

            // Session 2 on Codex (native rollback): preserves externalSessionId!
            const s2 = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: codexDrv.id,
                model: "m1",
            });
            const ct1 = await daemon.sessions.sendMessage(s2.thread.id, { prompt: "c1" });
            await daemon.sessions.waitForTurn(ct1.turn.id);
            const extBefore =
                daemon.sessions.getThread(s2.thread.id)?.backing.kind === "owned"
                    ? (
                          daemon.sessions.getThread(s2.thread.id)!.backing as {
                              externalSessionId?: string;
                          }
                      ).externalSessionId
                    : undefined;
            assert.ok(extBefore);
            await daemon.sessions.rollbackThread(s2.thread.id, { turnId: ct1.turn.id });
            assert.deepEqual(mockWithNativeRollback.rollbackCalls, [1]);
            const extAfter =
                daemon.sessions.getThread(s2.thread.id)?.backing.kind === "owned"
                    ? (
                          daemon.sessions.getThread(s2.thread.id)!.backing as {
                              externalSessionId?: string;
                          }
                      ).externalSessionId
                    : undefined;
            assert.equal(extAfter, extBefore, "native rollback must preserve externalSessionId");
        } finally {
            await daemon.stop();
        }
    });

    it("Cross-session ACL, self/ancestor interrupt block, empty allowedTools boundary, PolicyGuard workspace-auto, and McpGateway symlink/tool_search hardening", async () => {
        const dataDir = makeTempDir("harness-p2-acl-");
        const wsDir = makeTempDir("harness-p2-ws-");
        const outsideDir = makeTempDir("harness-p2-out-");
        writeFileSync(join(outsideDir, "secret.txt"), "nope");
        symlinkSync(outsideDir, join(wsDir, "sym"));

        const mock = createMockDriver("native");
        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [mock.driver],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            const drv = daemon.providers.createDriver({
                id: "nat-1",
                name: "Native",
                kind: "native",
                enabled: true,
            });
            const proj = daemon.projects.create({ name: "P", path: wsDir });
            const s1 = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
            });
            const s2 = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
            });

            // Cross-session ACL
            await assert.rejects(
                () => daemon.sessions.inspectAgent(s1.thread.id, s2.thread.id),
                /another session/iu,
            );
            await assert.rejects(
                () => daemon.sessions.inspectAgent(s1.thread.id, `/${s2.session.id}/main`),
                /another session/iu,
            );

            // Self-interrupt and ancestor-interrupt blocked
            await assert.rejects(
                () => daemon.sessions.interruptAgent(s1.thread.id, "."),
                /Cannot interrupt self/iu,
            );
            const child = await daemon.sessions.spawnSubagent(s1.thread.id, { name: "worker" });
            await assert.rejects(
                () => daemon.sessions.interruptAgent(child.thread.id, "parent"),
                /ancestor/iu,
            );

            // PolicyGuard under workspace-auto requires ask for ds_bash_run, ds_code_eval, and remote calls
            assert.equal(
                evaluatePolicy({
                    toolName: "ds_bash_run",
                    input: { command: "ls" },
                    approvalProfile: "workspace-auto",
                    rules: [],
                }).decision,
                "ask",
            );
            assert.equal(
                evaluatePolicy({
                    toolName: "ds_code_eval",
                    input: { source: "1+1" },
                    approvalProfile: "workspace-auto",
                    rules: [],
                }).decision,
                "ask",
            );
            assert.equal(
                evaluatePolicy({
                    toolName: "ds_file_edit",
                    input: { instance: "remote-box", changes: "" },
                    approvalProfile: "workspace-auto",
                    rules: [],
                }).decision,
                "ask",
            );

            // McpGateway: tool_search filters by boundary deniedTools/allowedTools AND resolves symlinks
            const scope = daemon.mcpGateway.allocateScope({
                sessionId: s1.session.id,
                threadId: s1.thread.id,
                projectId: proj.id,
                driverKind: "native",
                supportsSearchTool: false,
                executionMode: "local-hybrid",
                approvalProfile: "workspace-auto",
                hasRemoteInstances: false,
                isRemotePrimaryWorkspace: false,
                workspacePath: wsDir,
                boundary: { deniedTools: ["board"] },
            });
            const searchRes = await daemon.mcpGateway.executeToolCall(
                scope.scopeId,
                "tool_search",
                { query: "board" },
                new AbortController().signal,
            );
            const foundTools = (
                (searchRes.structured as { tools?: { name: string }[] } | undefined)?.tools ?? []
            ).map((t) => t.name);
            assert.equal(foundTools.includes("board"), false, "tool_search must hide denied tools");

            // Symlink inside workspace pointing outside must trigger outsideWorkspace -> ask (aborted signal -> denied)
            const abortCtrl = new AbortController();
            abortCtrl.abort();
            const unreg = daemon.toolRegistry.register({
                domain: "test_write",
                tools: [
                    {
                        name: "custom_write",
                        description: "write file",
                        readOnly: false,
                        inputSchema: { type: "object", properties: { path: { type: "string" } } },
                        execute: () => ({ output: "wrote" }),
                    },
                ],
            });
            try {
                const deniedRes = await daemon.mcpGateway.executeToolCall(
                    scope.scopeId,
                    "custom_write",
                    { path: "sym/secret.txt" },
                    abortCtrl.signal,
                );
                assert.equal(
                    deniedRes.isError,
                    true,
                    "symlink escape must require approval under workspace-auto",
                );
            } finally {
                unreg();
                daemon.mcpGateway.revokeScope(scope.scopeId);
            }

            // agent_spawn boundary allowedTools: [] must stay [] (deny all), not undefined!
            const spawnScope = daemon.mcpGateway.allocateScope({
                sessionId: s1.session.id,
                threadId: s1.thread.id,
                projectId: proj.id,
                driverKind: "native",
                supportsSearchTool: false,
                executionMode: "local-hybrid",
                approvalProfile: "auto",
                hasRemoteInstances: false,
                isRemotePrimaryWorkspace: false,
                workspacePath: wsDir,
            });
            const spawnRes = await daemon.mcpGateway.executeToolCall(
                spawnScope.scopeId,
                "agent_spawn",
                { name: "locked", boundary: { allowedTools: [] } },
                new AbortController().signal,
            );
            const spawnedId = (spawnRes.structured as { threadId?: string } | undefined)?.threadId;
            assert.ok(spawnedId);
            assert.deepEqual(daemon.sessions.getThread(spawnedId!)?.boundary?.allowedTools, []);
            daemon.mcpGateway.revokeScope(spawnScope.scopeId);
        } finally {
            await daemon.stop();
        }
    });

    it("Gateway hardening (x-forwarded-prefix, tokenless CSRF, reload-web-dist immutability, XML sandbox, isAttachmentRef, export ACL) and auxiliary domains", async () => {
        const dataDir = makeTempDir("harness-p2-gw-");
        const webDir = makeTempDir("harness-p2-web-");
        writeFileSync(join(webDir, "index.html"), "<html><head></head><body>ok</body></html>");

        const mock = createMockDriver("native");
        const daemon = new HarnessDaemon({
            host: "127.0.0.1",
            port: 0,
            dataDir,
            webDistDir: webDir,
            drivers: [mock.driver],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        const started = await daemon.start();
        try {
            // x-forwarded-prefix stripping routes /web/extensions/harness/api/health -> 200
            const proxiedHealth = await fetch(`${started.url}/web/extensions/harness/api/health`, {
                headers: { "x-forwarded-prefix": "/web/extensions/harness" },
            });
            assert.equal(proxiedHealth.status, 200);

            // Tokenless CSRF: cross-origin rejected with 403, text/plain rejected with 415
            const badOrigin = await fetch(`${started.url}/api/admin/reload-web-dist`, {
                method: "POST",
                headers: { origin: "https://evil.example", "content-type": "application/json" },
                body: "{}",
            });
            assert.equal(badOrigin.status, 403);

            const badCt = await fetch(`${started.url}/api/admin/reload-web-dist`, {
                method: "POST",
                headers: { "content-type": "text/plain" },
                body: "{}",
            });
            assert.equal(badCt.status, 415);

            // reload-web-dist ignores user-supplied webDistDir
            const reloadRes = await fetch(`${started.url}/api/admin/reload-web-dist`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ webDistDir: "/etc" }),
            });
            assert.equal(reloadRes.status, 200);
            const reloadJson = (await reloadRes.json()) as { webDistDir?: string };
            assert.equal(reloadJson.webDistDir, webDir);

            // XML attachment gets Content-Disposition: attachment + CSP sandbox + nosniff
            const xmlUpload = await fetch(`${started.url}/api/attachments`, {
                method: "POST",
                headers: { "content-type": "text/xml", "x-filename": "feed.xml" },
                body: "<root/>",
            });
            assert.equal(xmlUpload.status, 201);
            const xmlRef = (await xmlUpload.json()) as AttachmentRef;
            const xmlGet = await fetch(`${started.url}/api/attachments/${xmlRef.id}`);
            assert.equal(xmlGet.status, 200);
            assert.match(xmlGet.headers.get("content-disposition") ?? "", /^attachment/iu);
            assert.equal(xmlGet.headers.get("content-security-policy"), "sandbox");
            assert.equal(xmlGet.headers.get("x-content-type-options"), "nosniff");

            // RPC: isAttachmentRef accepts AttachmentRef, sync.bootstrap includes eventLogId, export checks session ownership
            const drv = daemon.providers.createDriver({
                id: "nat-gw",
                name: "Native",
                kind: "native",
                enabled: true,
            });
            const proj = daemon.projects.create({ name: "P", path: dataDir });
            const s1 = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
            });
            const s2 = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
            });
            const ctx = { signal: new AbortController().signal, requestId: "r1" };

            const boot = (await daemon.gateway.routes.dispatch(
                "sync.bootstrap",
                undefined,
                ctx,
            )) as {
                eventLogId?: string;
            };
            assert.ok(boot.eventLogId);

            const sentTurn = (await daemon.gateway.routes.dispatch(
                "threads.send",
                { threadId: s1.thread.id, prompt: "hi", attachments: [xmlRef] },
                ctx,
            )) as unknown as { id: string; attachments?: AttachmentRef[] };
            await daemon.sessions.waitForTurn(sentTurn.id);
            assert.equal(
                sentTurn.attachments?.length,
                1,
                "isAttachmentRef must accept valid AttachmentRef",
            );

            await assert.rejects(
                () =>
                    daemon.gateway.routes.dispatch(
                        "export.transcript",
                        { sessionId: s1.session.id, threadId: s2.thread.id, format: "md" },
                        ctx,
                    ),
                /does not belong/iu,
            );

            // BoardDomain returns latest N posts chronologically
            for (let i = 1; i <= 5; i += 1) {
                daemon.board.post({ sessionId: s1.session.id, topic: "t", body: `post-${i}` });
            }
            const latestTwo = daemon.board.list(s1.session.id, { limit: 2 });
            assert.deepEqual(
                latestTwo.map((p) => p.body),
                ["post-4", "post-5"],
            );

            // MemoryDomain search includes global memories when searching by projectId
            daemon.memory.upsert({
                scope: "global",
                key: "g-key",
                title: "Global Fact",
                content: "unique_global_marker",
            });
            const memHits = daemon.memory.search("unique_global_marker", { projectId: proj.id });
            assert.equal(memHits.length, 1);

            // ReviewDomain deduplicates linkPr and injects unresolved comments into systemInstruction
            const pr1 = daemon.review.linkPr({
                sessionId: s1.session.id,
                url: "https://github.com/o/r/pull/1",
            });
            const pr2 = daemon.review.linkPr({
                sessionId: s1.session.id,
                url: "https://github.com/o/r/pull/1",
                title: "Updated PR",
            });
            assert.equal(pr1.id, pr2.id);
            assert.equal(daemon.review.listPrs(s1.session.id).length, 1);

            daemon.review.addComment({
                sessionId: s1.session.id,
                filePath: "src/app.ts",
                lineStart: 10,
                body: "Fix null check",
            });
            const preview = await daemon.sessions.previewSystemPrompt(s1.thread.id);
            assert.ok(preview.systemPrompt.includes("Fix null check"));

            // ChannelDomain: requires webhook secret by default & honors persona.enabled=false
            const bot = daemon.channels.createBot({
                name: "NoSecret",
                platform: "webhook",
                config: {},
            });
            const whRes = await daemon.channels.handleWebhook(bot.id, {
                externalChatId: "c1",
                text: "hello",
            });
            assert.equal(whRes.status, 401);

            daemon.channels.upsertPersona({
                sessionId: s1.session.id,
                name: "Bot",
                systemPrompt: "PERSONA_DISABLED_SENTINEL",
                enabled: false,
            });
            const previewDisabled = await daemon.sessions.previewSystemPrompt(s1.thread.id);
            assert.equal(previewDisabled.systemPrompt.includes("PERSONA_DISABLED_SENTINEL"), false);

            // InboxDomain marks session unread when turn completes
            await new Promise((r) => setTimeout(r, 30));
            assert.equal(daemon.inbox.get(s1.session.id)?.unread, true);

            // validateCloneUrl blocks git SSH option injection & remote helpers
            assert.throws(() => validateCloneUrl("git@-oProxyCommand=id:repo.git"));
            assert.throws(() => validateCloneUrl("ssh://-oProxyCommand=id/repo.git"));
            assert.throws(() => validateCloneUrl("ext::sh -c id"));
            assert.equal(
                validateCloneUrl("git@github.com:org/repo.git"),
                "git@github.com:org/repo.git",
            );

            // SkillsDomain intersects scoped allowedTools strictly (never unions distinct commands)
            const skillsProjDir = makeTempDir("harness-p2-skills-");
            const skillsDir = join(skillsProjDir, ".agents", "skills");
            mkdirSync(join(skillsDir, "s1"), { recursive: true });
            mkdirSync(join(skillsDir, "s2"), { recursive: true });
            writeFileSync(
                join(skillsDir, "s1", "SKILL.md"),
                "---\nname: s1\ndescription: first\nallowed-tools: ds_bash_run(git status)\n---\nUse s1.\n",
            );
            writeFileSync(
                join(skillsDir, "s2", "SKILL.md"),
                "---\nname: s2\ndescription: second\nallowed-tools: ds_bash_run(rm -rf)\n---\nUse s2.\n",
            );
            const resolvedSkills = await daemon.skills.resolveTurnSkills(
                "/skill:s1 /skill:s2",
                skillsProjDir,
            );
            assert.deepEqual(resolvedSkills.allowedTools, []);
        } finally {
            await daemon.stop();
        }
    });
});
