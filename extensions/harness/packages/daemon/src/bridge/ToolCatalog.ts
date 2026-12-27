import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    DEVSHELL_CORE_DIRECT_TOOLS,
    type BridgeToolSurface,
} from "@portable-devshell/harness-bridge-devshell";
import type * as C from "@portable-devshell/harness-contracts";
import {
    compactObj,
    type DriverToolDescriptor,
    type DriverToolExecutionResult,
} from "@portable-devshell/harness-driver-core";
import type { EventStore } from "../storage/EventStore.js";
export const MAX_AGENT_POLL_TIMEOUT_MS = 25_000;
export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MAX_BRIDGE_TOOL_OUTPUT_BYTES = 24 * 1024;
export const TOOL_SEARCH_NAME = "tool_search";
export const TOOL_CALL_NAME = "tool_call";
export const MCP_TOOL_EXPOSURE_HEADER = "x-harness-tool-exposure";
export const MAX_TOOL_SEARCH_RESULTS = 10;
export const MAX_TOOL_SEARCH_SCHEMA_BYTES = 8_000;
export const MAX_UI_RENDER_BYTES = 128 * 1024;
export const AGENT_POLL_EXCERPT_CHARS = 1_200;
export const DETACHED_TASK_RE = /\b(?:task_?id|handle|running|detached)\b/iu;
export const DETACHED_TASK_HINT =
    '\n[Tip: call tool_search("task") and tool_call to inspect/manage background tasks.]';
