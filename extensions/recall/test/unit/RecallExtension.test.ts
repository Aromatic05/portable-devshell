import { projectCapabilityObjectToCli } from "@portable-devshell/extension/capability";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { parseExtensionManifest, type ExtensionContext } from "@portable-devshell/extension";
import type {
    CliModelCommandInvocationContext,
    CliNativeCommandInvocationContext,
} from "@portable-devshell/extension/cli";
import type { CodeObjectInvocationContext } from "@portable-devshell/extension/code";
import type {
    ToolCallHistoryQuery,
    ToolCallHistoryRecord,
} from "@portable-devshell/extension/toolcall";

import {
    createRecallCapabilityBinding,
    recallCapability,
    recallCapabilityDescriptor,
} from "../../src/builtin/RecallCapability.ts";
import { RecallService } from "../../src/builtin/RecallService.ts";
import { activate } from "../../src/builtin/index.ts";

interface HistoryQuery {
    instance: string;
    query?: ToolCallHistoryQuery;
}

test("Recall manifest declares only unified capability.objects and read-only capabilities", async () => {
    const raw = JSON.parse(
        await readFile(
            new URL("../../dist/builtin/devshell-extension.json", import.meta.url),
            "utf8",
        ),
    ) as { extensions: Record<string, unknown> };
    const manifest = parseExtensionManifest(raw);

    assert.equal(manifest.id, "recall");
    assert.equal(manifest.activation, "lazy");
    assert.deepEqual(manifest.capabilities, ["context.observe", "toolcall.history"]);
    assert.deepEqual(Object.keys(raw.extensions), ["capability.objects"]);
    assert.deepEqual(raw.extensions["capability.objects"], [recallCapabilityDescriptor]);
    assert.equal(recallCapabilityDescriptor.scopeLevel, "instance");
    assert.equal(recallCapabilityDescriptor.requiresWorkspace, true);

    const registered: string[] = [];
    activate(fakeContext([], (point, id) => registered.push(`${point.id}:${id}`)));
    assert.deepEqual(registered, ["capability.objects:recall"]);
});

test("Recall native CLI projection handles contexts, calls, relative workspace, and bounds", async () => {
    const queries: HistoryQuery[] = [];
    const cli = projectCapabilityObjectToCli(
        recallCapability.descriptor,
        createRecallCapabilityBinding(new RecallService(fakeContext(queries))),
        "native",
    );
    const nativeCtx: CliNativeCommandInvocationContext = {
        localOwner: true,
        requestId: "req-native",
        signal: new AbortController().signal,
        workingDirectory: "/repo",
    };

    const calls = await cli(
        [
            "calls",
            "child",
            "--instance",
            "local",
            "--ctx",
            "ctx-current",
            "--tool",
            "bash_run",
            "--status",
            "completed",
            "--before",
            "call-prev",
            "--limit",
            "2",
            "--full",
        ],
        nativeCtx,
    );
    assert.equal(calls.kind, "json");
    assert.deepEqual(queries, [
        {
            instance: "local",
            query: {
                before: "call-prev",
                ctxId: "ctx-current",
                includeInput: true,
                includeOutput: true,
                limit: 2,
                maxBytes: 8 * 1024 * 1024,
                status: "completed",
                toolName: "bash_run",
                workspace: "/repo/child",
            },
        },
    ]);

    queries.length = 0;
    const contexts = await cli(["contexts", "/repo", "--limit", "1"], nativeCtx);
    assert.equal(contexts.kind, "json");
    assert.equal((contexts.value as { contexts: unknown[] }).contexts.length, 1);
    assert.deepEqual(
        queries.filter((q) => q.query?.before === undefined).map((q) => q.instance),
        ["local", "other", "broken"],
    );

    const help = await cli(["--help"], nativeCtx);
    assert.equal(help.kind, "text");
    assert.match(help.text, /\[@<instance>\] recall <command>/u);
    assert.match(help.text, /\bcontexts\b/u);
    assert.match(help.text, /\bcalls\b/u);

    await assert.rejects(
        async () => await cli(["calls", "--limit", "1001"], nativeCtx),
        /<= 1000/u,
    );
    await assert.rejects(
        async () => await cli(["calls", "--status", "bogus"], nativeCtx),
        /allowed values/u,
    );
});

