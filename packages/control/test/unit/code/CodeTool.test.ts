import assert from "node:assert/strict";
import test from "node:test";

import {
    createToolCallRuntime,
    createToolIngressHost,
    Endpoint,
    Stream,
    type JsonValue,
    type ToolDefinition,
} from "@portable-devshell/shared";

import type { CodeObjectProvider } from "../../../src/code/Api.js";
import { ToolCallCodeObjectProvider } from "../../../src/code/registry/ToolCallProvider.js";
import { CodeService } from "../../../src/code/Service.js";
import { codeEvalToolName } from "../../../src/code/tool/Definition.js";
import { installCodeTools } from "../../../src/code/tool/Installer.js";
import { ObjectRegistry } from "../../../src/object/Public.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";
import { createToolCallRegistry } from "../../../src/toolcall/index.js";

function fakeInstance(name: string, mcpEnabled: boolean, modelExtensions: string[]) {
    const definitions: ToolDefinition[] = [];
    const listeners = new Set<() => void>();
    const toolRuntime = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async (request) => {
                if (request.execute === undefined) throw new Error("no execute registered");
                return (await request.execute(
                    request.callId,
                    request.value.payload,
                    request.value,
                )) as JsonValue;
            },
        }),
    });
    return {
        config: {
            mcpEnabled,
            modelExtensions,
            name,
            provider: "local",
        },
        toolCallHooks: toolRuntime.hooks,
        toolDefinitions: {
            list: () => definitions,
            onChange: (listener: () => void) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
            register: (next: readonly ToolDefinition[]) => {
                const slot = [...next];
                definitions.push(...slot);
                for (const listener of listeners) listener();
                return {
                    dispose: () => {
                        for (const item of slot) {
                            const idx = definitions.indexOf(item);
                            if (idx >= 0) definitions.splice(idx, 1);
                        }
                        for (const listener of listeners) listener();
                    },
                    replace: (replacement: readonly ToolDefinition[]) => {
                        for (const item of slot) definitions.splice(definitions.indexOf(item), 1);
                        slot.splice(0, slot.length, ...replacement);
                        definitions.push(...slot);
                        for (const listener of listeners) listener();
                    },
                };
            },
        },
        toolRuntime,
    };
}

