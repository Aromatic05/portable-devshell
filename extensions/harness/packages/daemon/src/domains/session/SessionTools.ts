import {
    UI_RENDER_INPUT_SCHEMA,
    compactObject,
    isUiSpecLike,
    type CapabilityBoundary,
    type InteractMode,
    type JsonObject,
    type JsonValue,
} from "@portable-devshell/harness-contracts";

import type { ToolRegistry } from "../../gateways/mcp/ToolRegistry.js";
import type { SessionDomain, SpawnSubagentInput } from "./SessionDomain.js";

const asRecord = (v: unknown): Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const strArr = (v: unknown): string[] | undefined => {
    if (!Array.isArray(v)) return undefined;
    return v
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim());
};

/**
 * Self-registers the 4 session-domain Always Direct tools into `ToolRegistry`:
 * `agent_inspect`, `agent_interact`, `agent_spawn`, `ui_render`.
 */
export function registerSessionTools(registry: ToolRegistry, session: SessionDomain): () => void {
    return registry.register({
        domain: "session",
        capabilityHint:
            "Inspect, spawn, and message subagent threads, or render structured UI cards in the conversation.",
        tools: [
            {
                name: "agent_inspect",
                description:
                    "Inspect the current thread, a sibling/child subagent, a frozen Era, or an authorized session by ID or path. Supports pagination, dialogue view, and host-managed read-only Markdown artifact export.",
                tier: "direct",
                readOnly: true,
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        target: {
                            type: "string",
                            description:
                                "Thread ID, relative path ('.', '..', 'main'), absolute thread path, frozen Era thread ID, or authorized 'session:<sessionId>'.",
                        },
                        includeItems: {
                            type: "boolean",
                            description:
                                "Include transcript items inline (subject to maxChars). Defaults to false.",
                        },
                        view: {
                            type: "string",
                            enum: ["all", "dialogue"],
                            description:
                                "'dialogue' keeps user/assistant/compaction/handoff items and excludes verbose tool logs. Defaults to 'all'.",
                        },
                        fromSeq: { type: "integer", minimum: 1 },
                        toSeq: { type: "integer", minimum: 1 },
                        expectedFirstItemId: {
                            type: "string",
                            description:
                                "Optional itemId anchor from passive memory to verify history was not rolled back before reading.",
                        },
                        expectedLastItemId: {
                            type: "string",
                            description:
                                "Optional trailing itemId anchor from passive memory to verify history integrity.",
                        },
                        beforeSeq: { type: "integer", minimum: 1 },
                        limit: { type: "integer", minimum: 1, maximum: 100 },
                        maxChars: {
                            type: "integer",
                            minimum: 200,
                            maximum: 32000,
                            description:
                                "Inline character cap when includeItems=true. Defaults to 16000.",
                        },
                        exportToMd: {
                            type: "boolean",
                            description:
                                "Generate a host-managed read-only Markdown artifact. Defaults to false.",
                        },
                    },
                },
                execute: async (input, ctx) => {
                    const obj = asRecord(input);
                    const viewRaw = str(obj.view);
                    const result = await session.inspectAgent(
                        ctx.scope.threadId,
                        str(obj.target),
                        compactObject({
                            includeItems: bool(obj.includeItems) ?? false,
                            view: viewRaw === "dialogue" ? ("dialogue" as const) : undefined,
                            fromSeq: num(obj.fromSeq),
                            toSeq: num(obj.toSeq),
                            expectedFirstItemId: str(obj.expectedFirstItemId),
                            expectedLastItemId: str(obj.expectedLastItemId),
                            beforeSeq: num(obj.beforeSeq),
                            limit: num(obj.limit),
                            maxChars: num(obj.maxChars),
                            exportToMd: bool(obj.exportToMd),
                            signal: ctx.signal,
                        }),
                    );
                    return { structured: result };
                },
            },
            {
                name: "agent_interact",
                description:
                    "Send a follow-up, steer message, or interrupt to a subagent or parent thread.",
                tier: "direct",
                readOnly: false,
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    required: ["target"],
                    properties: {
                        target: { type: "string" },
                        message: { type: "string" },
                        mode: { type: "string", enum: ["followUp", "steer"] },
                        interrupt: { type: "boolean" },
                    },
                },
                execute: async (input, ctx) => {
                    const obj = asRecord(input);
                    const target = str(obj.target);
                    if (!target) {
                        return {
                            output: JSON.stringify({
                                error: "invalid_params",
                                message: "target is required",
                            }),
                            isError: true,
                        };
                    }
                    if (bool(obj.interrupt)) {
                        const res = await session.interruptAgent(ctx.scope.threadId, target);
                        return { structured: res };
                    }
                    const message = str(obj.message);
                    if (!message) {
                        return {
                            output: JSON.stringify({
                                error: "invalid_params",
                                message: "message is required when interrupt is not true",
                            }),
                            isError: true,
                        };
                    }
                    const mode: InteractMode = str(obj.mode) === "steer" ? "steer" : "followUp";
                    const res = await session.interactAgent(ctx.scope.threadId, target, {
                        message,
                        mode,
                    });
                    return { structured: res };
                },
            },
            {
                name: "agent_spawn",
                description:
                    "Spawn an owned subagent thread under the current thread with attenuated capability boundaries.",
                tier: "direct",
                readOnly: false,
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        name: { type: "string" },
                        agentType: { type: "string" },
                        prompt: { type: "string" },
                        driverInstanceId: { type: "string" },
                        model: { type: "string" },
                        wakeParent: { type: "boolean" },
                        isolateWorktree: {
                            type: "boolean",
                            description: "Create an isolated Git worktree for this subagent",
                        },
                        boundary: {
                            type: "object",
                            additionalProperties: false,
                            properties: {
                                allowedTools: { type: "array", items: { type: "string" } },
                                deniedTools: { type: "array", items: { type: "string" } },
                                allowedPaths: { type: "array", items: { type: "string" } },
                                readOnly: { type: "boolean" },
                                maxDepth: { type: "integer", minimum: 0 },
                                propagateToChildren: { type: "boolean" },
                            },
                        },
                    },
                },
                execute: async (input, ctx) => {
                    const obj = asRecord(input);
                    const rawB = obj.boundary !== undefined ? asRecord(obj.boundary) : undefined;
                    const boundary = rawB
                        ? (compactObject({
                              allowedTools: strArr(rawB.allowedTools),
                              deniedTools: strArr(rawB.deniedTools),
                              allowedPaths: strArr(rawB.allowedPaths),
                              readOnly: bool(rawB.readOnly),
                              maxDepth: num(rawB.maxDepth),
                              propagateToChildren: bool(rawB.propagateToChildren),
                          }) as CapabilityBoundary)
                        : undefined;

                    const spawned = await session.spawnSubagent(
                        ctx.scope.threadId,
                        compactObject({
                            name: str(obj.name),
                            agentType: str(obj.agentType),
                            prompt: str(obj.prompt),
                            driverInstanceId: str(obj.driverInstanceId),
                            model: str(obj.model),
                            wakeParent: bool(obj.wakeParent),
                            isolateWorktree: bool(obj.isolateWorktree),
                            boundary,
                        }) as SpawnSubagentInput,
                    );
                    return {
                        structured: compactObject({
                            threadId: spawned.thread.id,
                            path: spawned.path,
                            status: spawned.thread.status,
                            turnId: spawned.turn?.id,
                            workspacePath: spawned.thread.workspaceOverride?.path,
                            branch: spawned.thread.workspaceOverride?.branch,
                        }) as JsonValue,
                    };
                },
            },
            {
                name: "ui_render",
                description:
                    "Render a structured declarative UI card, chart, table, HTML, or SVG block in the thread.",
                tier: "direct",
                readOnly: true,
                inputSchema: UI_RENDER_INPUT_SCHEMA,
                execute: (input, ctx) => {
                    if (!isUiSpecLike(input)) {
                        return {
                            output: JSON.stringify({
                                error: "invalid_ui_spec",
                                message:
                                    "ui_render requires at least one of root, nodes, html, or svg.",
                            }),
                            isError: true,
                        };
                    }
                    const obj = input as JsonObject;
                    const title = typeof obj.title === "string" ? obj.title : undefined;
                    const item = session.renderUi(ctx.scope.threadId, obj, title);
                    return {
                        structured: compactObject({
                            rendered: true,
                            itemId: item.id,
                            seq: item.seq,
                            title,
                        }) as JsonValue,
                    };
                },
            },
        ],
    });
}
