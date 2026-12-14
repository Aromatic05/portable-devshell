import assert from "node:assert/strict";
import test from "node:test";

import {
    statelessMcpContextId,
    type JsonValue,
    type ToolCallHookContext,
} from "@portable-devshell/shared";

import type { CodeExecutionPrincipal, CodePort } from "../../../src/code/Api.js";
import { installCodeTools } from "../../../src/code/tool/Installer.js";
import type { InstanceRegistry } from "../../../src/instance/Api.js";
import type { ToolCallRegistry } from "../../../src/toolcall/Api.js";

const demoInstance = "demo" as ToolCallHookContext["instance"];

function setupHarness(remoteAcl: readonly string[] = ["*"]) {
    const evalCalls: Array<{
        principal: CodeExecutionPrincipal;
        source: string;
    }> = [];
    const describeCalls: Array<{
        principal: CodeExecutionPrincipal;
        target?: string;
    }> = [];

    const code: CodePort = {
        describe(request, principal) {
            describeCalls.push({
                principal,
                ...(request.target === undefined
                    ? {}
                    : { target: request.target }),
            });
            return { dts: "declare const devshell: unknown;", namespaces: ["file"] };
        },
        async eval(request, options) {
            evalCalls.push({
                principal: options.principal,
                source: request.source,
            });
            return {
                hasValue: true,
                logs: [],
                meta: {
                    callId: options.principal.requestId,
                    durationMs: 1,
                    toolCalls: 0,
                    truncatedLogs: false,
                    truncatedValue: false,
                },
                value: "ok",
            };
        },
    };

    const instances = {
        get: (name: string) =>
            name === "demo"
                ? {
                      config: {
                          mcpEnabled: true,
                          modelExtensions: ["skill"],
                          name: "demo",
                          remoteAcl,
                      },
                  }
                : undefined,
        list: () => [
            {
                config: {
                    mcpEnabled: true,
                    modelExtensions: ["skill"],
                    name: "demo",
                    remoteAcl,
                },
            },
        ],
    } as unknown as InstanceRegistry;

    let executor:
        | ((
              callId: string,
              rawInput: JsonValue,
              value: { context: ToolCallHookContext },
              signal?: AbortSignal,
          ) => Promise<JsonValue>)
        | undefined;
    const hooks = {
        onCatalogChange: () => () => {},
        register: () => ({ dispose() {} }),
        registerExecute: (_name: string, fn: typeof executor) => {
            executor = fn;
            return () => {};
        },
    } as unknown as ToolCallRegistry;

    const dispose = installCodeTools(
        code,
        instances,
        { onChange: () => () => {} },
        hooks,
    );

    const invoke = async (
        payload: JsonValue,
        context: ToolCallHookContext,
    ): Promise<JsonValue> =>
        await executor!("call-1", payload, { context });

    return { describeCalls, dispose, evalCalls, invoke };
}

test("installCodeTools supports stateless describe without workspace and stateless eval with workspace", async () => {
    const harness = setupHarness(["*"]);
    try {
        const statelessCtx: ToolCallHookContext = {
            contextMode: "stateless",
            ctxId: statelessMcpContextId,
            instance: demoInstance,
            principal: "local",
            requestId: "req-stateless",
            source: "mcp",
        };

        // 1. describe works without workspace, clears control ctxId, enables autoRemote per ACL
        await harness.invoke({ describe: "file" }, statelessCtx);
        assert.equal(harness.describeCalls.length, 1);
        assert.equal(harness.describeCalls[0]!.principal.ctxId, undefined);
        assert.equal(
            harness.describeCalls[0]!.principal.toolCtxId,
            statelessMcpContextId,
        );
        assert.equal(harness.describeCalls[0]!.principal.audience, "model");
        assert.equal(harness.describeCalls[0]!.principal.localOwner, false);
        assert.equal(harness.describeCalls[0]!.principal.autoRemote, true);

        // 2. eval requires workspace in stateless mode
        await assert.rejects(
            () => harness.invoke({ source: "1 + 1" }, statelessCtx),
            /requires an absolute "workspace" path/u,
        );
        for (const badWorkspace of ["relative/path", "./app", "../app", "~/app", "/srv/app\0"]) {
            await assert.rejects(
                () =>
                    harness.invoke(
                        { source: "1 + 1", workspace: badWorkspace },
                        statelessCtx,
                    ),
                /must be an absolute path/u,
            );
        }

        // Windows absolute paths are also accepted for cross-platform Workers
        await harness.invoke(
            { source: "1 + 1", workspace: "C:\\Users\\dev\\repo" },
            statelessCtx,
        );
        assert.equal(harness.evalCalls.length, 1);
        assert.equal(
            harness.evalCalls[0]!.principal.workspace,
            "C:\\Users\\dev\\repo",
        );

        // 3. eval with workspace passes workspace on principal
        await harness.invoke(
            { source: "1 + 1", workspace: "/srv/app" },
            statelessCtx,
        );
        assert.equal(harness.evalCalls.length, 2);
        assert.equal(harness.evalCalls[1]!.principal.workspace, "/srv/app");
        assert.equal(harness.evalCalls[1]!.principal.ctxId, undefined);
        assert.equal(harness.evalCalls[1]!.principal.autoRemote, true);

        // 4. non-stateless mode still rejects workspace as unknown field
        await assert.rejects(
            () =>
                harness.invoke(
                    { source: "1 + 1", workspace: "/other/ws" },
                    {
                        contextMode: "explicit",
                        ctxId: "ctx-123",
                        instance: demoInstance,
                        principal: "local",
                        requestId: "req-explicit",
                        source: "mcp",
                        workspace: "/bound/ws",
                    },
                ),
            /unknown field "workspace"/u,
        );
    } finally {
        harness.dispose();
    }
});

test("installCodeTools disables stateless autoRemote when entry remoteAcl is empty", async () => {
    const harness = setupHarness([]);
    try {
        await harness.invoke(
            { source: "1 + 1", workspace: "/srv/app" },
            {
                contextMode: "stateless",
                ctxId: statelessMcpContextId,
                instance: demoInstance,
                principal: "local",
                requestId: "req-locked",
                source: "mcp",
            },
        );
        assert.equal(harness.evalCalls.length, 1);
        assert.equal(harness.evalCalls[0]!.principal.autoRemote, undefined);
    } finally {
        harness.dispose();
    }
});
