import assert from "node:assert/strict";
import test from "node:test";

import { asInstanceName, normalizeConfigInstanceDraft } from "@portable-devshell/shared";

import { ExtensionToolCallHistoryCapabilityControl } from "../../../../../../../src/extension/api/cap/toolcall/index.ts";
import { InstanceRegistry } from "../../../../../../../src/instance/Registry.ts";
import { createTestInstance } from "../../../../../../support/InstanceRuntime.ts";

test("ToolCall history capability is read-only, typed, bounded, and provenance-decorated", async () => {
    const queries: unknown[] = [];
    const instances = new InstanceRegistry([
        createTestInstance(
            normalizeConfigInstanceDraft({
                enabled: true,
                name: "demo-local",
                provider: "local",
            }),
        ),
    ]);
    const capability = new ExtensionToolCallHistoryCapabilityControl({
        allowed: true,
        extensionId: "recall",
        instances,
        readToolCalls: async (_instance, query) => {
            queries.push(query);
            return [
                {
                    callId: "call-1",
                    ctxId: "ctx-1",
                    inputSummary: "{}",
                    instance: asInstanceName("demo-local"),
                    source: "mcp",
                    startedAt: "2026-10-02T00:00:00.000Z",
                    status: "completed",
                    toolName: "file_read",
                    workspace: "/repo",
                },
            ];
        },
        toolCallDecorator: {
            async decorate(instance, records) {
                assert.equal(instance, "demo-local");
                return records.map((record) => ({
                    ...record,
                    explanation: "why",
                    purpose: "inspect implementation",
                }));
            },
        },
    });

    // History is read-only: there is no append/mutate surface for audit records.
    assert.deepEqual(Object.getOwnPropertyNames(Object.getPrototypeOf(capability)).sort(), [
        "constructor",
        "listInstances",
        "read",
    ]);

    assert.deepEqual(await capability.listInstances(), ["demo-local"]);
    assert.deepEqual(
        await capability.read("demo-local", {
            includeInput: false,
            includeOutput: false,
            limit: 5_000,
            maxBytes: 64 * 1024 * 1024,
            workspace: "/repo",
        }),
        [
            {
                callId: "call-1",
                ctxId: "ctx-1",
                explanation: "why",
                inputSummary: "{}",
                instance: "demo-local",
                purpose: "inspect implementation",
                source: "mcp",
                startedAt: "2026-10-02T00:00:00.000Z",
                status: "completed",
                toolName: "file_read",
                workspace: "/repo",
            },
        ],
    );
    assert.deepEqual(queries, [
        {
            includeInput: false,
            includeOutput: false,
            limit: 1_000,
            maxBytes: 8 * 1024 * 1024,
            workspace: "/repo",
        },
    ]);
});

test("ToolCall history capability rejects undeclared access", async () => {
    const capability = new ExtensionToolCallHistoryCapabilityControl({
        allowed: false,
        extensionId: "example",
        instances: new InstanceRegistry([]),
        readToolCalls: async () => [],
    });

    await assert.rejects(
        capability.listInstances(),
        /did not declare the toolcall\.history capability/u,
    );
});
