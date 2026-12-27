import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import {
    DEVSHELL_CORE_DIRECT_TOOLS,
    HIDDEN_INTERNAL_BRIDGE_TOOLS,
    extractRequestedInstance,
    isInstanceAllowed,
    type BridgeToolSurface,
} from "@portable-devshell/harness-bridge-devshell";
import {
    evaluatePermissionRules,
    extractCommandOrTargetText,
    extractUiPlainText,
    isDescendantPath,
    parseAgentPath,
    resolveAgentReference,
    suggestPermissionRule,
} from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asNumber,
    asString,
    asStringArray,
    compactObj,
    formatErrorMessage,
    isPathWithinRootReal,
    isRecord,
    setBoundedMapEntry,
    type DriverToolDescriptor,
    type DriverToolExecutionResult,
    type DriverToolExecutor,
} from "@portable-devshell/harness-driver-core";

import { validateEventMatcher } from "./CommandValidation.js";
import type { EventStore } from "./EventStore.js";
import { firstHeader, readJsonBody } from "./HttpUtils.js";

export const MAX_AGENT_POLL_TIMEOUT_MS = 25_000;
export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MAX_BRIDGE_TOOL_OUTPUT_BYTES = 24 * 1024;
export const TOOL_SEARCH_NAME = "tool_search";
export const TOOL_CALL_NAME = "tool_call";
export const MCP_TOOL_EXPOSURE_HEADER = "x-harness-tool-exposure";
export const MAX_TOOL_SEARCH_RESULTS = 10;
export const MAX_TOOL_SEARCH_SCHEMA_BYTES = 8_000;
export const MAX_UI_RENDER_BYTES = 128 * 1024;
const MCP_SSE_KEEPALIVE_MS = 15_000;
const AGENT_POLL_EXCERPT_CHARS = 1_200;
const MAX_DEFERRED_SESSIONS = 256;
const DETACHED_TASK_RE = /\b(?:task_?id|handle|running|detached)\b/iu;
const DETACHED_TASK_HINT =
    '\n[Tip: call tool_search("task") and tool_call to inspect/manage background tasks.]';
const READ_ONLY_TOOLS = new Set([
    "ds_file_read",
    "ds_file_glob",
    "ds_file_grep",
    "ds_task_inspect",
    "ds_instance_list",
]);
const WORKSPACE_EDIT_TOOLS = new Set(["ds_file_edit"]);
const MUTATING_NATIVE_BRIDGE_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
    channel: new Set(["send", "reply"]),
    trigger_manage: new Set(["upsert", "delete"]),
    memory: new Set(["upsert", "delete"]),
    board: new Set(["post"]),
};
const VALID_EXPOSURES = new Set(["eager", "deferred", "deferred-proxy"]);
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
interface McpBridgeSession {
    readonly sessionId: string;
    readonly token: string;
    readonly threadId: string;
    exposureMode?: C.McpToolExposureMode;
    toolNamesDigest: string;
    readonly sseStreams: Set<ServerResponse>;
    readonly keepaliveTimers: Map<ServerResponse, ReturnType<typeof setInterval>>;
}
const okJson = (v: unknown): DriverToolExecutionResult => ({
    output: JSON.stringify(v, null, 2),
    raw: v as C.JsonValue,
});
const errRes = (msg: string): DriverToolExecutionResult => ({ output: msg, isError: true });

function sliceUtf8Start(buf: Buffer, maxBytes: number): string {
    let end = Math.min(buf.length, Math.max(0, maxBytes));
    while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end -= 1;
    return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8End(buf: Buffer, maxBytes: number): string {
    let start = Math.max(0, buf.length - Math.max(0, maxBytes));
    while (start > 0 && start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
    return buf.subarray(start).toString("utf8");
}

export interface BridgeOutputCapOptions {
    readonly maxBytes?: number;
    readonly sessionId?: string;
    readonly toolName?: string;
    readonly baseDir?: string;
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
        const safeSid = (opts.sessionId || "default").replace(/[^A-Za-z0-9._-]/gu, "_");
        const safeTool = (opts.toolName || "bridge").replace(/[^A-Za-z0-9._-]/gu, "_");
        const dir = join(opts.baseDir ?? tmpdir(), `${BRIDGE_OFFLOAD_DIR_PREFIX}${safeSid}`);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const filePath = join(dir, `${safeTool}-${randomBytes(6).toString("hex")}.json`);
        writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 });
        chmodSync(filePath, 0o600);
        offloadedPath = filePath;
    } catch {
        offloadedPath = undefined;
    }

    const marker = offloadedPath
        ? `\n\n... [truncated: ${total} bytes exceeded ${maxBytes}-byte limit; full output saved to ${offloadedPath}] ...\n\n`
        : `\n\n... [truncated: ${total} bytes exceeded ${maxBytes}-byte limit; narrow query or lower limit] ...\n\n`;
    const buf = Buffer.from(text, "utf8");
    const avail = Math.max(512, maxBytes - Buffer.byteLength(marker, "utf8"));
    const headBytes = Math.floor(avail * 0.65);
    const tailBytes = Math.max(128, avail - headBytes);
    const preview = `${sliceUtf8Start(buf, headBytes)}${marker}${sliceUtf8End(buf, tailBytes)}`;
    return { output: preview, raw: v as C.JsonValue };
}

function cappedJson(v: unknown, opts?: number | BridgeOutputCapOptions): DriverToolExecutionResult {
    return capBridgeJsonOutput(v, typeof opts === "number" ? { maxBytes: opts } : opts);
}

function isMutatingNativeBridgeCall(toolName: string, input: Record<string, unknown>): boolean {
    if (toolName === "agent_spawn") return true;
    const mutActions = MUTATING_NATIVE_BRIDGE_ACTIONS[toolName];
    if (!mutActions) return false;
    const action = asString(input.action)?.trim();
    return action !== undefined && mutActions.has(action);
}
const headerStr = (req: IncomingMessage, name: string): string | undefined => {
    const v = firstHeader(req.headers, name);
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
};
function extractBearer(req: IncomingMessage): string | undefined {
    const m = /^Bearer\s+(.+)$/iu.exec(headerStr(req, "authorization") ?? "");
    return m?.[1]?.trim() || headerStr(req, "x-harness-bridge-token");
}
export interface AuthorizedChannelSendInboundContext {
    readonly channelId: string;
    readonly bindingId: string;
    readonly chatId?: string;
}
export type AuthorizedChannelSendResolution =
    | {
          readonly ok: true;
          readonly binding: C.SessionChannelBinding;
          readonly chatId?: string;
      }
    | {
          readonly ok: false;
          readonly detail: string;
          readonly channelId: string;
          readonly bindingId?: string;
      };