test("Recall model CLI and Code Mode enforce bound workspace and instance", async () => {
    const queries: HistoryQuery[] = [];
    const binding = createRecallCapabilityBinding(new RecallService(fakeContext(queries)));
    const modelCli = projectCapabilityObjectToCli(recallCapability.descriptor, binding, "model");
    const modelCliCtx: CliModelCommandInvocationContext = {
        context: {
            async instanceReference() {
                return undefined;
            },
        },
        ctxId: "ctx-current",
        instance: "local",
        requestId: "req-model",
        signal: new AbortController().signal,
        workspace: "/repo",
    };

    const cliResult = await modelCli(
        ["calls", "/other", "--instance", "other", "--limit", "5"],
        modelCliCtx,
    );
    assert.equal(cliResult.kind, "json");
    assert.deepEqual(queries, [
        {
            instance: "local",
            query: {
                includeInput: false,
                includeOutput: false,
                limit: 5,
                maxBytes: 8 * 1024 * 1024,
                workspace: "/repo",
            },
        },
    ]);

    queries.length = 0;
    const modelCodeCtx: CodeObjectInvocationContext = {
        audience: "model",
        ctxId: "ctx-current",
        instance: "local",
        localOwner: false,
        parentCallId: "code-1",
        requestId: "req-code-model",
        signal: new AbortController().signal,
        workspace: "/repo",
    };
    const modelContexts = (await binding.invoke(
        "contexts",
        { instance: "other", workspace: "/other" },
        modelCodeCtx,
    )) as {
        contexts: Array<{ ctxId: string; instances: string[] }>;
        issues: unknown[];
        workspace: string;
    };
    assert.equal(modelContexts.workspace, "/repo");
    assert.deepEqual(modelContexts.issues, []);
    assert.deepEqual(
        modelContexts.contexts.map((c) => c.instances),
        [["local"]],
    );
    assert.deepEqual([...new Set(queries.map((q) => q.instance))], ["local"]);

    queries.length = 0;
    const nativeCodeCtx: CodeObjectInvocationContext = {
        audience: "native",
        localOwner: true,
        parentCallId: "code-2",
        requestId: "req-code-native",
        signal: new AbortController().signal,
    };
    const nativeCalls = (await binding.invoke(
        "calls",
        { instance: "other", limit: 1, toolName: "file_read", workspace: "/repo" },
        nativeCodeCtx,
    )) as unknown as { calls: ToolCallHistoryRecord[]; workspace: string };
    assert.deepEqual(
        nativeCalls.calls.map((c) => c.callId),
        ["call-history"],
    );
    assert.deepEqual(
        queries.map((q) => q.instance),
        ["other"],
    );

    queries.length = 0;
    const pagedCalls = (await binding.invoke(
        "calls",
        {
            before: "call-cursor",
            instance: "other",
            limit: 1,
            toolName: "file_read",
            workspace: "/repo",
        },
        nativeCodeCtx,
    )) as unknown as { calls: ToolCallHistoryRecord[]; workspace: string };
    assert.deepEqual(
        (queries as readonly HistoryQuery[]).map((q) => ({
            before: q.query?.before,
            instance: q.instance,
        })),
        [{ before: "call-cursor", instance: "other" }],
    );
    assert.deepEqual(pagedCalls.calls, []);
});

function fakeContext(
    queries: HistoryQuery[],
    onRegister?: (point: { readonly id: string }, id: string) => void,
): ExtensionContext {
    return {
        capabilities: {
            contextObserve: {
                async list(query) {
                    assert.equal(query?.workspace, "/repo");
                    return [
                        {
                            createdAt: "2026-10-01T00:00:00.000Z",
                            ctxId: "ctx-current",
                            environments: [{ instance: "local", workspace: "/repo" }],
                            expiresAt: "2026-10-03T00:00:00.000Z",
                            lastAccessedAt: "2026-10-02T09:00:00.000Z",
                            status: "active",
                        },
                    ];
                },
            },
            toolCallHistory: {
                async listInstances() {
                    return ["local", "other", "broken"];
                },
                async read(instance, query) {
                    queries.push({ instance, query });
                    if (instance === "broken") throw new Error("history unavailable");
                    if (query?.workspace === "/repo/child" || query?.before !== undefined)
                        return [];
                    return [
                        instance === "local"
                            ? callRecord(
                                  "call-current",
                                  "ctx-current",
                                  "local",
                                  "bash_run",
                                  "2026-10-02T09:30:00.000Z",
                              )
                            : callRecord(
                                  "call-history",
                                  "ctx-history",
                                  "other",
                                  "file_read",
                                  "2026-10-02T10:00:00.000Z",
                              ),
                    ];
                },
            },
        },
        generation: "test-generation",
        id: "recall",
        logger: { debug() {}, error() {}, info() {}, warn() {} },
        paths: {
            codeDirectory: "/code",
            dataDirectory: "/data",
            runtimeDirectory: "/runtime",
            stateDirectory: "/state",
        },
        register(point, id) {
            onRegister?.(point, id);
        },
        version: "0.1.0",
    };
}

function callRecord(
    callId: string,
    ctxId: string,
    instance: string,
    toolName: string,
    startedAt: string,
): ToolCallHistoryRecord {
    return {
        callId,
        ctxId,
        inputSummary: "{}",
        instance,
        source: "mcp",
        startedAt,
        status: "completed",
        toolName,
        workspace: "/repo",
    };
}
