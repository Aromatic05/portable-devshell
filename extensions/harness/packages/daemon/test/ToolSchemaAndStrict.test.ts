import { describe, it } from "node:test";

import { BridgeToolSurface } from "@portable-devshell/harness-bridge-devshell";
import type { JsonObject } from "@portable-devshell/harness-contracts";

import {
    AGENT_INSPECT_TOOL,
    AGENT_INTERACT_TOOL,
    AGENT_SPAWN_TOOL,
    BOARD_TOOL,
    CHANNEL_TOOL,
    ensureClosedObjectSchemas,
    EVENT_WAIT_TOOL,
    MEMORY_TOOL,
    TOOL_CALL_DESCRIPTOR,
    TOOL_CALL_NAME,
    TOOL_SEARCH_NAME,
    TRIGGER_MANAGE_TOOL,
    UI_RENDER_TOOL,
} from "../src/index.js";

import { createDaemonHarness, deq, eq, match, mkScope, ok } from "./DaemonTestSupport.js";

describe("Core ds_* direct exposure, closed schemas, and deferred-proxy self-healing", () => {
    it("exposes core ds_* tools directly in local-hybrid + acp (deferred-proxy) while keeping secondary tools deferred", async (t) => {
        const h = await createDaemonHarness(t);
        const proj = await h.mkProj("AcpDirectProj");
        const th = await h.mkThread(proj);

        const taskManageSchema: JsonObject = {
            type: "object",
            additionalProperties: false,
            required: ["command"],
            properties: {
                command: { type: "string", enum: ["list", "create", "close"] },
                cwd: { type: "string" },
                name: { type: "string" },
                task: { type: "string" },
            },
        };
        const bashRunSchema: JsonObject = {
            type: "object",
            additionalProperties: false,
            required: ["command"],
            properties: {
                command: { type: "string" },
                cwd: { type: "string" },
            },
        };
        const surface = new BridgeToolSurface({
            executionMode: "local-hybrid",
            includeInstanceList: true,
            session: {
                instance: "local",
                workspace: "/tmp/ws",
                remoteManagement: false,
                tools: [
                    {
                        name: "ds_bash_run",
                        devshellName: "bash_run",
                        description: "Run bash command",
                        inputSchema: bashRunSchema,
                        supportsRemote: true,
                    },
                    {
                        name: "ds_file_read",
                        devshellName: "file_read",
                        description: "Read files",
                        inputSchema: {
                            type: "object",
                            additionalProperties: false,
                            properties: { path: { type: "string" } },
                        },
                        supportsRemote: true,
                    },
                    {
                        name: "ds_file_edit",
                        devshellName: "file_edit",
                        description: "Edit files",
                        inputSchema: {
                            type: "object",
                            additionalProperties: false,
                            required: ["changes"],
                            properties: { changes: { type: "string" } },
                        },
                        supportsRemote: true,
                    },
                    {
                        name: "ds_file_glob",
                        devshellName: "file_glob",
                        description: "Glob files",
                        inputSchema: {
                            type: "object",
                            additionalProperties: false,
                            properties: { patterns: { type: "array", items: { type: "string" } } },
                        },
                        supportsRemote: true,
                    },
                    {
                        name: "ds_file_grep",
                        devshellName: "file_grep",
                        description: "Search files",
                        inputSchema: {
                            type: "object",
                            additionalProperties: false,
                            properties: { pattern: { type: "string" } },
                        },
                        supportsRemote: true,
                    },
                    {
                        name: "ds_task_manage",
                        devshellName: "task_manage",
                        description: "Manage tasks",
                        inputSchema: taskManageSchema,
                        supportsRemote: true,
                    },
                    {
                        name: "ds_task_input",
                        devshellName: "task_input",
                        description: "Poll or write task input",
                        inputSchema: {
                            type: "object",
                            additionalProperties: false,
                            required: ["task"],
                            properties: { task: { type: "string" } },
                        },
                        supportsRemote: true,
                    },
                    {
                        name: "ds_task_inspect",
                        devshellName: "task_inspect",
                        description: "Inspect PTY screen",
                        inputSchema: {
                            type: "object",
                            additionalProperties: false,
                            required: ["task"],
                            properties: { task: { type: "string" } },
                        },
                        supportsRemote: true,
                    },
                    {
                        name: "ds_code_eval",
                        devshellName: "code_eval",
                        description: "Evaluate JS in QuickJS",
                        inputSchema: {
                            type: "object",
                            additionalProperties: false,
                            properties: { source: { type: "string" } },
                        },
                        supportsRemote: false,
                    },
                ],
                callTool: async (req) => {
                    if (req.toolName === "ds_task_inspect") {
                        const rec =
                            typeof req.input === "object" &&
                            req.input !== null &&
                            !Array.isArray(req.input)
                                ? req.input
                                : {};
                        if (typeof rec.task !== "string" || !rec.task) {
                            return {
                                text: 'tool.invalidArguments: missing required field "task"',
                                isError: true,
                                structured: {
                                    code: "tool.invalidArguments",
                                    message: 'missing required field "task"',
                                },
                            };
                        }
                    }
                    return { text: `ok:${req.toolName}` };
                },
                rebindWorkspace: async (ws) => ws,
                close: async () => undefined,
            },
        });

        const { scope } = mkScope(h.orch, th, proj, {
            driverKind: "acp",
            executionMode: "local-hybrid",
            exposureMode: "deferred-proxy",
            approvalProfile: "full-auto",
            toolSurface: surface,
        });

        const directTools = h.orch.bridge.listToolsForScope(scope);
        const directNames = directTools.map((tool) => tool.name);

        for (const core of [
            "ds_bash_run",
            "ds_file_read",
            "ds_file_edit",
            "ds_file_glob",
            "ds_file_grep",
            "ds_task_manage",
            "ds_task_input",
            "ds_instance_list",
            "agent_inspect",
            "agent_interact",
            "agent_spawn",
            "ui_render",
            TOOL_SEARCH_NAME,
            TOOL_CALL_NAME,
        ]) {
            ok(directNames.includes(core), `expected ${core} to be exposed directly in acp mode`);
        }

        for (const deferred of [
            "ds_task_inspect",
            "ds_code_eval",
            "memory",
            "board",
            "event_wait",
            "trigger_manage",
            "channel",
        ]) {
            ok(!directNames.includes(deferred), `expected ${deferred} to remain deferred`);
        }

        // Verify direct core tools keep their full JSON schemas with additionalProperties: false
        const taskManage = directTools.find((tool) => tool.name === "ds_task_manage");
        deq(taskManage?.inputSchema, taskManageSchema);
        const bashRun = directTools.find((tool) => tool.name === "ds_bash_run");
        deq(bashRun?.inputSchema, bashRunSchema);

        const sig = new AbortController().signal;

        // tool_search("*") returns explicit notice + compact top-level param hints
        const catalogRes = await h.orch.bridge.callToolForScope(
            scope,
            TOOL_SEARCH_NAME,
            { query: "*" },
            sig,
        );
        eq(catalogRes.isError, undefined);
        const catalog = JSON.parse(catalogRes.output) as {
            notice?: string;
            tools: Array<{ name: string; params?: string; inputSchema?: unknown }>;
        };
        ok(typeof catalog.notice === "string" && catalog.notice.length > 0);
        match(catalog.notice, /tool_search\("<exact_tool_name>"\)/u);
        match(catalog.notice, /inputSchema/u);
        const memEntry = catalog.tools.find((entry) => entry.name === "memory");
        ok(memEntry);
        eq(memEntry.inputSchema, undefined);
        ok(typeof memEntry.params === "string" && memEntry.params.startsWith("action"));

        // tool_call invalid arguments on DevShell tool (tool.invalidArguments) appends compact inputSchema
        const dsInvalid = await h.orch.bridge.callToolForScope(
            scope,
            TOOL_CALL_NAME,
            { name: "ds_task_inspect", arguments: { wrongKey: "1" } },
            sig,
        );
        eq(dsInvalid.isError, true);
        match(dsInvalid.output, /tool\.invalidArguments/u);
        match(dsInvalid.output, /Expected inputSchema for "ds_task_inspect":/u);
        match(dsInvalid.output, /"required":\["task"\]/u);

        // tool_call invalid arguments on Harness bridge tool (memory) appends compact inputSchema
        const memInvalid = await h.orch.bridge.callToolForScope(
            scope,
            TOOL_CALL_NAME,
            { name: "memory", arguments: { action: "bogus" } },
            sig,
        );
        eq(memInvalid.isError, true);
        match(memInvalid.output, /Expected inputSchema for "memory":/u);
        match(memInvalid.output, /"additionalProperties":false/u);

        // Non-validation errors (e.g. plan mode denial) do NOT append inputSchema
        await h.run({ type: "thread.update", threadId: th.threadId, approvalProfile: "plan" });
        const planScope = { ...scope, approvalProfile: "plan" as const };
        const denied = await h.orch.bridge.callToolForScope(
            planScope,
            TOOL_CALL_NAME,
            {
                name: "memory",
                arguments: {
                    action: "upsert",
                    scope: "project",
                    key: "k",
                    title: "T",
                    content: "C",
                },
            },
            sig,
        );
        eq(denied.isError, true);
        match(denied.output, /Plan mode is read-only/u);
        eq(denied.output.includes("Expected inputSchema"), false);
    });

    it("sets additionalProperties: false on closed Harness tool schemas while preserving open-ended object properties", () => {
        for (const desc of [
            MEMORY_TOOL,
            AGENT_INSPECT_TOOL,
            AGENT_SPAWN_TOOL,
            AGENT_INTERACT_TOOL,
            EVENT_WAIT_TOOL,
            TRIGGER_MANAGE_TOOL,
            CHANNEL_TOOL,
            BOARD_TOOL,
            UI_RENDER_TOOL,
            TOOL_CALL_DESCRIPTOR,
        ]) {
            const schema = desc.inputSchema as JsonObject;
            eq(
                schema.additionalProperties,
                false,
                `expected ${desc.name} top-level schema to set additionalProperties: false`,
            );
        }

        // Open-ended properties stay open ({ type: "object" } without additionalProperties: false)
        const toolCallProps = (TOOL_CALL_DESCRIPTOR.inputSchema as { properties: JsonObject })
            .properties;
        deq(toolCallProps.arguments, { type: "object" });

        const uiProps = (UI_RENDER_TOOL.inputSchema as { properties: Record<string, JsonObject> })
            .properties;
        eq(uiProps.state?.type, "object");
        eq(uiProps.state?.additionalProperties, undefined);
        eq(uiProps.root?.type, "object");
        eq(uiProps.root?.additionalProperties, undefined);

        // Nested MATCHER_SCHEMA inside event_wait also sets additionalProperties: false
        const eventProps = (
            EVENT_WAIT_TOOL.inputSchema as {
                properties: { events: { items: { additionalProperties?: unknown } } };
            }
        ).properties;
        eq(eventProps.events.items.additionalProperties, false);
    });

    it("applies additionalProperties: false to closed DevShell schemas in Harness while preserving open maps and freeform objects", () => {
        const compactedBash: JsonObject = {
            type: "object",
            required: ["command"],
            properties: {
                command: { type: "string" },
                env: {
                    type: "object",
                    additionalProperties: { type: ["string", "null"] },
                },
                meta: { type: "object" },
                files: {
                    type: "array",
                    items: {
                        type: "object",
                        required: ["path"],
                        properties: { path: { type: "string" } },
                    },
                },
            },
        };
        const closed = ensureClosedObjectSchemas(compactedBash) as {
            additionalProperties?: unknown;
            properties: {
                env: { additionalProperties?: unknown };
                meta: { additionalProperties?: unknown };
                files: { items: { additionalProperties?: unknown } };
            };
        };
        eq(closed.additionalProperties, false);
        deq(closed.properties.env.additionalProperties, { type: ["string", "null"] });
        eq(closed.properties.meta.additionalProperties, undefined);
        eq(closed.properties.files.items.additionalProperties, false);
    });
});
