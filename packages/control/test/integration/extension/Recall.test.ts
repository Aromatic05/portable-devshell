import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AuditDatabase } from "../../../../core/src/audit/database/index.ts";
import {
    asInstanceName,
    createToolCallProvenanceRuntime,
    type ToolCallQuery,
    type ToolCallRecord,
} from "@portable-devshell/shared";

import { createControlExtensionPointRegistry } from "../../../src/extension/registration/Points.ts";
import { CliExtensionCommandService } from "../../../src/extension/api/point/cli/command/index.ts";
import { ExtensionContextObserveCapabilityControl } from "../../../src/extension/api/cap/context/index.ts";
import { ExtensionLoader } from "../../../src/extension/discovery/Loader.ts";
import { ExtensionHost } from "../../../src/extension/host/index.ts";
import { ExtensionInstallService } from "../../../src/extension/install/index.ts";
import { ExtensionPathLayout } from "../../../src/extension/state/Layout.ts";
import { createExtensionRegistryPort } from "../../../src/extension/state/Model.ts";
import { ObjectRegistry } from "../../../src/object/Public.ts";
import { Instance } from "@portable-devshell/core/instance";
import type { WorkerInstance } from "../../../../core/src/instance/runtime/index.ts";
import { InstanceRegistry } from "../../../src/instance/Registry.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

const RECALL_SOURCE = fileURLToPath(
    new URL("../../../../../extensions/recall/dist/builtin/", import.meta.url),
);