test("installCodeTools registers code_eval on mcp-enabled instances and enforces model ACL", async () => {
    const allowedCalls: Array<{ ext: string; input: JsonValue }> = [];
    const provider: CodeObjectProvider = {
        describe: () => [
            {
                extensionId: "skill",
                id: "skill",
                methods: [
                    {
                        audiences: ["native", "model"],
                        inputSchema: { type: "object" },
                        name: "list",
                        summary: "List skills.",
                    },
                ],
                scopeLevel: "control",
                summary: "Skill catalog.",
            },
            {
                extensionId: "secret",
                id: "secret",
                methods: [
                    {
                        audiences: ["native", "model"],
                        inputSchema: { type: "object" },
                        name: "scan",
                        summary: "Scan secrets.",
                    },
                ],
                scopeLevel: "control",
                summary: "Secret scanner.",
            },
        ],
        describeGlobal: () =>
            provider.describe({ audience: "native", localOwner: true, requestId: "global" }),
        owns: (id) => id === "skill" || id === "secret",
        invoke: async (objectId, _method, input) => {
            allowedCalls.push({ ext: objectId, input });
            return { from: objectId };
        },
    };

    const code = new CodeService({ providers: [provider] });
    const enabled = fakeInstance("mcp-on", true, ["skill"]);
    const disabled = fakeInstance("mcp-off", false, ["skill"]);
    const instances = new InstanceRegistry([enabled as never, disabled as never]);
    const changes = new ObjectRegistry();
    const toolRegistry = createToolCallRegistry();
    const unbind = toolRegistry.bind({
        changes,
        instances: {
            list: () => instances.list() as never,
            onAdding: (install) => instances.onAdding(install as never),
        },
    });
    const uninstall = installCodeTools(code, instances, changes, toolRegistry);
    try {
        assert.equal(
            toolRegistry.get("mcp-on", codeEvalToolName)?.definition.name,
            codeEvalToolName,
        );
        assert.ok(
            (toolRegistry.get("mcp-on", codeEvalToolName)?.definition.description.length ?? 0) <=
                1024,
            "code_eval MCP tool description must stay within OpenAI 1024-char limit",
        );
        assert.equal(toolRegistry.get("mcp-off", codeEvalToolName), undefined);

        // 1. Describe mode exposes all installed & enabled code object extensions (install = trust)
        const described = (await enabled.toolRuntime.api.call(
            "mcp-on",
            codeEvalToolName,
            { describe: "" },
            {
                ctxId: "ctx-1",
                source: "mcp",
                workspace: "/repo",
            },
        )) as { dts: string; mode: string; namespaces: string[] };
        assert.equal(described.mode, "describe");
        assert.deepEqual(described.namespaces, ["secret", "skill"]);
        assert.match(described.dts, /readonly skill:/u);
        assert.match(described.dts, /readonly secret:/u);

        await assert.rejects(
            enabled.toolRuntime.api.call(
                "mcp-on",
                codeEvalToolName,
                {
                    source: 'console.log("started"); console.warn("step 2"); throw new Error("failed")',
                },
                { ctxId: "ctx-1", source: "mcp", workspace: "/repo" },
            ),
            (error: Error & { details: { logs: { text: string }[] } }) => {
                assert.match(error.message, /failed/u);
                assert.deepEqual(
                    error.details.logs.map((log) => log.text),
                    ["started", "step 2"],
                );
                return true;
            },
        );

        // 2. Eval mode runs with model principal and can invoke installed extensions
        const evaluated = (await enabled.toolRuntime.api.call(
            "mcp-on",
            codeEvalToolName,
            { source: "await devshell.skill.list()" },
            {
                ctxId: "ctx-1",
                source: "mcp",
                workspace: "/repo",
            },
        )) as { hasValue: boolean; mode: string; value: JsonValue };
        assert.equal(evaluated.mode, "eval");
        assert.equal(evaluated.hasValue, true);
        assert.deepEqual(evaluated.value, { from: "skill" });
        assert.equal(allowedCalls.length, 1);

        // 3. Unknown namespace is still rejected inside eval
        await assert.rejects(
            enabled.toolRuntime.api.call(
                "mcp-on",
                codeEvalToolName,
                { source: "await devshell.nonexistent.scan()" },
                {
                    ctxId: "ctx-1",
                    source: "mcp",
                    workspace: "/repo",
                },
            ),
            /Unknown namespace on devshell: nonexistent/u,
        );
    } finally {
        uninstall();
        unbind();
    }
});

test("ToolCallCodeObjectProvider forwards caller ctxId through tool.callStream ingress", async () => {
    const receivedContexts: Array<{ ctxId?: string; toolName: string; workspace?: string }> = [];
    const ingressHost = createToolIngressHost({
        call: async (_instance, toolName, _input, context) => {
            receivedContexts.push({
                ...(context.ctxId === undefined ? {} : { ctxId: context.ctxId }),
                toolName,
                ...(context.workspace === undefined ? {} : { workspace: context.workspace }),
            });
            return { files: [{ content: "ok", path: "a.txt" }] };
        },
    });
    const callStreamHandler = ingressHost.ports[0]!.streams!.find(
        (entry) => entry.name === "callStream",
    )!;
    const endpoint = new Endpoint({ host: "control-code" });
    endpoint.connect = async (host, port) => endpoint.bind(`client-${port}`).connect(host, port);
    const callPort = endpoint.bind("tool", "local");
    const streams = new Stream(callPort);
    streams.onOpen(async (stream, name, payload) => {
        assert.equal(name, "callStream");
        await callStreamHandler.handle(
            stream,
            { id: "req-stream-1", name, payload: payload as JsonValue },
            {
                afterReply: () => undefined,
                connectionId: "conn-1",
                host: "local",
                peer: "cli",
                requestId: "req-stream-1",
                signal: new AbortController().signal,
                sourceHost: "control-code",
            },
        );
    });
    try {
        const toolRegistry = createToolCallRegistry();
        toolRegistry.register("local", [fileTool("file_read")]);
        const provider = new ToolCallCodeObjectProvider({
            endpoint,
            toolRegistry,
        });
        const code = new CodeService({ providers: [provider] });
        const evaluated = await code.eval(
            {
                source: 'await devshell.file.read({ files: [{ path: "a.txt", view: "raw" }] })',
            },
            {
                principal: {
                    audience: "model",
                    ctxId: "ctx-shared-42",
                    instance: "local",
                    localOwner: false,
                    requestId: "req-1",
                    workspace: "/repo",
                },
            },
        );
        assert.equal(evaluated.hasValue, true);
        assert.deepEqual(receivedContexts, [
            {
                ctxId: "ctx-shared-42",
                toolName: "file_read",
                workspace: "/repo",
            },
        ]);
    } finally {
        streams.close();
        endpoint.close();
    }
});

