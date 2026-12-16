import assert from "node:assert/strict";
import test from "node:test";

import {
    presentToolCallResult,
    type ToolCallHooks,
    type ToolDefinition,
} from "@portable-devshell/shared";
import type { InstanceName } from "@portable-devshell/shared";

import { McpExtensionService } from "../../../../src/extension/api/point/mcp/index.ts";
import { createToolCallRegistry } from "../../../../src/toolcall/index.ts";

test("MCP Extension tools publish definitions and execute through ToolCall hooks", async () => {
    let releases = 0;
    let listener: (() => void) | undefined;
    let declarations = [
        {
            declaration: {
                activity: "observation",
                description: "Send progress.",
                destructiveHint: false,
                id: "progress_report",
                idempotentHint: false,
                inputSchema: {
                    properties: {
                        message: {
                            description: "Progress message.",
                            type: "string",
                        },
                    },
                    type: "object",
                },
                openWorldHint: false,
                outputSchema: {
                    properties: { reported: { type: "boolean" } },
                    type: "object",
                },
                readOnlyHint: false,
                title: "Message user",
            },
            extensionId: "comment",
            id: "progress_report",
        },
    ];
    const service = new McpExtensionService({
        listDeclarations(pointId: string) {
            if (pointId === "capability.objects") return [];
            assert.equal(pointId, "mcp.tools");
            return declarations as never;
        },
        onChange(next: () => void) {
            listener = next;
            return () => {
                listener = undefined;
            };
        },
        async acquireRegistration(pointId: string, id: string) {
            assert.equal(pointId, "mcp.tools");
            assert.equal(id, "progress_report");
            return {
                extensionId: "comment",
                lease: {
                    release() {
                        releases += 1;
                    },
                },
                registration: {
                    binding: async (
                        input: unknown,
                        context: { ctxId?: string },
                    ) => {
                        assert.deepEqual(input, { message: "done" });
                        assert.equal(context.ctxId, "ctx-one");
                        return {
                            content: [{ text: "done", type: "text" }],
                            structuredContent: { reported: true },
                        };
                    },
                },
            } as never;
        },
    } as never);
    const executes = new Map<
        string,
        Parameters<ToolCallHooks["registerExecute"]>[1]
    >();
    const hooks = {
        registerContributor: () => () => undefined,
        registerExecute: (
            name: string,
            execute: Parameters<ToolCallHooks["registerExecute"]>[1],
        ) => {
            executes.set(name, execute);
            return () => executes.delete(name);
        },
        registerReview: () => () => undefined,
    } as ToolCallHooks;

    const registry = createToolCallRegistry();
    let injected: readonly ToolDefinition[] = [];
    const unbind = registry.bind({
        changes: { onChange: () => () => undefined },
        instances: {
            onAdding: () => () => undefined,
            list: () => [{
                config: { mcpEnabled: true, name: "remote-server" },
                toolCallHooks: hooks,
                toolDefinitions: {
                    register: (initial: readonly ToolDefinition[]) => {
                        injected = initial;
                        return {
                            replace: (next: readonly ToolDefinition[]) => { injected = next; },
                            dispose: () => { injected = []; },
                        };
                    },
                    list: () => injected,
                },
            }],
        },
    });
    const uninstall = service.install(registry);
    try {
        const tool = registry.get("remote-server", "progress_report")?.definition;
        assert.equal(tool?.name, "progress_report");
        assert.equal(injected.some((entry) => entry.name === "progress_report"), true);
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
        const execute = executes.get("progress_report");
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
        const presented = presentToolCallResult(
            { reported: true },
            { content: [{ text: "done", type: "text" }] },
        );
        assert.deepEqual(result, presented);
        assert.equal(releases, 1);

        declarations = [];
        listener?.();
        assert.equal(registry.get("remote-server", "progress_report"), undefined);
        assert.equal(executes.has("progress_report"), false);
    } finally {
        uninstall();
        unbind();
    }
});

test("MCP Extension tools accept and forward native image content blocks", async () => {
    const pngBase64 = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]).toString("base64");
    const service = new McpExtensionService({
        listDeclarations() {
            return [
                {
                    declaration: {
                        description: "Capture desktop screenshot.",
                        id: "computer_screenshot",
                        inputSchema: { properties: {}, type: "object" },
                        outputSchema: {
                            properties: { width: { type: "number" } },
                            type: "object",
                        },
                    },
                    extensionId: "computer",
                    id: "computer_screenshot",
                },
            ] as never;
        },
        onChange() {
            return () => undefined;
        },
        async acquireRegistration() {
            return {
                extensionId: "computer",
                lease: { release() {} },
                registration: {
                    binding: async () => ({
                        content: [
                            { text: "Captured frame", type: "text" },
                            {
                                data: pngBase64,
                                mediaType: "image/png",
                                type: "image",
                            },
                        ],
                        structuredContent: { width: 1280 },
                    }),
                },
            } as never;
        },
    } as never);
    const executes = new Map<
        string,
        Parameters<ToolCallHooks["registerExecute"]>[1]
    >();
    const hooks = {
        registerContributor: () => () => undefined,
        registerExecute: (
            name: string,
            execute: Parameters<ToolCallHooks["registerExecute"]>[1],
        ) => {
            executes.set(name, execute);
            return () => executes.delete(name);
        },
        registerReview: () => () => undefined,
    } as ToolCallHooks;

    const registry = createToolCallRegistry();
    const unbind = registry.bind({
        changes: { onChange: () => () => undefined },
        instances: {
            onAdding: () => () => undefined,
            list: () => [
                {
                    config: { mcpEnabled: true, name: "local" },
                    toolCallHooks: hooks,
                    toolDefinitions: {
                        register: () => ({
                            replace: () => undefined,
                            dispose: () => undefined,
                        }),
                        list: () => [],
                    },
                },
            ],
        },
    });
    const uninstall = service.install(registry);
    try {
        const execute = executes.get("computer_screenshot");
        assert.ok(execute);
        const result = await execute(
            "call-shot",
            {},
            {
                context: {
                    instance: "local" as InstanceName,
                    source: "mcp",
                },
                kind: "call",
                payload: {},
                toolName: "computer_screenshot",
            },
        );
        assert.deepEqual(
            result,
            presentToolCallResult(
                { width: 1280 },
                {
                    content: [
                        { text: "Captured frame", type: "text" },
                        {
                            data: pngBase64,
                            mediaType: "image/png",
                            type: "image",
                        },
                    ],
                },
            ),
        );
    } finally {
        uninstall();
        unbind();
    }
});

