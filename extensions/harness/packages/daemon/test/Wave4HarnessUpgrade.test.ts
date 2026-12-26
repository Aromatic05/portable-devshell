import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import type {
    BridgeToolCallRequest,
    BridgeToolDefinition,
    BridgeToolResult,
    ControlBridgeSession,
    ControlClientLike,
    ControlInstanceInfo,
    OpenWorkspaceSessionOptions,
} from "@portable-devshell/harness-bridge-devshell";
import {
    DEFAULT_GLOBAL_SETTINGS,
    type BotConfigRecord,
    type BotStatusEntry,
    type DriverCapabilities,
    type DriverInstanceConfig,
    type DriverKind,
    type GlobalSettings,
    type JsonValue,
    type ModelDescriptor,
    type ProjectAttachedEnvironment,
    type StoredEventEnvelope,
} from "@portable-devshell/harness-contracts";
import {
    DriverRegistry,
    type DriverHealthStatus,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";

import {
    EventStore,
    HarnessDaemonServer,
    HarnessOrchestrator,
    OrchestratorError,
    ProviderStatusStore,
    TOOL_CALL_NAME,
    TOOL_SEARCH_NAME,
    UsageQuotaManager,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

async function waitForCondition(
    predicate: () => boolean,
    timeoutMs = 5_000,
    intervalMs = 15,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new Error(`Condition not met within ${timeoutMs}ms.`);
}

async function initTempGitRepo(dir: string): Promise<void> {
    await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
    await writeFile(join(dir, "README.md"), "# Test Repo\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: dir });
    await execFileAsync("git", ["commit", "--no-verify", "-m", "chore(test): init"], { cwd: dir });
}

const FULL_DEVSHELL_TOOLS: readonly BridgeToolDefinition[] = [
    {
        name: "ds_file_read",
        devshellName: "file_read",
        description: "Read workspace files",
        inputSchema: {
            type: "object",
            properties: {
                instance: { type: "string" },
                path: { type: "string" },
            },
        },
        supportsRemote: true,
    },
    {
        name: "ds_file_edit",
        devshellName: "file_edit",
        description: "Edit workspace files",
        inputSchema: {
            type: "object",
            properties: {
                instance: { type: "string" },
                path: { type: "string" },
            },
        },
        supportsRemote: true,
    },
    {
        name: "ds_file_glob",
        devshellName: "file_glob",
        description: "Glob workspace files",
        inputSchema: {
            type: "object",
            properties: {
                instance: { type: "string" },
                patterns: { type: "array", items: { type: "string" } },
            },
        },
        supportsRemote: true,
    },
    {
        name: "ds_file_grep",
        devshellName: "file_grep",
        description: "Search workspace files",
        inputSchema: {
            type: "object",
            properties: {
                instance: { type: "string" },
                pattern: { type: "string" },
            },
        },
        supportsRemote: true,
    },
    {
        name: "ds_bash_run",
        devshellName: "bash_run",
        description: "Execute shell command",
        inputSchema: {
            type: "object",
            properties: {
                instance: { type: "string" },
                command: { type: "string" },
            },
        },
        supportsRemote: true,
    },
    {
        name: "ds_task_inspect",
        devshellName: "task_inspect",
        description: "Inspect background DevShell task status and output",
        inputSchema: {
            type: "object",
            properties: {
                taskId: { type: "string" },
            },
        },
        supportsRemote: false,
    },
    {
        name: "ds_code_eval",
        devshellName: "code_eval",
        description: "Evaluate TypeScript or JavaScript code in DevShell sandbox",
        inputSchema: {
            type: "object",
            properties: {
                code: { type: "string" },
            },
        },
        supportsRemote: false,
    },
    {
        name: "ds_environ_info",
        devshellName: "environ_info",
        description: "Internal environment info (must stay hidden)",
        inputSchema: { type: "object", properties: {} },
        supportsRemote: false,
    },
    {
        name: "ds_environ_remote",
        devshellName: "environ_remote",
        description: "Internal remote management (must stay hidden)",
        inputSchema: { type: "object", properties: {} },
        supportsRemote: false,
    },
];

class FakeControlClient implements ControlClientLike {
    connected: boolean;
    readonly instances: ControlInstanceInfo[];
    readonly openCalls: OpenWorkspaceSessionOptions[] = [];
    readonly toolCalls: BridgeToolCallRequest[] = [];

    constructor(
        instances: ControlInstanceInfo[] = [
            { name: "local", ready: true, kind: "local", homeDirectory: tmpdir() },
            {
                name: "gpu-box",
                ready: true,
                kind: "ssh",
                homeDirectory: "/home/gpu",
                remoteAllowed: true,
            },
        ],
        connected = true,
    ) {
        this.instances = instances;
        this.connected = connected;
    }

    isConnected(): boolean {
        return this.connected;
    }

    async listInstances(): Promise<readonly ControlInstanceInfo[]> {
        return this.instances;
    }

    async openWorkspaceSession(
        options: OpenWorkspaceSessionOptions,
    ): Promise<ControlBridgeSession> {
        this.openCalls.push(options);
        const instance = options.instance ?? "local";
        const workspace = options.workspace;
        const remoteManagement =
            options.remoteManagement ??
            (options.attachedEnvironments !== undefined
                ? options.attachedEnvironments.some((env) => env.instance !== instance)
                : false);
        return {
            instance,
            workspace,
            remoteManagement,
            tools: FULL_DEVSHELL_TOOLS,
            callTool: async (request: BridgeToolCallRequest): Promise<BridgeToolResult> => {
                this.toolCalls.push(request);
                return {
                    text: `executed:${request.toolName}@${request.instance ?? instance}`,
                    structured: {
                        toolName: request.toolName,
                        instance: request.instance ?? instance,
                        input: request.input,
                    },
                };
            },
            rebindWorkspace: async (nextWorkspace: string) => nextWorkspace,
            close: async () => undefined,
        };
    }

    async close(): Promise<void> {
        this.connected = false;
    }
}

class RecordingDriver implements EngineDriver {
    readonly kind: DriverKind;
    readonly capabilities: DriverCapabilities;
    readonly contexts: DriverTurnContext[] = [];
    onRunTurn?: (
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ) => Promise<DriverTurnResult>;
    onProbe?: (instance: DriverInstanceConfig) => Promise<DriverHealthStatus>;
    onRefreshModels?: (instance: DriverInstanceConfig) => Promise<readonly ModelDescriptor[]>;

    constructor(kind: DriverKind, capOverrides: Partial<DriverCapabilities> = {}) {
        this.kind = kind;
        this.capabilities = {
            streaming: true,
            thinking: true,
            resume: true,
            steer: false,
            followUp: true,
            fork: false,
            rollbackConversation: false,
            approvalInterception: true,
            mcpInjection: true,
            disableBuiltinTools: kind === "native" || kind === "claude",
            modelSelection: true,
            ...capOverrides,
        };
    }

    async probe(instance: DriverInstanceConfig): Promise<DriverHealthStatus> {
        if (this.onProbe) {
            return await this.onProbe(instance);
        }
        return {
            available: true,
            status: "ready",
            models: [instance.model ?? `${this.kind}-default`],
        };
    }

    async refreshModels(instance: DriverInstanceConfig): Promise<readonly ModelDescriptor[]> {
        if (this.onRefreshModels) {
            return await this.onRefreshModels(instance);
        }
        return [{ id: instance.model ?? `${this.kind}-default`, isDefault: true }];
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        this.contexts.push(context);
        if (this.onRunTurn) {
            return await this.onRunTurn(instance, context);
        }
        context.emit({
            type: "assistant_delta",
            itemId: `msg:${context.turnId}`,
            delta: `ok:${this.kind}`,
        });
        return { status: "completed", assistantText: `ok:${this.kind}` };
    }
}

describe("Wave 4 Harness Upgrade (Global Settings, Attached Envs, 3-Tier Execution, Progressive Tools, Bots, Cold-Start Models)", () => {
    it("1. Persists global settings via settings.update/settings.reset and inherits full-auto/executionMode/worktree across built-in drivers", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "harness-wave4-settings-"));
        const repoDir = join(tempRoot, "repo");
        const dataDir = join(tempRoot, "data");
        const dbPath = join(dataDir, "harness.db");

        try {
            await execFileAsync("mkdir", ["-p", repoDir]);
            await initTempGitRepo(repoDir);

            const store1 = new EventStore({ dbPath });
            const orchestrator1 = new HarnessOrchestrator({
                store: store1,
                dataDir,
                autoBackgroundRefresh: false,
            });
            await orchestrator1.start();

            const events: StoredEventEnvelope[] = [];
            store1.subscribe((env) => events.push(env));

            // Initial defaults in shell snapshot
            const initialSnap = await orchestrator1.getShellSnapshot();
            assert.equal(
                initialSnap.globalSettings?.defaultApprovalProfile,
                DEFAULT_GLOBAL_SETTINGS.defaultApprovalProfile,
            );
            assert.equal(
                initialSnap.globalSettings?.defaultExecutionMode,
                DEFAULT_GLOBAL_SETTINGS.defaultExecutionMode,
            );
            assert.equal(initialSnap.globalSettings?.toolDiscoveryMode, "progressive");
            assert.equal(initialSnap.globalSettings?.strictKeepWebSearch, true);

            // Update global settings to full-auto + devshell-disabled + eager + defaultWorktree
            const updatedRes = (await orchestrator1.handleCommand({
                type: "settings.update",
                patch: {
                    defaultApprovalProfile: "full-auto",
                    defaultExecutionMode: "devshell-disabled",
                    toolDiscoveryMode: "eager",
                    strictKeepWebSearch: false,
                    defaultWorktree: true,
                    sendShortcut: "mod-enter",
                },
            })) as unknown as { settings: GlobalSettings };

            assert.equal(updatedRes.settings.defaultApprovalProfile, "full-auto");
            assert.equal(updatedRes.settings.defaultExecutionMode, "devshell-disabled");
            assert.equal(updatedRes.settings.toolDiscoveryMode, "eager");
            assert.equal(updatedRes.settings.strictKeepWebSearch, false);
            assert.equal(updatedRes.settings.defaultWorktree, true);
            assert.ok(events.some((e) => e.event.type === "settings.updated"));

            await orchestrator1.close();
            store1.close();

            // Reopen SQLite store to verify persistence
            const store2 = new EventStore({ dbPath });
            const orchestrator2 = new HarnessOrchestrator({
                store: store2,
                dataDir,
                autoBackgroundRefresh: false,
            });
            await orchestrator2.start();

            const reopenedSettings = store2.getGlobalSettings();
            assert.equal(reopenedSettings.defaultApprovalProfile, "full-auto");
            assert.equal(reopenedSettings.defaultExecutionMode, "devshell-disabled");
            assert.equal(reopenedSettings.toolDiscoveryMode, "eager");
            assert.equal(reopenedSettings.strictKeepWebSearch, false);
            assert.equal(reopenedSettings.defaultWorktree, true);
            assert.equal(reopenedSettings.sendShortcut, "mod-enter");

            const projRes = (await orchestrator2.handleCommand({
                type: "project.create",
                name: "SettingsProj",
                target: { instance: "local", path: repoDir },
            })) as { projectId: string };

            // Built-in native-default inherits full-auto, devshell-disabled, and defaultWorktree=true
            const nativeThreadRes = (await orchestrator2.handleCommand({
                type: "thread.create",
                projectId: projRes.projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };
            const nativeThread = store2.getThread(nativeThreadRes.threadId)!;
            assert.equal(nativeThread.approvalProfile, "full-auto");
            assert.equal(nativeThread.executionMode, "devshell-disabled");
            assert.ok(
                nativeThread.target.worktree,
                "Expected worktree from global defaultWorktree",
            );
            assert.equal(
                orchestrator2.getEffectivePermissionPolicy(nativeThread).approvalProfile,
                "full-auto",
            );

            // Built-in claude-cli also inherits full-auto + devshell-disabled (overriding worktree=false)
            const claudeThreadRes = (await orchestrator2.handleCommand({
                type: "thread.create",
                projectId: projRes.projectId,
                driverInstanceId: "claude-cli",
                worktree: false,
            })) as { threadId: string };
            const claudeThread = store2.getThread(claudeThreadRes.threadId)!;
            assert.equal(claudeThread.approvalProfile, "full-auto");
            assert.equal(claudeThread.executionMode, "devshell-disabled");
            assert.equal(claudeThread.target.worktree, undefined);

            // Reset global settings back to defaults
            const resetRes = (await orchestrator2.handleCommand({
                type: "settings.reset",
            })) as unknown as { settings: GlobalSettings };
            assert.equal(
                resetRes.settings.defaultApprovalProfile,
                DEFAULT_GLOBAL_SETTINGS.defaultApprovalProfile,
            );
            assert.equal(
                resetRes.settings.defaultExecutionMode,
                DEFAULT_GLOBAL_SETTINGS.defaultExecutionMode,
            );
            assert.equal(resetRes.settings.toolDiscoveryMode, "progressive");
            assert.equal(resetRes.settings.defaultWorktree, false);

            const afterResetThreadRes = (await orchestrator2.handleCommand({
                type: "thread.create",
                projectId: projRes.projectId,
                driverInstanceId: "claude-cli",
            })) as { threadId: string };
            const afterResetThread = store2.getThread(afterResetThreadRes.threadId)!;
            assert.equal(afterResetThread.approvalProfile, "workspace-auto");
            assert.equal(afterResetThread.executionMode, "local-hybrid");
            assert.equal(afterResetThread.target.worktree, undefined);

            await orchestrator2.close();
            store2.close();
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });

    it("2. Persists project attachedEnvironments, combines allowedInstances with boundary attenuation, forwards to Control/driver, and clears with null", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "harness-wave4-attached-"));
        const dataDir = join(tempRoot, "data");
        const dbPath = join(dataDir, "harness.db");

        try {
            const attachedEnvs: ProjectAttachedEnvironment[] = [
                { instance: "gpu-box", workspace: "/data/ml", label: "GPU Box" },
            ];
            const fakeControl = new FakeControlClient();
            const registry = new DriverRegistry();
            const nativeDriver = new RecordingDriver("native");
            registry.register(nativeDriver);

            const store1 = new EventStore({ dbPath });
            const orchestrator1 = new HarnessOrchestrator({
                store: store1,
                registry,
                controlClient: fakeControl,
                dataDir,
                autoBackgroundRefresh: false,
            });
            await orchestrator1.start();

            const created = (await orchestrator1.handleCommand({
                type: "project.create",
                name: "MultiEnvProj",
                target: { instance: "local", path: tempRoot },
                attachedEnvironments: attachedEnvs,
            })) as { projectId: string };

            // Check persistence on update when attachedEnvironments is omitted (undefined preserves)
            await orchestrator1.handleCommand({
                type: "project.update",
                projectId: created.projectId,
                name: "MultiEnvProjRenamed",
            });
            const persisted = store1.getProject(created.projectId)!;
            assert.equal(persisted.name, "MultiEnvProjRenamed");
            assert.deepEqual(persisted.attachedEnvironments, attachedEnvs);

            // Thread effective policy combines primaryInstance + attachedEnvironments
            const t1Res = (await orchestrator1.handleCommand({
                type: "thread.create",
                projectId: created.projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };
            const t1 = store1.getThread(t1Res.threadId)!;
            const policy1 = orchestrator1.getEffectivePermissionPolicy(t1);
            assert.deepEqual(policy1.boundary.allowedInstances, ["local", "gpu-box"]);

            // Stricter capabilityBoundary.allowedInstances attenuates the combined list
            const t2Res = (await orchestrator1.handleCommand({
                type: "thread.create",
                projectId: created.projectId,
                driverInstanceId: "native-default",
                capabilityBoundary: {
                    allowedInstances: ["local", "rogue-box"],
                },
            })) as { threadId: string };
            const t2 = store1.getThread(t2Res.threadId)!;
            const policy2 = orchestrator1.getEffectivePermissionPolicy(t2);
            assert.deepEqual(policy2.boundary.allowedInstances, ["local"]);

            // Execute a turn and confirm attachedEnvironments forwarded to Control + Driver
            await orchestrator1.handleCommand({
                type: "thread.send",
                threadId: t1.id,
                message: "hello multi-env",
            });
            await waitForCondition(() => nativeDriver.contexts.length === 1);
            await waitForCondition(() => store1.getThread(t1.id)?.runState === "completed");

            assert.equal(fakeControl.openCalls.length, 1);
            assert.deepEqual(fakeControl.openCalls[0]?.attachedEnvironments, attachedEnvs);
            assert.deepEqual(fakeControl.openCalls[0]?.allowedInstances, ["local", "gpu-box"]);
            assert.deepEqual(nativeDriver.contexts[0]?.attachedEnvironments, attachedEnvs);

            // Clear attachedEnvironments using null
            await orchestrator1.handleCommand({
                type: "project.update",
                projectId: created.projectId,
                attachedEnvironments: null,
            });
            const cleared = store1.getProject(created.projectId)!;
            assert.equal(cleared.attachedEnvironments, undefined);
            assert.equal(
                orchestrator1.getEffectivePermissionPolicy(t1).boundary.allowedInstances,
                undefined,
            );

            await orchestrator1.close();
            store1.close();

            // Reopen SQLite and verify null stayed cleared
            const store2 = new EventStore({ dbPath });
            assert.equal(store2.getProject(created.projectId)?.attachedEnvironments, undefined);
            store2.close();
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });

    it("3. Enforces 3-tier execution modes (local-hybrid, devshell-strict, devshell-disabled), progressive tool_search/tool_call, and toolSurfaceStats", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "harness-wave4-execmodes-"));
        const dataDir = join(tempRoot, "data");

        try {
            const fakeControl = new FakeControlClient();
            const registry = new DriverRegistry();
            const nativeDriver = new RecordingDriver("native", { disableBuiltinTools: true });
            const claudeDriver = new RecordingDriver("claude", { disableBuiltinTools: true });
            const codexDriver = new RecordingDriver("codex", { disableBuiltinTools: false });
            registry.register(nativeDriver);
            registry.register(claudeDriver);
            registry.register(codexDriver);

            const store = new EventStore();
            const orchestrator = new HarnessOrchestrator({
                store,
                registry,
                controlClient: fakeControl,
                dataDir,
                bridgeEndpointUrl: "http://127.0.0.1:4399/mcp/bridge",
                autoBackgroundRefresh: false,
            });
            await orchestrator.start();

            const projRes = (await orchestrator.handleCommand({
                type: "project.create",
                name: "ModesProj",
                target: { instance: "local", path: tempRoot },
            })) as { projectId: string };

            // --- A. devshell-disabled on external CLI (claude): zero Control session & zero MCP bridge ---
            const disabledClaudeRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: projRes.projectId,
                driverInstanceId: "claude-cli",
                executionMode: "devshell-disabled",
            })) as { threadId: string };

            // Pre-turn estimated toolSurfaceStats preview
            const preDetailDisabled = await orchestrator.getThreadDetail(
                disabledClaudeRes.threadId,
            );
            assert.equal(preDetailDisabled?.toolSurfaceStats?.devshellEnabled, false);
            assert.equal(preDetailDisabled?.toolSurfaceStats?.exposureMode, "eager");

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: disabledClaudeRes.threadId,
                message: "no devshell",
            });
            await waitForCondition(
                () => store.getThread(disabledClaudeRes.threadId)?.runState === "completed",
            );
            assert.equal(fakeControl.openCalls.length, 0);
            assert.equal(claudeDriver.contexts[0]?.mcpBridge, undefined);
            assert.equal(claudeDriver.contexts[0]?.toolDiscoveryMode, "progressive");
            assert.equal(claudeDriver.contexts[0]?.strictKeepWebSearch, true);

            const postDetailDisabled = await orchestrator.getThreadDetail(
                disabledClaudeRes.threadId,
            );
            assert.equal(postDetailDisabled?.toolSurfaceStats?.devshellEnabled, false);

            // --- B. local-hybrid on external CLI (codex): deferred-proxy + local builtins excluded ---
            const hybridCodexRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: projRes.projectId,
                driverInstanceId: "codex-cli",
                executionMode: "local-hybrid",
            })) as { threadId: string };

            let codexSearchOutput = "";
            codexDriver.onRunTurn = async (_inst, ctx) => {
                assert.equal(ctx.mcpBridge?.exposureMode, "deferred-proxy");
                const tools = await ctx.toolExecutor!.listTools();
                const names = tools.map((t) => t.name);
                assert.ok(names.includes(TOOL_SEARCH_NAME));
                assert.ok(names.includes(TOOL_CALL_NAME));
                assert.ok(
                    !names.includes("ds_file_read"),
                    "Local builtins excluded on local-hybrid",
                );
                assert.ok(!names.includes("ds_bash_run"), "Local bash excluded on local-hybrid");

                const searchRes = await ctx.toolExecutor!.callTool(
                    TOOL_SEARCH_NAME,
                    { query: "code_eval" },
                    ctx.signal,
                );
                codexSearchOutput = searchRes.output;
                assert.ok(codexSearchOutput.includes("ds_code_eval"));
                assert.ok(!codexSearchOutput.includes("ds_environ_info"));
                return { status: "completed", assistantText: "hybrid-codex-ok" };
            };

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: hybridCodexRes.threadId,
                message: "hybrid codex",
            });
            await waitForCondition(
                () => store.getThread(hybridCodexRes.threadId)?.runState === "completed",
            );
            assert.equal(fakeControl.openCalls.length, 1);
            const postDetailHybrid = await orchestrator.getThreadDetail(hybridCodexRes.threadId);
            assert.equal(postDetailHybrid?.toolSurfaceStats?.devshellEnabled, true);
            assert.equal(postDetailHybrid?.toolSurfaceStats?.exposureMode, "deferred-proxy");
            assert.ok((postDetailHybrid?.toolSurfaceStats?.searchableCount ?? 0) > 0);

            // --- C. native progressive tool_search + tool_call end-to-end ---
            const nativeThreadRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: projRes.projectId,
                driverInstanceId: "native-default",
                executionMode: "local-hybrid",
            })) as { threadId: string };

            let nativeCodeEvalOutput = "";
            nativeDriver.onRunTurn = async (_inst, ctx) => {
                const directTools = await ctx.toolExecutor!.listTools();
                const directNames = directTools.map((t) => t.name);
                // Core DevShell tools are direct for native; extended tools are deferred behind tool_search/tool_call
                assert.ok(directNames.includes("ds_file_read"));
                assert.ok(directNames.includes("ds_bash_run"));
                assert.ok(directNames.includes(TOOL_SEARCH_NAME));
                assert.ok(directNames.includes(TOOL_CALL_NAME));
                assert.ok(!directNames.includes("ds_code_eval"));
                assert.ok(!directNames.includes("ds_task_inspect"));
                assert.ok(!directNames.includes("memory_search"));

                // Discover ds_code_eval via tool_search and invoke via tool_call
                const found = await ctx.toolExecutor!.callTool(
                    TOOL_SEARCH_NAME,
                    { query: "code_eval" },
                    ctx.signal,
                );
                assert.ok(found.output.includes("ds_code_eval"));

                // Approve full-auto or call read-only ds_task_inspect via tool_call
                const callRes = await ctx.toolExecutor!.callTool(
                    TOOL_CALL_NAME,
                    { name: "ds_task_inspect", arguments: { taskId: "task-1" } },
                    ctx.signal,
                );
                assert.equal(callRes.isError, undefined);
                nativeCodeEvalOutput = callRes.output;
                return { status: "completed", assistantText: "native-progressive-ok" };
            };

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: nativeThreadRes.threadId,
                message: "progressive native",
            });
            await waitForCondition(
                () => store.getThread(nativeThreadRes.threadId)?.runState === "completed",
            );
            assert.equal(nativeCodeEvalOutput, "executed:ds_task_inspect@local");

            // --- D. devshell-strict on claude (eager mode — Claude CLI defers MCP tools natively via ToolSearch) ---
            const strictClaudeRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: projRes.projectId,
                driverInstanceId: "claude-cli",
                executionMode: "devshell-strict",
            })) as { threadId: string };

            claudeDriver.onRunTurn = async (_inst, ctx) => {
                assert.equal(ctx.mcpBridge?.exposureMode, "eager");
                const tools = await ctx.toolExecutor!.listTools();
                const names = tools.map((t) => t.name);
                assert.ok(names.includes("ds_file_read"));
                assert.ok(names.includes("ds_bash_run"));
                assert.ok(
                    !names.includes(TOOL_SEARCH_NAME),
                    "Claude uses eager mode so native ToolSearch loads tools in 1 hop",
                );
                assert.ok(
                    !names.includes(TOOL_CALL_NAME),
                    "Claude uses eager mode, not tool_call proxy",
                );
                return { status: "completed", assistantText: "strict-claude-ok" };
            };

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: strictClaudeRes.threadId,
                message: "strict claude",
            });
            await waitForCondition(
                () => store.getThread(strictClaudeRes.threadId)?.runState === "completed",
            );
            const strictDetail = await orchestrator.getThreadDetail(strictClaudeRes.threadId);
            assert.equal(strictDetail?.toolSurfaceStats?.exposureMode, "eager");
            assert.equal(strictDetail?.toolSurfaceStats?.searchableCount, 0);
            assert.equal(strictDetail?.toolSurfaceStats?.devshellEnabled, true);

            // --- E. Remote local-hybrid on codex keeps remote DevShell tools (excludeLocalBuiltins=false) ---
            const remoteProjRes = (await orchestrator.handleCommand({
                type: "project.create",
                name: "RemoteProj",
                target: { instance: "gpu-box", path: "/home/gpu/app" },
            })) as { projectId: string };
            const remoteCodexRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: remoteProjRes.projectId,
                driverInstanceId: "codex-cli",
                executionMode: "local-hybrid",
            })) as { threadId: string };

            codexDriver.onRunTurn = async (_inst, ctx) => {
                const searchRes = await ctx.toolExecutor!.callTool(
                    TOOL_SEARCH_NAME,
                    { query: "file_read" },
                    ctx.signal,
                );
                assert.ok(
                    searchRes.output.includes("ds_file_read"),
                    "Remote local-hybrid must retain remote ds_file_read",
                );
                return { status: "completed", assistantText: "remote-hybrid-ok" };
            };
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: remoteCodexRes.threadId,
                message: "remote hybrid",
            });
            await waitForCondition(
                () => store.getThread(remoteCodexRes.threadId)?.runState === "completed",
            );

            // --- F. Eager tool discovery mode sets exposureMode="eager" & searchableCount=0 ---
            await orchestrator.handleCommand({
                type: "settings.update",
                patch: { toolDiscoveryMode: "eager" },
            });
            const eagerPreview = await orchestrator.getThreadDetail(strictClaudeRes.threadId);
            assert.equal(eagerPreview?.toolSurfaceStats?.exposureMode, "eager");
            assert.equal(eagerPreview?.toolSurfaceStats?.searchableCount, 0);
            // Newly created codex thread under eager mode also previews as eager (previously deferred-proxy)
            const eagerCodexRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: projRes.projectId,
                driverInstanceId: "codex-cli",
                executionMode: "local-hybrid",
            })) as { threadId: string };
            const eagerCodexPreview = await orchestrator.getThreadDetail(eagerCodexRes.threadId);
            assert.equal(eagerCodexPreview?.toolSurfaceStats?.exposureMode, "eager");
            assert.equal(eagerCodexPreview?.toolSurfaceStats?.searchableCount, 0);

            await orchestrator.close();
            store.close();
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });

    it("4. Supports persistent Bot CRUD (bot.upsert, bot.set_enabled, bot.test, bot.delete), telegram slot, GET /api/bots, and POST /api/webhooks/:id", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "harness-wave4-bots-"));
        const dataDir = join(tempRoot, "data");
        const dbPath = join(dataDir, "harness.db");

        try {
            const registry = new DriverRegistry();
            registry.register(new RecordingDriver("native"));

            const store = new EventStore({ dbPath });
            const orchestrator = new HarnessOrchestrator({
                store,
                registry,
                dataDir,
                autoBackgroundRefresh: false,
            });
            await orchestrator.start();

            const server = new HarnessDaemonServer({
                orchestrator,
                host: "127.0.0.1",
                port: 0,
                dataDir,
            });
            const started = await server.start();

            try {
                const events: StoredEventEnvelope[] = [];
                store.subscribe((env) => events.push(env));

                const projRes = (await orchestrator.handleCommand({
                    type: "project.create",
                    name: "BotProj",
                    target: { instance: "local", path: tempRoot },
                })) as { projectId: string };

                // Shell snapshot exposes botAdapters including webhook & telegram (implemented) & discord (slot)
                const snap0 = await orchestrator.getShellSnapshot();
                assert.ok(snap0.botAdapters?.some((a) => a.kind === "webhook" && a.implemented));
                assert.ok(snap0.botAdapters?.some((a) => a.kind === "telegram" && a.implemented));
                assert.ok(snap0.botAdapters?.some((a) => a.kind === "discord" && !a.implemented));

                // Create persistent webhook bot
                const upsertWebhook = (await orchestrator.handleCommand({
                    type: "bot.upsert",
                    bot: {
                        name: "CI Webhook",
                        kind: "webhook",
                        enabled: true,
                        defaultProjectId: projRes.projectId,
                        secretRef: "super-secret-token-42",
                        eventSubscriptions: ["turn.completed", "approval.requested"],
                    },
                })) as unknown as { botId: string; bots: BotStatusEntry[] };

                assert.ok(upsertWebhook.botId);
                const webhookStatus = upsertWebhook.bots.find(
                    (b) => b.config.id === upsertWebhook.botId,
                );
                assert.equal(webhookStatus?.status, "running");
                assert.equal(webhookStatus?.connected, true);
                assert.ok(events.some((e) => e.event.type === "bots.updated"));

                // Test configured webhook bot -> ok: true
                const webhookTest = (await orchestrator.handleCommand({
                    type: "bot.test",
                    botId: upsertWebhook.botId,
                })) as { botId: string; ok: boolean; status: string };
                assert.equal(webhookTest.ok, true);
                assert.equal(webhookTest.status, "running");

                // Create unimplemented telegram bot slot -> unconfigured
                const upsertTelegram = (await orchestrator.handleCommand({
                    type: "bot.upsert",
                    bot: {
                        name: "Ops Telegram",
                        kind: "telegram",
                        enabled: true,
                        eventSubscriptions: ["turn.completed"],
                        config: { botTokenRef: "TELEGRAM_BOT_TOKEN" },
                    },
                })) as unknown as { botId: string; bots: BotStatusEntry[] };

                const telegramStatus = upsertTelegram.bots.find(
                    (b) => b.config.id === upsertTelegram.botId,
                );
                assert.equal(telegramStatus?.status, "unconfigured");
                assert.equal(telegramStatus?.connected, false);

                const telegramTest = (await orchestrator.handleCommand({
                    type: "bot.test",
                    botId: upsertTelegram.botId,
                })) as { botId: string; ok: boolean; status: string; detail: string };
                assert.equal(telegramTest.ok, false);
                assert.equal(telegramTest.status, "unconfigured");

                // GET /api/bots lists both bots and descriptors
                const botsHttpRes = await fetch(`${started.url}/api/bots`);
                assert.equal(botsHttpRes.status, 200);
                const botsHttpJson = (await botsHttpRes.json()) as {
                    bots: BotStatusEntry[];
                    botAdapters: Array<{ kind: string }>;
                };
                assert.equal(botsHttpJson.bots.length, 2);
                assert.ok(botsHttpJson.botAdapters.length >= 5);

                // POST /api/webhooks/:botId rejects wrong secret and accepts valid secret
                const badSecretRes = await fetch(
                    `${started.url}/api/webhooks/${upsertWebhook.botId}`,
                    {
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            "x-webhook-secret": "wrong",
                        },
                        body: JSON.stringify({ message: "hello from ci" }),
                    },
                );
                assert.equal(badSecretRes.status, 403);

                const goodWebhookRes = await fetch(
                    `${started.url}/api/webhooks/${upsertWebhook.botId}`,
                    {
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            "x-webhook-secret": "super-secret-token-42",
                        },
                        body: JSON.stringify({ message: "hello from ci" }),
                    },
                );
                assert.equal(goodWebhookRes.status, 200);
                const webhookBody = (await goodWebhookRes.json()) as {
                    ok: boolean;
                    result: { threadId: string };
                };
                assert.equal(webhookBody.ok, true);
                assert.ok(webhookBody.result.threadId);
                await waitForCondition(
                    () => store.getThread(webhookBody.result.threadId)?.runState === "completed",
                );

                // Update existing bot preserves createdAt
                const beforeUpdate = store.getBotConfig(upsertWebhook.botId) as BotConfigRecord;
                await orchestrator.handleCommand({
                    type: "bot.upsert",
                    bot: {
                        id: upsertWebhook.botId,
                        name: "CI Webhook v2",
                        kind: "webhook",
                        enabled: true,
                        defaultProjectId: projRes.projectId,
                        secretRef: "super-secret-token-42",
                        eventSubscriptions: ["turn.completed"],
                    },
                });
                const afterUpdate = store.getBotConfig(upsertWebhook.botId) as BotConfigRecord;
                assert.equal(afterUpdate.name, "CI Webhook v2");
                assert.equal(afterUpdate.createdAt, beforeUpdate.createdAt);

                // Disable and re-enable webhook bot
                await orchestrator.handleCommand({
                    type: "bot.set_enabled",
                    botId: upsertWebhook.botId,
                    enabled: false,
                });
                const disabledEntry = orchestrator.channels
                    .listBotStatuses()
                    .find((b) => b.config.id === upsertWebhook.botId);
                assert.equal(disabledEntry?.status, "stopped");
                assert.equal(disabledEntry?.connected, false);

                await orchestrator.handleCommand({
                    type: "bot.set_enabled",
                    botId: upsertWebhook.botId,
                    enabled: true,
                });
                const reenabledEntry = orchestrator.channels
                    .listBotStatuses()
                    .find((b) => b.config.id === upsertWebhook.botId);
                assert.equal(reenabledEntry?.status, "running");
                assert.equal(reenabledEntry?.connected, true);

                // Unknown bot throws bot.not_found
                await assert.rejects(
                    async () =>
                        await orchestrator.handleCommand({
                            type: "bot.set_enabled",
                            botId: "missing-bot",
                            enabled: true,
                        }),
                    (err: unknown) =>
                        err instanceof OrchestratorError && err.code === "bot.not_found",
                );
                await assert.rejects(
                    async () =>
                        await orchestrator.handleCommand({
                            type: "bot.test",
                            botId: "missing-bot",
                        }),
                    (err: unknown) =>
                        err instanceof OrchestratorError && err.code === "bot.not_found",
                );

                // Delete bots
                const delRes = (await orchestrator.handleCommand({
                    type: "bot.delete",
                    botId: upsertWebhook.botId,
                })) as { botId: string; deleted: boolean };
                assert.equal(delRes.deleted, true);
                assert.equal(store.getBotConfig(upsertWebhook.botId), undefined);
                assert.equal(orchestrator.channels.listBotStatuses().length, 1);
            } finally {
                await server.close();
                await orchestrator.close();
                store.close();
            }
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });

    it("5. ProviderStatusStore triggers automatic refreshModels on cold start when probe() returns empty models (simulating agy)", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "harness-wave4-coldmodels-"));
        const dataDir = join(tempRoot, "data");

        try {
            const store = new EventStore();
            const registry = new DriverRegistry();
            let refreshCalls = 0;

            const fakeAgyDriver = new RecordingDriver("acp");
            fakeAgyDriver.onProbe = async () => ({
                available: true,
                installed: true,
                status: "ready",
                version: "1.2.3",
                models: [],
            });
            fakeAgyDriver.onRefreshModels = async () => {
                refreshCalls += 1;
                return [
                    {
                        id: "gemini-2.5-pro",
                        label: "Gemini 2.5 Pro",
                        isDefault: true,
                        contextWindow: 1_000_000,
                    },
                    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
                ];
            };
            registry.register(fakeAgyDriver);

            const usageQuota = new UsageQuotaManager({ dataDir });
            const providerStatus = new ProviderStatusStore({
                dataDir,
                store,
                registry,
                usageQuota,
                backgroundRefreshDelayMs: 5_000,
            });

            const driverEvents: StoredEventEnvelope[] = [];
            store.subscribe((env) => {
                if (env.event.type === "drivers.updated") {
                    driverEvents.push(env);
                }
            });

            await providerStatus.hydrate();
            const probed = await providerStatus.probeInstance("agy-acp");
            assert.equal(probed.available, true);

            // Wait for background automatic refreshModels to complete and populate models
            await waitForCondition(() => {
                const status = providerStatus.getStatus("agy-acp");
                return (status?.models?.length ?? 0) === 2;
            });

            assert.equal(refreshCalls, 1);
            const finalStatus = providerStatus.getStatus("agy-acp")!;
            assert.deepEqual(
                finalStatus.models?.map((m) => m.id),
                ["gemini-2.5-pro", "claude-sonnet-4-6"],
            );
            assert.equal(finalStatus.modelsIncomplete, false);
            assert.ok(
                driverEvents.length >= 1,
                "Expected drivers.updated broadcast after refreshModels",
            );

            providerStatus.close();
            store.close();
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
});