test("installCodeTools forwards toolCtxId for cli callers without passing synthetic peer host as Control ctxId", async () => {
    const receivedContexts: Array<{
        ctxId?: string;
        toolCtxId?: string;
        toolName?: string;
    }> = [];
    const ingressHost = createToolIngressHost({
        call: async (_instance, toolName, _input, context) => {
            receivedContexts.push({
                ...(context.ctxId === undefined ? {} : { ctxId: context.ctxId }),
                toolName,
            });
            return { files: [{ content: "ok", path: "a.txt" }] };
        },
    });
    const callStreamHandler = ingressHost.ports[0]!.streams!.find(
        (entry) => entry.name === "callStream",
    )!;
    const endpoint = new Endpoint({ host: "control-code" });
    endpoint.connect = async (host, port) => endpoint.bind(`client-${port}`).connect(host, port);
    const callPort = endpoint.bind("tool", "local");
    const streams = new Stream(callPort);
    streams.onOpen(async (stream, name, payload) => {
        await callStreamHandler.handle(
            stream,
            { id: "req-stream-cli-1", name, payload: payload as JsonValue },
            {
                afterReply: () => undefined,
                connectionId: "conn-cli-1",
                host: "local",
                peer: "cli",
                requestId: "req-stream-cli-1",
                signal: new AbortController().signal,
                sourceHost: "control-code",
            },
        );
    });

    const spyProvider: CodeObjectProvider = {
        describe: () => [
            {
                extensionId: "probe",
                id: "probe",
                methods: [
                    {
                        audiences: ["model"],
                        inputSchema: { type: "object" },
                        name: "check",
                        summary: "Inspect invocation context.",
                    },
                ],
                scopeLevel: "control",
                summary: "Probe provider.",
            },
        ],
        describeGlobal: () =>
            spyProvider.describe({ audience: "native", localOwner: true, requestId: "global" }),
        owns: (id) => id === "probe",
        invoke: async (_objectId, _method, _input, context) => {
            receivedContexts.push({
                ...(context.ctxId === undefined ? {} : { ctxId: context.ctxId }),
                ...(context.toolCtxId === undefined ? {} : { toolCtxId: context.toolCtxId }),
            });
            return { ok: true };
        },
    };

    const enabled = fakeInstance("local", true, ["probe"]);
    const instances = new InstanceRegistry([enabled as never]);
    const changes = new ObjectRegistry();
    const toolRegistry = createToolCallRegistry();
    const unbind = toolRegistry.bind({
        changes,
        instances: {
            list: () => instances.list() as never,
            onAdding: (install) => instances.onAdding(install as never),
        },
    });
    toolRegistry.register("local", [fileTool("file_read")]);
    const workerProvider = new ToolCallCodeObjectProvider({
        endpoint,
        toolRegistry,
    });
    const code = new CodeService({ providers: [spyProvider, workerProvider] });
    const uninstall = installCodeTools(code, instances, changes, toolRegistry);
    try {
        const evaluated = (await enabled.toolRuntime.api.call(
            "local",
            codeEvalToolName,
            {
                source: [
                    "await devshell.probe.check();",
                    'await devshell.file.read({ files: [{ path: "a.txt", view: "raw" }] });',
                ].join("\n"),
            },
            {
                ctxId: "peer-standalone-pi",
                source: "cli",
                workspace: "/repo",
            },
        )) as { mode: string };
        assert.equal(evaluated.mode, "eval");
        assert.deepEqual(receivedContexts, [
            { toolCtxId: "peer-standalone-pi" },
            { ctxId: "peer-standalone-pi", toolName: "file_read" },
        ]);
    } finally {
        uninstall();
        unbind();
        streams.close();
        endpoint.close();
    }
});

