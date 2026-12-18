import assert from "node:assert/strict";
import test from "node:test";

import {
    Type,
    defineCapabilityObject,
    objects as capabilityObjects,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";
import {
    presentToolCallResult,
    type InstanceName,
    type ToolCallHooks,
    type ToolDefinition,
} from "@portable-devshell/shared";

import { McpExtensionService } from "../../../../src/extension/api/point/mcp/index.ts";
import { createToolCallRegistry } from "../../../../src/toolcall/index.ts";

function setupMcpHarness(
    getDecls: () => readonly {
        declaration: CanonicalCapabilityObjectDescriptor;
        extensionId: string;
        id: string;
    }[],
    binding: CodeObjectBinding,
    options?: { instance?: string; onRelease?: () => void },
) {
    let listener: (() => void) | undefined;
    let injected: readonly ToolDefinition[] = [];
    const executes = new Map<string, Parameters<ToolCallHooks["registerExecute"]>[1]>();
    const hooks = {
        registerContributor: () => () => undefined,
        registerExecute: (name: string, fn: Parameters<ToolCallHooks["registerExecute"]>[1]) => {
            executes.set(name, fn);
            return () => executes.delete(name);
        },
        registerReview: () => () => undefined,
    } as ToolCallHooks;
    const service = new McpExtensionService({
        acquireRegistration: async (pointId: string, id: string) => {
            assert.equal(pointId, capabilityObjects.id);
            const found = getDecls().find((d) => d.id === id);
            assert.ok(found, `Missing capability ${id}`);
            return {
                extensionId: found.extensionId,
                lease: {
                    release() {
                        options?.onRelease?.();
                    },
                },
                registration: {
                    binding,
                    declaration: found.declaration,
                    extensionId: found.extensionId,
                    id: found.id,
                    pointId,
                },
            } as never;
        },
        listDeclarations: (pointId: string) =>
            pointId === capabilityObjects.id
                ? (getDecls().map((d) => ({ ...d, generation: "v1", pointId })) as never)
                : [],
        onChange: (next: () => void) => {
            listener = next;
            return () => {
                listener = undefined;
            };
        },
    } as never);
    const registry = createToolCallRegistry();
    const instanceName = options?.instance ?? "local";
    const unbind = registry.bind({
        changes: { onChange: () => () => undefined },
        instances: {
            list: () => [
                {
                    config: { mcpEnabled: true, name: instanceName },
                    toolCallHooks: hooks,
                    toolDefinitions: {
                        list: () => injected,
                        register: (initial: readonly ToolDefinition[]) => {
                            injected = initial;
                            return {
                                dispose: () => {
                                    injected = [];
                                },
                                replace: (next: readonly ToolDefinition[]) => {
                                    injected = next;
                                },
                            };
                        },
                    },
                },
            ],
            onAdding: () => () => undefined,
        },
    });
    const uninstall = service.install(registry);
    return {
        dispose: () => {
            uninstall();
            unbind();
        },
        executes,
        injected: () => injected,
        notifyChange: () => listener?.(),
        registry,
        service,
    };
}

test("MCP Extension tools project capability.objects declarations and execute through ToolCall hooks", async () => {
    const cap = defineCapabilityObject({
        id: "progress",
        methods: [
            {
                input: Type.Object(
                    { message: Type.String({ description: "Progress message." }) },
                    { additionalProperties: false },
                ),
                mcp: {
                    activity: "observation",
                    description: "Send progress.",
                    destructiveHint: false,
                    enabled: true,
                    idempotentHint: false,
                    openWorldHint: false,
                    readOnlyHint: false,
                    title: "Message user",
                    toolName: "progress_report",
                },
                mutating: true,
                name: "report",
                output: Type.Object({ reported: Type.Boolean() }, { additionalProperties: false }),
                summary: "Send progress.",
            },
        ],
        requiresWorkspace: false,
        scopeLevel: "instance",
        summary: "Progress reporting.",
    });
    let releases = 0;
    let decls = [{ declaration: cap.descriptor, extensionId: "comment", id: "progress" }];
    const h = setupMcpHarness(
        () => decls,
        cap.bind({
            report: (input, ctx) => {
                assert.deepEqual(input, { message: "done" });
                assert.equal(ctx.ctxId, "ctx-one");
                assert.equal(ctx.instance, "remote-server");
                assert.equal(ctx.audience, "model");
                assert.equal(ctx.localOwner, false);
                return { reported: true };
            },
        }),
        {
            instance: "remote-server",
            onRelease: () => {
                releases += 1;
            },
        },
    );

    try {
        const tool = h.registry.get("remote-server", "progress_report")?.definition;
        assert.equal(tool?.name, "progress_report");
        assert.equal(
            h.injected().some((e) => e.name === "progress_report"),
            true,
        );
        assert.equal(tool?.description, "Send progress.");
        assert.deepEqual(tool?._meta, {
            devshell: {
                extensionId: "comment",
                mcp: {
                    activity: "observation",
                    annotations: {
                        destructiveHint: false,
                        idempotentHint: false,
                        openWorldHint: false,
                        readOnlyHint: false,
                    },
                    extensionTool: true,
                    preserveInputDescriptions: true,
                    title: "Message user",
                },
            },
        });
        const execute = h.executes.get("progress_report");
        assert.ok(execute);
        const result = await execute(
            "call-one",
            { message: "done" },
            {
                context: {
                    ctxId: "ctx-one",
                    instance: "remote-server" as InstanceName,
                    source: "mcp",
                },
                kind: "call",
                payload: { message: "done" },
                toolName: "progress_report",
            },
        );
        assert.deepEqual(
            result,
            presentToolCallResult(
                { reported: true },
                { content: [{ text: JSON.stringify({ reported: true }, null, 2), type: "text" }] },
            ),
        );
        assert.equal(releases, 1);

        decls = [];
        h.notifyChange();
        assert.equal(h.registry.get("remote-server", "progress_report"), undefined);
        assert.equal(h.executes.has("progress_report"), false);
    } finally {
        h.dispose();
    }
});

test("MCP Extension tools reject oversized results exceeding transport payload limit and release lease", async () => {
    const cap = defineCapabilityObject({
        id: "computer",
        methods: [
            {
                mcp: {
                    description: "Oversized result tool.",
                    enabled: true,
                    toolName: "computer_huge",
                },
                name: "huge",
                summary: "Return oversized payload.",
            },
        ],
        requiresWorkspace: false,
        scopeLevel: "instance",
        summary: "Computer tools.",
    });
    let releases = 0;
    const h = setupMcpHarness(
        () => [{ declaration: cap.descriptor, extensionId: "computer", id: "computer" }],
        cap.bind({ huge: () => ({ blob: "A".repeat(4 * 1024 * 1024) }) }),
        {
            onRelease: () => {
                releases += 1;
            },
        },
    );
    try {
        const execute = h.executes.get("computer_huge");
        assert.ok(execute);
        await assert.rejects(
            async () =>
                await execute(
                    "call-huge",
                    {},
                    {
                        context: { instance: "local" as InstanceName, source: "mcp" },
                        kind: "call",
                        payload: {},
                        toolName: "computer_huge",
                    },
                ),
            /transport payload limit/u,
        );
        assert.equal(releases, 1);
    } finally {
        h.dispose();
    }
});

test("MCP Extension tools reject duplicate tool names across extensions and unavailable tools", async () => {
    const capA = defineCapabilityObject({
        id: "alpha",
        methods: [{ mcp: { enabled: true, toolName: "dup_tool" }, name: "run", summary: "Alpha." }],
        scopeLevel: "control",
        summary: "Alpha.",
    });
    const capB = defineCapabilityObject({
        id: "beta",
        methods: [{ mcp: { enabled: true, toolName: "dup_tool" }, name: "run", summary: "Beta." }],
        scopeLevel: "control",
        summary: "Beta.",
    });
    assert.throws(
        () =>
            setupMcpHarness(
                () => [
                    { declaration: capA.descriptor, extensionId: "alpha", id: "alpha" },
                    { declaration: capB.descriptor, extensionId: "beta", id: "beta" },
                ],
                { invoke: async () => ({}) },
            ),
        /Duplicate MCP tool name "dup_tool"/u,
    );

    const h = setupMcpHarness(() => [], { invoke: async () => ({}) });
    try {
        await assert.rejects(
            () => h.service.callTool("missing_tool", {}, { callId: "c1", instance: "local" }),
            /MCP tool "missing_tool" is unavailable/u,
        );
    } finally {
        h.dispose();
    }
});
