import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import {
    BridgeToolSurface,
    type BridgeToolCallRequest,
    type BridgeToolResult,
    type ControlBridgeSession,
    type ControlClientLike,
    type ControlInstanceInfo,
} from "@portable-devshell/harness-bridge-devshell";
import type {
    DriverCapabilities,
    DriverInstanceConfig,
    DriverKind,
    DriverUsageLimits,
    ModelDescriptor,
    StepItem,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import {
    DriverRegistry,
    type DriverHealthStatus,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";
import { WebSocket } from "ws";

import { EventStore } from "../src/EventStore.js";
import { HarnessOrchestrator, OrchestratorError } from "../src/Orchestrator.js";
import { ProviderStatusStore } from "../src/ProviderStatusStore.js";
import { HarnessDaemonServer } from "../src/Server.js";
import { SkillScanner, extractSkillTokens } from "../src/SkillScanner.js";
import { UsageQuotaManager, computeUsageCredentialHash } from "../src/UsageQuotaManager.js";
import { VcsService } from "../src/VcsService.js";

const execFileAsync = promisify(execFile);

const TEST_CAPABILITIES: DriverCapabilities = {
    streaming: true,
    thinking: true,
    resume: true,
    steer: true,
    followUp: true,
    fork: true,
    rollbackConversation: false,
    approvalInterception: true,
    mcpInjection: true,
    disableBuiltinTools: true,
    modelSelection: true,
};

class IterC1TestDriver implements EngineDriver {
    readonly kind: DriverKind;
    readonly capabilities: DriverCapabilities = TEST_CAPABILITIES;
    probeImpl?: (config: DriverInstanceConfig) => Promise<DriverHealthStatus>;
    refreshModelsImpl?: (config: DriverInstanceConfig) => Promise<readonly ModelDescriptor[]>;
    probeUsageImpl?: (config: DriverInstanceConfig) => Promise<DriverUsageLimits>;
    runTurnImpl?: (
        config: DriverInstanceConfig,
        ctx: DriverTurnContext,
    ) => Promise<DriverTurnResult>;
    compactImpl?: (
        config: DriverInstanceConfig,
        thread: ThreadRecord,
        signal?: AbortSignal,
        history?: readonly StepItem[],
    ) => Promise<boolean | { readonly compacted: boolean; readonly summary?: string }>;

    constructor(kind: DriverKind = "native") {
        this.kind = kind;
    }

    async probe(config: DriverInstanceConfig): Promise<DriverHealthStatus> {
        if (this.probeImpl) return await this.probeImpl(config);
        return {
            available: true,
            installed: true,
            status: "ready",
            modelDescriptors: [{ id: config.model ?? "test-model", contextWindow: 64_000 }],
        };
    }

    async refreshModels(config: DriverInstanceConfig): Promise<readonly ModelDescriptor[]> {
        if (this.refreshModelsImpl) return await this.refreshModelsImpl(config);
        return [{ id: config.model ?? "test-model", contextWindow: 64_000 }];
    }

    async probeUsage(config: DriverInstanceConfig): Promise<DriverUsageLimits> {
        if (this.probeUsageImpl) return await this.probeUsageImpl(config);
        return {
            checkedAt: new Date().toISOString(),
            windows: [
                { id: "5h", kind: "session", label: "5h", usedPercent: 10, remainingPercent: 90 },
            ],
            source: "active_probe",
        };
    }

    async compactConversation(
        config: DriverInstanceConfig,
        thread: ThreadRecord,
        signal?: AbortSignal,
        history?: readonly StepItem[],
    ): Promise<boolean | { readonly compacted: boolean; readonly summary?: string }> {
        if (this.compactImpl) return await this.compactImpl(config, thread, signal, history);
        return false;
    }

    async runTurn(config: DriverInstanceConfig, ctx: DriverTurnContext): Promise<DriverTurnResult> {
        if (this.runTurnImpl) return await this.runTurnImpl(config, ctx);
        const itemId = `asst:${ctx.turnId}`;
        const text = `Reply to: ${ctx.inputText}`;
        ctx.emit({ type: "assistant_delta", itemId, delta: text });
        return { status: "completed", assistantText: text };
    }
}

class MockControlClient implements ControlClientLike {
    readonly calls: BridgeToolCallRequest[] = [];
    callHandler?: (req: BridgeToolCallRequest) => Promise<BridgeToolResult>;
    readonly instances: ControlInstanceInfo[] = [
        { name: "local-box", ready: true, kind: "local", homeDirectory: homedir() },
        { name: "remote-gpu", ready: true, kind: "ssh", homeDirectory: "/home/gpu" },
    ];

    isConnected(): boolean {
        return true;
    }

    async listInstances(): Promise<readonly ControlInstanceInfo[]> {
        return this.instances;
    }

    async openWorkspaceSession(options: {
        instance?: string;
        workspace: string;
        remoteManagement?: boolean;
    }): Promise<ControlBridgeSession> {
        return {
            instance: options.instance ?? "local",
            workspace: options.workspace,
            remoteManagement: options.remoteManagement ?? false,
            tools: [
                {
                    name: "ds_bash_run",
                    devshellName: "bash_run",
                    description: "Run bash command",
                    inputSchema: { type: "object" },
                    supportsRemote: true,
                },
                {
                    name: "ds_file_read",
                    devshellName: "file_read",
                    description: "Read files",
                    inputSchema: { type: "object" },
                    supportsRemote: true,
                },
                {
                    name: "ds_file_edit",
                    devshellName: "file_edit",
                    description: "Edit files",
                    inputSchema: { type: "object" },
                    supportsRemote: true,
                },
                {
                    name: "ds_file_glob",
                    devshellName: "file_glob",
                    description: "Glob files",
                    inputSchema: { type: "object" },
                    supportsRemote: true,
                },
                {
                    name: "ds_file_grep",
                    devshellName: "file_grep",
                    description: "Grep files",
                    inputSchema: { type: "object" },
                    supportsRemote: true,
                },
            ],
            callTool: async (req) => {
                this.calls.push(req);
                if (this.callHandler) return await this.callHandler(req);
                return { text: "ok" };
            },
            rebindWorkspace: async (workspace) => workspace,
            close: async () => undefined,
        };
    }

    async close(): Promise<void> {}
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error(`waitFor timed out after ${timeoutMs}ms`);
        }
        await new Promise((r) => setTimeout(r, 15));
    }
}