test("code_eval accepts strict-mode nullable and empty-placeholder arguments", async () => {
    const provider: CodeObjectProvider = {
        describe: () => [
            {
                extensionId: "skill",
                id: "skill",
                methods: [
                    {
                        audiences: ["native", "model"],
                        inputSchema: { type: "object" },
                        name: "list",
                        summary: "List skills.",
                    },
                ],
                scopeLevel: "control",
                summary: "Skill catalog.",
            },
        ],
        describeGlobal: () =>
            provider.describe({ audience: "native", localOwner: true, requestId: "global" }),
        owns: (id) => id === "skill",
        invoke: async () => ({ ok: true }),
    };
    const code = new CodeService({ providers: [provider] });
    const enabled = fakeInstance("mcp-on", true, ["skill"]);
    const instances = new InstanceRegistry([enabled as never]);
    const changes = new ObjectRegistry();
    const toolRegistry = createToolCallRegistry();
    const unbind = toolRegistry.bind({
        changes,
        instances: {
            list: () => instances.list() as never,
            onAdding: (install) => instances.onAdding(install as never),
        },
    });
    const uninstall = installCodeTools(code, instances, changes, toolRegistry);
    const ctx = { ctxId: "ctx-strict", source: "cli" as const, workspace: "/repo" };
    try {
        const schema = toolRegistry.get("mcp-on", codeEvalToolName)?.definition.inputSchema as {
            properties: Record<string, { type?: unknown }>;
        };
        assert.deepEqual(schema.properties.describe?.type, ["string", "null"]);
        assert.deepEqual(schema.properties.filter?.type, ["string", "null"]);
        assert.deepEqual(schema.properties.source?.type, ["string", "null"]);
        assert.deepEqual(schema.properties.timeoutMs?.type, ["integer", "null"]);

        // Strict-mode eval with null placeholders
        const evalWithNulls = (await enabled.toolRuntime.api.call(
            "mcp-on",
            codeEvalToolName,
            {
                describe: null,
                filter: null,
                source: "await devshell.skill.list()",
                timeoutMs: null,
            },
            ctx,
        )) as { mode: string; value: JsonValue };
        assert.equal(evalWithNulls.mode, "eval");
        assert.deepEqual(evalWithNulls.value, { ok: true });

        // Strict-mode eval with empty-string placeholders
        const evalWithEmpties = (await enabled.toolRuntime.api.call(
            "mcp-on",
            codeEvalToolName,
            { describe: "", filter: "", source: "await devshell.skill.list()", timeoutMs: 120_000 },
            ctx,
        )) as { mode: string; value: JsonValue };
        assert.equal(evalWithEmpties.mode, "eval");
        assert.deepEqual(evalWithEmpties.value, { ok: true });

        // Strict-mode describe with empty-string or null source
        const descWithEmptySource = (await enabled.toolRuntime.api.call(
            "mcp-on",
            codeEvalToolName,
            { describe: "skill", filter: "", source: "", timeoutMs: 120_000 },
            ctx,
        )) as { dts: string; mode: string };
        assert.equal(descWithEmptySource.mode, "describe");
        assert.match(descWithEmptySource.dts, /list/u);

        const descOverviewWithNulls = (await enabled.toolRuntime.api.call(
            "mcp-on",
            codeEvalToolName,
            { describe: "", filter: null, source: null, timeoutMs: null },
            ctx,
        )) as { mode: string; namespaces: string[] };
        assert.equal(descOverviewWithNulls.mode, "describe");
        assert.deepEqual(descOverviewWithNulls.namespaces, ["skill"]);

        // Still rejects genuine conflicts and missing/empty inputs
        await assert.rejects(
            enabled.toolRuntime.api.call(
                "mcp-on",
                codeEvalToolName,
                { describe: "skill", source: "1 + 1" },
                ctx,
            ),
            /requires exactly one of "source" or "describe"/u,
        );
        await assert.rejects(
            enabled.toolRuntime.api.call(
                "mcp-on",
                codeEvalToolName,
                { describe: null, source: null },
                ctx,
            ),
            /requires exactly one of "source" or "describe"/u,
        );
        await assert.rejects(
            enabled.toolRuntime.api.call("mcp-on", codeEvalToolName, { source: "   " }, ctx),
            /source must be a non-empty string/u,
        );
    } finally {
        uninstall();
        unbind();
    }
});