test("builtin Recall reads real SQLite ToolCall audit with Control provenance through the sandbox", async (t) => {
    const root = await createTestTempDirectory("recall-e2e");
    const now = Date.parse("2026-10-02T12:00:00.000Z");
    const database = new AuditDatabase(join(root, "audit.sqlite3"), {
        maxBytes: 16 * 1024 * 1024,
        now: () => now,
        retentionDays: 30,
    });
    const audit = database.toolCallStore({
        timestamp: (record) => record.completedAt ?? record.startedAt,
    });
    const provenance = createToolCallProvenanceRuntime(
        join(root, "tool-call-provenance.jsonl"),
        {
            now: () => now,
            retentionDays: 30,
        },
    );
    const instanceName = asInstanceName("alpha");
    await audit.append(
        toolCall({
            callId: "call-recall",
            ctxId: "ctx-recall",
            instance: instanceName,
            toolName: "file_read",
            workspace: "/repo",
        }),
    );
    await audit.append(
        toolCall({
            callId: "call-other-workspace",
            ctxId: "ctx-other",
            instance: instanceName,
            toolName: "bash_run",
            workspace: "/other",
        }),
    );
    await provenance.record({
        callId: "call-recall",
        explanation: "Read the implementation before changing it.",
        instance: instanceName,
        purpose: "Inspect Recall implementation",
    });

    const instance = new Instance({
        config: {
            name: instanceName,
            provider: "local",
        } as never,
        eventLog: {} as never,
        state: {} as never,
        subscriptions: {} as never,
        worker: { snapshot: () => ({ ready: false }) } as unknown as WorkerInstance,
    });
    const instances = new InstanceRegistry([instance]);
    const paths = new ExtensionPathLayout({
        dataHome: join(root, "data"),
        homeDirectory: join(root, "home"),
        runtimeRoot: join(root, "runtime"),
    });
    const objectRegistry = new ObjectRegistry();
    const host = new ExtensionHost({
        objectRegistry,
        loader: new ExtensionLoader({
            contextObserveFactory: ({ allowed, extensionId }) =>
                new ExtensionContextObserveCapabilityControl({
                    allowed,
                    extensionId,
                    listContexts: async () => [],
                }),
            instances,
            readToolCalls: async (_name, query) => await audit.readQuery(query ?? {}),
            instanceRuntime: () => ({}) as never,
            paths,
            points: createControlExtensionPointRegistry(),
            toolCallDecorator: provenance,
        }),
        registry: createExtensionRegistryPort(objectRegistry, paths.registryFile),
    });
    await host.start();
    t.after(async () => {
        await host.stop().catch(() => undefined);
        database.close();
        await rm(root, { force: true, recursive: true });
    });

    const installer = new ExtensionInstallService({ host, paths });
    const installed = await installer.installBuiltin("recall", RECALL_SOURCE);
    assert.equal(installed.id, "recall");
    assert.equal(installed.state, "installed");

    const commands = new CliExtensionCommandService(host, {
        surface: "native",
    });
    const invocation = {
        localOwner: true,
        requestId: "recall-e2e",
        signal: new AbortController().signal,
        workingDirectory: "/repo",
    };

    const calls = await commands.command(
        "recall",
        ["calls", "/repo", "--instance", "alpha", "--limit", "10"],
        invocation,
    );
    assert.equal(calls.kind, "json");
    assert.match(JSON.stringify(calls.value), /Inspect Recall implementation/u);
    const callsValue = calls.value as {
        calls: Array<{
            callId: string;
            explanation?: string;
            purpose?: string;
            workspace?: string;
        }>;
        issues: unknown[];
        workspace: string;
    };
    assert.equal(callsValue.workspace, "/repo");
    assert.deepEqual(callsValue.issues, []);
    assert.deepEqual(
        callsValue.calls.map((record) => ({
            callId: record.callId,
            explanation: record.explanation,
            purpose: record.purpose,
            workspace: record.workspace,
        })),
        [
            {
                callId: "call-recall",
                explanation: "Read the implementation before changing it.",
                purpose: "Inspect Recall implementation",
                workspace: "/repo",
            },
        ],
    );

    const contexts = await commands.command(
        "recall",
        ["contexts", "/repo"],
        invocation,
    );
    assert.equal(contexts.kind, "json");
    const contextsValue = contexts.value as {
        contexts: Array<{
            ctxId: string;
            origin: string;
            status: string;
            toolCalls: number;
        }>;
        issues: unknown[];
        truncatedInstances: string[];
        workspace: string;
    };
    assert.deepEqual(contextsValue, {
        contexts: [
            {
                ctxId: "ctx-recall",
                instances: ["alpha"],
                lastToolCallAt: "2026-10-02T10:00:00.000Z",
                origin: "tool-call-history",
                status: "history-only",
                toolCalls: 1,
            },
        ],
        issues: [],
        truncatedInstances: [],
        workspace: "/repo",
    });

    const modelCommands = new CliExtensionCommandService(host, {
        surface: "model",
    });
    const modelInvocation = {
        context: { instanceReference: () => undefined as never },
        ctxId: "ctx-recall",
        instance: "alpha",
        requestId: "recall-model-e2e",
        signal: new AbortController().signal,
        workspace: "/repo",
    };
    const modelCalls = await modelCommands.command(
        "recall",
        ["calls", "--limit", "10"],
        modelInvocation,
    );
    assert.equal(modelCalls.kind, "json");
    assert.deepEqual((modelCalls.value as { calls: { callId: string }[] }).calls
        .map((call) => call.callId), ["call-recall"]);
    const modelContexts = await modelCommands.command(
        "recall",
        ["contexts"],
        modelInvocation,
    );
    assert.equal(modelContexts.kind, "json");
    assert.deepEqual((modelContexts.value as { contexts: { ctxId: string }[] }).contexts
        .map((entry) => entry.ctxId), ["ctx-recall"]);
});

function toolCall(input: {
    callId: string;
    ctxId: string;
    instance: ReturnType<typeof asInstanceName>;
    toolName: string;
    workspace: string;
}): ToolCallRecord {
    return {
        callId: input.callId,
        completedAt: "2026-10-02T10:00:01.000Z",
        ctxId: input.ctxId,
        inputSummary: "{}",
        instance: input.instance,
        source: "mcp",
        startedAt: "2026-10-02T10:00:00.000Z",
        status: "completed",
        toolName: input.toolName,
        workspace: input.workspace,
    };
}