test("MCP Extension tools reject non-image media types in image content blocks", async () => {
    const service = new McpExtensionService({
        listDeclarations() {
            return [
                {
                    declaration: {
                        description: "Bad image tool.",
                        id: "computer_bad",
                        inputSchema: { properties: {}, type: "object" },
                        outputSchema: { type: "object" },
                    },
                    extensionId: "computer",
                    id: "computer_bad",
                },
            ] as never;
        },
        onChange() {
            return () => undefined;
        },
        async acquireRegistration() {
            return {
                extensionId: "computer",
                lease: { release() {} },
                registration: {
                    binding: async () => ({
                        content: [
                            {
                                data: "PHNjcmlwdD4=",
                                mediaType: "text/html",
                                type: "image",
                            },
                        ],
                        structuredContent: {},
                    }),
                },
            } as never;
        },
    } as never);
    const executes = new Map<
        string,
        Parameters<ToolCallHooks["registerExecute"]>[1]
    >();
    const hooks = {
        registerContributor: () => () => undefined,
        registerExecute: (
            name: string,
            execute: Parameters<ToolCallHooks["registerExecute"]>[1],
        ) => {
            executes.set(name, execute);
            return () => executes.delete(name);
        },
        registerReview: () => () => undefined,
    } as ToolCallHooks;

    const registry = createToolCallRegistry();
    const unbind = registry.bind({
        changes: { onChange: () => () => undefined },
        instances: {
            onAdding: () => () => undefined,
            list: () => [
                {
                    config: { mcpEnabled: true, name: "local" },
                    toolCallHooks: hooks,
                    toolDefinitions: {
                        register: () => ({
                            replace: () => undefined,
                            dispose: () => undefined,
                        }),
                        list: () => [],
                    },
                },
            ],
        },
    });
    const uninstall = service.install(registry);
    try {
        const execute = executes.get("computer_bad");
        assert.ok(execute);
        await assert.rejects(
            async () =>
                await execute(
                    "call-bad-img",
                    {},
                    {
                        context: {
                            instance: "local" as InstanceName,
                            source: "mcp",
                        },
                        kind: "call",
                        payload: {},
                        toolName: "computer_bad",
                    },
                ),
            /valid text or image entries/u,
        );
    } finally {
        uninstall();
        unbind();
    }
});

test("MCP Extension tools reject multi-image results whose combined payload exceeds transport limit", async () => {
    const fourMbBase64 = "A".repeat(4 * 1024 * 1024);
    const service = new McpExtensionService({
        listDeclarations() {
            return [
                {
                    declaration: {
                        description: "Oversized multi-image tool.",
                        id: "computer_huge",
                        inputSchema: { properties: {}, type: "object" },
                        outputSchema: { type: "object" },
                    },
                    extensionId: "computer",
                    id: "computer_huge",
                },
            ] as never;
        },
        onChange() {
            return () => undefined;
        },
        async acquireRegistration() {
            return {
                extensionId: "computer",
                lease: { release() {} },
                registration: {
                    binding: async () => ({
                        content: [
                            { data: fourMbBase64, mediaType: "image/png", type: "image" },
                            { data: fourMbBase64, mediaType: "image/png", type: "image" },
                        ],
                        structuredContent: { count: 2 },
                    }),
                },
            } as never;
        },
    } as never);
    const executes = new Map<
        string,
        Parameters<ToolCallHooks["registerExecute"]>[1]
    >();
    const hooks = {
        registerContributor: () => () => undefined,
        registerExecute: (
            name: string,
            execute: Parameters<ToolCallHooks["registerExecute"]>[1],
        ) => {
            executes.set(name, execute);
            return () => executes.delete(name);
        },
        registerReview: () => () => undefined,
    } as ToolCallHooks;

    const registry = createToolCallRegistry();
    const unbind = registry.bind({
        changes: { onChange: () => () => undefined },
        instances: {
            onAdding: () => () => undefined,
            list: () => [
                {
                    config: { mcpEnabled: true, name: "local" },
                    toolCallHooks: hooks,
                    toolDefinitions: {
                        register: () => ({
                            replace: () => undefined,
                            dispose: () => undefined,
                        }),
                        list: () => [],
                    },
                },
            ],
        },
    });
    const uninstall = service.install(registry);
    try {
        const execute = executes.get("computer_huge");
        assert.ok(execute);
        await assert.rejects(
            async () =>
                await execute(
                    "call-huge-img",
                    {},
                    {
                        context: {
                            instance: "local" as InstanceName,
                            source: "mcp",
                        },
                        kind: "call",
                        payload: {},
                        toolName: "computer_huge",
                    },
                ),
            /transport payload limit/u,
        );
    } finally {
        uninstall();
        unbind();
    }
});