export const VALID_EXPOSURES = new Set(["eager", "deferred", "deferred-proxy"]);
const BRIDGE_OFFLOAD_DIR_PREFIX = "devshell-harness-bridge-";
export interface BridgeScopeGrant {
    readonly threadId: string;
    readonly sid: string;
    readonly selfPath: string;
    readonly parentThreadId?: string;
    readonly parentPath?: string;
    readonly projectId: string;
    readonly driverKind?: C.DriverKind;
    readonly executionMode: C.ExecutionMode;
    readonly exposureMode?: C.McpToolExposureMode;
    readonly enableProgrammaticToolCalling?: boolean;
    readonly approvalProfile?: C.ApprovalProfile;
    readonly policy?: C.EffectivePermissionPolicy;
    readonly workspacePath?: string;
    readonly primaryInstance?: string;
    readonly isLocalHost?: boolean;
    readonly allowedInstances?: readonly string[];
    readonly maxDepth: number;
    readonly currentDepth: number;
    readonly canSpawn: boolean;
    readonly toolSurface?: BridgeToolSurface;
}
export interface BridgeToolListOptions {
    readonly exposureMode?: C.McpToolExposureMode;
    readonly sessionId?: string;
    readonly enableProgrammaticToolCalling?: boolean;
}
export interface IssuedBridgeScope {
    readonly token: string;
    readonly scope: BridgeScopeGrant;
}
export interface BridgeMemoryUpsertInput {
    id?: string;
    scope: C.MemoryScope;
    key: string;
    title: string;
    content: string;
    tags?: readonly string[];
}
export interface BridgeTriggerUpsertInput {
    readonly id?: string;
    readonly label: string;
    readonly enabled?: boolean;
    readonly once?: boolean;
    readonly match?: C.EventWaitMatchMode;
    readonly matchers: readonly C.EventMatcher[];
    readonly deliveryMode?: C.InteractMode;
    readonly contextMode?: C.TriggerContextMode;
    readonly prompt?: string;
    readonly callbackId?: string;
    readonly callbackSecret?: string;
}
export interface BridgeTriggerUpsertResult {
    readonly trigger: C.TriggerRecord;
    readonly callbackId?: string;
    readonly callbackSecret?: string;
    readonly callbackPath?: string;
}
export interface BridgeBoundChannelInfo {
    readonly binding: C.SessionChannelBinding;
    readonly channelName: string;
    readonly channelKind: C.ChannelKind;
    readonly connected: boolean;
}
export interface ScopedBridgeHost {
    readonly store: EventStore;
    spawnAgent(scope: BridgeScopeGrant, input: C.AgentSpawnInput): Promise<C.AgentSpawnResult>;
    interactAgent(
        scope: BridgeScopeGrant,
        target: C.ThreadRecord,
        input: C.AgentInteractInput,
    ): Promise<C.AgentInteractResult>;
    manageAgent(
        scope: BridgeScopeGrant,
        target: C.ThreadRecord,
        input: C.AgentManageInput,
    ): Promise<C.AgentManageResult>;
    upsertMemory(scope: BridgeScopeGrant, input: BridgeMemoryUpsertInput): Promise<C.MemoryRecord>;
    deleteMemory?(
        scope: BridgeScopeGrant,
        memoryId: string,
    ): Promise<{ readonly memoryId: string; readonly deleted: boolean }>;
    listDriverStatuses?(): readonly C.DriverStatusEntry[];
    postBoard(scope: BridgeScopeGrant, title: string, content: string): Promise<C.BoardPostRecord>;
    waitForEvents?(
        scope: BridgeScopeGrant,
        input: C.EventWaitInput,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
    ): Promise<C.EventWaitResult>;
    upsertTrigger?(
        scope: BridgeScopeGrant,
        input: BridgeTriggerUpsertInput,
    ): Promise<BridgeTriggerUpsertResult>;
    listTriggers?(scope: BridgeScopeGrant): readonly C.TriggerRecord[];
    deleteTrigger?(
        scope: BridgeScopeGrant,
        triggerId: string,
    ): Promise<{ readonly triggerId: string; readonly deleted: boolean }>;
    listBoundChannels?(scope: BridgeScopeGrant): readonly BridgeBoundChannelInfo[];
    sendChannelMessage?(
        scope: BridgeScopeGrant,
        input: C.ChannelSendInput & { readonly isReply?: boolean },
    ): Promise<C.ChannelSendResult>;
    isLocalInstance?(instanceName: string): Promise<boolean> | boolean;
    getEffectivePolicy?(scope: BridgeScopeGrant): C.EffectivePermissionPolicy | undefined;
    emitUiRender?(
        scope: BridgeScopeGrant,
        spec: C.UiRenderSpec,
        plainText: string,
    ): Promise<{ readonly itemId: string }> | { readonly itemId: string };
    requestBridgeApproval?(
        scope: BridgeScopeGrant,
        req: {
            toolName: string;
            summary: string;
            input?: C.JsonValue;
            suggestedRule?: C.SuggestedPermissionRule;
        },
    ): Promise<C.ApprovalDecision>;
}
export interface BridgeOutputCapOptions {
    readonly maxBytes?: number;
    readonly sessionId?: string;
    readonly toolName?: string;
    readonly baseDir?: string;
}
export const okJson = (v: unknown): DriverToolExecutionResult => ({
    output: JSON.stringify(v, null, 2),
    raw: v as C.JsonValue,
});
export const errRes = (msg: string): DriverToolExecutionResult => ({ output: msg, isError: true });
export const checkOptEnum = <T extends string>(
    val: string | undefined,
    allowed: readonly T[],
    field: string,
): { ok: true; value?: T } | { ok: false; err: string } =>
    val === undefined || (allowed as readonly string[]).includes(val)
        ? { ok: true, value: val as T | undefined }
        : {
              ok: false,
              err: `Invalid ${field} "${val}"; expected ${allowed.map((x) => `"${x}"`).join(", ")}.`,
          };