export function resolveAuthorizedChannelSend(
    store: EventStore,
    threadId: string,
    input: {
        readonly bindingId?: string;
        readonly channelId?: string;
        readonly chatId?: string;
        readonly isReply?: boolean;
    },
    inboundCtx?: AuthorizedChannelSendInboundContext,
): AuthorizedChannelSendResolution {
    const bindings = store.listChannelBindings({ threadId });
    const reqBindingId = input.bindingId?.trim() || undefined;
    const reqChannelId = input.channelId?.trim() || undefined;
    const reqChatId = input.chatId?.trim() || undefined;
    const deny = (
        detail: string,
        channelId = reqChannelId ?? "",
        bindingId = reqBindingId,
    ): AuthorizedChannelSendResolution => ({
        ok: false,
        detail,
        channelId,
        ...compactObj({ bindingId }),
    });

    if (input.isReply) {
        if (!inboundCtx) {
            return deny(
                'No active inbound IM/webhook channel context for this turn; use channel(action="send") with an explicit bindingId or channelId.',
            );
        }
        const binding = bindings.find((b) => b.id === inboundCtx.bindingId);
        if (!binding) {
            return deny(
                `Permission denied: inbound binding "${inboundCtx.bindingId}" is no longer bound to this session.`,
                inboundCtx.channelId,
            );
        }
        if (!binding.outboundEnabled) {
            return deny(
                `Permission denied: outbound messaging is disabled for binding "${binding.id}".`,
                binding.channelId,
                binding.id,
            );
        }
        return {
            ok: true,
            binding,
            ...compactObj({ chatId: inboundCtx.chatId ?? binding.targetChatId }),
        };
    }

    let binding: C.SessionChannelBinding | undefined;
    if (reqBindingId) {
        binding = bindings.find((b) => b.id === reqBindingId);
        if (!binding) {
            return deny(
                `Permission denied: channel binding "${reqBindingId}" is not bound to this session.`,
            );
        }
    } else if (reqChannelId) {
        const matching = bindings.filter((b) => b.channelId === reqChannelId);
        if (!matching.length) {
            return deny(
                `Permission denied: channel "${reqChannelId}" is not bound to this session.`,
            );
        }
        binding =
            (reqChatId
                ? matching.find(
                      (b) =>
                          b.outboundEnabled &&
                          (b.targetChatId === reqChatId || b.allowedChatIds?.includes(reqChatId)),
                  )
                : undefined) ??
            matching.find((b) => b.outboundEnabled) ??
            matching[0];
    } else {
        const out = bindings.filter((b) => b.outboundEnabled);
        if (!out.length) {
            return deny(
                "Permission denied: this session has no outbound-enabled channel bindings.",
            );
        }
        if (out.length > 1) {
            return deny(
                "Multiple outbound channel bindings exist on this session; specify bindingId or channelId.",
            );
        }
        binding = out[0];
    }
    if (!binding?.outboundEnabled) {
        return deny(
            `Permission denied: outbound messaging is disabled for binding "${binding?.id ?? reqBindingId ?? reqChannelId ?? ""}".`,
            binding?.channelId ?? reqChannelId ?? "",
            binding?.id ?? reqBindingId,
        );
    }
    if (reqChatId) {
        const byBinding =
            binding.targetChatId === reqChatId ||
            Boolean(binding.allowedChatIds?.includes(reqChatId));
        const byChannel =
            !(binding.targetChatId?.trim() || binding.allowedChatIds?.length) &&
            Boolean(store.getBotConfig(binding.channelId)?.allowedChatIds?.includes(reqChatId));
        if (!byBinding && !byChannel) {
            return deny(
                `Permission denied: chatId "${reqChatId}" is not in the authorized allowlist for channel "${binding.channelId}".`,
                binding.channelId,
                binding.id,
            );
        }
    }
    return { ok: true, binding, ...compactObj({ chatId: reqChatId ?? binding.targetChatId }) };
}
function writeRpc(
    res: ServerResponse,
    status: number,
    payload: Record<string, unknown>,
    extraHeaders?: Readonly<Record<string, string>>,
): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        ...(extraHeaders ?? {}),
    });
    res.end(body);
}
const writeRpcErr = (
    res: ServerResponse,
    status: number,
    id: string | number | null,
    code: number,
    message: string,
    hdrs?: Readonly<Record<string, string>>,
): void => writeRpc(res, status, { jsonrpc: "2.0", id, error: { code, message } }, hdrs);
const MATCHER_PROP_DESCS: Readonly<Record<string, string>> = {
    on: "task: 'exit'|'pattern'; agent: 'idle'|'completed'|'failed'|'message'|'approval_needed'.",
    at: "ISO-8601 timestamp (kind='timer').",
    cron: "5-field cron or '@every <duration>' (kind='timer').",
};
function parseSchemaProp(tok: string, desc?: string): [string, C.JsonValue] {
    const idx = tok.indexOf(":");
    const name = tok.slice(0, idx);
    const kind = tok.slice(idx + 1);
    let schema: C.JsonObject;
    if (kind === "n") schema = { type: "number" };
    else if (kind === "b") schema = { type: "boolean" };
    else if (kind === "sa") schema = { type: "array", items: { type: "string" } };
    else if (kind === "o") schema = { type: "object" };
    else if (kind === "ma") schema = { type: "array", items: MATCHER_SCHEMA };
    else if (kind.startsWith("e(")) schema = { type: "string", enum: kind.slice(2, -1).split("|") };
    else schema = { type: "string" };
    return [name, desc ? { ...schema, description: desc } : schema];
}
const MATCHER_SCHEMA: C.JsonObject = {
    type: "object",
    required: ["kind"],
    properties: Object.fromEntries(
        "kind:e(task|agent|timer|callback|channel|board) taskId:s instance:s on:s pattern:s agent:s threadId:s afterMs:n at:s cron:s callbackId:s channelId:s bindingId:s from:s topic:s"
            .split(" ")
            .map((tok) => {
                const name = tok.slice(0, tok.indexOf(":"));
                return parseSchemaProp(tok, MATCHER_PROP_DESCS[name]);
            }),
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
              spec.split(/\s+/u).map((tok) => {
                  const key = tok.slice(0, tok.indexOf(":"));
                  return parseSchemaProp(tok, propDescs?.[key]);
              }),
          )
        : {};
    const req = required ? required.split(" ") : undefined;
    return {
        name,
        description,
        source: "bridge",
        inputSchema: { type: "object", ...(req?.length ? { required: req } : {}), properties },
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
const MEMORY_TOOL = defTool(
    "memory",
    "Manage shared cross-model memories (global, project, or thread). actions: search={query?,scope?,limit?}, get={id|key,scope?}, upsert={scope,key,title,content,id?,tags?}, delete={id|key,scope?}.",
    "action:e(search|get|upsert|delete) id:s scope:e(global|project|thread) key:s query:s title:s content:s tags:sa limit:n",
    "action",
);
const AGENT_INSPECT_TOOL = defTool(
    "agent_inspect",
    "Inspect project threads, enabled drivers/models, or a thread transcript. views: threads={query?,lifecycle?,activeOnly?,limit?}, drivers={driver?,includeUnavailable?}, transcript={agent,limit?,maxChars?}.",
    "view:e(threads|drivers|transcript) query:s agent:s driver:e(native|claude|codex|acp) includeUnavailable:b lifecycle:e(alive|settled|archived|terminated|all) activeOnly:b limit:n maxChars:n",
    "view",
);
const AGENT_SPAWN_TOOL = defTool(
    "agent_spawn",
    "Spawn a child agent under /<sid>/main/... (native, claude, codex, acp).",
    "name:s task:s profile:s fork:b driver:e(native|claude|codex|acp) driverInstanceId:s model:s worktree:b executionMode:e(local-hybrid|devshell-strict|devshell-disabled) approvalProfile:e(plan|supervised|workspace-auto|full-auto) reasoningEffort:e(none|low|medium|high|xhigh|max)",
    "name task",
);
const AGENT_INTERACT_TOOL = defTool(
    "agent_interact",
    "Send a message to any thread in this project (threadId, /<sid>/main, child/sibling name, or parent/..). Idle cache-expired targets auto-handoff.",
    "agent:s message:s mode:e(followUp|steer|interrupt)",
    "agent message",
);
const AGENT_PEER_TOOLS = [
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
const EVENT_WAIT_TOOL = defTool(
    "event_wait",
    "Block synchronously until any/all specified events match (task, agent, timer, callback, channel, board).",
    "events:ma match:e(any|all) timeoutMs:n",
    "events",
);
const TRIGGER_MANAGE_TOOL = defTool(
    "trigger_manage",
    "Manage persistent async event triggers for this session. actions: list={}, upsert={label,matchers,id?,enabled?,once?,match?,deliveryMode?,contextMode?,prompt?,callbackId?,callbackSecret?}, delete={triggerId}.",
    "action:e(list|upsert|delete) triggerId:s id:s label:s enabled:b once:b match:e(any|all) matchers:ma deliveryMode:e(followUp|steer|interrupt) contextMode:e(shared|isolated) prompt:s callbackId:s callbackSecret:s",
    "action",
);
const CHANNEL_TOOL = defTool(
    "channel",
    "List or message IM/webhook channels bound to this session. actions: list={}, reply={text,parseMode?}, send={text,bindingId?,channelId?,chatId?,parseMode?}.",
    "action:e(list|reply|send) bindingId:s channelId:s chatId:s text:s parseMode:e(plain|markdown)",
    "action",
);
const BOARD_TOOL = defTool(
    "board",
    "Read or post updates on this session's shared collaboration board. actions: read={limit?}, post={title,content}.",
    "action:e(read|post) title:s content:s limit:n",
    "action",
);
const TOOL_CALL_DESCRIPTOR = defTool(
    TOOL_CALL_NAME,
    "Invoke a deferred tool discovered via tool_search by exact name and JSON arguments.",
    "name:s arguments:o",
    "name",
);
function buildToolSearchDescriptor(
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
function packToolSearch(params: {
    query: string;
    candidates: readonly DriverToolDescriptor[];
    totalMatches: number;
    includeSchemas: boolean;
    maxBytes?: number;
}): DriverToolExecutionResult {
    const maxBytes = params.maxBytes ?? MAX_TOOL_SEARCH_SCHEMA_BYTES;
    const tools: Array<{ name: string; description: string; inputSchema?: C.JsonValue }> = [];
    let omittedSchemas = 0;
    let omittedMatches = Math.max(0, params.totalMatches - params.candidates.length);
    const make = (entries: typeof tools, os: number, om: number): C.JsonObject => {
        const notes = [
            ...(os > 0
                ? [
                      `${os} tool(s) omitted inputSchema to stay within the ${maxBytes}-byte budget; query by exact tool name for full schema.`,
                  ]
                : []),
            ...(om > 0 ? [`${om} additional tool(s) omitted; refine your query.`] : []),
        ];
        return {
            query: params.query,
            tools: entries as unknown as C.JsonValue[],
            ...compactObj({ notice: notes.join(" ") || undefined }),
        };
    };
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
function extractInputPaths(input: C.JsonValue): string[] {
    if (!isRecord(input)) return [];
    const paths: string[] = [];
    const pushIf = (v: unknown): void => {
        if (typeof v === "string" && v.trim()) paths.push(v.trim());
    };
    const pickKeys = (o: Record<string, unknown>, keys: readonly string[]) => {
        for (const k of keys) pushIf(o[k]);
    };
    pickKeys(input, ["path", "filePath", "file_path", "cwd"]);
    if (Array.isArray(input.files)) {
        for (const f of input.files) {
            if (typeof f === "string") pushIf(f);
            else if (isRecord(f)) pickKeys(f, ["path", "filePath", "file_path"]);
        }
    }
    for (const p of Array.isArray(input.paths) ? input.paths : [input.paths]) pushIf(p);
    for (const raw of [
        input.pattern,
        ...(Array.isArray(input.patterns) ? input.patterns : [input.patterns]),
    ]) {
        if (typeof raw !== "string" || !raw.trim()) continue;
        const t = raw.trim();
        const norm = t.replace(/\\/gu, "/");
        if (
            isAbsolute(t) ||
            norm.startsWith("/") ||
            norm === ".." ||
            norm.startsWith("../") ||
            norm.includes("/../") ||
            norm.endsWith("/..")
        ) {
            paths.push(norm.replace(/[*?[{].*$/u, "") || norm);
        } else {
            const wi = norm.search(/[*?[{]/u);
            const pref = wi === -1 ? norm : norm.slice(0, wi).replace(/\/+$/u, "");
            if (pref) paths.push(pref);
        }
    }
    const patchRe = /^\*\*\*\s+(?:(?:Update|Add|Delete|Rewrite)\s+File|Move\s+to):\s*(.+)$/gmu;
    for (const item of Array.isArray(input.changes)
        ? input.changes
        : input.changes !== undefined
          ? [input.changes]
          : []) {
        if (typeof item === "string") {
            for (const m of item.matchAll(patchRe)) pushIf(m[1]);
        } else if (isRecord(item))
            pickKeys(item, ["path", "filePath", "file_path", "moveTo", "move_to"]);
    }
    return paths;
}
const checkOptEnum = <T extends string>(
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

export class ScopedMcpBridge {
    readonly #host: ScopedBridgeHost;
    readonly #scopesByToken = new Map<string, BridgeScopeGrant>();
    readonly #tokensByThread = new Map<string, Set<string>>();
    readonly #sessionsById = new Map<string, McpBridgeSession>();
    readonly #loadedToolsBySession = new Map<string, Set<string>>();
    constructor(host: ScopedBridgeHost) {
        this.#host = host;
    }
    issueScope(grant: BridgeScopeGrant): IssuedBridgeScope {
        const token = randomBytes(24).toString("base64url");
        this.#scopesByToken.set(token, grant);
        let set = this.#tokensByThread.get(grant.threadId);
        if (!set) this.#tokensByThread.set(grant.threadId, (set = new Set()));
        set.add(token);
        return { token, scope: grant };
    }
    resolveScope = (token: string): BridgeScopeGrant | undefined => this.#scopesByToken.get(token);
    revokeScope(token: string): void {
        const grant = this.#scopesByToken.get(token);
        if (!grant) return;
        this.#scopesByToken.delete(token);
        this.#closeSessionsForToken(token);
        const set = this.#tokensByThread.get(grant.threadId);
        if (set) {
            set.delete(token);
            if (set.size === 0) {
                this.#tokensByThread.delete(grant.threadId);
                this.#loadedToolsBySession.delete(`thread:${grant.threadId}`);
            }
        }
    }
    revokeThreadScopes(threadId: string): void {
        const tokens = this.#tokensByThread.get(threadId);
        if (tokens) {
            for (const t of tokens) {
                this.#scopesByToken.delete(t);
                this.#closeSessionsForToken(t);
            }
            this.#tokensByThread.delete(threadId);
        }
        this.#loadedToolsBySession.delete(`thread:${threadId}`);
    }
    notifyToolsListChanged(threadId: string): void {
        for (const s of this.#sessionsById.values()) {
            if (s.threadId !== threadId) continue;
            const scope = this.#scopesByToken.get(s.token);
            if (!scope) continue;
            const digest = this.listToolsForScope(scope, {
                sessionId: s.sessionId,
                ...compactObj({ exposureMode: s.exposureMode }),
            })
                .map((d) => d.name)
                .join(",");
            if (digest === s.toolNamesDigest) continue;
            s.toolNamesDigest = digest;
            this.#broadcastSse(s, { jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        }
    }
    createDirectToolExecutor(
        scope: BridgeScopeGrant,
        options?: BridgeToolListOptions,
    ): DriverToolExecutor {
        return {
            listTools: async () => this.listToolsForScope(scope, options),
            callTool: async (name, input, signal, onProgress) =>
                await this.callToolForScope(scope, name, input, signal, onProgress, options),
        };
    }
    listAllAvailableTools(scope: BridgeScopeGrant): readonly DriverToolDescriptor[] {
        const policy = this.#resolveEffectivePolicy(scope);
        const isPlan = policy.approvalProfile === "plan";
        const tools: DriverToolDescriptor[] = [];
        if (scope.executionMode !== "devshell-disabled" && scope.toolSurface) {
            for (const t of scope.toolSurface.tools) {
                if (
                    HIDDEN_INTERNAL_BRIDGE_TOOLS.has(t.name) ||
                    (isPlan && !READ_ONLY_TOOLS.has(t.name))
                )
                    continue;
                tools.push({
                    name: t.name,
                    description: t.description,
                    inputSchema: t.inputSchema,
                    source: "bridge",
                });
            }
        }
        tools.push(AGENT_INSPECT_TOOL, AGENT_INTERACT_TOOL, MEMORY_TOOL, UI_RENDER_TOOL);
        const canSpawn =
            !isPlan &&
            scope.canSpawn &&
            policy.boundary.canSpawn &&
            scope.currentDepth < scope.maxDepth &&
            policy.boundary.maxDepth > 0;
        if (canSpawn) tools.push(AGENT_SPAWN_TOOL);
        const hasSessionPeers =
            this.#host.store.listChildThreads(scope.threadId).length > 0 ||
            this.#host.store.listSessionThreads(scope.sid).length > 1 ||
            scope.parentPath !== undefined;
        if (hasSessionPeers) tools.push(...AGENT_PEER_TOOLS);
        if (canSpawn || hasSessionPeers) tools.push(BOARD_TOOL);
        tools.push(EVENT_WAIT_TOOL, TRIGGER_MANAGE_TOOL, CHANNEL_TOOL);
        return tools;
    }
    listToolsForScope(
        scope: BridgeScopeGrant,
        options?: BridgeToolListOptions,
    ): readonly DriverToolDescriptor[] {
        const mode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        const all = this.listAllAvailableTools(scope);
        if (mode === "eager") return all;
        const { direct, deferred } = this.#partitionTools(scope, all, options);
        if (deferred.length === 0) return direct;
        const searchTool = buildToolSearchDescriptor(deferred, mode);
        if (mode === "deferred-proxy") return [...direct, searchTool, TOOL_CALL_DESCRIPTOR];
        const loaded = this.#getLoadedTools(options?.sessionId ?? `thread:${scope.threadId}`);
        return [
            ...direct,
            ...(loaded ? deferred.filter((t) => loaded.has(t.name)) : []),
            searchTool,
        ];
    }
    getToolSurfaceStats(
        scope: BridgeScopeGrant,
        options?: BridgeToolListOptions,
    ): C.ThreadToolSurfaceStats {
        const exposureMode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        const all = this.listAllAvailableTools(scope);
        const devshellEnabled =
            scope.executionMode !== "devshell-disabled" && scope.toolSurface !== undefined;
        if (exposureMode === "eager")
            return { directCount: all.length, searchableCount: 0, exposureMode, devshellEnabled };
        return {
            directCount: this.listToolsForScope(scope, options).length,
            searchableCount: this.#partitionTools(scope, all, options).deferred.length,
            exposureMode,
            devshellEnabled,
        };
    }
    async callToolForScope(
        scope: BridgeScopeGrant,
        toolName: string,
        rawInput: C.JsonValue,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
        options?: BridgeToolListOptions,
    ): Promise<DriverToolExecutionResult> {
        signal.throwIfAborted();
        const input: Record<string, unknown> = isRecord(rawInput) ? rawInput : {};
        if (toolName === TOOL_SEARCH_NAME) return this.#handleToolSearch(scope, input, options);
        if (toolName === TOOL_CALL_NAME)
            return await this.#handleToolCall(scope, input, signal, onProgress, options);
        if (
            scope.executionMode !== "devshell-disabled" &&
            !HIDDEN_INTERNAL_BRIDGE_TOOLS.has(toolName) &&
            scope.toolSurface?.tools.some((t) => t.name === toolName)
        ) {
            const gateErr = await this.#enforceBridgePolicy(scope, toolName, rawInput);
            if (gateErr !== undefined) return errRes(gateErr);
            try {
                const res = await scope.toolSurface.callTool({
                    toolName,
                    input: rawInput,
                    signal,
                    ...compactObj({ onProgress }),
                });
                let output = res.text;
                if (
                    toolName === "ds_bash_run" &&
                    !res.isError &&
                    DETACHED_TASK_RE.test(output) &&
                    this.#isDeferred(scope, "ds_task_inspect", options)
                ) {
                    output = `${output}${DETACHED_TASK_HINT}`;
                }
                return {
                    output,
                    ...(res.isError ? { isError: true } : {}),
                    ...compactObj({ raw: res.structured }),
                };
            } catch (e) {
                return errRes(formatErrorMessage(e));
            }
        }
        const handlers: Record<
            string,
            () => DriverToolExecutionResult | Promise<DriverToolExecutionResult>
        > = {
            memory: () => this.#handleMemory(scope, input),
            ui_render: () => this.#handleUiRender(scope, input),
            agent_inspect: () => this.#handleAgentInspect(scope, input),
            agent_spawn: () => this.#handleAgentSpawn(scope, input),
            agent_poll: () => this.#handleAgentPoll(scope, input, signal),
            agent_interact: () => this.#handleAgentInteract(scope, input),
            agent_manage: () => this.#handleAgentManage(scope, input),
            board: () => this.#handleBoard(scope, input),
            event_wait: () => this.#handleEventWait(scope, input, signal, onProgress),
            trigger_manage: () => this.#handleTriggerManage(scope, input),
            channel: () => this.#handleChannel(scope, input),
        };
        const fn = handlers[toolName];
        if (!fn) return errRes(`Unknown or unavailable bridge tool: ${toolName}`);
        const nativeGateErr = await this.#enforceNativeBridgePolicy(
            scope,
            toolName,
            input,
            rawInput,
        );
        if (nativeGateErr !== undefined) return errRes(nativeGateErr);
        const result = await fn();
        if (
            !result.isError &&
            result.raw !== undefined &&
            Buffer.byteLength(result.output, "utf8") > MAX_BRIDGE_TOOL_OUTPUT_BYTES
        ) {
            return capBridgeJsonOutput(result.raw, {
                sessionId: scope.sid,
                toolName,
            });
        }
        return result;
    }
    async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const method = req.method ?? "GET";
        if (method !== "POST" && method !== "GET" && method !== "DELETE")
            return writeRpcErr(
                res,
                405,
                null,
                -32600,
                "Method Not Allowed; use GET, POST, or DELETE.",
                { allow: "GET, POST, DELETE" },
            );
        const token = extractBearer(req);
        const scope = token ? this.resolveScope(token) : undefined;
        if (!token || !scope)
            return writeRpcErr(
                res,
                401,
                null,
                -32001,
                token ? "Invalid or expired bridge token." : "Missing scoped bridge Bearer token.",
            );
        const reqSid = headerStr(req, "mcp-session-id");
        const rawExp = headerStr(req, MCP_TOOL_EXPOSURE_HEADER);
        const reqExp =
            rawExp && VALID_EXPOSURES.has(rawExp) ? (rawExp as C.McpToolExposureMode) : undefined;
        if (method !== "POST") {
            if (!reqSid)
                return writeRpcErr(res, 400, null, -32600, "Missing Mcp-Session-Id header.");
            const sess = this.#sessionsById.get(reqSid);
            if (!sess || sess.token !== token)
                return writeRpcErr(res, 404, null, -32001, "Unknown or expired MCP session.");
            if (method === "DELETE") {
                this.#closeSession(reqSid);
                res.writeHead(204);
                res.end();
                return;
            }
            return this.#openSseStream(sess, res);
        }
        let body: unknown;
        try {
            body = await readJsonBody(req, { maxBytes: 2 * 1024 * 1024, allowEmpty: true });
        } catch (e) {
            return writeRpcErr(res, 400, null, -32700, `Parse error: ${formatErrorMessage(e)}`);
        }
        if (!isRecord(body))
            return writeRpcErr(res, 400, null, -32600, "Invalid JSON-RPC request object.");
        const id = (body.id as string | number | null | undefined) ?? null;
        const rpcMethod = asString(body.method);
        if (!rpcMethod) return writeRpcErr(res, 400, id, -32600, "Missing JSON-RPC method.");
        let session: McpBridgeSession | undefined;
        if (rpcMethod !== "initialize" && reqSid) {
            const found = this.#sessionsById.get(reqSid);
            if (!found || found.token !== token)
                return writeRpcErr(res, 404, id, -32001, "Unknown or expired MCP session.");
            session = found;
        }
        const sHeaders = session ? { "mcp-session-id": session.sessionId } : undefined;
        const ac = new AbortController();
        const onClose = (): void => {
            if (!res.writableEnded) ac.abort();
        };
        res.on("close", onClose);
        try {
            await this.#dispatchRpc(
                res,
                scope,
                token,
                session,
                sHeaders,
                id,
                rpcMethod,
                body,
                reqExp,
                ac.signal,
            );
        } catch (e) {
            if (!res.headersSent)
                writeRpcErr(res, 200, id, -32603, formatErrorMessage(e), sHeaders);
        } finally {
            res.off("close", onClose);
        }
    }
    #openSseStream(sess: McpBridgeSession, res: ServerResponse): void {
        res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "mcp-session-id": sess.sessionId,
        });
        res.write(": connected\n\n");
        sess.sseStreams.add(res);
        const timer = setInterval(() => {
            if (res.writableEnded) return this.#detachSse(sess, res);
            try {
                res.write(": keepalive\n\n");
            } catch {
                this.#detachSse(sess, res);
            }
        }, MCP_SSE_KEEPALIVE_MS);
        timer.unref();
        sess.keepaliveTimers.set(res, timer);
        res.on("close", () => this.#detachSse(sess, res));
    }
    async #dispatchRpc(
        res: ServerResponse,
        scope: BridgeScopeGrant,
        token: string,
        session: McpBridgeSession | undefined,
        sHeaders: Readonly<Record<string, string>> | undefined,
        id: string | number | null,
        rpcMethod: string,
        body: Record<string, unknown>,
        reqExp: C.McpToolExposureMode | undefined,
        signal: AbortSignal,
    ): Promise<void> {
        if (rpcMethod === "initialize") {
            const sessionId = randomBytes(16).toString("hex");
            const exp = reqExp ?? scope.exposureMode;
            this.#sessionsById.set(sessionId, {
                sessionId,
                token,
                threadId: scope.threadId,
                ...compactObj({ exposureMode: exp }),
                toolNamesDigest: this.listToolsForScope(scope, {
                    sessionId,
                    ...compactObj({ exposureMode: exp }),
                })
                    .map((d) => d.name)
                    .join(","),
                sseStreams: new Set(),
                keepaliveTimers: new Map(),
            });
            return writeRpc(
                res,
                200,
                {
                    jsonrpc: "2.0",
                    id,
                    result: {
                        protocolVersion: MCP_PROTOCOL_VERSION,
                        capabilities: { tools: { listChanged: true } },
                        serverInfo: { name: "devshell-harness-bridge", version: "0.1.0" },
                    },
                },
                { "mcp-session-id": sessionId },
            );
        }
        if (rpcMethod === "notifications/initialized") {
            res.writeHead(202, sHeaders);
            res.end();
            return;
        }
        if (rpcMethod === "ping")
            return writeRpc(res, 200, { jsonrpc: "2.0", id, result: {} }, sHeaders);
        if (session && reqExp) session.exposureMode = reqExp;
        const listOpts = compactObj({
            exposureMode: reqExp ?? session?.exposureMode ?? scope.exposureMode,
            sessionId: session?.sessionId,
        });
        if (rpcMethod === "tools/list") {
            const list = this.listToolsForScope(scope, listOpts);
            if (session) session.toolNamesDigest = list.map((d) => d.name).join(",");
            return writeRpc(
                res,
                200,
                {
                    jsonrpc: "2.0",
                    id,
                    result: {
                        tools: list.map(({ name, description, inputSchema }) => ({
                            name,
                            description,
                            inputSchema,
                        })),
                    },
                },
                sHeaders,
            );
        }
        if (rpcMethod !== "tools/call")
            return writeRpcErr(res, 200, id, -32601, `Method not found: ${rpcMethod}`, sHeaders);
        const params = isRecord(body.params) ? body.params : {};
        const toolName = asString(params.name);
        if (!toolName)
            return writeRpcErr(
                res,
                200,
                id,
                -32602,
                "Missing params.name for tools/call.",
                sHeaders,
            );
        const meta = isRecord(params._meta) ? params._meta : undefined;
        const pToken =
            typeof meta?.progressToken === "string" || typeof meta?.progressToken === "number"
                ? meta.progressToken
                : undefined;
        let pCount = 0;
        const onProgress =
            session && pToken !== undefined
                ? (chunk: string) =>
                      this.#broadcastSse(session, {
                          jsonrpc: "2.0",
                          method: "notifications/progress",
                          params: {
                              progressToken: pToken,
                              progress: (pCount += 1),
                              message: chunk,
                          },
                      })
                : undefined;
        const result = await this.callToolForScope(
            scope,
            toolName,
            (params.arguments ?? {}) as C.JsonValue,
            signal,
            onProgress,
            listOpts,
        );
        writeRpc(
            res,
            200,
            {
                jsonrpc: "2.0",
                id,
                result: {
                    content: [{ type: "text", text: result.output }],
                    isError: result.isError === true,
                },
            },
            sHeaders,
        );
    }

    // ---- Progressive Discovery ----

    #partitionTools(
        scope: BridgeScopeGrant,
        all: readonly DriverToolDescriptor[],
        options?: BridgeToolListOptions,
    ) {
        const coreDs =
            scope.executionMode !== "devshell-disabled" &&
            (scope.driverKind === "native" || scope.executionMode === "devshell-strict");
        const ptc =
            options?.enableProgrammaticToolCalling ?? scope.enableProgrammaticToolCalling ?? false;
        const direct: DriverToolDescriptor[] = [];
        const deferred: DriverToolDescriptor[] = [];
        for (const t of all) {
            const isDirect =
                (coreDs && DEVSHELL_CORE_DIRECT_TOOLS.has(t.name)) ||
                (ptc && scope.executionMode !== "devshell-disabled" && t.name === "ds_code_eval") ||
                t.name === AGENT_INSPECT_TOOL.name ||
                t.name === AGENT_INTERACT_TOOL.name ||
                t.name === AGENT_SPAWN_TOOL.name ||
                t.name === UI_RENDER_TOOL.name;
            (isDirect ? direct : deferred).push(t);
        }
        return { direct, deferred };
    }
    #getLoadedTools(key: string): ReadonlySet<string> | undefined {
        const set = this.#loadedToolsBySession.get(key);
        if (!set) return undefined;
        this.#loadedToolsBySession.delete(key);
        this.#loadedToolsBySession.set(key, set);
        return set;
    }
    #recordLoadedTools(key: string, names: readonly string[]): void {
        if (!names.length) return;
        const set = this.#loadedToolsBySession.get(key) ?? new Set<string>();
        for (const n of names) set.add(n);
        setBoundedMapEntry(this.#loadedToolsBySession, key, set, MAX_DEFERRED_SESSIONS);
    }
    #isDeferred(scope: BridgeScopeGrant, name: string, options?: BridgeToolListOptions): boolean {
        const mode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        if (mode === "eager") return false;
        if (
            !this.#partitionTools(scope, this.listAllAvailableTools(scope), options).deferred.some(
                (t) => t.name === name,
            )
        )
            return false;
        return (
            mode !== "deferred" ||
            !this.#getLoadedTools(options?.sessionId ?? `thread:${scope.threadId}`)?.has(name)
        );
    }
    #handleToolSearch(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
        options?: BridgeToolListOptions,
    ): DriverToolExecutionResult {
        const trimmed = (asString(input.query) ?? "").trim();
        const mode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        const all = this.listAllAvailableTools(scope).filter(
            (t) => t.name !== TOOL_SEARCH_NAME && t.name !== TOOL_CALL_NAME,
        );
        const { deferred } = this.#partitionTools(scope, all, options);
        const terms = trimmed
            .toLowerCase()
            .split(/[^a-z0-9_]+/u)
            .filter(Boolean);
        if (!terms.length || trimmed === "*" || trimmed.toLowerCase() === "list") {
            const cat = deferred.length ? deferred : all;
            return packToolSearch({
                query: trimmed || "*",
                candidates: cat,
                totalMatches: cat.length,
                includeSchemas: false,
            });
        }
        const qLower = trimmed.toLowerCase();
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
        const top = scored.slice(0, MAX_TOOL_SEARCH_RESULTS).map((x) => x.tool);
        if (mode === "deferred" && top.length) {
            this.#recordLoadedTools(
                options?.sessionId ?? `thread:${scope.threadId}`,
                top.map((t) => t.name),
            );
            this.notifyToolsListChanged(scope.threadId);
        }
        return packToolSearch({
            query: trimmed,
            candidates: top,
            totalMatches: scored.length,
            includeSchemas: mode !== "deferred",
        });
    }
    async #handleToolCall(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
        options?: BridgeToolListOptions,
    ): Promise<DriverToolExecutionResult> {
        const name = asString(input.name)?.trim();
        if (!name) return errRes('tool_call requires a non-empty string "name".');
        if (name === TOOL_SEARCH_NAME || name === TOOL_CALL_NAME)
            return errRes(`Recursive invocation of "${name}" via tool_call is not permitted.`);
        if (!this.listAllAvailableTools(scope).some((t) => t.name === name))
            return errRes(`Unknown or unavailable bridge tool: ${name}`);
        return await this.callToolForScope(
            scope,
            name,
            (input.arguments ?? {}) as C.JsonValue,
            signal,
            onProgress,
            options,
        );
    }

    // ---- SSE Lifecycle ----

    #broadcastSse(s: McpBridgeSession, payload: unknown): void {
        const frame = `data: ${JSON.stringify(payload)}\n\n`;
        for (const stream of [...s.sseStreams]) {
            if (stream.writableEnded) {
                this.#detachSse(s, stream);
                continue;
            }
            try {
                stream.write(frame);
            } catch {
                this.#detachSse(s, stream);
            }
        }
    }
    #detachSse(s: McpBridgeSession, stream: ServerResponse): void {
        s.sseStreams.delete(stream);
        const t = s.keepaliveTimers.get(stream);
        if (t) {
            clearInterval(t);
            s.keepaliveTimers.delete(stream);
        }
    }
    #closeSession(sessionId: string): void {
        const s = this.#sessionsById.get(sessionId);
        if (!s) return;
        this.#sessionsById.delete(sessionId);
        this.#loadedToolsBySession.delete(sessionId);
        for (const stream of [...s.sseStreams]) {
            this.#detachSse(s, stream);
            if (!stream.writableEnded) {
                try {
                    stream.end();
                } catch {
                    /* ignore */
                }
            }
        }
    }
    #closeSessionsForToken(token: string): void {
        for (const [id, s] of [...this.#sessionsById.entries()])
            if (s.token === token) this.#closeSession(id);
    }

    // ---- Policy & Approval Gate ----

    #resolveEffectivePolicy(scope: BridgeScopeGrant): C.EffectivePermissionPolicy {
        const fromHost = this.#host.getEffectivePolicy?.(scope);
        if (fromHost) return fromHost;
        const rules = this.#host.store.listEffectivePermissionRules(
            scope.projectId,
            scope.threadId,
        );
        if (scope.policy) return { ...scope.policy, rules };
        const thread = this.#host.store.getThread(scope.threadId);
        return {
            approvalProfile: thread?.approvalProfile ?? scope.approvalProfile ?? "workspace-auto",
            boundary: thread?.capabilityBoundary ?? {
                executionMode: scope.executionMode,
                workspaceScope: "project-root",
                canSpawn: scope.canSpawn,
                maxDepth: Math.max(0, scope.maxDepth - scope.currentDepth),
                ...compactObj({ allowedInstances: scope.allowedInstances }),
            },
            rules,
        };
    }
    async #enforceBridgePolicy(
        scope: BridgeScopeGrant,
        toolName: string,
        rawInput: C.JsonValue,
    ): Promise<string | undefined> {
        const policy = this.#resolveEffectivePolicy(scope);
        const primary = scope.primaryInstance ?? scope.toolSurface?.session.instance ?? "local";
        let reqInst: string | undefined;
        try {
            reqInst = extractRequestedInstance({ toolName, input: rawInput });
        } catch (e) {
            return formatErrorMessage(e) || "Unknown or unavailable instance.";
        }
        const allowedInst = policy.boundary.allowedInstances ?? scope.allowedInstances;
        if (
            allowedInst &&
            !isInstanceAllowed(reqInst, { allowedInstances: allowedInst, primaryInstance: primary })
        ) {
            return "Unknown or unavailable instance.";
        }
        const targetInst = reqInst ?? primary;
        const isRemote = this.#host.isLocalInstance
            ? !(await this.#host.isLocalInstance(targetInst))
            : scope.isLocalHost !== undefined && (!reqInst || reqInst === primary)
              ? !scope.isLocalHost
              : Boolean(reqInst && reqInst !== primary);
        const mutating = !READ_ONLY_TOOLS.has(toolName);
        if (!isRemote && policy.boundary.workspaceScope !== "unrestricted" && scope.workspacePath) {
            for (const p of extractInputPaths(rawInput)) {
                if (!(await isPathWithinRootReal(scope.workspacePath, p))) {
                    return `Path "${p}" escapes the permitted ${policy.boundary.workspaceScope} boundary.`;
                }
            }
        }
        if (policy.approvalProfile === "plan" && mutating)
            return `Plan mode is read-only; tool "${toolName}" is not permitted.`;
        const ruleDec = evaluatePermissionRules(policy.rules, toolName, rawInput);
        if (ruleDec === "deny") return `Tool "${toolName}" is denied by permission policy.`;
        if (!mutating || policy.approvalProfile === "full-auto" || ruleDec === "allow")
            return undefined;
        if (
            policy.approvalProfile === "workspace-auto" &&
            WORKSPACE_EDIT_TOOLS.has(toolName) &&
            !isRemote
        )
            return undefined;
        if (!this.#host.requestBridgeApproval)
            return `Tool "${toolName}" requires approval, but approval handler is unavailable.`;
        const targetText = extractCommandOrTargetText(rawInput);
        const summary = targetText
            ? `${toolName}: ${targetText.length > 140 ? `${targetText.slice(0, 140)}...` : targetText}`
            : `Execute bridge tool ${toolName}`;
        const decision = await this.#host.requestBridgeApproval(scope, {
            toolName,
            summary,
            input: rawInput,
            suggestedRule: suggestPermissionRule(toolName, rawInput),
        });
        return decision === "deny"
            ? `Execution of "${toolName}" was denied by approval policy.`
            : undefined;
    }
    async #enforceNativeBridgePolicy(
        scope: BridgeScopeGrant,
        toolName: string,
        input: Record<string, unknown>,
        rawInput: C.JsonValue,
    ): Promise<string | undefined> {
        const policy = this.#resolveEffectivePolicy(scope);
        const ruleDec = evaluatePermissionRules(policy.rules, toolName, rawInput);
        if (ruleDec === "deny") return `Tool "${toolName}" is denied by permission policy.`;
        if (!isMutatingNativeBridgeCall(toolName, input)) return undefined;
        const action = asString(input.action)?.trim();
        const label = action ? `${toolName}(${action})` : toolName;
        if (policy.approvalProfile === "plan") {
            return `Plan mode is read-only; tool "${label}" is not permitted.`;
        }
        if (policy.approvalProfile !== "supervised" || ruleDec === "allow") {
            return undefined;
        }
        if (!this.#host.requestBridgeApproval) {
            return `Tool "${label}" requires approval, but approval handler is unavailable.`;
        }
        const detail =
            asString(input.name) ??
            asString(input.key) ??
            asString(input.label) ??
            asString(input.title) ??
            asString(input.channelId) ??
            asString(input.bindingId) ??
            asString(input.text);
        const summary = detail
            ? `${label}: ${detail.length > 120 ? `${detail.slice(0, 120)}...` : detail}`
            : `Execute bridge tool ${label}`;
        const decision = await this.#host.requestBridgeApproval(scope, {
            toolName,
            summary,
            input: rawInput,
            suggestedRule: suggestPermissionRule(toolName, rawInput),
        });
        return decision === "deny"
            ? `Execution of "${label}" was denied by approval policy.`
            : undefined;
    }

    // ---- Memory & UI ----

    #handleMemory(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult | Promise<DriverToolExecutionResult> {
        const action = asString(input.action)?.trim();
        if (action === "search") return this.#handleMemorySearch(scope, input);
        if (action === "get") return this.#handleMemoryGet(scope, input);
        if (action === "upsert") return this.#handleMemoryUpsert(scope, input);
        if (action === "delete") return this.#handleMemoryDelete(scope, input);
        return errRes('memory requires action: "search", "get", "upsert", or "delete".');
    }
    #handleMemorySearch(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const reqScope = asString(input.scope) as C.MemoryScope | undefined;
        const query = asString(input.query);
        const limit = asNumber(input.limit) ?? 20;
        const scopes: C.MemoryScope[] =
            reqScope === "global" || reqScope === "project" || reqScope === "thread"
                ? [reqScope]
                : ["thread", "project", "global"];
        const merged = new Map<string, C.MemoryRecord>();
        for (const sc of scopes) {
            for (const r of this.#host.store.searchMemories({
                scope: sc,
                query,
                limit,
                ...(sc === "project" ? { projectId: scope.projectId } : {}),
                ...(sc === "thread" ? { threadId: scope.threadId } : {}),
            })) {
                merged.set(r.id, r);
            }
        }
        return cappedJson(
            { memories: [...merged.values()].slice(0, limit) },
            { sessionId: scope.sid, toolName: "memory" },
        );
    }
    #handleMemoryGet(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const id = asString(input.id);
        if (id) {
            const found = this.#host.store.getMemory(id);
            return found && this.#canReadMemory(scope, found)
                ? okJson({ memory: found })
                : errRes("Memory not found.");
        }
        const key = asString(input.key);
        if (!key) return errRes('Provide either "id" or "key" to memory(action="get").');
        const ms = (asString(input.scope) as C.MemoryScope | undefined) ?? "project";
        const found = this.#host.store.findMemoryByKey(
            ms,
            key,
            ms === "project" ? scope.projectId : undefined,
            ms === "thread" ? scope.threadId : undefined,
        );
        return found ? okJson({ memory: found }) : errRes("Memory not found.");
    }
    async #handleMemoryUpsert(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const ms = asString(input.scope) as C.MemoryScope | undefined;
        const key = asString(input.key)?.trim();
        const title = asString(input.title)?.trim();
        const content = asString(input.content);
        if (ms !== "global" && ms !== "project" && ms !== "thread")
            return errRes('Invalid memory scope; expected "global", "project", or "thread".');
        if (!key || !title || content === undefined)
            return errRes('memory(action="upsert") requires scope, key, title, and content.');
        const id = asString(input.id);
        if (id) {
            const ex = this.#host.store.getMemory(id);
            if (ex && !this.#canReadMemory(scope, ex)) return errRes("Memory not found.");
        }
        try {
            return okJson({
                memory: await this.#host.upsertMemory(scope, {
                    id,
                    scope: ms,
                    key,
                    title,
                    content,
                    tags: asStringArray(input.tags),
                }),
            });
        } catch (e) {
            return errRes(formatErrorMessage(e));
        }
    }
    async #handleMemoryDelete(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const id = asString(input.id)?.trim();
        let found: C.MemoryRecord | undefined;
        if (id) {
            const mem = this.#host.store.getMemory(id);
            if (mem && this.#canReadMemory(scope, mem)) found = mem;
        } else {
            const key = asString(input.key)?.trim();
            if (!key) return errRes('Provide either "id" or "key" to memory(action="delete").');
            const ms = (asString(input.scope) as C.MemoryScope | undefined) ?? "project";
            if (ms !== "global" && ms !== "project" && ms !== "thread")
                return errRes('Invalid memory scope; expected "global", "project", or "thread".');
            found = this.#host.store.findMemoryByKey(
                ms,
                key,
                ms === "project" ? scope.projectId : undefined,
                ms === "thread" ? scope.threadId : undefined,
            );
        }
        if (!found) return errRes("Memory not found.");
        try {
            if (this.#host.deleteMemory) {
                return okJson(await this.#host.deleteMemory(scope, found.id));
            }
            this.#host.store.appendEvent(
                { type: "memory.deleted", memoryId: found.id },
                { projectId: found.projectId, threadId: found.threadId },
            );
            return okJson({ memoryId: found.id, deleted: true });
        } catch (e) {
            return errRes(formatErrorMessage(e));
        }
    }
    async #handleUiRender(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        if (!isRecord(input.root) || typeof input.root.type !== "string" || !input.root.type.trim())
            return errRes(
                'ui_render requires "root" to be an object with a non-empty string "type".',
            );
        let state: C.UiStateMap | undefined;
        if (input.state !== undefined) {
            if (!isRecord(input.state)) return errRes('ui_render "state" must be a flat object.');
            const bad = Object.entries(input.state).find(
                ([, v]) => !/^(string|number|boolean)$/u.test(typeof v),
            );
            if (bad)
                return errRes(`ui_render "state.${bad[0]}" must be string, number, or boolean.`);
            state = input.state as C.UiStateMap;
        }
        const spec = compactObj({
            title: asString(input.title)?.trim() || undefined,
            summary: asString(input.summary)?.trim() || undefined,
            state,
            root: input.root as unknown as C.UiNode,
        }) as C.UiRenderSpec;
        if (Buffer.byteLength(JSON.stringify(spec), "utf8") > MAX_UI_RENDER_BYTES)
            return errRes(`ui_render spec exceeds ${MAX_UI_RENDER_BYTES}-byte limit.`);
        const plainText = extractUiPlainText(spec);
        const itemId = this.#host.emitUiRender
            ? (await this.#host.emitUiRender(scope, spec, plainText)).itemId
            : (() => {
                  const id = `ui:${randomUUID()}`;
                  this.#host.store.appendEvent(
                      {
                          type: "item.appended",
                          item: compactObj({
                              kind: "ui_render" as const,
                              id,
                              threadId: scope.threadId,
                              turnId:
                                  this.#host.store.getThread(scope.threadId)?.lastTurnId ?? "ui",
                              seq: this.#host.store.nextItemSeq(scope.threadId),
                              spec,
                              plainText: plainText || undefined,
                              createdAt: new Date().toISOString(),
                          }) as C.UiRenderStepItem,
                      },
                      { projectId: scope.projectId, sid: scope.sid, threadId: scope.threadId },
                  );
                  return id;
              })();
        return okJson({
            ok: true,
            itemId,
            summary: spec.title ?? spec.summary ?? "Rendered interactive UI",
        });
    }
    #handleAgentInspect(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const view = asString(input.view)?.trim();
        if (view === "threads") {
            const lcCheck = checkOptEnum<C.ThreadLifecycle | "all">(
                asString(input.lifecycle),
                ["alive", "settled", "archived", "terminated", "all"],
                "lifecycle",
            );
            if (!lcCheck.ok) return errRes(lcCheck.err);
            const activeOnly = asBoolean(input.activeOnly);
            const limit = Math.min(Math.max(1, Math.floor(asNumber(input.limit) ?? 20)), 100);
            const threads = this.#host.store.searchThreads(asString(input.query) ?? "", {
                projectId: scope.projectId,
                lifecycle: lcCheck.value ?? "all",
                activeOnly,
                limit,
            });
            const activeStates = new Set<C.RunState>([
                "queued",
                "starting",
                "running",
                "waiting_approval",
                "settling",
            ]);
            const nowMs = Date.now();
            return cappedJson(
                {
                    threads: threads.map((t) => {
                        const expMs = t.promptCacheExpiresAt
                            ? Date.parse(t.promptCacheExpiresAt)
                            : NaN;
                        const cacheStatus: "warm" | "expired" | "unknown" = !Number.isFinite(expMs)
                            ? "unknown"
                            : expMs > nowMs
                              ? "warm"
                              : "expired";
                        return compactObj({
                            id: t.id,
                            sid: t.sid,
                            path: t.path,
                            title: t.title,
                            driverKind: t.driverKind,
                            driverInstanceId: t.driverInstanceId,
                            model: t.model,
                            parentPath: t.parentPath,
                            runState: t.runState,
                            lifecycle: t.lifecycle,
                            isSelf: t.id === scope.threadId,
                            isActive: activeStates.has(t.runState),
                            promptCacheExpiresAt: t.promptCacheExpiresAt,
                            cacheStatus,
                            updatedAt: t.updatedAt,
                        });
                    }),
                },
                { sessionId: scope.sid, toolName: "agent_inspect" },
            );
        }
        if (view === "drivers") {
            const drvCheck = checkOptEnum<C.DriverKind>(
                asString(input.driver),
                ["native", "claude", "codex", "acp"],
                "driver",
            );
            if (!drvCheck.ok) return errRes(drvCheck.err);
            const includeUnavailable = asBoolean(input.includeUnavailable) === true;
            const policy = this.#resolveEffectivePolicy(scope);
            const allowedDrivers = policy.boundary.allowedDrivers;
            const entries: readonly C.DriverStatusEntry[] = this.#host.listDriverStatuses
                ? this.#host.listDriverStatuses()
                : this.#host.store.listDriverConfigs().map((config) => ({
                      config,
                      capabilities: {
                          streaming: true,
                          thinking: false,
                          resume: false,
                          steer: false,
                          followUp: true,
                          fork: false,
                          rollbackConversation: false,
                          approvalInterception: false,
                          mcpInjection: false,
                          disableBuiltinTools: false,
                          modelSelection: true,
                          reasoningEffort: false,
                          planMode: false,
                          availableCommands: false,
                      },
                      available: config.enabled,
                      status: config.enabled ? "ready" : "disabled",
                  }));
            const drivers = entries
                .filter((e) => {
                    if (!e.config.enabled) return false;
                    if (allowedDrivers && !allowedDrivers.includes(e.config.driver)) return false;
                    if (drvCheck.value && e.config.driver !== drvCheck.value) return false;
                    if (!includeUnavailable && !e.available) return false;
                    return true;
                })
                .map((e) =>
                    compactObj({
                        driverInstanceId: e.config.id,
                        name: e.config.name,
                        driver: e.config.driver,
                        available: e.available,
                        status: e.status,
                        defaultModel: e.config.model,
                        defaultReasoningEffort: e.config.defaultReasoningEffort,
                        reasoningLevels: e.reasoningLevels,
                        models:
                            e.models?.map((m) =>
                                compactObj({
                                    id: m.id,
                                    label: m.label,
                                    contextWindow: m.contextWindow,
                                    reasoningLevels: m.reasoningLevels,
                                    defaultEffort: m.defaultEffort,
                                    isDefault: m.isDefault,
                                    supportsVision: m.supportsVision,
                                }),
                            ) ?? e.config.models?.map((id) => ({ id, label: id })),
                        capabilities: e.capabilities,
                        detail: e.detail,
                    }),
                );
            return cappedJson({ drivers }, { sessionId: scope.sid, toolName: "agent_inspect" });
        }
        if (view === "transcript") return this.#handleInspectTranscript(scope, input);
        return errRes('agent_inspect requires view: "threads", "drivers", or "transcript".');
    }
    async #handleBoard(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const action = asString(input.action)?.trim();
        if (action === "read") {
            return cappedJson(
                {
                    sid: scope.sid,
                    posts: this.#host.store.listBoardPosts(scope.sid, asNumber(input.limit) ?? 30),
                },
                { sessionId: scope.sid, toolName: "board" },
            );
        }
        if (action === "post") {
            const title = asString(input.title)?.trim();
            const content = asString(input.content);
            return title && content !== undefined
                ? okJson({ post: await this.#host.postBoard(scope, title, content) })
                : errRes('board(action="post") requires "title" and "content".');
        }
        return errRes('board requires action: "read" or "post".');
    }

    // ---- Multi-Agent & Board ----

    async #handleAgentSpawn(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const policy = this.#resolveEffectivePolicy(scope);
        if (
            !scope.canSpawn ||
            !policy.boundary.canSpawn ||
            scope.currentDepth >= scope.maxDepth ||
            policy.boundary.maxDepth <= 0
        )
            return errRes(`Agent spawning is disabled or maxDepth (${scope.maxDepth}) reached.`);
        const name = asString(input.name)?.trim();
        const task = asString(input.task)?.trim();
        if (!name || !task) return errRes("agent_spawn requires non-empty 'name' and 'task'.");
        const driver = checkOptEnum<C.DriverKind>(
            asString(input.driver),
            ["native", "claude", "codex", "acp"],
            "driver",
        );
        const executionMode = checkOptEnum<C.ExecutionMode>(
            asString(input.executionMode),
            ["local-hybrid", "devshell-strict", "devshell-disabled"],
            "executionMode",
        );
        const approvalProfile = checkOptEnum<C.ApprovalProfile>(
            asString(input.approvalProfile),
            ["plan", "supervised", "workspace-auto", "full-auto"],
            "approvalProfile",
        );
        const reasoningEffort = checkOptEnum<C.ReasoningEffort>(
            asString(input.reasoningEffort),
            ["none", "low", "medium", "high", "xhigh", "max"],
            "reasoningEffort",
        );
        if (!driver.ok) return errRes(driver.err);
        if (!executionMode.ok) return errRes(executionMode.err);
        if (!approvalProfile.ok) return errRes(approvalProfile.err);
        if (!reasoningEffort.ok) return errRes(reasoningEffort.err);
        if (
            driver.value &&
            policy.boundary.allowedDrivers &&
            !policy.boundary.allowedDrivers.includes(driver.value)
        )
            return errRes(`Driver "${driver.value}" is not permitted by capability boundary.`);
        try {
            const result = await this.#host.spawnAgent(scope, {
                name,
                task,
                ...compactObj({
                    profile: asString(input.profile),
                    fork: asBoolean(input.fork),
                    driver: driver.value,
                    driverInstanceId: asString(input.driverInstanceId),
                    model: asString(input.model),
                    worktree: asBoolean(input.worktree),
                    executionMode: executionMode.value,
                    approvalProfile: approvalProfile.value,
                    reasoningEffort: reasoningEffort.value,
                }),
            });
            this.notifyToolsListChanged(scope.threadId);
            return okJson(result);
        } catch (e) {
            return errRes(formatErrorMessage(e));
        }
    }
    async #handleAgentPoll(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
        signal: AbortSignal,
    ): Promise<DriverToolExecutionResult> {
        const reqAgents = asStringArray(input.agents);
        const cursor = Math.max(0, Math.floor(asNumber(input.cursor) ?? 0));
        const timeoutMs = Math.min(
            Math.max(0, Math.floor(asNumber(input.timeoutMs) ?? 0)),
            MAX_AGENT_POLL_TIMEOUT_MS,
        );
        const targetIds = new Set<string>([scope.threadId]);
        if (reqAgents?.length) {
            for (const ref of reqAgents) {
                const resolved = this.#resolveProjectThread(scope, ref);
                if (!resolved) return errRes("Unknown Agent");
                targetIds.add(resolved.id);
            }
        } else {
            for (const c of this.#host.store.listChildThreads(scope.threadId)) targetIds.add(c.id);
        }
        const collect = () => {
            const listed = this.#host.store.listPollEventsAfter(
                this.#host.store.eventLogId,
                cursor,
                [...targetIds],
                200,
            );
            if (!listed.valid)
                return {
                    events: [] as C.AgentPollEvent[],
                    seq: Math.max(cursor, this.#host.store.latestSeq),
                };
            return {
                events: listed.events
                    .map((e) => this.#toPollEvent(e, targetIds, scope.threadId))
                    .filter((e): e is C.AgentPollEvent => e !== undefined),
                seq: listed.highestScannedSeq,
            };
        };
        let res = collect();
        if (!res.events.length && timeoutMs > 0 && !signal.aborted) {
            await new Promise<void>((done) => {
                let fin = false;
                const stop = (): void => {
                    if (fin) return;
                    fin = true;
                    clearTimeout(t);
                    unsub();
                    signal.removeEventListener("abort", stop);
                    done();
                };
                const unsub = this.#host.store.subscribe((e) => {
                    if (e.seq > cursor && this.#toPollEvent(e, targetIds, scope.threadId)) stop();
                });
                const t = setTimeout(stop, timeoutMs);
                signal.addEventListener("abort", stop, { once: true });
            });
            res = collect();
        }
        const agents: C.AgentPollAgentState[] = [];
        for (const id of targetIds) {
            if (id === scope.threadId) continue;
            const latest = this.#host.store.getThread(id);
            if (latest) {
                agents.push({
                    agent: latest.path,
                    threadId: latest.id,
                    lifecycle: latest.lifecycle,
                    runState: latest.runState,
                    pendingApprovalCount: latest.pendingApprovalCount,
                });
            }
        }
        return cappedJson(
            { self: scope.selfPath, cursor: res.seq, events: res.events, agents },
            { sessionId: scope.sid, toolName: "agent_poll" },
        );
    }
    async #handleAgentInteract(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const ref = asString(input.agent)?.trim();
        const message = asString(input.message);
        const modeCheck = checkOptEnum<C.InteractMode>(
            asString(input.mode),
            ["followUp", "steer", "interrupt"],
            "mode",
        );
        if (!ref || !message) return errRes("agent_interact requires 'agent' and 'message'.");
        if (!modeCheck.ok) return errRes(modeCheck.err);
        const mode = modeCheck.value ?? "followUp";
        const target = this.#resolveProjectThread(scope, ref);
        if (!target) return errRes("Unknown Agent");
        if (target.id === scope.threadId) return errRes("Cannot execute agent_interact on self.");
        if (
            mode === "interrupt" &&
            (target.sid !== scope.sid || !isDescendantPath(target.path, scope.selfPath))
        ) {
            return errRes(
                'Mode "interrupt" is only permitted for descendant agents within the same session.',
            );
        }
        try {
            return okJson(
                await this.#host.interactAgent(scope, target, {
                    agent: target.path,
                    message,
                    mode,
                }),
            );
        } catch (e) {
            return errRes(formatErrorMessage(e));
        }
    }
    async #handleAgentManage(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const ref = asString(input.agent)?.trim();
        const action = asString(input.action) as C.AgentManageAction | undefined;
        if (!ref || (action !== "interrupt" && action !== "terminate")) {
            return errRes('agent_manage requires "agent" and action ("interrupt" | "terminate").');
        }
        const target = this.#resolveProjectThread(scope, ref);
        if (!target) return errRes("Unknown Agent");
        if (target.id === scope.threadId) return errRes("Cannot execute agent_manage on self.");
        if (target.sid !== scope.sid || !isDescendantPath(target.path, scope.selfPath))
            return errRes("Unknown Agent");
        try {
            return okJson(
                await this.#host.manageAgent(scope, target, {
                    agent: target.path,
                    action,
                    ...compactObj({ reason: asString(input.reason) }),
                }),
            );
        } catch (e) {
            return errRes(formatErrorMessage(e));
        }
    }
    #handleInspectTranscript(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const ref = asString(input.agent)?.trim();
        if (!ref) return errRes('agent_inspect(view="transcript") requires "agent".');
        const target = this.#resolveProjectThread(scope, ref, { allowInactive: true });
        if (!target) return errRes("Unknown Agent");
        const limit = Math.min(Math.max(1, Math.floor(asNumber(input.limit) ?? 30)), 100);
        const maxChars = Math.min(
            Math.max(200, Math.floor(asNumber(input.maxChars) ?? 2_000)),
            8_000,
        );
        const clip = (s: string): string =>
            s.length > maxChars ? `${s.slice(0, maxChars)}...` : s;
        const all = this.#host.store.listItems(target.id);
        const items = all.slice(-limit).map((i) => {
            const base = compactObj({
                id: i.id,
                seq: i.seq,
                kind: i.kind,
                createdAt: i.createdAt,
                turnId: i.turnId,
            });
            if (
                i.kind === "user_message" ||
                i.kind === "assistant_message" ||
                i.kind === "thinking" ||
                i.kind === "system_notice"
            )
                return { ...base, text: clip(i.text) };
            if (i.kind === "tool_call")
                return compactObj({
                    ...base,
                    toolName: i.toolName,
                    status: i.status,
                    output: i.output ? clip(i.output) : undefined,
                    error: i.error ? clip(i.error) : undefined,
                });
            if (i.kind === "agent_event")
                return {
                    ...base,
                    targetPath: i.targetPath,
                    eventKind: i.eventKind,
                    summary: clip(i.summary),
                };
            if (i.kind === "approval")
                return {
                    ...base,
                    toolName: i.toolName,
                    status: i.status,
                    summary: clip(i.summary),
                };
            if (i.kind === "ui_render")
                return compactObj({
                    ...base,
                    title: i.spec.title,
                    summary: i.spec.summary,
                    text: clip(i.plainText ?? extractUiPlainText(i.spec)),
                });
            return {
                ...base,
                fileCount: i.files.length,
                files: i.files.map(({ path, additions, deletions }) => ({
                    path,
                    additions,
                    deletions,
                })),
            };
        });
        return cappedJson(
            {
                agent: target.path,
                threadId: target.id,
                lifecycle: target.lifecycle,
                runState: target.runState,
                totalItems: all.length,
                items,
            },
            { sessionId: scope.sid, toolName: "agent_inspect" },
        );
    }

    // ---- Events, Triggers & Channels ----

    async #handleEventWait(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
    ): Promise<DriverToolExecutionResult> {
        if (!this.#host.waitForEvents)
            return errRes("event_wait is not available on this bridge host.");
        if (!Array.isArray(input.events) || !input.events.length)
            return errRes('event_wait requires a non-empty array "events".');
        let events: C.EventMatcher[];
        try {
            events = input.events.map((m, i) => validateEventMatcher(m, `events[${i}]`));
        } catch (e) {
            return errRes(formatErrorMessage(e));
        }
        const match = checkOptEnum<C.EventWaitMatchMode>(
            asString(input.match),
            ["any", "all"],
            "match",
        );
        if (!match.ok) return errRes(match.err);
        const timeoutMs = asNumber(input.timeoutMs);
        if (timeoutMs !== undefined && timeoutMs < 0)
            return errRes('Field "timeoutMs" must be non-negative.');
        try {
            return cappedJson(
                await this.#host.waitForEvents(
                    scope,
                    { events, ...compactObj({ match: match.value, timeoutMs }) },
                    signal,
                    onProgress,
                ),
                { sessionId: scope.sid, toolName: "event_wait" },
            );
        } catch (e) {
            return errRes(formatErrorMessage(e));
        }
    }
    async #handleTriggerManage(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const action = asString(input.action)?.trim();
        if (action === "list") {
            return cappedJson(
                {
                    threadId: scope.threadId,
                    triggers: this.#host.listTriggers
                        ? this.#host.listTriggers(scope)
                        : this.#host.store.listTriggers({ threadId: scope.threadId }),
                },
                { sessionId: scope.sid, toolName: "trigger_manage" },
            );
        }
        if (action === "upsert") return await this.#handleTriggerUpsert(scope, input);
        if (action === "delete") {
            const triggerId = asString(input.triggerId)?.trim() || asString(input.id)?.trim();
            if (!triggerId)
                return errRes('trigger_manage(action="delete") requires a non-empty "triggerId".');
            if (this.#host.store.getTrigger(triggerId)?.threadId !== scope.threadId)
                return errRes("Trigger not found.");
            return okJson(
                this.#host.deleteTrigger
                    ? await this.#host.deleteTrigger(scope, triggerId)
                    : { triggerId, deleted: this.#host.store.deleteTrigger(triggerId) },
            );
        }
        return errRes('trigger_manage requires action: "list", "upsert", or "delete".');
    }
    async #handleTriggerUpsert(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        if (!this.#host.upsertTrigger)
            return errRes('trigger_manage(action="upsert") is not available on this bridge host.');
        const label = asString(input.label)?.trim();
        if (!label) return errRes('trigger_manage(action="upsert") requires a non-empty "label".');
        if (!Array.isArray(input.matchers) || !input.matchers.length)
            return errRes('trigger_manage(action="upsert") requires a non-empty "matchers" array.');
        let matchers: C.EventMatcher[];
        try {
            matchers = input.matchers.map((m, i) => validateEventMatcher(m, `matchers[${i}]`));
        } catch (e) {
            return errRes(formatErrorMessage(e));
        }
        const match = checkOptEnum<C.EventWaitMatchMode>(
            asString(input.match),
            ["any", "all"],
            "match",
        );
        const deliveryMode = checkOptEnum<C.InteractMode>(
            asString(input.deliveryMode),
            ["followUp", "steer", "interrupt"],
            "deliveryMode",
        );
        const contextMode = checkOptEnum<C.TriggerContextMode>(
            asString(input.contextMode),
            ["shared", "isolated"],
            "contextMode",
        );
        if (!match.ok) return errRes(match.err);
        if (!deliveryMode.ok) return errRes(deliveryMode.err);
        if (!contextMode.ok) return errRes(contextMode.err);
        const id = asString(input.id)?.trim() || undefined;
        if (
            id &&
            this.#host.store.getTrigger(id) &&
            this.#host.store.getTrigger(id)!.threadId !== scope.threadId
        )
            return errRes("Trigger not found.");
        try {
            return okJson(
                await this.#host.upsertTrigger(scope, {
                    label,
                    matchers,
                    ...compactObj({
                        id,
                        enabled: asBoolean(input.enabled),
                        once: asBoolean(input.once),
                        match: match.value,
                        deliveryMode: deliveryMode.value,
                        contextMode: contextMode.value,
                        prompt: asString(input.prompt),
                        callbackId: asString(input.callbackId),
                        callbackSecret: asString(input.callbackSecret),
                    }),
                }),
            );
        } catch (e) {
            return errRes(formatErrorMessage(e));
        }
    }
    #handleChannel(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult | Promise<DriverToolExecutionResult> {
        const action = asString(input.action)?.trim();
        if (action === "list") {
            return cappedJson(
                {
                    threadId: scope.threadId,
                    channels: this.#host.listBoundChannels
                        ? this.#host.listBoundChannels(scope)
                        : this.#host.store
                              .listChannelBindings({ threadId: scope.threadId })
                              .map((binding) => {
                                  const bot = this.#host.store.getBotConfig(binding.channelId);
                                  return {
                                      binding,
                                      channelName: bot?.name ?? binding.channelId,
                                      channelKind: bot?.kind ?? "custom",
                                      connected: bot?.enabled ?? false,
                                  };
                              }),
                },
                { sessionId: scope.sid, toolName: "channel" },
            );
        }
        if (action === "reply") return this.#sendChannelChecked(scope, input, true);
        if (action === "send") return this.#sendChannelChecked(scope, input, false);
        return errRes('channel requires action: "list", "reply", or "send".');
    }
    async #sendChannelChecked(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
        isReply: boolean,
    ): Promise<DriverToolExecutionResult> {
        const tool = isReply ? 'channel(action="reply")' : 'channel(action="send")';
        const text = asString(input.text);
        if (!text?.trim()) return errRes(`${tool} requires a non-empty "text".`);
        const pm = checkOptEnum<"plain" | "markdown">(
            asString(input.parseMode),
            ["plain", "markdown"],
            "parseMode",
        );
        if (!pm.ok) return errRes(pm.err);
        if (!this.#host.sendChannelMessage)
            return errRes(`${tool} is not available on this bridge host.`);
        let payload: C.ChannelSendInput & { readonly isReply: boolean };
        if (isReply) {
            payload = { text, isReply: true, ...compactObj({ parseMode: pm.value }) };
        } else {
            const resolved = resolveAuthorizedChannelSend(this.#host.store, scope.threadId, {
                bindingId: asString(input.bindingId),
                channelId: asString(input.channelId),
                chatId: asString(input.chatId),
                isReply: false,
            });
            if (!resolved.ok) return errRes(resolved.detail);
            payload = {
                bindingId: resolved.binding.id,
                channelId: resolved.binding.channelId,
                text,
                isReply: false,
                ...compactObj({ chatId: resolved.chatId, parseMode: pm.value }),
            };
        }
        try {
            const res = await this.#host.sendChannelMessage(scope, payload);
            return res.ok ? okJson(res) : errRes(res.detail);
        } catch (e) {
            return errRes(formatErrorMessage(e));
        }
    }

    // ---- ACL & Poll Helpers ----

    #resolveProjectThread(
        scope: BridgeScopeGrant,
        ref: string,
        opts?: { readonly allowInactive?: boolean },
    ): C.ThreadRecord | undefined {
        const trimmed = ref.trim();
        if (!trimmed) return undefined;
        const byId = this.#host.store.getThread(trimmed);
        if (byId) {
            if (byId.projectId !== scope.projectId) return undefined;
            if (!opts?.allowInactive && byId.lifecycle !== "alive") return undefined;
            return byId;
        }
        try {
            const resolved = resolveAgentReference(trimmed, scope.selfPath);
            parseAgentPath(resolved);
            const found = opts?.allowInactive
                ? this.#host.store.resolveThreadByPath(resolved, { allowInactive: true })
                : this.#host.store.resolveActiveThreadByPath(resolved);
            if (!found || found.projectId !== scope.projectId) return undefined;
            return found;
        } catch {
            return undefined;
        }
    }
    #canReadMemory = (scope: BridgeScopeGrant, m: C.MemoryRecord): boolean =>
        m.scope === "global" ||
        (m.scope === "project" ? m.projectId === scope.projectId : m.threadId === scope.threadId);
    #toPollEvent(
        env: C.StoredEventEnvelope,
        targetIds: ReadonlySet<string>,
        callerThreadId: string,
    ): C.AgentPollEvent | undefined {
        const ev = env.event;
        const mk = (
            thread: Pick<C.ThreadRecord, "id" | "path" | "runState">,
            kind: C.AgentPollEvent["kind"],
            state: C.RunState,
            summary: string,
        ): C.AgentPollEvent => ({
            seq: env.seq,
            agent: thread.path,
            threadId: thread.id,
            kind,
            state,
            summary,
            timestamp: env.timestamp,
        });
        if (ev.type === "thread.created") {
            return targetIds.has(ev.thread.id) && ev.thread.id !== callerThreadId
                ? mk(
                      ev.thread,
                      "spawned",
                      ev.thread.runState,
                      `Spawned ${ev.thread.path} (${ev.thread.driverKind})`,
                  )
                : undefined;
        }
        if (ev.type === "turn.completed") {
            if (!targetIds.has(ev.turn.threadId) || ev.turn.threadId === callerThreadId)
                return undefined;
            const thread = this.#host.store.getThread(ev.turn.threadId);
            if (!thread) return undefined;
            const kind =
                ev.turn.state === "failed"
                    ? "failed"
                    : ev.turn.state === "aborted" || ev.turn.state === "interrupted"
                      ? "interrupted"
                      : "completed";
            let summary = ev.turn.error ?? `Turn ${ev.turn.state}`;
            if (!ev.turn.error && kind === "completed") {
                const rev = [...this.#host.store.listItems(thread.id)].reverse();
                const hit =
                    rev.find(
                        (i) =>
                            i.kind === "assistant_message" &&
                            i.turnId === ev.turn.id &&
                            i.text.trim(),
                    ) ?? rev.find((i) => i.kind === "assistant_message" && i.text.trim());
                if (hit?.kind === "assistant_message") {
                    const t = hit.text.trim();
                    summary =
                        t.length > AGENT_POLL_EXCERPT_CHARS
                            ? `${t.slice(0, AGENT_POLL_EXCERPT_CHARS)}...`
                            : t;
                }
            }
            return mk(thread, kind, ev.turn.state, summary);
        }
        if (
            ev.type === "item.appended" &&
            targetIds.has(ev.item.threadId) &&
            ev.item.threadId === callerThreadId &&
            (ev.item.kind === "user_message" || ev.item.kind === "agent_event")
        ) {
            const thread = this.#host.store.getThread(ev.item.threadId);
            return thread
                ? mk(
                      thread,
                      ev.item.kind === "agent_event" ? ev.item.eventKind : "message",
                      thread.runState,
                      ev.item.kind === "agent_event" ? ev.item.summary : ev.item.text,
                  )
                : undefined;
        }
        return undefined;
    }
}
