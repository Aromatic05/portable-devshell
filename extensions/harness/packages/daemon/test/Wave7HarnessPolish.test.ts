import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type {
    ControlBridgeSession,
    ControlClientLike,
    ControlInstanceInfo,
} from "@portable-devshell/harness-bridge-devshell";
import type {
    DriverCapabilities,
    DriverInstanceConfig,
    DriverKind,
    StoredEventEnvelope,
} from "@portable-devshell/harness-contracts";
import {
    DriverRegistry,
    type DriverHealthStatus,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";

import { EventStore, HarnessOrchestrator, validateHarnessCommand } from "../src/index.js";

async function waitForCondition(
    predicate: () => boolean | Promise<boolean>,
    timeoutMs = 5_000,
    intervalMs = 20,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new Error(`Condition not met within ${timeoutMs}ms`);
}

class FakeMultiInstanceControlClient implements ControlClientLike {
    readonly instances: ControlInstanceInfo[];

    constructor(instances: ControlInstanceInfo[]) {
        this.instances = instances;
    }

    isConnected(): boolean {
        return true;
    }

    async listInstances(): Promise<readonly ControlInstanceInfo[]> {
        return this.instances;
    }

    async openWorkspaceSession(options: {
        instance: string;
        workspace: string;
    }): Promise<ControlBridgeSession> {
        return {
            instance: options.instance,
            workspace: options.workspace,
            remoteManagement: true,
            tools: [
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
            callTool: async (request) => ({ text: `ok:${request.toolName}` }),
            rebindWorkspace: async (ws) => ws,
            close: async () => undefined,
        };
    }

    async close(): Promise<void> {
        return undefined;
    }
}

class ConfigurableMockDriver implements EngineDriver {
    readonly kind: DriverKind;
    readonly capabilities: DriverCapabilities;
    readonly contexts: DriverTurnContext[] = [];
    onRunTurn?: (
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ) => Promise<DriverTurnResult>;

    constructor(kind: DriverKind, capOverrides: Partial<DriverCapabilities> = {}) {
        this.kind = kind;
        this.capabilities = {
            streaming: true,
            thinking: true,
            resume: true,
            steer: false,
            followUp: true,
            fork: kind === "native",
            rollbackConversation: false,
            approvalInterception: true,
            mcpInjection: kind !== "native",
            disableBuiltinTools: true,
            modelSelection: true,
            ...capOverrides,
        };
    }

    async probe(): Promise<DriverHealthStatus> {
        return { available: true, installed: true, status: "ready", models: [`${this.kind}-m1`] };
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
            itemId: `${context.turnId}:assistant:0`,
            delta: `ok:${this.kind}`,
        });
        return { status: "completed", assistantText: `ok:${this.kind}` };
    }
}