function sliceUtf8(buf: Buffer, maxBytes: number, fromEnd: boolean): string {
    if (!fromEnd) {
        let end = Math.min(buf.length, Math.max(0, maxBytes));
        while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end -= 1;
        return buf.subarray(0, end).toString("utf8");
    }
    let start = Math.max(0, buf.length - Math.max(0, maxBytes));
    while (start > 0 && start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
    return buf.subarray(start).toString("utf8");
}
export function capBridgeJsonOutput(
    v: unknown,
    opts: BridgeOutputCapOptions = {},
): DriverToolExecutionResult {
    const maxBytes = opts.maxBytes ?? MAX_BRIDGE_TOOL_OUTPUT_BYTES;
    const text = JSON.stringify(v, null, 2);
    const total = Buffer.byteLength(text, "utf8");
    if (total <= maxBytes) return { output: text, raw: v as C.JsonValue };
    let offloadedPath: string | undefined;
    try {
        const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/gu, "_");
        const dir = join(
            opts.baseDir ?? tmpdir(),
            `${BRIDGE_OFFLOAD_DIR_PREFIX}${safe(opts.sessionId || "default")}`,
        );
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        offloadedPath = join(
            dir,
            `${safe(opts.toolName || "bridge")}-${randomBytes(6).toString("hex")}.json`,
        );
        writeFileSync(offloadedPath, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
        chmodSync(offloadedPath, 0o600);
    } catch {
        offloadedPath = undefined;
    }
    const marker = offloadedPath
        ? `\n\n... [truncated: ${total} bytes exceeded ${maxBytes}-byte limit; full output saved to ${offloadedPath}] ...\n\n`
        : `\n\n... [truncated: ${total} bytes exceeded ${maxBytes}-byte limit; narrow query or lower limit] ...\n\n`;
    const buf = Buffer.from(text, "utf8");
    const avail = Math.max(512, maxBytes - Buffer.byteLength(marker, "utf8"));
    const headBytes = Math.floor(avail * 0.65);
    return {
        output: `${sliceUtf8(buf, headBytes, false)}${marker}${sliceUtf8(buf, Math.max(128, avail - headBytes), true)}`,
        raw: v as C.JsonValue,
    };
}
const MATCHER_PROP_DESCS: Readonly<Record<string, string>> = {
    on: "task: 'exit'|'pattern'; agent: 'idle'|'completed'|'failed'|'message'|'approval_needed'.",
    at: "ISO-8601 timestamp (kind='timer').",
    cron: "5-field cron or '@every <duration>' (kind='timer').",
};
function parseSchemaProp(tok: string, desc?: string): [string, C.JsonValue] {
    const idx = tok.indexOf(":");
    const name = tok.slice(0, idx);
    const kind = tok.slice(idx + 1);
    const schema: C.JsonObject =
        kind === "n"
            ? { type: "number" }
            : kind === "b"
              ? { type: "boolean" }
              : kind === "sa"
                ? { type: "array", items: { type: "string" } }
                : kind === "o"
                  ? { type: "object" }
                  : kind === "ma"
                    ? { type: "array", items: MATCHER_SCHEMA }
                    : kind.startsWith("e(")
                      ? { type: "string", enum: kind.slice(2, -1).split("|") }
                      : { type: "string" };
    return [name, desc ? { ...schema, description: desc } : schema];
}
const MATCHER_SCHEMA: C.JsonObject = {
    type: "object",
    additionalProperties: false,
    required: ["kind"],
    properties: Object.fromEntries(
        "kind:e(task|agent|timer|callback|channel|board) taskId:s instance:s on:s pattern:s agent:s threadId:s afterMs:n at:s cron:s callbackId:s channelId:s bindingId:s from:s topic:s"
            .split(" ")
            .map((tok) => parseSchemaProp(tok, MATCHER_PROP_DESCS[tok.slice(0, tok.indexOf(":"))])),
    ),
};
function defTool(
    name: string,
    description: string,
    spec = "",
    required?: string,
    propDescs?: Readonly<Record<string, string>>,
): DriverToolDescriptor {
    const properties: C.JsonObject = spec
        ? Object.fromEntries(
              spec
                  .split(/\s+/u)
                  .map((tok) => parseSchemaProp(tok, propDescs?.[tok.slice(0, tok.indexOf(":"))])),
          )
        : {};
    const req = required ? required.split(" ") : undefined;
    return {
        name,
        description,
        source: "bridge",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            ...(req?.length ? { required: req } : {}),
            properties,
        },
    };
}
export const UI_RENDER_TOOL = defTool(
    "ui_render",
    "Render an interactive UI card inline (metrics, tables, charts, controls, HTML/SVG).",
    "title:s summary:s state:o root:o",
    "root",
    {
        state: "Flat reactive state ({key: string|number|boolean}); interpolate via {{expr}}.",
        root: "UiNode {type,...}: box|grid|tabs|collapsible(children), heading|text|badge|callout|code|image|divider, metric(label,value,delta,trend,sparkline), table(columns,rows), chart(chartType,labels,series), progress, slider|input|select|checkbox(bind), button(action:set|reset|send), html|svg(content). Supports visible/repeat.",
    },
);
export const MEMORY_TOOL = defTool(
    "memory",
    "Manage shared cross-model memories (global, project, or thread). actions: search={query?,scope?,limit?}, get={id|key,scope?}, upsert={scope,key,title,content,id?,tags?}, delete={id|key,scope?}.",
    "action:e(search|get|upsert|delete) id:s scope:e(global|project|thread) key:s query:s title:s content:s tags:sa limit:n",
    "action",
);
export const AGENT_INSPECT_TOOL = defTool(
    "agent_inspect",
    "Inspect project threads, enabled drivers/models, or a thread transcript. views: threads={query?,lifecycle?,activeOnly?,limit?}, drivers={driver?,includeUnavailable?}, transcript={agent,limit?,maxChars?}.",
    "view:e(threads|drivers|transcript) query:s agent:s driver:e(native|claude|codex|acp) includeUnavailable:b lifecycle:e(alive|settled|archived|terminated|all) activeOnly:b limit:n maxChars:n",
    "view",
);
export const AGENT_SPAWN_TOOL = defTool(
    "agent_spawn",
    "Spawn a child agent under /<sid>/main/... (native, claude, codex, acp).",
    "name:s task:s profile:s fork:b driver:e(native|claude|codex|acp) driverInstanceId:s model:s worktree:b executionMode:e(local-hybrid|devshell-strict|devshell-disabled) approvalProfile:e(plan|supervised|workspace-auto|full-auto) reasoningEffort:e(none|low|medium|high|xhigh|max)",
    "name task",
);
export const AGENT_INTERACT_TOOL = defTool(
    "agent_interact",
    "Send a message to any thread in this project (threadId, /<sid>/main, child/sibling name, or parent/..). Idle cache-expired targets auto-handoff.",
    "agent:s message:s mode:e(followUp|steer|interrupt)",
    "agent message",
);
export const AGENT_PEER_TOOLS = [
    defTool(
        "agent_poll",
        "Poll incremental status and events for agents (capped at 25s; includes caller input events).",
        "agents:sa cursor:n timeoutMs:n",
    ),
    defTool(
        "agent_manage",
        "Interrupt or terminate a same-session descendant agent.",
        "agent:s action:e(interrupt|terminate) reason:s",
        "agent action",
    ),
];
export const EVENT_WAIT_TOOL = defTool(
    "event_wait",
    "Block synchronously until any/all specified events match (task, agent, timer, callback, channel, board).",
    "events:ma match:e(any|all) timeoutMs:n",
    "events",
);
export const TRIGGER_MANAGE_TOOL = defTool(
    "trigger_manage",
    "Manage persistent async event triggers for this session. actions: list={}, upsert={label,matchers,id?,enabled?,once?,match?,deliveryMode?,contextMode?,prompt?,callbackId?,callbackSecret?}, delete={triggerId}.",
    "action:e(list|upsert|delete) triggerId:s id:s label:s enabled:b once:b match:e(any|all) matchers:ma deliveryMode:e(followUp|steer|interrupt) contextMode:e(shared|isolated) prompt:s callbackId:s callbackSecret:s",
    "action",
);
export const CHANNEL_TOOL = defTool(
    "channel",
    "List or message IM/webhook channels bound to this session. actions: list={}, reply={text,parseMode?}, send={text,bindingId?,channelId?,chatId?,parseMode?}.",
    "action:e(list|reply|send) bindingId:s channelId:s chatId:s text:s parseMode:e(plain|markdown)",
    "action",
);
export const BOARD_TOOL = defTool(
    "board",
    "Read or post updates on this session's shared collaboration board. actions: read={limit?}, post={title,content}.",
    "action:e(read|post) title:s content:s limit:n",
    "action",
);
export const TOOL_CALL_DESCRIPTOR = defTool(
    TOOL_CALL_NAME,
    "Invoke a deferred tool discovered via tool_search by exact name and JSON arguments.",
    "name:s arguments:o",
    "name",
);
export const HARNESS_CORE_DS_DIRECT_TOOLS: ReadonlySet<string> = new Set([
    ...DEVSHELL_CORE_DIRECT_TOOLS,
    "ds_task_manage",
    "ds_task_input",
    "ds_instance_list",
]);
export function ensureClosedObjectSchemas(schema: C.JsonValue): C.JsonValue {
    if (Array.isArray(schema)) return schema.map(ensureClosedObjectSchemas);
    if (typeof schema !== "object" || schema === null) return schema;
    const obj = schema as C.JsonObject;
    const out: C.JsonObject = {};
    for (const [k, v] of Object.entries(obj)) {
        if (k === "properties" && typeof v === "object" && v !== null && !Array.isArray(v)) {
            out.properties = Object.fromEntries(
                Object.entries(v).map(([pk, pv]) => [pk, ensureClosedObjectSchemas(pv)]),
            );
        } else if (
            k === "items" ||
            k === "anyOf" ||
            k === "oneOf" ||
            k === "allOf" ||
            k === "$defs"
        ) {
            out[k] =
                k === "$defs" && typeof v === "object" && v !== null && !Array.isArray(v)
                    ? Object.fromEntries(
                          Object.entries(v).map(([dk, dv]) => [dk, ensureClosedObjectSchemas(dv)]),
                      )
                    : ensureClosedObjectSchemas(v);
        } else {
            out[k] = v;
        }
    }
    if (
        out.type === "object" &&
        typeof out.properties === "object" &&
        out.properties !== null &&
        !Array.isArray(out.properties) &&
        out.additionalProperties === undefined
    ) {
        out.additionalProperties = false;
    }
    return out;
}
export function partitionTools(
    scope: BridgeScopeGrant,
    all: readonly DriverToolDescriptor[],
    options?: BridgeToolListOptions,
): { readonly direct: DriverToolDescriptor[]; readonly deferred: DriverToolDescriptor[] } {
    const coreDs =
        scope.executionMode !== "devshell-disabled" &&
        (scope.driverKind === "native" ||
            scope.driverKind === "acp" ||
            scope.executionMode === "devshell-strict");
    const ptc =
        options?.enableProgrammaticToolCalling ?? scope.enableProgrammaticToolCalling ?? false;
    const direct: DriverToolDescriptor[] = [];
    const deferred: DriverToolDescriptor[] = [];
    for (const rawTool of all) {
        const t = rawTool.name.startsWith("ds_")
            ? { ...rawTool, inputSchema: ensureClosedObjectSchemas(rawTool.inputSchema) }
            : rawTool;
        const isDirect =
            (coreDs && HARNESS_CORE_DS_DIRECT_TOOLS.has(t.name)) ||
            (ptc && scope.executionMode !== "devshell-disabled" && t.name === "ds_code_eval") ||
            t.name === AGENT_INSPECT_TOOL.name ||
            t.name === AGENT_INTERACT_TOOL.name ||
            t.name === AGENT_SPAWN_TOOL.name ||
            t.name === UI_RENDER_TOOL.name;
        (isDirect ? direct : deferred).push(t);
    }
    return { direct, deferred };
}
export function buildToolSearchDescriptor(
    deferred: readonly DriverToolDescriptor[],
    mode: "deferred" | "deferred-proxy",
): DriverToolDescriptor {
    const ds = new Set<string>();
    const cats = new Set<string>();
    for (const { name } of deferred) {
        if (name.startsWith("ds_")) {
            ds.add(
                DEVSHELL_CORE_DIRECT_TOOLS.has(name)
                    ? "files/shell"
                    : name.startsWith("ds_task_")
                      ? "tasks"
                      : name === "ds_code_eval"
                        ? "code_eval"
                        : name === "ds_instance_list"
                          ? "remote"
                          : "ext",
            );
        } else if (name === "memory") cats.add("memory");
        else if (name.startsWith("agent_")) cats.add("agents");
        else if (name === "event_wait" || name === "trigger_manage") cats.add("events/triggers");
        else if (name === "channel") cats.add("channel");
        else if (name === "board") cats.add("board");
        else cats.add("other");
    }
    const summary = [...(ds.size ? [`ds_* (${[...ds].join("/")})`] : []), ...cats];
    const hint =
        mode === "deferred-proxy"
            ? 'Query by keyword (or "*"), then invoke via tool_call.'
            : 'Query by keyword (or "*") to load matching tools.';
    return defTool(
        TOOL_SEARCH_NAME,
        `Search ${deferred.length} deferred tools${summary.length ? ` (${summary.join(", ")})` : ""}. ${hint}`,
        "query:s",
        "query",
    );
}
function summarizeTopLevelParams(schema: C.JsonValue): string | undefined {
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return undefined;
    const props = schema.properties;
    if (typeof props !== "object" || props === null || Array.isArray(props)) return undefined;
    const keys = Object.keys(props);
    if (!keys.length) return undefined;
    const req = new Set(
        Array.isArray(schema.required)
            ? schema.required.filter((k): k is string => typeof k === "string")
            : [],
    );
    const ordered = [
        ...keys.filter((k) => req.has(k)),
        ...keys.filter((k) => !req.has(k)).map((k) => `${k}?`),
    ];
    return ordered.join(", ");
}
export function packToolSearch(params: {
    query: string;
    candidates: readonly DriverToolDescriptor[];
    totalMatches: number;
    includeSchemas: boolean;
    maxBytes?: number;
    schemaOmittedNotice?: string;
}): DriverToolExecutionResult {
    const maxBytes = params.maxBytes ?? MAX_TOOL_SEARCH_SCHEMA_BYTES;
    const tools: Array<{
        name: string;
        description: string;
        params?: string;
        inputSchema?: C.JsonValue;
    }> = [];
    let omittedSchemas = 0;
    let omittedMatches = Math.max(0, params.totalMatches - params.candidates.length);
    const defaultOmittedNotice =
        'inputSchema omitted from catalog listing; call tool_search("<exact_tool_name>") to inspect full inputSchema before calling tool_call.';
    const make = (entries: typeof tools, os: number, om: number): C.JsonObject => ({
        query: params.query,
        tools: entries as unknown as C.JsonValue[],
        ...compactObj({
            notice:
                [
                    ...(!params.includeSchemas && entries.length > 0
                        ? [params.schemaOmittedNotice ?? defaultOmittedNotice]
                        : []),
                    ...(os > 0
                        ? [
                              `${os} tool(s) omitted inputSchema to stay within the ${maxBytes}-byte budget; query by exact tool name for full schema.`,
                          ]
                        : []),
                    ...(om > 0 ? [`${om} additional tool(s) omitted; refine your query.`] : []),
                ].join(" ") || undefined,
        }),
    });
    const fits = (entries: typeof tools, os: number, om: number): boolean =>
        Buffer.byteLength(JSON.stringify(make(entries, os, om)), "utf8") <= maxBytes;
    for (let i = 0; i < params.candidates.length; i += 1) {
        const t = params.candidates[i]!;
        const rem = params.candidates.length - 1 - i;
        if (params.includeSchemas) {
            const withS = { name: t.name, description: t.description, inputSchema: t.inputSchema };
            if (fits([...tools, withS], omittedSchemas, omittedMatches + rem)) {
                tools.push(withS);
                continue;
            }
            omittedSchemas += 1;
        }
        const paramHint = !params.includeSchemas
            ? summarizeTopLevelParams(t.inputSchema)
            : undefined;
        if (paramHint) {
            const withHint = { name: t.name, description: t.description, params: paramHint };
            if (fits([...tools, withHint], omittedSchemas, omittedMatches + rem)) {
                tools.push(withHint);
                continue;
            }
        }
        const noS = { name: t.name, description: t.description };
        if (fits([...tools, noS], omittedSchemas, omittedMatches + rem)) {
            tools.push(noS);
            continue;
        }
        if (params.includeSchemas) omittedSchemas -= 1;
        omittedMatches += 1;
    }
    const payload = make(tools, omittedSchemas, omittedMatches);
    return { output: JSON.stringify(payload), raw: payload };
}
export function scoreToolsForQuery(
    all: readonly DriverToolDescriptor[],
    query: string,
): { readonly top: DriverToolDescriptor[]; readonly totalMatches: number } {
    const qLower = query.toLowerCase();
    const terms = qLower.split(/[^a-z0-9_]+/u).filter(Boolean);
    const scored = all
        .map((tool, index) => {
            const nl = tool.name.toLowerCase();
            const dl = tool.description.toLowerCase();
            let score = nl === qLower ? 100 : 0;
            for (const t of terms) {
                if (nl === t && nl !== qLower) score += 100;
                else if (nl.includes(t)) score += 3;
                if (dl.includes(t)) score += 1;
            }
            return {
                tool,
                score,
                prefix: nl.startsWith(qLower) || terms.some((t) => nl.startsWith(t)),
                index,
            };
        })
        .filter((x) => x.score > 0)
        .sort(
            (a, b) =>
                b.score - a.score ||
                (a.prefix === b.prefix ? a.index - b.index : a.prefix ? -1 : 1),
        );
    return {
        top: scored.slice(0, MAX_TOOL_SEARCH_RESULTS).map((x) => x.tool),
        totalMatches: scored.length,
    };
}
