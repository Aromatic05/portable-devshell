import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import type {
    BridgeToolCallRequest,
    BridgeToolResult,
    ControlBridgeSession,
    ControlClientLike,
    ControlInstanceInfo,
    OpenWorkspaceSessionOptions,
} from "@portable-devshell/harness-bridge-devshell";
import { HarnessClient } from "@portable-devshell/harness-client-runtime";
import type {
    DirectoryBrowseResponse,
    DriverCapabilities,
    DriverInstanceConfig,
    HarnessCommand,
    StoredEventEnvelope,
    VcsStatusResponse,
} from "@portable-devshell/harness-contracts";
import {
    DriverRegistry,
    type DriverHealthStatus,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";
import { NativeDriver } from "@portable-devshell/harness-driver-native";
import { WebSocket } from "ws";

import {
    discoverRunningRuntimeState,
    parseDaemonCliArgs,
    resolveRuntimeStateDiscoveryDirs,
} from "../src/Cli.js";
import { validateHarnessCommand } from "../src/CommandValidation.js";
import { EventStore, orderDriverConfigs, orderDriverStatuses } from "../src/EventStore.js";
import { HarnessOrchestrator, OrchestratorError } from "../src/Orchestrator.js";
import { writeRuntimeState } from "../src/RuntimeState.js";
import { HarnessDaemonServer } from "../src/Server.js";
import { VcsService } from "../src/VcsService.js";

const execFileAsync = promisify(execFile);

async function waitForCondition(
    predicate: () => boolean,
    timeoutMs = 5_000,
    intervalMs = 20,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Condition not met within ${timeoutMs}ms.`);
}

class FakeControlClient implements ControlClientLike {
    connected: boolean;
    instances: ControlInstanceInfo[];
    reprobeCalls = 0;
    reprobeResult = false;
    readonly openedSessions: OpenWorkspaceSessionOptions[] = [];
    readonly toolCalls: Array<{ instance: string; request: BridgeToolCallRequest }> = [];
    toolHandler?: (
        instance: string,
        workspace: string,
        request: BridgeToolCallRequest,
    ) => Promise<BridgeToolResult>;

    constructor(connected: boolean, instances: ControlInstanceInfo[]) {
        this.connected = connected;
        this.instances = instances;
    }

    isConnected(): boolean {
        return this.connected;
    }

    async reprobeIfDisconnected(): Promise<boolean> {
        this.reprobeCalls += 1;
        if (this.connected) return true;
        if (this.reprobeResult) {
            this.connected = true;
            return true;
        }
        return false;
    }

    async listInstances(): Promise<readonly ControlInstanceInfo[]> {
        return this.instances;
    }

    async openWorkspaceSession(
        options: OpenWorkspaceSessionOptions,
    ): Promise<ControlBridgeSession> {
        this.openedSessions.push(options);
        const instance = options.instance ?? "local";
        const workspace = options.workspace;
        return {
            instance,
            workspace,
            remoteManagement: options.remoteManagement ?? false,
            tools: [
                {
                    name: "ds_file_edit",
                    devshellName: "file_edit",
                    description: "Edit file",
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
                    name: "ds_file_read",
                    devshellName: "file_read",
                    description: "Read file",
                    inputSchema: { type: "object" },
                    supportsRemote: true,
                },
                {
                    name: "ds_bash_run",
                    devshellName: "bash_run",
                    description: "Run bash",
                    inputSchema: { type: "object" },
                    supportsRemote: true,
                },
            ],
            callTool: async (request) => {
                this.toolCalls.push({ instance, request });
                if (this.toolHandler) {
                    return await this.toolHandler(instance, workspace, request);
                }
                return { text: "ok" };
            },
            rebindWorkspace: async (ws) => ws,
            close: async () => undefined,
        };
    }

    async close(): Promise<void> {
        this.connected = false;
    }
}

class ControlledTestDriver implements EngineDriver {
    readonly kind = "native" as const;
    readonly capabilities: DriverCapabilities = {
        streaming: true,
        thinking: true,
        resume: true,
        steer: true,
        followUp: true,
        fork: false,
        rollbackConversation: true,
        approvalInterception: true,
        mcpInjection: true,
        disableBuiltinTools: true,
        modelSelection: true,
    };

    readonly startedTurns: Array<{ turnId: string; inputText: string }> = [];
    onRunTurn?: (
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ) => Promise<DriverTurnResult>;
    onSteer?: (threadId: string, message: string) => Promise<boolean>;
    probeModels?: DriverHealthStatus["modelDescriptors"];

    async probe(): Promise<DriverHealthStatus> {
        return {
            available: true,
            ...(this.probeModels !== undefined ? { modelDescriptors: this.probeModels } : {}),
        };
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        this.startedTurns.push({ turnId: context.turnId, inputText: context.inputText });
        if (this.onRunTurn) {
            return await this.onRunTurn(instance, context);
        }
        return { status: "completed", assistantText: `echo:${context.inputText}` };
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        if (this.onSteer) {
            return await this.onSteer(threadId, message);
        }
        return false;
    }
}

async function initGitRepoWithCommit(dir: string): Promise<void> {
    const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
    };
    await execFileAsync("git", ["init", "-b", "main"], { cwd: dir, env: gitEnv });
    await writeFile(join(dir, "README.md"), "hello world\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: dir, env: gitEnv });
    await execFileAsync("git", ["commit", "--no-verify", "-m", "chore(test): initial"], {
        cwd: dir,
        env: gitEnv,
    });
}

describe("Wave 1B + Wave 2B Daemon Core", () => {
    it("P0-1: resolves instance locality, auto-recovers Control, emits instances.updated, and routes local/remote IPC", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-p0-1-"));
        const repoDir = join(tempDir, "repo");
        await mkdir(repoDir, { recursive: true });
        await initGitRepoWithCommit(repoDir);
        await writeFile(join(repoDir, "notes.txt"), "local-file-content\n", "utf8");

        const fakeControl = new FakeControlClient(false, [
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
        ]);

        fakeControl.toolHandler = async (_instance, _ws, request) => {
            if (request.toolName === "ds_file_glob") {
                return {
                    text: "src/app.ts\nREADME.md",
                    structured: { files: ["src/app.ts", "README.md"] },
                };
            }
            if (request.toolName === "ds_file_read") {
                return {
                    text: "remote content",
                    structured: { content: "remote content from gpu-box" },
                };
            }
            if (request.toolName === "ds_bash_run") {
                const cmd = String((request.input as { command?: string }).command ?? "");
                if (cmd.includes("git -c core.quotepath=false diff")) {
                    const diffText = [
                        "diff --git a/src/app.ts b/src/app.ts",
                        "index 1111111..2222222 100644",
                        "--- a/src/app.ts",
                        "+++ b/src/app.ts",
                        "@@ -1 +1,2 @@",
                        " export const x = 1;",
                        "+export const y = 2;",
                    ].join("\n");
                    return { text: diffText, structured: { stdout: diffText, exitCode: 0 } };
                }
                if (cmd.includes("SHOW_HIDDEN=")) {
                    const out = "EXISTS\nD\tprojects\nF\tnotes.md\n";
                    return { text: out, structured: { stdout: out, exitCode: 0 } };
                }
                return {
                    text: "gpu-ok",
                    structured: { stdout: "gpu-ok\n", stderr: "", exitCode: 0 },
                };
            }
            return { text: "ok" };
        };

        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        const driver = new ControlledTestDriver();
        registry.register(driver);

        const orchestrator = new HarnessOrchestrator({
            store,
            registry,
            controlClient: fakeControl,
            dataDir: join(tempDir, "data"),
        });
        await orchestrator.start();

        const server = new HarnessDaemonServer({
            orchestrator,
            port: 0,
            dataDir: join(tempDir, "data"),
        });
        const started = await server.start();

        try {
            // While offline, "" and "local" are local; "gpu-box" is remote
            const offlineLocal = await orchestrator.resolveInstanceLocality("");
            assert.equal(offlineLocal.isLocalHost, true);
            assert.equal(offlineLocal.resolvedName, "local");
            const offlineRemote = await orchestrator.resolveInstanceLocality("gpu-box");
            assert.equal(offlineRemote.isLocalHost, false);

            // First getInstanceStatuses sets baseline while offline
            const events: StoredEventEnvelope[] = [];
            const unsub = store.subscribe((env) => events.push(env));
            const initialStatuses = await orchestrator.getInstanceStatuses();
            assert.equal(initialStatuses[0]?.name, "local");

            // Control restarts and becomes reachable via reprobeIfDisconnected!
            fakeControl.reprobeResult = true;
            const recoveredStatuses = await orchestrator.getInstanceStatuses();
            assert.ok(fakeControl.reprobeCalls >= 2);
            assert.equal(recoveredStatuses.length, 2);
            assert.equal(recoveredStatuses[0]?.name, "aromatic-pc");
            assert.equal(recoveredStatuses[0]?.homeDirectory, homedir());
            assert.equal(recoveredStatuses[0]?.remoteAllowed, true);
            assert.equal(recoveredStatuses[1]?.name, "gpu-box");
            assert.equal(recoveredStatuses[1]?.homeDirectory, "/home/gpu");

            // instances.updated event was emitted on transition
            const instancesUpdated = events.find((e) => e.event.type === "instances.updated");
            assert.ok(instancesUpdated);
            if (instancesUpdated.event.type === "instances.updated") {
                assert.equal(instancesUpdated.event.controlConnected, true);
                assert.equal(instancesUpdated.event.instances.length, 2);
            }
            unsub();

            // Locality resolves "" and "local" -> aromatic-pc (isLocalHost: true)
            const resolvedEmpty = await orchestrator.resolveInstanceLocality("");
            assert.equal(resolvedEmpty.isLocalHost, true);
            assert.equal(resolvedEmpty.resolvedName, "aromatic-pc");
            const resolvedNamedLocal = await orchestrator.resolveInstanceLocality("aromatic-pc");
            assert.equal(resolvedNamedLocal.isLocalHost, true);
            const resolvedRemote = await orchestrator.resolveInstanceLocality("gpu-box");
            assert.equal(resolvedRemote.isLocalHost, false);
            assert.equal(resolvedRemote.homeDirectory, "/home/gpu");

            // Create project on named local host ("aromatic-pc", NOT "local"!)
            const localProj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "LocalPC",
                target: { instance: "aromatic-pc", path: repoDir },
            })) as { projectId: string };
            const localThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: localProj.projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };

            // Local named host supports /files, /file, /exec, /vcs, /diff via HTTP!
            const filesRes = await fetch(
                `${started.url}/api/threads/${localThread.threadId}/files`,
            );
            assert.equal(filesRes.status, 200);
            const filesJson = (await filesRes.json()) as { files: string[] };
            assert.ok(filesJson.files.includes("notes.txt"));
            assert.ok(filesJson.files.includes("README.md"));

            const readRes = await fetch(
                `${started.url}/api/threads/${localThread.threadId}/file?path=notes.txt`,
            );
            assert.equal(readRes.status, 200);
            const readJson = (await readRes.json()) as { content: string };
            assert.equal(readJson.content, "local-file-content\n");

            const execRes = await fetch(`${started.url}/api/threads/${localThread.threadId}/exec`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ command: "echo hello-local-pc" }),
            });
            assert.equal(execRes.status, 200);
            const execJson = (await execRes.json()) as { stdout: string; exitCode: number };
            assert.equal(execJson.exitCode, 0);
            assert.match(execJson.stdout, /hello-local-pc/u);

            // Running turn passes resolvedName ("aromatic-pc", never "") to openWorkspaceSession
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: localThread.threadId,
                message: "hello",
            });
            await orchestrator.effects.drain("driver", localThread.threadId);
            assert.ok(fakeControl.openedSessions.some((s) => s.instance === "aromatic-pc"));
            assert.ok(fakeControl.openedSessions.every((s) => s.instance !== ""));

            // Remote instance thread defaults executionMode to "devshell-strict"
            const remoteProj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "RemoteGPU",
                target: { instance: "gpu-box", path: "/home/gpu/work" },
            })) as { projectId: string };
            const remoteThreadRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: remoteProj.projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };
            const remoteThread = store.getThread(remoteThreadRes.threadId);
            assert.equal(remoteThread?.executionMode, "devshell-strict");

            // Remote IPC helpers work via HTTP endpoints
            const rFiles = await orchestrator.listThreadFiles(remoteThreadRes.threadId, "app", 50);
            assert.deepEqual(rFiles, ["src/app.ts"]);
            const rRead = await orchestrator.readThreadFile(remoteThreadRes.threadId, "src/app.ts");
            assert.equal(rRead.content, "remote content from gpu-box");
            const rExec = await orchestrator.execThreadCommand(
                remoteThreadRes.threadId,
                "nvidia-smi",
            );
            assert.equal(rExec.exitCode, 0);
            assert.equal(rExec.stdout, "gpu-ok\n");
            const rDiff = await orchestrator.getThreadDiff(remoteThreadRes.threadId);
            assert.equal(rDiff.length, 1);
            assert.equal(rDiff[0]?.path, "src/app.ts");
            assert.equal(rDiff[0]?.additions, 1);

            // Remote directory browse expands ~/ using remote instance homeDirectory
            const remoteBrowseRes = await fetch(
                `${started.url}/api/fs/dirs?instance=gpu-box&path=${encodeURIComponent("~/")}`,
            );
            assert.equal(remoteBrowseRes.status, 200);
            const remoteBrowse = (await remoteBrowseRes.json()) as DirectoryBrowseResponse;
            assert.equal(remoteBrowse.instance, "gpu-box");
            assert.equal(remoteBrowse.path, "/home/gpu");
            assert.equal(remoteBrowse.exists, true);
            assert.equal(remoteBrowse.entries[0]?.name, "projects");
            assert.equal(remoteBrowse.entries[0]?.kind, "directory");
            assert.equal(remoteBrowse.entries[1]?.name, "notes.md");
            assert.equal(remoteBrowse.entries[1]?.kind, "file");

            // ScopedMcpBridge uses locality callback: remote thread edit under workspace-auto MUST prompt!
            const remoteSession = await fakeControl.openWorkspaceSession({
                instance: "gpu-box",
                workspace: "/home/gpu/work",
            });
            const { BridgeToolSurface } =
                await import("@portable-devshell/harness-bridge-devshell");
            const remoteSurface = new BridgeToolSurface({
                client: fakeControl,
                session: remoteSession,
                executionMode: "devshell-strict",
            });
            const remoteScope = orchestrator.bridge.issueScope({
                threadId: remoteThreadRes.threadId,
                sid: remoteThread!.sid,
                selfPath: remoteThread!.path,
                projectId: remoteProj.projectId,
                executionMode: "devshell-strict",
                approvalProfile: "workspace-auto",
                workspacePath: "/home/gpu/work",
                primaryInstance: "gpu-box",
                isLocalHost: false,
                allowedSessions: [],
                maxDepth: 2,
                currentDepth: 0,
                canSpawn: true,
                toolSurface: remoteSurface,
            }).scope;

            const editPromise = orchestrator.bridge.callToolForScope(
                remoteScope,
                "ds_file_edit",
                { path: "src/app.ts", old_str: "1", new_str: "2" },
                new AbortController().signal,
            );
            await waitForCondition(
                () => store.listPendingApprovals(remoteThreadRes.threadId).length === 1,
            );
            const pendingRemoteApproval = store.listPendingApprovals(remoteThreadRes.threadId)[0]!;
            await orchestrator.handleCommand({
                type: "approval.resolve",
                approvalId: pendingRemoteApproval.id,
                decision: "approve",
            });
            const editRes = await editPromise;
            assert.equal(editRes.isError, undefined);
        } finally {
            await started.close();
            await orchestrator.close();
            store.close();
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("P0-2: fixes steer finish race, interrupt busy-clear race, atomic queued promotion, override failure, and /rpc catch-up", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-p0-2-"));
        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        const driver = new ControlledTestDriver();
        registry.register(driver);

        const orchestrator = new HarnessOrchestrator({
            store,
            registry,
            dataDir: tempDir,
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
                name: "RaceProj",
                target: { instance: "local", path: tempDir },
            })) as { projectId: string };
            const created = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };
            const threadId = created.threadId;

            // 1. Steer race: Turn 1 finishes WHILE await driver.steer() is pending -> Turn 2 must NOT be orphaned!
            let releaseTurn1!: () => void;
            let turn1Started!: () => void;
            const turn1StartedPromise = new Promise<void>((r) => {
                turn1Started = r;
            });
            driver.onRunTurn = async (_inst, ctx) => {
                if (ctx.inputText === "turn-1") {
                    turn1Started();
                    await new Promise<void>((r) => {
                        releaseTurn1 = r;
                    });
                }
                return { status: "completed", assistantText: `done:${ctx.inputText}` };
            };
            driver.onSteer = async () => {
                // Finish Turn 1 while steer() is awaiting, then return false (steer missed)
                releaseTurn1();
                await orchestrator.effects.drain("driver", threadId);
                return false;
            };

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "turn-1",
            });
            await turn1StartedPromise;

            const steerRes = (await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "turn-2-after-steer",
                mode: "steer",
            })) as { turnId: string };
            await orchestrator.effects.drain("driver", threadId);

            // Turn 2 must have actually executed and completed (never orphaned in queued_turns!)
            assert.equal(store.listQueuedTurns(threadId).length, 0);
            assert.equal(store.getTurn(steerRes.turnId)?.state, "completed");

            // 2. Interrupt race: Turn 1 aborting MUST NOT clear #busyThreads while Turn 2 is queued on driver lane!
            let releaseAbortedTurn!: () => void;
            let turnAStarted!: () => void;
            const turnAStartedPromise = new Promise<void>((r) => {
                turnAStarted = r;
            });
            let turnBStarted!: () => void;
            const turnBStartedPromise = new Promise<void>((r) => {
                turnBStarted = r;
            });
            let releaseTurnB!: () => void;

            driver.onSteer = undefined;
            driver.onRunTurn = async (_inst, ctx) => {
                if (ctx.inputText === "turn-A") {
                    turnAStarted();
                    await new Promise<void>((r) => {
                        releaseAbortedTurn = r;
                    });
                    return { status: "aborted" };
                }
                if (ctx.inputText === "turn-B-interrupt") {
                    turnBStarted();
                    await new Promise<void>((r) => {
                        releaseTurnB = r;
                        ctx.signal.addEventListener("abort", () => r(), { once: true });
                    });
                    return { status: "completed", assistantText: "done-B" };
                }
                return { status: "completed", assistantText: `done:${ctx.inputText}` };
            };

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "turn-A",
            });
            await turnAStartedPromise;

            // Send interrupt Turn B while Turn A is still unwinding
            const turnBRes = (await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "turn-B-interrupt",
                mode: "interrupt",
            })) as { turnId: string };

            // Release Turn A so its finally runs while Turn B is waiting/running on driver lane
            releaseAbortedTurn();
            await turnBStartedPromise;

            // Turn C sent as followUp while Turn B runs must be queued (proving #busyThreads was NOT cleared!)
            const eventsDuringPromotion: StoredEventEnvelope[] = [];
            const unsub = store.subscribe((env) => {
                if (env.threadId === threadId) eventsDuringPromotion.push(env);
            });

            const turnCRes = (await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "turn-C-queued",
                mode: "followUp",
            })) as { turnId: string; status: string };
            assert.equal(turnCRes.status, "queued");
            assert.equal(store.listQueuedTurns(threadId).length, 1);

            // Queue Turn D targeting a temporary enabled driver, then disable it BEFORE Turn B finishes
            // so #drainNextQueuedTurnOrIdle catches the override error cleanly!
            store.upsertDriverConfig({
                id: "temp-driver",
                name: "Temp Driver",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
            });
            const turnDRes = (await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "turn-D-bad-override",
                mode: "followUp",
                driverInstanceId: "temp-driver",
            })) as { turnId: string; status: string };
            assert.equal(turnDRes.status, "queued");

            // Disable temp-driver before Turn D is promoted
            store.upsertDriverConfig({
                id: "temp-driver",
                name: "Temp Driver",
                driver: "native",
                enabled: false,
                apiProtocol: "mock",
            });

            releaseTurnB();
            await orchestrator.effects.drain("driver", threadId);
            unsub();

            assert.equal(store.getTurn(turnBRes.turnId)?.state, "completed");
            assert.equal(store.getTurn(turnCRes.turnId)?.state, "completed");
            assert.equal(store.getTurn(turnDRes.turnId)?.state, "failed");
            assert.equal(store.listQueuedTurns(threadId).length, 0);

            // Verify atomic promotion: NO turn.dequeued(reason: "started") gap for Turn C!
            const dequeuedStarted = eventsDuringPromotion.filter(
                (e) =>
                    e.event.type === "turn.dequeued" &&
                    e.event.turnId === turnCRes.turnId &&
                    e.event.reason === "started",
            );
            assert.equal(dequeuedStarted.length, 0);

            // Verify thread is cleanly idle after override error (Turn E runs immediately!)
            const turnERes = (await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "turn-E-after-error",
            })) as { turnId: string };
            await orchestrator.effects.drain("driver", threadId);
            assert.equal(store.getTurn(turnERes.turnId)?.state, "completed");

            // 3. /rpc subscribeShell & subscribeThread catch-up events (no lost turn.started!)
            const client = new HarnessClient({
                baseUrl: started.url,
                rpcUrl: started.rpcUrl,
                transportMode: "devshell-rpc",
                clientKind: "web",
            });
            client.connect();
            await waitForCondition(() => client.getSnapshot().shellHydrated);
            client.selectThread(threadId);
            await waitForCondition(
                () => client.getSnapshot().threadDetails[threadId] !== undefined,
            );
            assert.ok(client.getSnapshot().threadDetails[threadId]!.turns.length >= 5);
            client.disconnect();
        } finally {
            await started.close();
            await orchestrator.close();
            store.close();
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("P0-3 & P0-4: auto-upgrades stock mock DB row, enforces deterministic driver order, rejects disabled driver, and discovers Control runtime.json", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-p0-34-"));
        const dbPath = join(tempDir, "harness.db");

        try {
            // 1. Seed DB without API keys -> stock mock native-default
            const store1 = new EventStore({ dbPath, env: {} });
            const initialConfigs = store1.listDriverConfigs();
            assert.equal(initialConfigs[0]?.id, "native-default");
            assert.equal(initialConfigs[0]?.apiProtocol, "mock");
            // Deterministic ordering: enabled before disabled; native -> codex -> claude -> agy -> acp-generic
            assert.deepEqual(
                initialConfigs.map((c) => c.id),
                ["native-default", "codex-cli", "claude-cli", "agy-acp", "acp-generic"],
            );
            assert.notEqual(initialConfigs[0]?.id, "acp-generic");
            store1.close();

            // 2. Reopen DB WITH AROMATIC_API_KEY -> unmodified stock mock auto-upgrades in place!
            const store2 = new EventStore({
                dbPath,
                env: { AROMATIC_API_KEY: "test-key-redacted" },
            });
            const upgraded = store2.getDriverConfig("native-default");
            assert.equal(upgraded?.apiProtocol, "openai-responses");
            assert.equal(upgraded?.name, "Native (Aromatic)");

            // Verify orderDriverConfigs & orderDriverStatuses directly
            const shuffled = [...store2.listDriverConfigs()].reverse();
            assert.equal(orderDriverConfigs(shuffled)[0]?.id, "native-default");
            assert.equal(orderDriverConfigs(shuffled).at(-1)?.id, "acp-generic");

            const orchestrator = new HarnessOrchestrator({ store: store2, dataDir: tempDir });
            const statuses = await orchestrator.getDriverStatuses();
            assert.deepEqual(
                orderDriverStatuses([...statuses].reverse()).map((s) => s.config.id),
                ["native-default", "codex-cli", "claude-cli", "agy-acp", "acp-generic"],
            );

            // Reject explicitly requested disabled driver!
            const proj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "DriverOrder",
                target: { instance: "local", path: tempDir },
            })) as { projectId: string };
            await assert.rejects(
                async () =>
                    await orchestrator.handleCommand({
                        type: "thread.create",
                        projectId: proj.projectId,
                        driverInstanceId: "acp-generic",
                    }),
                (err: unknown) =>
                    err instanceof OrchestratorError && err.code === "driver.disabled",
            );

            // Auto driver picks first enabled driver in canonical order (never disabled acp-generic!)
            const autoThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
            })) as { threadId: string };
            assert.equal(store2.getThread(autoThread.threadId)?.driverInstanceId, "native-default");

            await orchestrator.close();
            store2.close();

            // 3. Customized mock native-default must NOT be auto-overwritten
            const customDbPath = join(tempDir, "custom.db");
            const customStore1 = new EventStore({ dbPath: customDbPath, env: {} });
            customStore1.upsertDriverConfig({
                id: "native-default",
                name: "My Custom Mock",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
                model: "native-mock",
            });
            customStore1.close();
            const customStore2 = new EventStore({
                dbPath: customDbPath,
                env: { AROMATIC_API_KEY: "test-key-redacted" },
            });
            assert.equal(customStore2.getDriverConfig("native-default")?.name, "My Custom Mock");
            assert.equal(customStore2.getDriverConfig("native-default")?.apiProtocol, "mock");
            customStore2.close();

            // 4. Cli runtime.json discovery searches PORTABLE_DEVSHELL_HOME/control/extensions/state/harness first
            const fakeHome = join(tempDir, "devshell-home");
            const controlStateDir = join(fakeHome, "control", "extensions", "state", "harness");
            await writeRuntimeState(controlStateDir, {
                pid: process.pid,
                host: "127.0.0.1",
                port: 17999,
                url: "http://127.0.0.1:17999",
                wsUrl: "ws://127.0.0.1:17999/ws",
                rpcUrl: "ws://127.0.0.1:17999/rpc",
                dataDir: controlStateDir,
                startedAt: new Date().toISOString(),
            });

            const parsedDefault = parseDaemonCliArgs(["status"], {});
            const dirs = resolveRuntimeStateDiscoveryDirs(parsedDefault, {
                PORTABLE_DEVSHELL_HOME: fakeHome,
            });
            assert.equal(dirs[0], resolve(controlStateDir));

            const discovered = await discoverRunningRuntimeState(parsedDefault, {
                PORTABLE_DEVSHELL_HOME: fakeHome,
            });
            assert.equal(discovered?.state.port, 17999);
            assert.equal(discovered?.dataDir, resolve(controlStateDir));

            // Explicit --data-dir only checks the explicit dir
            const explicitDir = join(tempDir, "explicit-dir");
            const parsedExplicit = parseDaemonCliArgs(["status", "--data-dir", explicitDir], {});
            assert.deepEqual(
                resolveRuntimeStateDiscoveryDirs(parsedExplicit, {
                    PORTABLE_DEVSHELL_HOME: fakeHome,
                }),
                [resolve(explicitDir)],
            );
        } finally {
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("P0-5: strictly validates all HarnessCommands and NEVER auto-approves invalid approval.resolve decisions", async () => {
        const store = new EventStore({ env: {} });
        const orchestrator = new HarnessOrchestrator({ store });

        try {
            // Invalid / missing approval decisions MUST throw invalid_command!
            for (const badDecision of [undefined, "", "yes", "allow", "bogus", true, 42, null]) {
                assert.throws(
                    () =>
                        validateHarnessCommand({
                            type: "approval.resolve",
                            approvalId: "appr-1",
                            decision: badDecision,
                        }),
                    (err: unknown) =>
                        err instanceof OrchestratorError && err.code === "invalid_command",
                );
            }

            // Valid approval decisions succeed (including approve_once normalized to approve)
            const onceCmd = validateHarnessCommand({
                type: "approval.resolve",
                approvalId: "appr-1",
                decision: "approve_once",
            });
            assert.equal(onceCmd.type, "approval.resolve");
            if (onceCmd.type === "approval.resolve") {
                assert.equal(onceCmd.decision, "approve");
            }

            // Invalid enums rejected before touching SQLite
            const invalidPayloads: unknown[] = [
                null,
                {},
                { type: "unknown.command" },
                {
                    type: "thread.create",
                    projectId: "p1",
                    executionMode: "root-shell",
                },
                {
                    type: "thread.send",
                    threadId: "t1",
                    message: "hi",
                    mode: "explode",
                },
                {
                    type: "thread.update",
                    threadId: "t1",
                    approvalProfile: "god-mode",
                },
                {
                    type: "memory.upsert",
                    scope: "universe",
                    key: "k",
                    title: "t",
                    content: "c",
                },
                {
                    type: "driver.upsert",
                    config: {
                        id: "d1",
                        name: "D1",
                        driver: "invalid-driver",
                        enabled: true,
                    },
                },
                {
                    type: "driver.upsert",
                    config: {
                        id: "d1",
                        name: "D1",
                        driver: "native",
                        enabled: true,
                        apiProtocol: "grpc-magic",
                    },
                },
            ];

            for (const payload of invalidPayloads) {
                await assert.rejects(
                    async () =>
                        await orchestrator.handleCommand(payload as unknown as HarnessCommand),
                    (err: unknown) =>
                        err instanceof OrchestratorError && err.code === "invalid_command",
                );
            }
            assert.equal(store.latestSeq, 0);
        } finally {
            await orchestrator.close();
            store.close();
        }
    });

    it("persists live available_commands, token_usage/contextWindow/cachedTokens, gateway attachment prefix, and schedule events", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-live-"));
        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        const driver = new ControlledTestDriver();
        driver.probeModels = [{ id: "native-mock", contextWindow: 128_000, isDefault: true }];
        driver.onRunTurn = async (_inst, ctx) => {
            ctx.emit({
                type: "available_commands",
                commands: [{ name: "review", description: "Code review", source: "provider" }],
            });
            ctx.emit({
                type: "token_usage",
                inputTokens: 400,
                cachedTokens: 150,
                outputTokens: 90,
            });
            return {
                status: "completed",
                assistantText: "ok",
                tokenUsage: { inputTokens: 400, cachedTokens: 150, outputTokens: 90 },
            };
        };
        registry.register(driver);

        const orchestrator = new HarnessOrchestrator({ store, registry, dataDir: tempDir });
        await orchestrator.start();
        await orchestrator.getDriverStatuses(true);

        const server = new HarnessDaemonServer({
            orchestrator,
            port: 0,
            dataDir: tempDir,
        });
        const started = await server.start();

        try {
            const proj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "LiveMeta",
                target: { instance: "local", path: tempDir },
            })) as { projectId: string };
            const threadRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };

            const observed: StoredEventEnvelope[] = [];
            const unsub = store.subscribe((env) => observed.push(env));

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: threadRes.threadId,
                message: "analyze",
            });
            await orchestrator.effects.drain("driver", threadRes.threadId);

            // available_commands persisted & broadcast
            assert.ok(observed.some((e) => e.event.type === "thread.commands_updated"));
            const detail = await orchestrator.getThreadDetail(threadRes.threadId);
            assert.equal(detail?.availableCommands?.length, 1);
            assert.equal(detail?.availableCommands?.[0]?.name, "review");
            assert.equal(store.getThreadAvailableCommands(threadRes.threadId)[0]?.name, "review");

            // token_usage / cachedTokens / contextWindow projected
            assert.ok(observed.some((e) => e.event.type === "thread.usage_updated"));
            const updatedThread = store.getThread(threadRes.threadId);
            assert.equal(updatedThread?.contextWindow, 128_000);
            assert.equal(updatedThread?.latestInputTokens, 400);
            assert.equal(updatedThread?.latestCachedTokens, 150);
            assert.equal(updatedThread?.latestOutputTokens, 90);
            assert.equal(updatedThread?.totalTokens, 640);

            // thread.switch_driver clears available_commands
            await orchestrator.handleCommand({
                type: "thread.switch_driver",
                threadId: threadRes.threadId,
                driverInstanceId: "native-default",
            });
            assert.deepEqual(store.getThreadAvailableCommands(threadRes.threadId), []);

            // POST /api/attachments prepends x-forwarded-prefix
            const attRes = await fetch(`${started.url}/api/attachments`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-forwarded-prefix": "/web/extensions/harness",
                },
                body: JSON.stringify({
                    name: "hello.txt",
                    mimeType: "text/plain",
                    dataBase64: Buffer.from("hello").toString("base64"),
                }),
            });
            assert.equal(attRes.status, 200);
            const attJson = (await attRes.json()) as { attachment: { url: string } };
            assert.ok(
                attJson.attachment.url.startsWith("/web/extensions/harness/api/attachments/"),
            );

            // Schedule trigger emits schedules.updated after updateScheduleLastRun
            const schedRes = (await orchestrator.handleCommand({
                type: "schedule.upsert",
                projectId: proj.projectId,
                name: "Hourly Check",
                cronExpr: "@every 1h",
                prompt: "ping",
                enabled: true,
            })) as { scheduleId: string };
            const countBefore = observed.filter((e) => e.event.type === "schedules.updated").length;
            await orchestrator.handleCommand({
                type: "schedule.trigger",
                scheduleId: schedRes.scheduleId,
            });
            const countAfter = observed.filter((e) => e.event.type === "schedules.updated").length;
            assert.ok(countAfter > countBefore);
            assert.ok(store.getSchedule(schedRes.scheduleId)?.lastRunAt);
            unsub();
        } finally {
            await started.close();
            await orchestrator.close();
            store.close();
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("Wave 2B: supports ~/ browse, VCS status/branches/diff?baseRef/init/clone, scratch project, fork/clear/move, and interactive /terminal PTY", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-w2b-"));
        const repoDir = join(tempDir, "repo-main");
        const bareDir = join(tempDir, "source.git");
        await mkdir(repoDir, { recursive: true });
        await initGitRepoWithCommit(repoDir);
        await execFileAsync("git", ["clone", "--bare", repoDir, bareDir]);

        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        registry.register(new NativeDriver());

        const orchestrator = new HarnessOrchestrator({
            store,
            registry,
            dataDir: join(tempDir, "data"),
        });
        await orchestrator.start();

        const gatewayToken = "wave2b-secret-token";
        const server = new HarnessDaemonServer({
            orchestrator,
            port: 0,
            gatewayToken,
            dataDir: join(tempDir, "data"),
        });
        const started = await server.start();
        const authHeaders = {
            authorization: `Bearer ${gatewayToken}`,
            "content-type": "application/json",
        };

        try {
            // 1. Local directory browse with ~/ expansion and sorting
            const browseRes = await fetch(
                `${started.url}/api/fs/dirs?path=${encodeURIComponent(tempDir)}`,
                { headers: { authorization: `Bearer ${gatewayToken}` } },
            );
            assert.equal(browseRes.status, 200);
            const browse = (await browseRes.json()) as DirectoryBrowseResponse;
            assert.equal(browse.exists, true);
            assert.equal(browse.homePath, homedir());
            assert.ok(browse.entries.some((e) => e.name === "repo-main" && e.kind === "directory"));

            const tildeRes = await fetch(
                `${started.url}/api/fs/dirs?path=${encodeURIComponent("~")}`,
                { headers: { authorization: `Bearer ${gatewayToken}` } },
            );
            assert.equal(tildeRes.status, 200);
            const tilde = (await tildeRes.json()) as DirectoryBrowseResponse;
            assert.equal(tilde.path, homedir());
            assert.equal(tilde.exists, true);

            // 2. Scratch project (creates & reuses <dataDir>/scratch with isScratch: true)
            const scratch1 = (await orchestrator.handleCommand({
                type: "project.open_scratch",
            })) as { projectId: string; created: boolean; path: string };
            assert.equal(scratch1.created, true);
            assert.equal(store.getProject(scratch1.projectId)?.isScratch, true);
            assert.equal(scratch1.path, resolve(join(tempDir, "data", "scratch")));

            const scratch2 = (await orchestrator.handleCommand({
                type: "project.open_scratch",
            })) as { projectId: string; created: boolean };
            assert.equal(scratch2.created, false);
            assert.equal(scratch2.projectId, scratch1.projectId);

            // 3. project.init_git & project.clone_git (+ security validation)
            const initRes = (await orchestrator.handleCommand({
                type: "project.init_git",
                name: "fresh-git-proj",
                parentDir: tempDir,
            })) as { projectId: string; path: string };
            assert.equal(await orchestrator.vcs.isGitRepo(initRes.path), true);

            const cloneRes = (await orchestrator.handleCommand({
                type: "project.clone_git",
                url: bareDir,
                parentDir: tempDir,
                name: "cloned-repo",
            })) as { projectId: string; path: string };
            assert.equal(await orchestrator.vcs.isGitRepo(cloneRes.path), true);

            // Reject flag injection and ext:: protocol in cloneRepo / project.clone_git
            await assert.rejects(
                async () =>
                    await orchestrator.handleCommand({
                        type: "project.clone_git",
                        url: "--upload-pack=evil",
                        parentDir: tempDir,
                    }),
            );
            await assert.rejects(
                async () =>
                    await orchestrator.handleCommand({
                        type: "project.clone_git",
                        url: "ext::sh -c id",
                        parentDir: tempDir,
                    }),
            );

            // 4. VCS status, switch_branch, and diff?baseRef=main
            const proj = (await orchestrator.handleCommand({
                type: "project.create",
                name: "VcsRepo",
                target: { instance: "local", path: repoDir },
            })) as { projectId: string };
            const threadRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };

            const vcsRes1 = await fetch(`${started.url}/api/threads/${threadRes.threadId}/vcs`, {
                headers: { authorization: `Bearer ${gatewayToken}` },
            });
            assert.equal(vcsRes1.status, 200);
            const vcs1 = (await vcsRes1.json()) as VcsStatusResponse;
            assert.equal(vcs1.isGitRepo, true);
            assert.equal(vcs1.currentBranch, "main");
            assert.ok(vcs1.branches.some((b) => b.name === "main" && b.current));

            // Create & switch branch
            await orchestrator.handleCommand({
                type: "vcs.switch_branch",
                threadId: threadRes.threadId,
                branch: "feat/wave2b",
                create: true,
                baseRef: "main",
            });
            const vcs2 = await orchestrator.getThreadVcsStatus(threadRes.threadId);
            assert.equal(vcs2.currentBranch, "feat/wave2b");

            // Reject flag injection in switch_branch
            await assert.rejects(
                async () =>
                    await orchestrator.handleCommand({
                        type: "vcs.switch_branch",
                        threadId: threadRes.threadId,
                        branch: "--orphan",
                    }),
            );

            // Commit a change on feat/wave2b and diff against baseRef=main
            await writeFile(join(repoDir, "README.md"), "hello wave2b\n", "utf8");
            const gitEnv = {
                ...process.env,
                GIT_AUTHOR_NAME: "Test",
                GIT_AUTHOR_EMAIL: "test@example.com",
                GIT_COMMITTER_NAME: "Test",
                GIT_COMMITTER_EMAIL: "test@example.com",
            };
            await execFileAsync(
                "git",
                ["commit", "--no-verify", "-am", "feat(test): wave2b change"],
                {
                    cwd: repoDir,
                    env: gitEnv,
                },
            );

            // Working tree is clean vs HEAD, but non-empty vs baseRef=main!
            const headDiffRes = await fetch(
                `${started.url}/api/threads/${threadRes.threadId}/diff`,
                { headers: { authorization: `Bearer ${gatewayToken}` } },
            );
            assert.equal(((await headDiffRes.json()) as { files: unknown[] }).files.length, 0);

            const baseDiffRes = await fetch(
                `${started.url}/api/threads/${threadRes.threadId}/diff?baseRef=main`,
                { headers: { authorization: `Bearer ${gatewayToken}` } },
            );
            assert.equal(baseDiffRes.status, 200);
            const baseDiff = (await baseDiffRes.json()) as {
                files: Array<{ path: string; additions: number }>;
            };
            assert.equal(baseDiff.files.length, 1);
            assert.equal(baseDiff.files[0]?.path, "README.md");
            assert.equal(baseDiff.files[0]?.additions, 1);

            // 5. thread.fork, thread.move_project, thread.clear
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: threadRes.threadId,
                message: "remember this",
            });
            await orchestrator.effects.drain("driver", threadRes.threadId);
            assert.ok(store.listItems(threadRes.threadId).length >= 2);

            const forked = (await orchestrator.handleCommand({
                type: "thread.fork",
                threadId: threadRes.threadId,
                title: "Forked Copy",
            })) as { threadId: string };
            assert.notEqual(forked.threadId, threadRes.threadId);
            assert.equal(store.getThread(forked.threadId)?.title, "Forked Copy");
            assert.ok(store.listItems(forked.threadId).length >= 2);

            await orchestrator.handleCommand({
                type: "thread.move_project",
                threadId: forked.threadId,
                projectId: initRes.projectId,
            });
            assert.equal(store.getThread(forked.threadId)?.projectId, initRes.projectId);

            await orchestrator.handleCommand({
                type: "thread.clear",
                threadId: threadRes.threadId,
            });
            assert.equal(store.listTurns(threadRes.threadId).length, 0);
            assert.equal(store.listItems(threadRes.threadId).length, 0);

            // 6. Interactive PTY Terminal WebSocket (/terminal?threadId=...)
            // Unauthenticated connection rejected with 4401
            const unauthCode = await new Promise<number>((resolveCode) => {
                const ws = new WebSocket(
                    `${started.terminalUrl}?threadId=${encodeURIComponent(threadRes.threadId)}`,
                );
                ws.on("close", (code) => resolveCode(code));
            });
            assert.equal(unauthCode, 4401);

            // Authenticated connection runs interactive shell, resize, and replays scrollback on reconnect
            let output1 = "";
            const ws1 = new WebSocket(
                `${started.terminalUrl}?threadId=${encodeURIComponent(threadRes.threadId)}&token=${encodeURIComponent(gatewayToken)}`,
            );
            await new Promise<void>((resolveOpen, rejectOpen) => {
                ws1.once("open", () => resolveOpen());
                ws1.once("error", rejectOpen);
            });
            ws1.on("message", (raw) => {
                const parsed = JSON.parse(String(raw)) as { type: string; data?: string };
                if (parsed.type === "output" && parsed.data) {
                    output1 += parsed.data;
                }
            });
            ws1.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
            ws1.send(JSON.stringify({ type: "input", data: "echo WAVE2B_PTY_OK\n" }));
            await waitForCondition(() => output1.includes("WAVE2B_PTY_OK"), 6_000);
            ws1.close();

            // Reconnect replays scrollback containing WAVE2B_PTY_OK!
            let output2 = "";
            const ws2 = new WebSocket(
                `${started.terminalUrl}?threadId=${encodeURIComponent(threadRes.threadId)}&token=${encodeURIComponent(gatewayToken)}`,
            );
            await new Promise<void>((resolveOpen, rejectOpen) => {
                ws2.once("open", () => resolveOpen());
                ws2.once("error", rejectOpen);
            });
            ws2.on("message", (raw) => {
                const parsed = JSON.parse(String(raw)) as { type: string; data?: string };
                if (parsed.type === "output" && parsed.data) {
                    output2 += parsed.data;
                }
            });
            await waitForCondition(() => output2.includes("WAVE2B_PTY_OK"), 4_000);

            // Deleting the thread closes the terminal session cleanly
            const ws2Closed = new Promise<number>((resolveCode) => {
                ws2.once("close", (code) => resolveCode(code));
            });
            await orchestrator.handleCommand({
                type: "thread.delete",
                threadId: threadRes.threadId,
            });
            const closeCode = await ws2Closed;
            assert.equal(closeCode, 1001);
        } finally {
            await started.close();
            await orchestrator.close();
            store.close();
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("enforces execThreadCommand concurrency guard, abort process-group kill, and /rpc snapshot catch-up delta", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-edge-"));
        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();
        registry.register(new NativeDriver());

        const orchestrator = new HarnessOrchestrator({
            store,
            registry,
            dataDir: tempDir,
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
                name: "ExecEdge",
                target: { instance: "local", path: tempDir },
            })) as { projectId: string };
            const threadRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: proj.projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };

            // 1. Per-thread exec concurrency guard + abort signal process-group kill
            const abortController = new AbortController();
            const runningPromise = orchestrator.execThreadCommand(
                threadRes.threadId,
                "sleep 10",
                abortController.signal,
            );
            await new Promise((r) => setTimeout(r, 80));

            await assert.rejects(
                async () => await orchestrator.execThreadCommand(threadRes.threadId, "echo second"),
                (err: unknown) => err instanceof OrchestratorError && err.code === "exec.busy",
            );

            abortController.abort();
            const abortedResult = await runningPromise;
            assert.equal(abortedResult.exitCode, 124);
            assert.match(abortedResult.stderr, /aborted/iu);

            // Thread is unlocked after abort
            const afterAbort = await orchestrator.execThreadCommand(
                threadRes.threadId,
                "echo unlocked",
            );
            assert.equal(afterAbort.exitCode, 0);
            assert.match(afterAbort.stdout, /unlocked/u);

            // 2. /rpc subscribeThread returns catch-up events when an event is appended during async getThreadDetail
            const origGetThreadDetail = orchestrator.getThreadDetail.bind(orchestrator);
            let injectedCatchup = false;
            orchestrator.getThreadDetail = async (id: string) => {
                const detail = await origGetThreadDetail(id);
                if (detail && !injectedCatchup) {
                    injectedCatchup = true;
                    store.appendEvent(
                        {
                            type: "item.appended",
                            item: {
                                kind: "system_notice",
                                id: "notice:rpc-catchup",
                                threadId: id,
                                seq: store.nextItemSeq(id),
                                level: "info",
                                text: "caught up during subscribeThread",
                                createdAt: new Date().toISOString(),
                            },
                        },
                        { projectId: proj.projectId, sid: detail.thread.sid, threadId: id },
                    );
                }
                return detail;
            };

            const client = new HarnessClient({
                baseUrl: started.url,
                rpcUrl: started.rpcUrl,
                transportMode: "devshell-rpc",
                clientKind: "web",
            });
            client.connect();
            await waitForCondition(() => client.getSnapshot().shellHydrated);
            client.selectThread(threadRes.threadId);
            await waitForCondition(() => {
                const d = client.getSnapshot().threadDetails[threadRes.threadId];
                return d !== undefined && d.items.some((item) => item.id === "notice:rpc-catchup");
            });
            client.disconnect();
        } finally {
            await started.close();
            await orchestrator.close();
            store.close();
            await rm(tempDir, { recursive: true, force: true });
        }
    });
});