test("installCodeTools derives autoRemote authoritatively from the Context record", async () => {
    const seenAutoRemote: Array<boolean | undefined> = [];
    const provider: CodeObjectProvider = {
        describe: () => [
            {
                id: "probe",
                methods: [
                    {
                        audiences: ["model"],
                        inputSchema: { type: "object" },
                        name: "check",
                        summary: "Record autoRemote flag.",
                    },
                ],
                scopeLevel: "control",
                summary: "Probe.",
            },
        ],
        describeGlobal: () =>
            provider.describe({ audience: "native", localOwner: true, requestId: "global" }),
        owns: (id) => id === "probe",
        invoke: async (_obj, _method, _input, ctx) => {
            seenAutoRemote.push(ctx.autoRemote);
            return { autoRemote: ctx.autoRemote === true };
        },
    };
    const code = new CodeService({ providers: [provider] });
    const enabled = fakeInstance("mcp-on", true, []);
    const instances = new InstanceRegistry([enabled as never]);
    const changes = new ObjectRegistry();
    const toolRegistry = createToolCallRegistry();
    const unbind = toolRegistry.bind({
        changes,
        instances: {
            list: () => instances.list() as never,
            onAdding: (install) => instances.onAdding(install as never),
        },
    });
    const fakeContexts = {
        registry: {
            validateForInstance: async (ctxId: string) => ({
                ...(ctxId === "ctx-auto" ? { autoRemote: true } : {}),
                createdAt: "2026-12-01T00:00:00.000Z",
                ctxId,
                environments: [{ instance: "mcp-on", workspace: "/repo" }],
                expiresAt: "2026-12-02T00:00:00.000Z",
                lastAccessedAt: "2026-12-01T00:00:00.000Z",
                principal: "local",
                status: "active" as const,
            }),
        },
    };
    const uninstall = installCodeTools(
        code,
        instances,
        changes,
        toolRegistry,
        fakeContexts as never,
    );
    try {
        // Auto Context enables autoRemote even when caller omits autoRemote on ToolCallContext
        await enabled.toolRuntime.api.call(
            "mcp-on",
            codeEvalToolName,
            { source: "await devshell.probe.check()" },
            { ctxId: "ctx-auto", source: "mcp", workspace: "/repo" },
        );
        // Manual Context overrides any caller-supplied autoRemote: true hint
        await enabled.toolRuntime.api.call(
            "mcp-on",
            codeEvalToolName,
            { source: "await devshell.probe.check()" },
            {
                autoRemote: true,
                ctxId: "ctx-manual",
                source: "mcp",
                workspace: "/repo",
            },
        );
        assert.deepEqual(seenAutoRemote, [true, undefined]);
    } finally {
        uninstall();
        unbind();
    }
});

function fileTool(name: string): ToolDefinition {
    return {
        name,
        group: "file",
        description: name,
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
    };
}