describe("Wave 7 Harness Polish (Question Queue, Exposure Mode, Compaction Persistence, Remote Instances, Safe Fork)", () => {
    it("1. Supports question.requested -> question.answer -> question.resolved round-trip, snapshots, command validation, and abort cancellation", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "harness-wave7-questions-"));
        const dataDir = join(tempRoot, "data");

        try {
            // Validate CommandValidation for question.answer
            const validCmd = validateHarnessCommand({
                type: "question.answer",
                questionId: "q-123",
                selectedOptionIds: ["opt-a"],
                answer: "custom detail",
                cancelled: false,
            });
            assert.equal(validCmd.type, "question.answer");
            assert.throws(
                () => validateHarnessCommand({ type: "question.answer", questionId: "" }),
                /non-empty string/i,
            );
            assert.throws(
                () =>
                    validateHarnessCommand({
                        type: "question.answer",
                        questionId: "q-1",
                        selectedOptionIds: [123],
                    }),
                /array of strings/i,
            );

            const registry = new DriverRegistry();
            const nativeDriver = new ConfigurableMockDriver("native");
            registry.register(nativeDriver);

            const store = new EventStore();
            const recordedEvents: StoredEventEnvelope[] = [];
            store.subscribe((env) => recordedEvents.push(env));

            const orchestrator = new HarnessOrchestrator({
                store,
                registry,
                dataDir,
                autoBackgroundRefresh: false,
            });
            await orchestrator.start();

            const projRes = (await orchestrator.handleCommand({
                type: "project.create",
                name: "QuestionsProj",
                target: { instance: "local", path: tempRoot },
            })) as { projectId: string };
            const threadRes = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: projRes.projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };

            // A. Normal answer round-trip
            let capturedAnswer = "";
            nativeDriver.onRunTurn = async (_inst, ctx) => {
                assert.ok(ctx.requestUserInput, "expected requestUserInput on DriverTurnContext");
                const reply = await ctx.requestUserInput({
                    header: "Deploy target",
                    prompt: "Select environment",
                    options: [
                        { id: "staging", label: "Staging" },
                        { id: "prod", label: "Production" },
                    ],
                    multiSelect: false,
                    allowFreeText: true,
                });
                assert.equal(reply.cancelled, false);
                assert.deepEqual(reply.selectedOptionIds, ["staging"]);
                assert.equal(reply.answer, "deploy tonight");
                capturedAnswer = `${reply.selectedOptionIds?.join(",")}:${reply.answer}`;
                return { status: "completed", assistantText: capturedAnswer };
            };

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: threadRes.threadId,
                message: "deploy",
            });

            await waitForCondition(
                () => store.listPendingQuestions(threadRes.threadId).length === 1,
            );

            const shellSnap = await orchestrator.getShellSnapshot();
            assert.equal(shellSnap.pendingQuestions?.length, 1);
            const detailSnap = await orchestrator.getThreadDetail(threadRes.threadId);
            assert.equal(detailSnap?.pendingQuestions?.length, 1);
            const pendingQ = detailSnap!.pendingQuestions![0]!;
            assert.equal(pendingQ.prompt, "Select environment");
            assert.equal(pendingQ.header, "Deploy target");
            assert.equal(pendingQ.status, "pending");

            const answerRes = (await orchestrator.handleCommand({
                type: "question.answer",
                questionId: pendingQ.id,
                selectedOptionIds: ["staging"],
                answer: "deploy tonight",
            })) as { questionId: string; status: string };
            assert.equal(answerRes.questionId, pendingQ.id);
            assert.equal(answerRes.status, "answered");

            await waitForCondition(
                () => store.getThread(threadRes.threadId)?.runState === "completed",
            );
            assert.equal(capturedAnswer, "staging:deploy tonight");

            const afterDetail = await orchestrator.getThreadDetail(threadRes.threadId);
            assert.equal(afterDetail?.pendingQuestions?.length, 0);
            assert.ok(recordedEvents.some((e) => e.event.type === "question.requested"));
            assert.ok(
                recordedEvents.some(
                    (e) =>
                        e.event.type === "question.resolved" &&
                        e.event.question.id === pendingQ.id &&
                        e.event.question.status === "answered",
                ),
            );

            // B. Abort cancellation resolves waiting promise with { cancelled: true } and emits question.resolved
            let abortCancelledResult: boolean | undefined;
            nativeDriver.onRunTurn = async (_inst, ctx) => {
                const reply = await ctx.requestUserInput!({
                    prompt: "Waiting to be aborted",
                });
                abortCancelledResult = reply.cancelled;
                return { status: "aborted" };
            };

            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: threadRes.threadId,
                message: "ask and abort",
            });
            await waitForCondition(
                () => store.listPendingQuestions(threadRes.threadId).length === 1,
            );
            const abortPendingQ = store.listPendingQuestions(threadRes.threadId)[0]!;

            await orchestrator.handleCommand({
                type: "thread.abort",
                threadId: threadRes.threadId,
            });
            await waitForCondition(() => abortCancelledResult !== undefined);
            assert.equal(abortCancelledResult, true);
            assert.equal(store.listPendingQuestions(threadRes.threadId).length, 0);
            assert.equal(store.getQuestion(abortPendingQ.id)?.status, "cancelled");

            await orchestrator.close();
            store.close();
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });

    it("2. Resolves claude to eager mode, codex/acp/native to deferred-proxy, persists compaction_applied, and passes availableRemoteInstances cleanly", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "harness-wave7-ctx-"));
        const dataDir = join(tempRoot, "data");

        try {
            const fakeControl = new FakeMultiInstanceControlClient([
                { name: "my-local", ready: true, kind: "local", homeDirectory: tempRoot },
                { name: "gpu-box", ready: true, kind: "remote" },
                { name: "staging", ready: true, kind: "remote" },
                { name: "offline-node", ready: false, kind: "remote" },
            ]);

            const registry = new DriverRegistry();
            const nativeDriver = new ConfigurableMockDriver("native");
            const claudeDriver = new ConfigurableMockDriver("claude");
            const codexDriver = new ConfigurableMockDriver("codex");
            const acpDriver = new ConfigurableMockDriver("acp");
            registry.register(nativeDriver);
            registry.register(claudeDriver);
            registry.register(codexDriver);
            registry.register(acpDriver);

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

            // Project 1: no explicit attachedEnvironments -> ready non-primary remotes passed
            const projOpen = (await orchestrator.handleCommand({
                type: "project.create",
                name: "OpenRemotesProj",
                target: { instance: "local", path: tempRoot },
            })) as { projectId: string };

            const claudeThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: projOpen.projectId,
                driverInstanceId: "claude-cli",
                executionMode: "local-hybrid",
            })) as { threadId: string };
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: claudeThread.threadId,
                message: "hello claude",
            });
            await waitForCondition(
                () => store.getThread(claudeThread.threadId)?.runState === "completed",
            );
            assert.equal(claudeDriver.contexts[0]?.mcpBridge?.exposureMode, "eager");
            assert.deepEqual(claudeDriver.contexts[0]?.availableRemoteInstances, [
                "gpu-box",
                "staging",
            ]);

            const acpThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: projOpen.projectId,
                driverInstanceId: "agy-acp",
                executionMode: "local-hybrid",
            })) as { threadId: string };
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: acpThread.threadId,
                message: "hello acp",
            });
            await waitForCondition(
                () => store.getThread(acpThread.threadId)?.runState === "completed",
            );
            assert.equal(acpDriver.contexts[0]?.mcpBridge?.exposureMode, "deferred-proxy");
            assert.deepEqual(acpDriver.contexts[0]?.availableRemoteInstances, [
                "gpu-box",
                "staging",
            ]);

            // devshell-disabled omits availableRemoteInstances
            const disabledCodexThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: projOpen.projectId,
                driverInstanceId: "codex-cli",
                executionMode: "devshell-disabled",
            })) as { threadId: string };
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: disabledCodexThread.threadId,
                message: "disabled codex",
            });
            await waitForCondition(
                () => store.getThread(disabledCodexThread.threadId)?.runState === "completed",
            );
            assert.equal(codexDriver.contexts[0]?.availableRemoteInstances, undefined);

            // Project 2: attachedEnvironments explicitly excludes remotes (only primary local)
            const projLocalOnly = (await orchestrator.handleCommand({
                type: "project.create",
                name: "LocalOnlyProj",
                target: { instance: "local", path: tempRoot },
                attachedEnvironments: [{ instance: "local", workspace: tempRoot }],
            })) as { projectId: string };
            const localOnlyThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: projLocalOnly.projectId,
                driverInstanceId: "native-default",
                executionMode: "local-hybrid",
            })) as { threadId: string };

            // Also verify compaction_applied persists compactionSummary + compactedUpToSeq to thread
            nativeDriver.onRunTurn = async (_inst, ctx) => {
                ctx.emit({
                    type: "compaction_applied",
                    summary: "Auto-compacted overflow checkpoint",
                    compactedUpToSeq: 42,
                });
                return { status: "completed", assistantText: "compacted-ok" };
            };
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: localOnlyThread.threadId,
                message: "run native",
            });
            await waitForCondition(
                () => store.getThread(localOnlyThread.threadId)?.runState === "completed",
            );
            assert.equal(nativeDriver.contexts[0]?.availableRemoteInstances, undefined);
            const updatedThread = store.getThread(localOnlyThread.threadId);
            assert.equal(updatedThread?.compactionSummary, "Auto-compacted overflow checkpoint");
            assert.equal(updatedThread?.compactedUpToSeq, 42);

            await orchestrator.close();
            store.close();
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });

    it("3. Synthesizes forked handoff compactionSummary for drivers with capabilities.fork === false and delivers it on first turn", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "harness-wave7-fork-"));
        const dataDir = join(tempRoot, "data");

        try {
            const registry = new DriverRegistry();
            const claudeDriver = new ConfigurableMockDriver("claude", { fork: false });
            registry.register(claudeDriver);

            const store = new EventStore();
            const orchestrator = new HarnessOrchestrator({
                store,
                registry,
                dataDir,
                autoBackgroundRefresh: false,
            });
            await orchestrator.start();

            const projRes = (await orchestrator.handleCommand({
                type: "project.create",
                name: "ForkProj",
                target: { instance: "local", path: tempRoot },
            })) as { projectId: string };
            const srcThread = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId: projRes.projectId,
                driverInstanceId: "claude-cli",
                title: "Original Session",
            })) as { threadId: string };

            claudeDriver.onRunTurn = async (_inst, ctx) => {
                ctx.emit({
                    type: "assistant_delta",
                    itemId: `${ctx.turnId}:assistant:0`,
                    delta: "Identified auth bug in src/auth.ts.",
                });
                return {
                    status: "completed",
                    assistantText: "Identified auth bug in src/auth.ts.",
                    externalSessionId: "claude-sess-orig",
                };
            };
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: srcThread.threadId,
                message: "Investigate auth bug",
            });
            await waitForCondition(
                () => store.getThread(srcThread.threadId)?.runState === "completed",
            );

            const forked = (await orchestrator.handleCommand({
                type: "thread.fork",
                threadId: srcThread.threadId,
                title: "Forked Investigation",
            })) as { threadId: string };

            const forkedRecord = store.getThread(forked.threadId);
            assert.ok(forkedRecord?.compactionSummary, "expected synthesized handoff summary");
            assert.match(forkedRecord.compactionSummary, /Investigate auth bug/);
            assert.match(forkedRecord.compactionSummary, /Identified auth bug in src\/auth\.ts/);
            assert.ok((forkedRecord.compactedUpToSeq ?? 0) > 0);
            assert.ok(store.listItems(forked.threadId).length >= 2);

            // First turn on forked external CLI thread receives prior context in inputText
            let firstForkInput = "";
            claudeDriver.onRunTurn = async (_inst, ctx) => {
                firstForkInput = ctx.inputText;
                return { status: "completed", assistantText: "Fixed auth bug." };
            };
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId: forked.threadId,
                message: "Now write the fix",
            });
            await waitForCondition(
                () => store.getThread(forked.threadId)?.runState === "completed",
            );
            assert.match(firstForkInput, /\[Prior Conversation Context\]/);
            assert.match(firstForkInput, /Investigate auth bug/);
            assert.match(firstForkInput, /Now write the fix/);

            await orchestrator.close();
            store.close();
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
});