describe("Iter-C1: Security, MCP Sessions, Remote IPC, Compaction & Reliability", () => {
    it("1. Security: attachment XSS hardening + HMAC token, /api/fs/dirs confinement, worktree confinement, and workspaceScope realpath/patch/glob/grep enforcement", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-c1-sec-"));
        const workDir = join(tempDir, "workspace");
        const outsideDir = join(tempDir, "outside");
        const dataDir = join(tempDir, "data");
        await mkdir(workDir, { recursive: true });
        await mkdir(outsideDir, { recursive: true });
        await writeFile(join(outsideDir, "secret.txt"), "top-secret", "utf8");
        await symlink(join(outsideDir, "secret.txt"), join(workDir, "escape-link.txt"));

        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        registry.register(new IterC1TestDriver("native"));
        const control = new MockControlClient();
        const orchestrator = new HarnessOrchestrator({
            store,
            registry,
            controlClient: control,
            dataDir,
            autoBackgroundRefresh: false,
        });
        await orchestrator.start();

        const gatewayToken = "c1-gateway-secret";
        const server = new HarnessDaemonServer({
            orchestrator,
            port: 0,
            gatewayToken,
            dataDir,
        });
        const started = await server.start();

        try {
            // 1a. Stored XSS hardening on /api/attachments/:id
            const svgUpload = await fetch(`${started.url}/api/attachments`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${gatewayToken}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    name: 'evil"x.svg',
                    mimeType: "image/svg+xml\r\nX-Injected: 1",
                    dataBase64: Buffer.from("<svg onload=alert(1)></svg>").toString("base64"),
                }),
            });
            assert.equal(svgUpload.status, 200);
            const svgBody = (await svgUpload.json()) as {
                attachment: { id: string; url: string; mimeType: string; previewDataUrl?: string };
            };
            assert.equal(svgBody.attachment.previewDataUrl, undefined);
            assert.equal(
                svgBody.attachment.mimeType,
                "image/svg+xmlx-injected: 1".includes(" ")
                    ? "application/octet-stream"
                    : svgBody.attachment.mimeType,
            );
            assert.ok(svgBody.attachment.url.includes("?att="));

            // Fetch via signed ?att= HMAC token (no Bearer header — simulates standalone <img> load!)
            const svgGet = await fetch(`${started.url}${svgBody.attachment.url}`);
            assert.equal(svgGet.status, 200);
            assert.equal(svgGet.headers.get("x-content-type-options"), "nosniff");
            assert.equal(svgGet.headers.get("content-security-policy"), "sandbox");
            assert.match(svgGet.headers.get("content-disposition") ?? "", /^attachment;/u);

            // Tampered ?att= token rejected with 401
            const tamperedGet = await fetch(
                `${started.url}/api/attachments/${svgBody.attachment.id}?att=9999999999999.bad`,
            );
            assert.equal(tamperedGet.status, 401);

            // Safe HTML upload is also forced to attachment + sandbox
            const htmlUpload = await fetch(`${started.url}/api/attachments`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${gatewayToken}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    name: "page.html",
                    mimeType: "text/html",
                    dataBase64: Buffer.from("<script>alert(1)</script>").toString("base64"),
                }),
            });
            const htmlBody = (await htmlUpload.json()) as { attachment: { url: string } };
            const htmlGet = await fetch(`${started.url}${htmlBody.attachment.url}`);
            assert.equal(htmlGet.status, 200);
            assert.equal(htmlGet.headers.get("content-security-policy"), "sandbox");
            assert.match(htmlGet.headers.get("content-disposition") ?? "", /^attachment;/u);

            // Large PNG (>512KB) has no previewDataUrl, loads inline cleanly via signed ?att= token
            const bigPng = Buffer.alloc(600 * 1024, 0x42);
            const pngUpload = await fetch(`${started.url}/api/attachments`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${gatewayToken}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    name: "big.png",
                    mimeType: "image/png",
                    dataBase64: bigPng.toString("base64"),
                }),
            });
            const pngBody = (await pngUpload.json()) as {
                attachment: { url: string; previewDataUrl?: string };
            };
            assert.equal(pngBody.attachment.previewDataUrl, undefined);
            const pngGet = await fetch(`${started.url}${pngBody.attachment.url}`);
            assert.equal(pngGet.status, 200);
            assert.equal(pngGet.headers.get("content-type"), "image/png");
            assert.equal(pngGet.headers.get("content-disposition"), null);

            // 1b. /api/fs/dirs confinement blocks /etc and ~/.ssh
            const etcRes = await fetch(
                `${started.url}/api/fs/dirs?path=${encodeURIComponent("/etc")}`,
                {
                    headers: { authorization: `Bearer ${gatewayToken}` },
                },
            );
            assert.equal(etcRes.status, 403);
            const sshRes = await fetch(
                `${started.url}/api/fs/dirs?path=${encodeURIComponent(join(homedir(), ".ssh"))}`,
                { headers: { authorization: `Bearer ${gatewayToken}` } },
            );
            assert.equal(sshRes.status, 403);

            // 1c. Worktree path confinement in thread.create and VcsService.removeWorktree
            const proj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "SecProj",
                target: { instance: "local", path: workDir },
            })) as { projectId: string };
            await assert.rejects(
                async () =>
                    await orchestrator.handleCommand({
                        type: "thread.create",
                        projectId: proj.projectId,
                        target: {
                            instance: "local",
                            path: workDir,
                            worktree: { path: outsideDir, branch: "evil" },
                        },
                    }),
                (err: unknown) =>
                    err instanceof OrchestratorError && err.code === "workspace.path_forbidden",
            );
            const vcs = new VcsService({ worktreesRoot: join(dataDir, "worktrees") });
            await assert.rejects(
                async () => await vcs.removeWorktree(workDir, outsideDir, "evil"),
                /outside allowed worktrees root/iu,
            );

            // 1d. ScopedMcpBridge workspaceScope blocks symlinks, ds_file_edit patch headers, ds_file_glob patterns, ds_file_grep paths
            const thread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                approvalProfile: "full-auto",
            })) as { threadId: string; sid: string; path: string };
            const session = await control.openWorkspaceSession({
                instance: "local-box",
                workspace: workDir,
            });
            const surface = new BridgeToolSurface({
                client: control,
                session,
                executionMode: "devshell-strict",
            });
            const issued = orchestrator.bridge.issueScope({
                threadId: thread.threadId,
                sid: thread.sid,
                selfPath: thread.path,
                projectId: proj.projectId,
                executionMode: "devshell-strict",
                approvalProfile: "full-auto",
                workspacePath: workDir,
                primaryInstance: "local-box",
                isLocalHost: true,
                allowedSessions: [],
                maxDepth: 2,
                currentDepth: 0,
                canSpawn: true,
                toolSurface: surface,
            });
            const sig = new AbortController().signal;

            // Symlink inside workspace pointing outside
            const symRes = await orchestrator.bridge.callToolForScope(
                issued.scope,
                "ds_file_read",
                { files: [{ path: "escape-link.txt", view: "raw" }] },
                sig,
            );
            assert.equal(symRes.isError, true);
            assert.match(symRes.output, /escapes the permitted/u);

            // Patch header escaping workspace
            const patchRes = await orchestrator.bridge.callToolForScope(
                issued.scope,
                "ds_file_edit",
                {
                    changes:
                        "*** Begin Patch\n*** Update File: ../outside/secret.txt\n@@\n-a\n+b\n*** End Patch",
                },
                sig,
            );
            assert.equal(patchRes.isError, true);
            assert.match(patchRes.output, /escapes the permitted/u);

            // Glob pattern escaping workspace
            const globRes = await orchestrator.bridge.callToolForScope(
                issued.scope,
                "ds_file_glob",
                { patterns: ["../outside/**/*"] },
                sig,
            );
            assert.equal(globRes.isError, true);
            assert.match(globRes.output, /escapes the permitted/u);

            // Grep paths escaping workspace
            const grepRes = await orchestrator.bridge.callToolForScope(
                issued.scope,
                "ds_file_grep",
                { pattern: "secret", paths: ["../outside"] },
                sig,
            );
            assert.equal(grepRes.isError, true);
            assert.match(grepRes.output, /escapes the permitted/u);

            // SkillScanner rejects symlinked skill directory escaping root & supports /skill:<name> + CJK
            const fakeHome = join(tempDir, "home");
            const extSkill = join(outsideDir, "ext-skill");
            await mkdir(extSkill, { recursive: true });
            await writeFile(join(extSkill, "SKILL.md"), "---\nname: evil-sym\n---\nbody", "utf8");
            await mkdir(join(fakeHome, ".agents", "skills"), { recursive: true });
            await symlink(extSkill, join(fakeHome, ".agents", "skills", "evil-sym"));
            const scanner = new SkillScanner({ homeDir: fakeHome });
            const scanned = await scanner.scan([]);
            assert.equal(
                scanned.some((s) => s.name === "evil-sym"),
                false,
            );
            assert.deepEqual(
                extractSkillTokens("请用/skill:review-pr、$lint-fix，以及:test-runner！"),
                ["review-pr", "lint-fix", "test-runner"],
            );
        } finally {
            await started.close();
            await orchestrator.close();
            store.close();
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("2. MCP Streamable HTTP session lifecycle, SSE tools/list_changed, agent_read_transcript, agent_poll excerpt, onProgress & 24KB output cap", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-c1-mcp-"));
        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        const driver = new IterC1TestDriver("native");
        driver.runTurnImpl = async (_cfg, ctx) => {
            const text = `Child completed analysis for: ${ctx.inputText}`;
            ctx.emit({ type: "assistant_delta", itemId: `asst:${ctx.turnId}`, delta: text });
            return { status: "completed", assistantText: text };
        };
        registry.register(driver);

        const control = new MockControlClient();
        control.callHandler = async (req): Promise<BridgeToolResult> => {
            req.onProgress?.("chunk-1\n");
            req.onProgress?.("chunk-2\n");
            return { text: "done-progress" };
        };

        const orchestrator = new HarnessOrchestrator({
            store,
            registry,
            controlClient: control,
            dataDir: tempDir,
            autoBackgroundRefresh: false,
        });
        await orchestrator.start();

        const server = new HarnessDaemonServer({
            orchestrator,
            port: 0,
            dataDir: tempDir,
        });
        const started = await server.start();

        try {
            const proj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "McpProj",
                target: { instance: "local", path: tempDir },
            })) as { projectId: string };
            const mainRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                approvalProfile: "full-auto",
            })) as { threadId: string; sid: string; path: string };

            const session = await control.openWorkspaceSession({
                instance: "local-box",
                workspace: tempDir,
            });
            const surface = new BridgeToolSurface({
                client: control,
                session,
                executionMode: "devshell-strict",
            });
            const issued = orchestrator.bridge.issueScope({
                threadId: mainRes.threadId,
                sid: mainRes.sid,
                selfPath: mainRes.path,
                projectId: proj.projectId,
                executionMode: "devshell-strict",
                approvalProfile: "full-auto",
                workspacePath: tempDir,
                primaryInstance: "local-box",
                isLocalHost: true,
                allowedSessions: [],
                maxDepth: 2,
                currentDepth: 0,
                canSpawn: true,
                toolSurface: surface,
            });

            // 2a. Direct tool executor forwards onProgress
            const direct = orchestrator.bridge.createDirectToolExecutor(issued.scope);
            const progressChunks: string[] = [];
            const progRes = await direct.callTool(
                "ds_bash_run",
                { command: "echo hi" },
                new AbortController().signal,
                (chunk) => progressChunks.push(chunk),
            );
            assert.equal(progRes.output, "done-progress");
            assert.deepEqual(progressChunks, ["chunk-1\n", "chunk-2\n"]);

            // 2b. Initialize MCP session -> get Mcp-Session-Id -> open SSE stream
            const initRes = await fetch(started.mcpBridgeUrl, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${issued.token}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
            });
            assert.equal(initRes.status, 200);
            const sessionId = initRes.headers.get("mcp-session-id");
            assert.ok(sessionId && sessionId.length >= 16);

            const sseChunks: string[] = [];
            const sseUrl = new URL(started.mcpBridgeUrl);
            const sseReq = httpRequest(
                {
                    hostname: sseUrl.hostname,
                    port: sseUrl.port,
                    path: sseUrl.pathname,
                    method: "GET",
                    headers: {
                        authorization: `Bearer ${issued.token}`,
                        "mcp-session-id": sessionId,
                    },
                },
                (res) => {
                    res.on("data", (chunk: Buffer) => {
                        sseChunks.push(chunk.toString("utf8"));
                    });
                },
            );
            sseReq.end();
            await waitFor(() => sseChunks.join("").includes(": connected"));

            // 2c. Spawn child with reasoningEffort: "max" -> triggers SSE notifications/tools/list_changed!
            const spawnRes = await fetch(started.mcpBridgeUrl, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${issued.token}`,
                    "mcp-session-id": sessionId,
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 2,
                    method: "tools/call",
                    params: {
                        name: "agent_spawn",
                        arguments: {
                            name: "worker-max",
                            task: "Inspect module",
                            reasoningEffort: "max",
                        },
                    },
                }),
            });
            assert.equal(spawnRes.status, 200);
            const spawnJson = (await spawnRes.json()) as {
                result: { isError: boolean; content: Array<{ text: string }> };
            };
            assert.equal(spawnJson.result.isError, false);
            const spawnPayload = JSON.parse(spawnJson.result.content[0]!.text) as {
                threadId: string;
                agent: string;
            };
            await waitFor(() => sseChunks.join("").includes("notifications/tools/list_changed"));
            await orchestrator.effects.drain("driver", spawnPayload.threadId);

            // 2d. agent_poll includes assistant output excerpt
            const pollRes = await direct.callTool(
                "agent_poll",
                { cursor: 0, timeoutMs: 0 },
                new AbortController().signal,
            );
            assert.match(pollRes.output, /Child completed analysis for: Inspect module/u);

            // 2e. agent_read_transcript returns full child transcript & enforces Unknown Agent ACL
            const transcriptRes = await direct.callTool(
                "agent_read_transcript",
                { agent: "worker-max", limit: 10 },
                new AbortController().signal,
            );
            assert.equal(transcriptRes.isError, undefined);
            assert.match(transcriptRes.output, /Child completed analysis for: Inspect module/u);

            const unauthTranscript = await direct.callTool(
                "agent_read_transcript",
                { agent: "/99999999/main" },
                new AbortController().signal,
            );
            assert.equal(unauthTranscript.isError, true);
            assert.equal(unauthTranscript.output, "Unknown Agent");

            // 2f. Oversized memory_search output capped at 24KB
            for (let i = 0; i < 6; i += 1) {
                await orchestrator.handleCommand({
                    type: "memory.upsert",
                    scope: "project",
                    projectId: proj.projectId,
                    key: `big-${i}`,
                    title: `Big Memory ${i}`,
                    content: "X".repeat(6_000),
                });
            }
            const bigMemRes = await direct.callTool(
                "memory_search",
                { scope: "project", limit: 20 },
                new AbortController().signal,
            );
            assert.ok(Buffer.byteLength(bigMemRes.output, "utf8") <= 24 * 1024 + 256);
            assert.match(bigMemRes.output, /\[truncated:/u);

            // 2g. DELETE /mcp/bridge closes session -> subsequent POST returns 404
            const delRes = await fetch(started.mcpBridgeUrl, {
                method: "DELETE",
                headers: {
                    authorization: `Bearer ${issued.token}`,
                    "mcp-session-id": sessionId,
                },
            });
            assert.equal(delRes.status, 204);
            sseReq.destroy();

            const afterDel = await fetch(started.mcpBridgeUrl, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${issued.token}`,
                    "mcp-session-id": sessionId,
                    "content-type": "application/json",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
            });
            assert.equal(afterDel.status, 404);
        } finally {
            await started.close();
            await orchestrator.close();
            store.close();
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("3. Remote IPC schemas, real compaction, cascade delete/terminate, diff edit/delete comment, multi-step latestInputTokens, & crash recovery", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-c1-orch-"));
        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();

        let compactedByDriver = 0;
        let receivedHistories: Array<readonly StepItem[]> = [];
        const nativeDriver = new IterC1TestDriver("native");
        nativeDriver.compactImpl = async () => {
            compactedByDriver += 1;
            return true;
        };
        nativeDriver.runTurnImpl = async (_cfg, ctx) => {
            receivedHistories.push(ctx.history);
            // Multi-step turn: step 1 = 100 in, step 2 = 250 in; total summed = 350
            ctx.emit({ type: "token_usage", inputTokens: 100, outputTokens: 20 });
            ctx.emit({ type: "token_usage", inputTokens: 250, outputTokens: 30, cachedTokens: 50 });
            ctx.emit({
                type: "assistant_delta",
                itemId: `asst:${ctx.turnId}`,
                delta: `Answer: ${ctx.inputText}`,
            });
            return {
                status: "completed",
                assistantText: `Answer: ${ctx.inputText}`,
                tokenUsage: { inputTokens: 350, outputTokens: 50, cachedTokens: 50 },
            };
        };
        registry.register(nativeDriver);

        const control = new MockControlClient();
        control.callHandler = async (req): Promise<BridgeToolResult> => {
            if (req.toolName === "ds_file_glob") {
                return {
                    text: "",
                    structured: {
                        entries: [
                            { path: "src", type: "directory" },
                            { path: "src/main.ts", type: "file" },
                        ],
                    },
                };
            }
            if (req.toolName === "ds_file_read") {
                return {
                    text: "",
                    structured: {
                        files: [{ path: "src/main.ts", content: "export const ok = true;\n" }],
                    },
                };
            }
            return { text: "ok" };
        };

        const orchestrator = new HarnessOrchestrator({
            store,
            registry,
            controlClient: control,
            dataDir: tempDir,
            autoBackgroundRefresh: false,
        });
        await orchestrator.start();

        try {
            // 3a. Remote IPC sends exact Control schemas ({ patterns: [...] } and { files: [{ path, view: "raw" }] })
            const remoteProj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "RemoteProj",
                target: { instance: "remote-gpu", path: "/home/gpu/repo" },
            })) as { projectId: string };
            const remoteThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: remoteProj.projectId,
            })) as { threadId: string };

            const filesNoDirs = await orchestrator.listThreadFiles(remoteThread.threadId, "", 50);
            assert.deepEqual(filesNoDirs, ["src/main.ts"]);
            const filesWithDirs = await orchestrator.listThreadFiles(
                remoteThread.threadId,
                "",
                50,
                {
                    includeDirs: true,
                },
            );
            assert.deepEqual(filesWithDirs, ["src/", "src/main.ts"]);
            const globCall = control.calls.find((c) => c.toolName === "ds_file_glob");
            assert.deepEqual(globCall?.input, { patterns: ["**/*"] });

            const readRes = await orchestrator.readThreadFile(remoteThread.threadId, "src/main.ts");
            assert.equal(readRes.content, "export const ok = true;\n");
            const readCall = control.calls.find((c) => c.toolName === "ds_file_read");
            assert.deepEqual(readCall?.input, {
                files: [{ path: "src/main.ts", view: "raw" }],
            });

            // 3b. Real thread.compact + multi-step latestInputTokens preservation
            const localProj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "LocalProj",
                target: { instance: "local", path: tempDir },
            })) as { projectId: string };
            const parentRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: localProj.projectId,
            })) as { threadId: string };

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: parentRes.threadId,
                message: "Turn 1 goal",
            });
            await orchestrator.effects.drain("driver", parentRes.threadId);

            // Multi-step latestInputTokens MUST be last step (250), NOT summed result.tokenUsage (350)!
            const afterTurn1 = store.getThread(parentRes.threadId)!;
            assert.equal(afterTurn1.latestInputTokens, 250);
            assert.equal(afterTurn1.latestOutputTokens, 30);
            assert.equal(afterTurn1.totalTokens, 400); // 350 + 50 (cached not double-counted)

            const compactRes = (await orchestrator.handleCommand({
                type: "thread.compact",
                threadId: parentRes.threadId,
            })) as { compactedUpToSeq: number; driverCompacted: boolean };
            assert.equal(compactRes.driverCompacted, true);
            assert.equal(compactedByDriver, 1);
            assert.ok(compactRes.compactedUpToSeq > 0);
            assert.ok(store.getThread(parentRes.threadId)?.compactionSummary);

            receivedHistories = [];
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: parentRes.threadId,
                message: "Turn 2 after compact",
            });
            await orchestrator.effects.drain("driver", parentRes.threadId);
            assert.equal(receivedHistories.length, 1);
            const h2 = receivedHistories[0]!;
            assert.equal(h2[0]?.kind, "system_notice");
            assert.match(
                h2[0]?.kind === "system_notice" ? h2[0].text : "",
                /\[Compacted Conversation Summary\]/u,
            );
            assert.equal(
                h2.some((i) => i.kind === "user_message" && i.text === "Turn 1 goal"),
                false,
                "pre-compaction history items must be excluded on subsequent turns",
            );

            // 3c. diff.edit_comment & diff.delete_comment
            const addedComment = (await orchestrator.handleCommand({
                type: "diff.add_comment",
                threadId: parentRes.threadId,
                filePath: "src/main.ts",
                line: 10,
                body: "Initial note",
            })) as { commentId: string };
            await orchestrator.handleCommand({
                type: "diff.edit_comment",
                threadId: parentRes.threadId,
                commentId: addedComment.commentId,
                body: "Updated note",
            });
            assert.equal(store.listDiffComments(parentRes.threadId)[0]?.body, "Updated note");
            await orchestrator.handleCommand({
                type: "diff.delete_comment",
                threadId: parentRes.threadId,
                commentId: addedComment.commentId,
            });
            assert.equal(store.listDiffComments(parentRes.threadId).length, 0);

            // 3d. Cascade thread.terminate & thread.delete to descendants
            const childA = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: localProj.projectId,
                parentThreadId: parentRes.threadId,
                name: "child-a",
            })) as { threadId: string };
            const grandChild = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: localProj.projectId,
                parentThreadId: childA.threadId,
                name: "grandchild",
            })) as { threadId: string };

            await orchestrator.handleCommand({
                type: "thread.terminate",
                threadId: childA.threadId,
                reason: "done",
            });
            assert.equal(store.getThread(childA.threadId)?.lifecycle, "terminated");
            assert.equal(store.getThread(grandChild.threadId)?.lifecycle, "terminated");

            await orchestrator.handleCommand({
                type: "thread.delete",
                threadId: parentRes.threadId,
            });
            assert.equal(store.getThread(parentRes.threadId), undefined);
            assert.equal(store.getThread(childA.threadId), undefined);
            assert.equal(store.getThread(grandChild.threadId), undefined);

            // 3e. recoverInterruptedRuns clears streaming: true & status: "running" on orphaned items
            const recThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: localProj.projectId,
            })) as { threadId: string };
            const now = new Date().toISOString();
            store.appendEvent({
                type: "item.appended",
                item: {
                    kind: "assistant_message",
                    id: "orphan-asst",
                    threadId: recThread.threadId,
                    turnId: "t-orphan",
                    seq: 1,
                    text: "partial...",
                    streaming: true,
                    createdAt: now,
                },
            });
            store.appendEvent({
                type: "item.appended",
                item: {
                    kind: "tool_call",
                    id: "orphan-tool",
                    threadId: recThread.threadId,
                    turnId: "t-orphan",
                    seq: 2,
                    callId: "c1",
                    toolName: "ds_bash_run",
                    source: "bridge",
                    input: {},
                    status: "running",
                    createdAt: now,
                },
            });
            store.recoverInterruptedRuns();
            const recoveredAsst = store.getItem("orphan-asst");
            const recoveredTool = store.getItem("orphan-tool");
            assert.equal(
                recoveredAsst?.kind === "assistant_message" ? recoveredAsst.streaming : true,
                false,
            );
            assert.equal(
                recoveredTool?.kind === "tool_call" ? recoveredTool.status : "running",
                "cancelled",
            );
        } finally {
            await orchestrator.close();
            store.close();
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("4. ProviderStatusStore sticky-ready + refreshModels single-flight, UsageQuotaManager hash/locking/passive precedence, & WS helloDone enforcement", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-c1-status-"));
        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();

        let probeCount = 0;
        let refreshCalls = 0;
        const driver = new IterC1TestDriver("claude");
        driver.probeImpl = async () => {
            probeCount += 1;
            if (probeCount === 1) {
                return { available: true, installed: true, status: "ready" };
            }
            if (probeCount === 2) {
                return {
                    available: false,
                    installed: false,
                    status: "error",
                    detail: "CLI uninstalled",
                };
            }
            throw new Error("persistent crash");
        };
        driver.refreshModelsImpl = async () => {
            refreshCalls += 1;
            await new Promise((r) => setTimeout(r, 40));
            return [{ id: "claude-sonnet-4-6", contextWindow: 200_000 }];
        };
        registry.register(driver);

        let nowMs = 1_700_000_000_000;
        const quota = new UsageQuotaManager({
            dataDir: tempDir,
            cooldownMs: 30 * 60_000,
            minCooldownMs: 15 * 60_000,
            now: () => nowMs,
        });
        const statusStore = new ProviderStatusStore({
            dataDir: tempDir,
            store,
            registry,
            usageQuota: quota,
        });

        try {
            // 4a. Uninstalled driver transitions immediately to error (NOT sticky-ready!)
            const first = await statusStore.probeInstance("claude-cli");
            assert.equal(first.status, "ready");
            const second = await statusStore.probeInstance("claude-cli");
            assert.equal(second.status, "error");
            assert.equal(second.available, false);
            assert.equal(second.installed, false);

            // 4b. refreshModels single-flight deduplication
            const [r1, r2] = await Promise.all([
                statusStore.refreshModels("claude-cli"),
                statusStore.refreshModels("claude-cli"),
            ]);
            assert.equal(refreshCalls, 1);
            assert.equal(r1.models?.[0]?.id, "claude-sonnet-4-6");
            assert.equal(r2.models?.[0]?.id, "claude-sonnet-4-6");

            // 4c. UsageQuotaManager excludes accountTag from credential hash
            const cfgA: DriverInstanceConfig = {
                id: "c-a",
                name: "Claude A",
                driver: "claude",
                enabled: true,
                accountTag: "WORK",
            };
            const cfgB: DriverInstanceConfig = {
                id: "c-b",
                name: "Claude B",
                driver: "claude",
                enabled: true,
                accountTag: "PERSONAL",
            };
            assert.equal(
                computeUsageCredentialHash(cfgA, {}),
                computeUsageCredentialHash(cfgB, {}),
            );

            // 4d. Older active probe MUST NOT overwrite newer passive_stream update
            let releaseProbe!: () => void;
            let probeStarted!: () => void;
            const probeStartedPromise = new Promise<void>((r) => {
                probeStarted = r;
            });
            driver.probeUsageImpl = async () => {
                probeStarted();
                await new Promise<void>((r) => {
                    releaseProbe = r;
                });
                return {
                    checkedAt: new Date(nowMs - 5_000).toISOString(),
                    windows: [
                        {
                            id: "5h",
                            kind: "session",
                            label: "5h",
                            usedPercent: 10,
                            remainingPercent: 90,
                        },
                    ],
                    source: "active_probe",
                };
            };

            const refreshPromise = quota.refreshUsage(cfgA, driver);
            await probeStartedPromise;

            // Advance clock and ingest a newer passive stream update while active probe is in flight
            nowMs += 10_000;
            await quota.recordPassiveUpdate(cfgA, {
                checkedAt: new Date(nowMs).toISOString(),
                windows: [
                    {
                        id: "5h",
                        kind: "session",
                        label: "5h",
                        usedPercent: 45,
                        remainingPercent: 55,
                    },
                ],
                source: "passive_stream",
            });

            releaseProbe();
            const refreshRes = await refreshPromise;
            assert.equal(refreshRes.refreshed, true);
            assert.equal(refreshRes.limits.source, "passive_stream");
            assert.equal(refreshRes.limits.windows[0]?.remainingPercent, 55);
            assert.ok(refreshRes.nextAllowedAt);

            // 4e. WS enforces session.helloDone before subscribe_shell / command
            const orchestrator = new HarnessOrchestrator({
                store,
                registry,
                dataDir: tempDir,
                autoBackgroundRefresh: false,
            });
            const server = new HarnessDaemonServer({ orchestrator, port: 0, dataDir: tempDir });
            const started = await server.start();
            try {
                const ws = new WebSocket(started.wsUrl);
                await new Promise<void>((resolveOpen, rejectOpen) => {
                    ws.once("open", () => resolveOpen());
                    ws.once("error", rejectOpen);
                });
                const errorFrame = await new Promise<Record<string, unknown>>((resolveMsg) => {
                    ws.once("message", (data) => {
                        resolveMsg(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
                    });
                    ws.send(JSON.stringify({ type: "subscribe_shell" }));
                });
                assert.equal(errorFrame.type, "command_error");
                assert.equal(errorFrame.code, "protocol.hello_required");
                ws.close();
            } finally {
                await started.close();
                await orchestrator.close();
            }
        } finally {
            statusStore.close();
            store.close();
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("5. VcsService.getWorkingDiff hardens git flags against user diff config", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-c1-vcs-"));
        try {
            await execFileAsync("git", ["init", "-b", "main"], { cwd: tempDir });
            await execFileAsync("git", ["config", "user.name", "Test"], { cwd: tempDir });
            await execFileAsync("git", ["config", "user.email", "t@example.com"], { cwd: tempDir });
            // Simulate user having diff.mnemonicPrefix=true in git config
            await execFileAsync("git", ["config", "diff.mnemonicPrefix", "true"], { cwd: tempDir });
            await writeFile(join(tempDir, "a.txt"), "hello\n", "utf8");
            await execFileAsync("git", ["add", "."], { cwd: tempDir });
            await execFileAsync("git", ["commit", "--no-verify", "-m", "chore(test): init"], {
                cwd: tempDir,
            });
            await writeFile(join(tempDir, "a.txt"), "hello\nworld\n", "utf8");

            const vcs = new VcsService();
            const diff = await vcs.getWorkingDiff(tempDir);
            assert.equal(diff.length, 1);
            assert.equal(diff[0]?.path, "a.txt");
            assert.equal(diff[0]?.additions, 1);
            assert.match(diff[0]?.patch ?? "", /diff --git a\/a\.txt b\/a\.txt/u);
        } finally {
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("6. thread.compact passes recent history to driver and persists authoritative LLM summary verbatim", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-c1-compact-llm-"));
        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();

        const authoritativeSummary = [
            "[Compacted History Summary: 2 earlier items]",
            "## User Goal & Constraints",
            "- Must export exact function `verifySessionSignature`",
            "- Must return exact error code `ERR_SIG_MISMATCH_409`",
            "- Forbidden: never call `Math.random` in token generation",
        ].join("\n");

        let compactHistoryReceived: readonly StepItem[] | undefined;
        let receivedHistories: Array<readonly StepItem[]> = [];
        const driver = new IterC1TestDriver("native");
        driver.compactImpl = async (_cfg, _thread, _signal, history) => {
            compactHistoryReceived = history;
            return { compacted: true, summary: authoritativeSummary };
        };
        driver.runTurnImpl = async (_cfg, ctx) => {
            receivedHistories.push(ctx.history);
            const text = `Handled: ${ctx.inputText}`;
            ctx.emit({ type: "assistant_delta", itemId: `asst:${ctx.turnId}`, delta: text });
            return { status: "completed", assistantText: text };
        };
        registry.register(driver);

        const orchestrator = new HarnessOrchestrator({
            store,
            registry,
            controlClient: new MockControlClient(),
            dataDir: tempDir,
            autoBackgroundRefresh: false,
        });
        await orchestrator.start();

        try {
            const proj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "CompactLlmProj",
                target: { instance: "local", path: tempDir },
            })) as { projectId: string };
            const threadRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
            })) as { threadId: string };

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: threadRes.threadId,
                message:
                    "Turn 1 constraints: export verifySessionSignature, return ERR_SIG_MISMATCH_409, never use Math.random.",
            });
            await orchestrator.effects.drain("driver", threadRes.threadId);

            const compactRes = (await orchestrator.handleCommand({
                type: "thread.compact",
                threadId: threadRes.threadId,
            })) as { summary: string; driverCompacted: boolean; compactedUpToSeq: number };

            assert.equal(compactRes.driverCompacted, true);
            assert.equal(compactRes.summary, authoritativeSummary);
            assert.ok(compactHistoryReceived && compactHistoryReceived.length >= 2);
            assert.equal(
                store.getThread(threadRes.threadId)?.compactionSummary,
                authoritativeSummary,
            );

            // Subsequent turn delivers the verbatim LLM summary once, with no duplicate notice:compact: item
            receivedHistories = [];
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: threadRes.threadId,
                message: "Turn 2: implement now",
            });
            await orchestrator.effects.drain("driver", threadRes.threadId);
            assert.equal(receivedHistories.length, 1);
            const h2 = receivedHistories[0]!;
            const compactNotices = h2.filter(
                (item) =>
                    item.kind === "system_notice" && item.text.includes("ERR_SIG_MISMATCH_409"),
            );
            assert.equal(compactNotices.length, 1);
            assert.equal(
                compactNotices[0]?.kind === "system_notice" ? compactNotices[0].text : "",
                `[Compacted Conversation Summary]\n${authoritativeSummary}`,
            );
        } finally {
            await orchestrator.close();
            store.close();
            await rm(tempDir, { recursive: true, force: true });
        }
    });
});