test("worker discovery uses only the bound instance's registered tools, including empty catalogs", async () => {
    const endpoint = new Endpoint({ host: "catalog-test" });
    const toolRegistry = createToolCallRegistry();
    toolRegistry.register("alpha", [fileTool("file_read")]);
    toolRegistry.register("beta", [fileTool("file_grep")]);
    const provider = new ToolCallCodeObjectProvider({ endpoint, toolRegistry });
    const instanceDescriptors = [
        {
            id: "instance",
            callable: true,
            scopeLevel: "control" as const,
            methods: [],
            summary: "Instances",
        },
    ];
    const code = new CodeService({
        providers: [
            provider,
            {
                describe: () => instanceDescriptors,
                describeGlobal: () => instanceDescriptors,
                owns: (id) => id === "instance",
                invoke: async () => undefined,
            },
        ],
    });
    const principal = { audience: "native" as const, localOwner: true, requestId: "catalog" };
    try {
        const result = await code.eval(
            {
                instance: "alpha",
                workspace: "/a",
                source: `const b = devshell.instance({name:"beta",workspace:"/b"});
                return [Object.keys(b.file), b.file.help(), Object.keys(devshell.file)];`,
            },
            { principal },
        );
        assert.deepEqual(result.value, [
            ["grep", "help"],
            code.describe({ instance: "beta", target: "file" }, principal).dts,
            ["read", "help"],
        ]);
        assert.deepEqual(code.describe({ instance: "empty" }, principal).namespaces, ["instance"]);
        assert.deepEqual(code.describe({}, principal).namespaces, ["instance"]);
        assert.deepEqual(code.describe({ instance: "beta" }, principal).namespaces, [
            "file",
            "instance",
        ]);
        await assert.rejects(
            code.eval(
                {
                    instance: "alpha",
                    workspace: "/a",
                    source: 'devshell.instance({name:"beta",workspace:"/b"}).file.read()',
                },
                { principal },
            ),
            /Unknown method: devshell.file.read/u,
        );
    } finally {
        endpoint.close();
    }
});

test("code_eval grammar tracks worker and extension changes without instance events", async () => {
    const endpoint = new Endpoint({ host: "grammar-test" });
    const toolRegistry = createToolCallRegistry();
    const local = fakeInstance("local", true, []);
    const instances = new InstanceRegistry([local as never]);
    const changes = new ObjectRegistry();
    const extensions = new ObjectRegistry();
    const code = new CodeService({
        providers: [new ToolCallCodeObjectProvider({ endpoint, toolRegistry })],
    });
    const unbind = toolRegistry.bind({ changes, instances });
    const uninstall = installCodeTools(
        code,
        instances,
        changes,
        toolRegistry,
        undefined,
        extensions,
    );
    const grammar = () => {
        const published = local.toolDefinitions
            .list()
            .find((tool) => tool.name === codeEvalToolName);
        assert.deepEqual(published, toolRegistry.get("local", codeEvalToolName)?.definition);
        const meta = published!._meta as {
            devshell: { code: { openaiLarkGrammar: string } };
        };
        return meta.devshell.code.openaiLarkGrammar;
    };
    try {
        assert.doesNotMatch(grammar(), /"file"/u);
        const worker = local.toolDefinitions.register([fileTool("file_read")]);
        await Promise.resolve();
        assert.match(grammar(), /"file".*"read"/u);
        worker.replace([fileTool("file_grep")]);
        await Promise.resolve();
        assert.match(grammar(), /"file".*"grep"/u);
        // Global Lark CFG is monotonic with respect to worker disconnects/replacements:
        // previously observed worker definitions stay in the static syntax grammar.
        const grammarBeforeDisconnect = grammar();
        worker.dispose();
        await Promise.resolve();
        assert.equal(grammar(), grammarBeforeDisconnect);

        const browserDescriptors = [
            {
                id: "browser",
                callable: true,
                scopeLevel: "instance" as const,
                methods: [],
                summary: "Browser",
            },
        ];
        const remove = code.registerProvider({
            describe: () => browserDescriptors,
            describeGlobal: () => browserDescriptors,
            owns: (id) => id === "browser",
            invoke: async () => undefined,
        });
        extensions.notify("extension", { extensionIds: ["browser"] }, "/extensions");
        assert.match(grammar(), /"browser"/u);
        remove();
        extensions.notify("extension", { extensionIds: ["browser"] }, "/extensions");
        assert.doesNotMatch(grammar(), /"browser"/u);
    } finally {
        uninstall();
        unbind();
        local.toolRuntime.close();
        endpoint.close();
    }
    await Promise.resolve();
    assert.equal(toolRegistry.get("local", codeEvalToolName), undefined);
});
