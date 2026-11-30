import assert from "node:assert/strict";
import test from "node:test";

import {
    createToolCallRuntime,
    type JsonValue,
    type ToolDefinition,
} from "@portable-devshell/shared";

import type { CodeObjectProvider } from "../../../src/code/Api.js";
import { CodeService } from "../../../src/code/Service.js";
import { codeEvalToolName } from "../../../src/code/tool/Definition.js";
import { installCodeTools } from "../../../src/code/tool/Installer.js";
import { InstanceChangeHub } from "../../../src/instance/Change.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";
import { createToolCallRegistry } from "../../../src/toolcall/index.js";

function fakeInstance(name: string, mcpEnabled: boolean, modelExtensions: string[]) {
    const definitions: ToolDefinition[] = [];
    const toolRuntime = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async (request) => {
                if (request.execute === undefined)
                    throw new Error("no execute registered");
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
            register: (next: readonly ToolDefinition[]) => {
                const slot = [...next];
                definitions.push(...slot);
                return {
                    dispose: () => {
                        for (const item of slot) {
                            const idx = definitions.indexOf(item);
                            if (idx >= 0) definitions.splice(idx, 1);
                        }
                    },
                    replace: () => undefined,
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
    const changes = new InstanceChangeHub();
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
        assert.equal(toolRegistry.get("mcp-off", codeEvalToolName), undefined);

        // 1. Describe mode respects modelExtensions ACL (`skill` yes, `secret` no)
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
        assert.deepEqual(described.namespaces, ["skill"]);
        assert.match(described.dts, /readonly skill:/u);
        assert.doesNotMatch(described.dts, /secret/u);

        // 2. Eval mode runs with model principal and can invoke allowed extension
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

        // 3. Disallowed extension is blocked inside eval
        await assert.rejects(
            enabled.toolRuntime.api.call(
                "mcp-on",
                codeEvalToolName,
                { source: "await devshell.secret.scan()" },
                {
                    ctxId: "ctx-1",
                    source: "mcp",
                    workspace: "/repo",
                },
            ),
            /Unknown namespace on devshell: secret/u,
        );
    } finally {
        uninstall();
        unbind();
    }
});
