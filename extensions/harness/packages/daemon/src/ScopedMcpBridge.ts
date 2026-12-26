import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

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
    isDescendantPath,
    parseAgentPath,
    resolveAgentReference,
    suggestPermissionRule,
    type AgentInteractInput,
    type AgentInteractResult,
    type AgentManageAction,
    type AgentManageInput,
    type AgentManageResult,
    type AgentPollAgentState,
    type AgentPollEvent,
    type AgentPollResult,
    type AgentSpawnInput,
    type AgentSpawnResult,
    type ApprovalDecision,
    type ApprovalProfile,
    type BoardPostRecord,
    type ChannelKind,
    type ChannelSendInput,
    type ChannelSendResult,
    type DriverKind,
    type EffectivePermissionPolicy,
    type EventMatcher,
    type EventWaitInput,
    type EventWaitMatchMode,
    type EventWaitResult,
    type ExecutionMode,
    type InteractMode,
    type JsonObject,
    type JsonValue,
    type McpToolExposureMode,
    type MemoryRecord,
    type MemoryScope,
    type ReasoningEffort,
    type SessionChannelBinding,
    type StoredEventEnvelope,
    type SuggestedPermissionRule,
    type ThreadRecord,
    type ThreadToolSurfaceStats,
    type TriggerContextMode,
    type TriggerRecord,
} from "@portable-devshell/harness-contracts";
import type {
    DriverToolDescriptor,
    DriverToolExecutionResult,
    DriverToolExecutor,
} from "@portable-devshell/harness-driver-core";

import { validateEventMatcher } from "./CommandValidation.js";
import type { EventStore } from "./EventStore.js";

export const MAX_AGENT_POLL_TIMEOUT_MS = 25_000;
export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MAX_BRIDGE_TOOL_OUTPUT_BYTES = 24 * 1024;
export const TOOL_SEARCH_NAME = "tool_search";
export const TOOL_CALL_NAME = "tool_call";
export const MCP_TOOL_EXPOSURE_HEADER = "x-harness-tool-exposure";
export const MAX_TOOL_SEARCH_RESULTS = 10;
export const MAX_TOOL_SEARCH_SCHEMA_BYTES = 8_000;
const MCP_SSE_KEEPALIVE_MS = 15_000;
const AGENT_POLL_ASSISTANT_EXCERPT_CHARS = 1_200;
const MAX_DEFERRED_TOOL_SESSIONS = 256;
const DETACHED_TASK_OUTPUT_PATTERN = /\b(?:task_?id|handle|running|detached)\b/iu;
const DETACHED_TASK_HINT =
    '\n[Tip: call tool_search("task") and tool_call to inspect/manage background tasks.]';

const READ_ONLY_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
    "ds_file_read",
    "ds_file_glob",
    "ds_file_grep",
    "ds_task_inspect",
    "ds_instance_list",
]);

const WORKSPACE_FILE_EDIT_TOOLS: ReadonlySet<string> = new Set(["ds_file_edit"]);

const VALID_DRIVER_KINDS: ReadonlySet<string> = new Set(["native", "claude", "codex", "acp"]);
const VALID_EXECUTION_MODES: ReadonlySet<string> = new Set([
    "local-hybrid",
    "devshell-strict",
    "devshell-disabled",
]);
const VALID_EXPOSURE_MODES: ReadonlySet<string> = new Set(["eager", "deferred", "deferred-proxy"]);
const VALID_APPROVAL_PROFILES: ReadonlySet<string> = new Set([
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
]);
const VALID_REASONING_EFFORTS: ReadonlySet<string> = new Set([
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
]);

export interface BridgeScopeGrant {
    readonly threadId: string;
    readonly sid: string;
    readonly selfPath: string;
    readonly parentThreadId?: string;
    readonly parentPath?: string;
    readonly projectId: string;
    readonly driverKind?: DriverKind;
    readonly executionMode: ExecutionMode;
    readonly exposureMode?: McpToolExposureMode;
    readonly enableProgrammaticToolCalling?: boolean;
    readonly approvalProfile?: ApprovalProfile;
    readonly policy?: EffectivePermissionPolicy;
    readonly workspacePath?: string;
    readonly primaryInstance?: string;
    readonly isLocalHost?: boolean;
    readonly allowedInstances?: readonly string[];
    readonly allowedSessions: readonly string[];
    readonly maxDepth: number;
    readonly currentDepth: number;
    readonly canSpawn: boolean;
    readonly toolSurface?: BridgeToolSurface;
}

export interface BridgeToolListOptions {
    readonly exposureMode?: McpToolExposureMode;
    readonly sessionId?: string;
    readonly enableProgrammaticToolCalling?: boolean;
}

export interface IssuedBridgeScope {
    readonly token: string;
    readonly scope: BridgeScopeGrant;
}

export interface BridgeMemoryUpsertInput {
    id?: string;
    scope: MemoryScope;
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
    readonly match?: EventWaitMatchMode;
    readonly matchers: readonly EventMatcher[];
    readonly deliveryMode?: InteractMode;
    readonly contextMode?: TriggerContextMode;
    readonly prompt?: string;
    readonly callbackId?: string;
    readonly callbackSecret?: string;
}

export interface BridgeTriggerUpsertResult {
    readonly trigger: TriggerRecord;
    readonly callbackId?: string;
    readonly callbackSecret?: string;
    readonly callbackPath?: string;
}

export interface BridgeBoundChannelInfo {
    readonly binding: SessionChannelBinding;
    readonly channelName: string;
    readonly channelKind: ChannelKind;
    readonly connected: boolean;
}

export interface ScopedBridgeHost {
    readonly store: EventStore;
    spawnAgent(scope: BridgeScopeGrant, input: AgentSpawnInput): Promise<AgentSpawnResult>;
    interactAgent(
        scope: BridgeScopeGrant,
        target: ThreadRecord,
        input: AgentInteractInput,
    ): Promise<AgentInteractResult>;
    manageAgent(
        scope: BridgeScopeGrant,
        target: ThreadRecord,
        input: AgentManageInput,
    ): Promise<AgentManageResult>;
    upsertMemory(scope: BridgeScopeGrant, input: BridgeMemoryUpsertInput): Promise<MemoryRecord>;
    postBoard(scope: BridgeScopeGrant, title: string, content: string): Promise<BoardPostRecord>;
    waitForEvents?(
        scope: BridgeScopeGrant,
        input: EventWaitInput,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
    ): Promise<EventWaitResult>;
    upsertTrigger?(
        scope: BridgeScopeGrant,
        input: BridgeTriggerUpsertInput,
    ): Promise<BridgeTriggerUpsertResult>;
    listTriggers?(scope: BridgeScopeGrant): readonly TriggerRecord[];
    deleteTrigger?(
        scope: BridgeScopeGrant,
        triggerId: string,
    ): Promise<{ readonly triggerId: string; readonly deleted: boolean }>;
    listBoundChannels?(scope: BridgeScopeGrant): readonly BridgeBoundChannelInfo[];
    sendChannelMessage?(
        scope: BridgeScopeGrant,
        input: ChannelSendInput & { readonly isReply?: boolean },
    ): Promise<ChannelSendResult>;
    isLocalInstance?(instanceName: string): Promise<boolean> | boolean;
    getEffectivePolicy?(scope: BridgeScopeGrant): EffectivePermissionPolicy;
    requestBridgeApproval?(
        scope: BridgeScopeGrant,
        req: {
            toolName: string;
            summary: string;
            input?: JsonValue;
            suggestedRule?: SuggestedPermissionRule;
        },
    ): Promise<ApprovalDecision>;
}

interface JsonRpcRequest {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: JsonValue;
}

interface McpBridgeSession {
    readonly sessionId: string;
    readonly token: string;
    readonly threadId: string;
    exposureMode?: McpToolExposureMode;
    toolNamesDigest: string;
    readonly sseStreams: Set<ServerResponse>;
    readonly keepaliveTimers: Map<ServerResponse, ReturnType<typeof setInterval>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
    return typeof value === "boolean" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const out: string[] = [];
    for (const item of value) {
        if (typeof item === "string") {
            out.push(item);
        }
    }
    return out;
}

function toJsonResult(value: unknown): DriverToolExecutionResult {
    return {
        output: JSON.stringify(value, null, 2),
        raw: value as JsonValue,
    };
}

function truncateUtf8(text: string, maxBytes: number): string {
    const buf = Buffer.from(text, "utf8");
    if (buf.byteLength <= maxBytes) return text;
    let end = maxBytes;
    // Avoid splitting a multi-byte UTF-8 sequence (continuation bytes have top bits 10xxxxxx)
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
        end -= 1;
    }
    return buf.subarray(0, end).toString("utf8");
}

function toCappedJsonResult(
    value: unknown,
    maxBytes = MAX_BRIDGE_TOOL_OUTPUT_BYTES,
): DriverToolExecutionResult {
    const serialized = JSON.stringify(value, null, 2);
    const totalBytes = Buffer.byteLength(serialized, "utf8");
    if (totalBytes <= maxBytes) {
        return {
            output: serialized,
            raw: value as JsonValue,
        };
    }
    const suffix = `\n... [truncated: output was ${totalBytes} bytes, capped at ${maxBytes} bytes; narrow query or lower limit]`;
    const budget = Math.max(256, maxBytes - Buffer.byteLength(suffix, "utf8"));
    return {
        output: `${truncateUtf8(serialized, budget)}${suffix}`,
        raw: value as JsonValue,
    };
}

function toErrorResult(message: string): DriverToolExecutionResult {
    return {
        output: message,
        isError: true,
    };
}

function extractBearerToken(req: IncomingMessage): string | undefined {
    const auth = req.headers.authorization;
    if (typeof auth === "string") {
        const match = /^Bearer\s+(.+)$/iu.exec(auth.trim());
        if (match && match[1]) {
            return match[1].trim();
        }
    }
    const alt = req.headers["x-harness-bridge-token"];
    if (typeof alt === "string" && alt.trim().length > 0) {
        return alt.trim();
    }
    return undefined;
}

async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
            throw new Error("Request body too large.");
        }
        chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) return {};
    return JSON.parse(raw) as unknown;
}

function writeJsonRpc(
    res: ServerResponse,
    statusCode: number,
    payload: Record<string, unknown>,
    extraHeaders?: Readonly<Record<string, string>>,
): void {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        ...(extraHeaders ?? {}),
    });
    res.end(body);
}

function extractSessionId(req: IncomingMessage): string | undefined {
    const raw = req.headers["mcp-session-id"];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function extractToolExposureMode(req: IncomingMessage): McpToolExposureMode | undefined {
    const raw = req.headers[MCP_TOOL_EXPOSURE_HEADER];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return VALID_EXPOSURE_MODES.has(trimmed) ? (trimmed as McpToolExposureMode) : undefined;
}

interface ToolSearchEntry {
    readonly name: string;
    readonly description: string;
    readonly inputSchema?: JsonValue;
}

function summarizeDeferredCategories(deferredTools: readonly DriverToolDescriptor[]): string[] {
    const dsSubcategories: string[] = [];
    let hasDsCore = false;
    let hasDsTasks = false;
    let hasDsCodeEval = false;
    let hasDsRemote = false;
    let hasDsOther = false;
    let hasMemory = false;
    let hasAgent = false;
    let hasBoard = false;
    let hasEvents = false;
    let hasChannels = false;
    let hasOther = false;

    for (const tool of deferredTools) {
        const name = tool.name;
        if (name.startsWith("ds_")) {
            if (DEVSHELL_CORE_DIRECT_TOOLS.has(name)) {
                hasDsCore = true;
            } else if (name.startsWith("ds_task_")) {
                hasDsTasks = true;
            } else if (name === "ds_code_eval") {
                hasDsCodeEval = true;
            } else if (name === "ds_instance_list") {
                hasDsRemote = true;
            } else {
                hasDsOther = true;
            }
        } else if (name.startsWith("memory_") || name === "recall_threads") {
            hasMemory = true;
        } else if (name.startsWith("agent_")) {
            hasAgent = true;
        } else if (name.startsWith("board_")) {
            hasBoard = true;
        } else if (name === "event_wait" || name.startsWith("trigger_")) {
            hasEvents = true;
        } else if (name.startsWith("channel_")) {
            hasChannels = true;
        } else {
            hasOther = true;
        }
    }

    const categories: string[] = [];
    if (hasDsCore) dsSubcategories.push("files/shell");
    if (hasDsTasks) dsSubcategories.push("tasks");
    if (hasDsCodeEval) dsSubcategories.push("code_eval");
    if (hasDsRemote) dsSubcategories.push("remote");
    if (hasDsOther) dsSubcategories.push("extensions");
    if (dsSubcategories.length > 0) {
        categories.push(`DevShell ${dsSubcategories.join("/")} (ds_*)`);
    }
    if (hasMemory) categories.push("memory (memory_*, recall_threads)");
    if (hasAgent) categories.push("multi-agent (agent_*)");
    if (hasEvents) categories.push("events/triggers (event_wait, trigger_*)");
    if (hasChannels) categories.push("channels (channel_*)");
    if (hasBoard) categories.push("board (board_*)");
    if (hasOther) categories.push("other");
    return categories;
}

function buildToolSearchDescriptor(
    deferredTools: readonly DriverToolDescriptor[],
    mode: "deferred" | "deferred-proxy",
): DriverToolDescriptor {
    const categories = summarizeDeferredCategories(deferredTools);
    const categoryText = categories.length > 0 ? `: ${categories.join(", ")}` : "";
    const invocationHint =
        mode === "deferred-proxy"
            ? 'Call with a keyword query (or "*" to list all), then invoke matching tools via tool_call.'
            : 'Call with a keyword query (or "*" to list all) to load matching tools into the active tool list.';
    return {
        name: TOOL_SEARCH_NAME,
        description: `Search deferred tools (${deferredTools.length} available${categoryText}). ${invocationHint}`,
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["query"],
            properties: {
                query: {
                    type: "string",
                    description:
                        'Keyword query (e.g. "memory", "task", "code_eval", "agent", "board", or "*" to list all deferred tools).',
                },
            },
        },
    };
}

const TOOL_CALL_DESCRIPTOR: DriverToolDescriptor = {
    name: TOOL_CALL_NAME,
    description:
        "Invoke a deferred tool discovered via tool_search by exact tool name and JSON arguments.",
    source: "bridge",
    inputSchema: {
        type: "object",
        required: ["name"],
        properties: {
            name: {
                type: "string",
                description: "Exact tool name returned by tool_search.",
            },
            arguments: {
                type: "object",
                description: "JSON arguments matching the tool's inputSchema.",
            },
        },
    },
};

function packToolSearchResult(params: {
    readonly query: string;
    readonly candidates: readonly DriverToolDescriptor[];
    readonly totalMatches: number;
    readonly includeSchemas: boolean;
    readonly maxBytes?: number;
}): DriverToolExecutionResult {
    const maxBytes = params.maxBytes ?? MAX_TOOL_SEARCH_SCHEMA_BYTES;
    const tools: ToolSearchEntry[] = [];
    let schemasOmitted = 0;
    let matchesOmitted = Math.max(0, params.totalMatches - params.candidates.length);

    const buildPayload = (
        entries: readonly ToolSearchEntry[],
        omittedSchemas: number,
        omittedMatches: number,
    ): JsonObject => {
        const noticeParts: string[] = [];
        if (omittedSchemas > 0) {
            noticeParts.push(
                `${omittedSchemas} tool(s) omitted inputSchema to stay within the ${maxBytes}-byte budget; query by exact tool name for full schema.`,
            );
        }
        if (omittedMatches > 0) {
            noticeParts.push(`${omittedMatches} additional tool(s) omitted; refine your query.`);
        }
        return {
            query: params.query,
            tools: entries as unknown as JsonValue[],
            ...(noticeParts.length > 0 ? { notice: noticeParts.join(" ") } : {}),
        };
    };

    for (let i = 0; i < params.candidates.length; i += 1) {
        const tool = params.candidates[i]!;
        const remainingAfterThis = params.candidates.length - 1 - i;

        if (params.includeSchemas) {
            const withSchema: ToolSearchEntry = {
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
            };
            const testWithSchema = buildPayload(
                [...tools, withSchema],
                schemasOmitted,
                matchesOmitted + remainingAfterThis,
            );
            if (Buffer.byteLength(JSON.stringify(testWithSchema), "utf8") <= maxBytes) {
                tools.push(withSchema);
                continue;
            }
            schemasOmitted += 1;
        }

        const withoutSchema: ToolSearchEntry = {
            name: tool.name,
            description: tool.description,
        };
        const testWithoutSchema = buildPayload(
            [...tools, withoutSchema],
            schemasOmitted,
            matchesOmitted + remainingAfterThis,
        );
        if (Buffer.byteLength(JSON.stringify(testWithoutSchema), "utf8") <= maxBytes) {
            tools.push(withoutSchema);
            continue;
        }

        if (params.includeSchemas) {
            schemasOmitted -= 1;
        }
        matchesOmitted += 1;
    }

    const finalPayload = buildPayload(tools, schemasOmitted, matchesOmitted);
    return {
        output: JSON.stringify(finalPayload),
        raw: finalPayload,
    };
}

function isMutatingBridgeTool(toolName: string): boolean {
    return !READ_ONLY_BRIDGE_TOOLS.has(toolName);
}

function extractPatchHeaderPaths(patchText: string): string[] {
    const paths: string[] = [];
    const headerRegex = /^\*\*\*\s+(?:(?:Update|Add|Delete|Rewrite)\s+File|Move\s+to):\s*(.+)$/gmu;
    let match: RegExpExecArray | null;
    while ((match = headerRegex.exec(patchText)) !== null) {
        const filePath = match[1]?.trim();
        if (filePath && filePath.length > 0) {
            paths.push(filePath);
        }
    }
    return paths;
}

function extractGlobPatternPrefix(pattern: string): string | undefined {
    const trimmed = pattern.trim();
    if (trimmed.length === 0) return undefined;
    // Preserve leading absolute paths or parent traversals verbatim so confinement catches them
    const normalized = trimmed.replace(/\\/gu, "/");
    if (
        isAbsolute(trimmed) ||
        normalized.startsWith("/") ||
        normalized === ".." ||
        normalized.startsWith("../") ||
        normalized.includes("/../") ||
        normalized.endsWith("/..")
    ) {
        const withoutWildcard = normalized.replace(/[*?[{].*$/u, "");
        return withoutWildcard.length > 0 ? withoutWildcard : normalized;
    }
    const wildcardIdx = normalized.search(/[*?[{]/u);
    if (wildcardIdx === -1) {
        return normalized;
    }
    const prefix = normalized.slice(0, wildcardIdx).replace(/\/+$/u, "");
    return prefix.length > 0 ? prefix : undefined;
}

function extractInputPaths(input: JsonValue): string[] {
    if (!isRecord(input)) return [];
    const paths: string[] = [];
    for (const key of ["path", "filePath", "file_path", "cwd"] as const) {
        const val = input[key];
        if (typeof val === "string" && val.trim().length > 0) {
            paths.push(val.trim());
        }
    }
    if (Array.isArray(input.files)) {
        for (const item of input.files) {
            if (typeof item === "string" && item.trim().length > 0) {
                paths.push(item.trim());
            } else if (isRecord(item)) {
                for (const key of ["path", "filePath", "file_path"] as const) {
                    const val = item[key];
                    if (typeof val === "string" && val.trim().length > 0) {
                        paths.push(val.trim());
                    }
                }
            }
        }
    }
    if (typeof input.paths === "string" && input.paths.trim().length > 0) {
        paths.push(input.paths.trim());
    } else if (Array.isArray(input.paths)) {
        for (const item of input.paths) {
            if (typeof item === "string" && item.trim().length > 0) {
                paths.push(item.trim());
            }
        }
    }
    if (typeof input.pattern === "string") {
        const prefix = extractGlobPatternPrefix(input.pattern);
        if (prefix) paths.push(prefix);
    }
    if (typeof input.patterns === "string") {
        const prefix = extractGlobPatternPrefix(input.patterns);
        if (prefix) paths.push(prefix);
    } else if (Array.isArray(input.patterns)) {
        for (const item of input.patterns) {
            if (typeof item === "string") {
                const prefix = extractGlobPatternPrefix(item);
                if (prefix) paths.push(prefix);
            }
        }
    }
    if (typeof input.changes === "string") {
        paths.push(...extractPatchHeaderPaths(input.changes));
    } else if (Array.isArray(input.changes)) {
        for (const item of input.changes) {
            if (typeof item === "string") {
                paths.push(...extractPatchHeaderPaths(item));
            } else if (isRecord(item)) {
                for (const key of ["path", "filePath", "file_path", "moveTo", "move_to"] as const) {
                    const val = item[key];
                    if (typeof val === "string" && val.trim().length > 0) {
                        paths.push(val.trim());
                    }
                }
            }
        }
    }
    return paths;
}

function isPathWithinRoot(rootPath: string, candidatePath: string): boolean {
    const resolvedRoot = resolve(rootPath);
    const resolvedCandidate = resolve(resolvedRoot, candidatePath);
    const rel = relative(resolvedRoot, resolvedCandidate);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function resolveRealPathWithAncestors(targetPath: string): Promise<string> {
    const resolvedTarget = resolve(targetPath);
    const trailingSegments: string[] = [];
    let current = resolvedTarget;
    for (;;) {
        try {
            const realBase = await realpath(current);
            return trailingSegments.length > 0
                ? join(realBase, ...trailingSegments.reverse())
                : realBase;
        } catch {
            const parent = dirname(current);
            if (parent === current) {
                return resolvedTarget;
            }
            trailingSegments.push(basename(current));
            current = parent;
        }
    }
}

async function isPathWithinRootReal(rootPath: string, candidatePath: string): Promise<boolean> {
    if (!isPathWithinRoot(rootPath, candidatePath)) {
        return false;
    }
    const resolvedRoot = resolve(rootPath);
    const resolvedCandidate = resolve(resolvedRoot, candidatePath);
    const [realRoot, realCandidate] = await Promise.all([
        resolveRealPathWithAncestors(resolvedRoot),
        resolveRealPathWithAncestors(resolvedCandidate),
    ]);
    return isPathWithinRoot(realRoot, realCandidate);
}

function buildBridgeApprovalSummary(toolName: string, input: JsonValue): string {
    const target = extractCommandOrTargetText(input);
    if (target.length > 0) {
        const clipped = target.length > 140 ? `${target.slice(0, 140)}...` : target;
        return `${toolName}: ${clipped}`;
    }
    return `Execute bridge tool ${toolName}`;
}

const MEMORY_TOOL_DESCRIPTORS: readonly DriverToolDescriptor[] = [
    {
        name: "memory_search",
        description: "Search unified cross-model memories (global, project, or thread scope).",
        source: "bridge",
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string", description: "Full-text search query" },
                scope: { type: "string", enum: ["global", "project", "thread"] },
                limit: { type: "number" },
            },
        },
    },
    {
        name: "memory_get",
        description: "Fetch a specific memory by id or (scope, key).",
        source: "bridge",
        inputSchema: {
            type: "object",
            properties: {
                id: { type: "string" },
                key: { type: "string" },
                scope: { type: "string", enum: ["global", "project", "thread"] },
            },
        },
    },
    {
        name: "memory_upsert",
        description: "Create or update a shared memory record visible across all drivers/models.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["scope", "key", "title", "content"],
            properties: {
                id: { type: "string" },
                scope: { type: "string", enum: ["global", "project", "thread"] },
                key: { type: "string" },
                title: { type: "string" },
                content: { type: "string" },
                tags: { type: "array", items: { type: "string" } },
            },
        },
    },
    {
        name: "recall_threads",
        description: "Search prior conversation threads and messages within the current project.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["query"],
            properties: {
                query: { type: "string" },
                limit: { type: "number" },
            },
        },
    },
];

const AGENT_SPAWN_DESCRIPTOR: DriverToolDescriptor = {
    name: "agent_spawn",
    description:
        "Spawn a heterogeneous child agent under /<sid>/main/... (supports native, claude, codex, acp).",
    source: "bridge",
    inputSchema: {
        type: "object",
        required: ["name", "task"],
        properties: {
            name: { type: "string" },
            task: { type: "string" },
            profile: { type: "string" },
            fork: { type: "boolean" },
            driver: { type: "string", enum: ["native", "claude", "codex", "acp"] },
            driverInstanceId: { type: "string" },
            model: { type: "string" },
            worktree: { type: "boolean" },
            executionMode: {
                type: "string",
                enum: ["local-hybrid", "devshell-strict", "devshell-disabled"],
            },
            approvalProfile: {
                type: "string",
                enum: ["plan", "supervised", "workspace-auto", "full-auto"],
            },
            reasoningEffort: {
                type: "string",
                enum: ["none", "low", "medium", "high", "xhigh", "max"],
            },
        },
    },
};

const AGENT_COLLAB_EXPANDED_DESCRIPTORS: readonly DriverToolDescriptor[] = [
    {
        name: "agent_poll",
        description:
            "Poll incremental status and events for agents (capped at 25s; always includes caller input events).",
        source: "bridge",
        inputSchema: {
            type: "object",
            properties: {
                agents: { type: "array", items: { type: "string" } },
                cursor: { type: "number" },
                timeoutMs: { type: "number" },
            },
        },
    },
    {
        name: "agent_interact",
        description:
            "Send a message to a child agent, parent ('parent' / '..'), or authorized cross-session agent.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["agent", "message"],
            properties: {
                agent: { type: "string" },
                message: { type: "string" },
                mode: { type: "string", enum: ["followUp", "steer", "interrupt"] },
            },
        },
    },
    {
        name: "agent_manage",
        description: "Interrupt or terminate a descendant agent.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["agent", "action"],
            properties: {
                agent: { type: "string" },
                action: { type: "string", enum: ["interrupt", "terminate"] },
                reason: { type: "string" },
            },
        },
    },
    {
        name: "agent_read_transcript",
        description:
            "Read recent transcript items (assistant messages, tool calls, notices) from an authorized agent.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["agent"],
            properties: {
                agent: { type: "string", description: "Target agent path or alias" },
                limit: {
                    type: "number",
                    description: "Maximum recent transcript items to return (default 30, max 100)",
                },
                maxChars: {
                    type: "number",
                    description: "Maximum characters per item text/output (default 2000)",
                },
            },
        },
    },
];

const EVENT_MATCHER_JSON_SCHEMA: JsonValue = {
    type: "object",
    required: ["kind"],
    properties: {
        kind: {
            type: "string",
            enum: ["task", "agent", "timer", "callback", "channel", "board"],
        },
        taskId: { type: "string", description: "For kind=task: DevShell task ID." },
        instance: { type: "string", description: "For kind=task: optional remote instance." },
        on: {
            type: "string",
            description:
                "For kind=task: 'exit'|'pattern'. For kind=agent: 'idle'|'completed'|'failed'|'message'|'approval_needed'.",
        },
        pattern: { type: "string", description: "For kind=task with on='pattern': regex string." },
        agent: { type: "string", description: "For kind=agent: target agent path or alias." },
        threadId: { type: "string", description: "For kind=agent: target thread ID." },
        afterMs: { type: "number", description: "For kind=timer: relative delay in ms." },
        at: { type: "string", description: "For kind=timer: ISO-8601 fire timestamp." },
        cron: {
            type: "string",
            description: "For kind=timer: 5-field cron expression or '@every 5m'.",
        },
        callbackId: {
            type: "string",
            description:
                "For kind=callback: callback identifier (auto-generated on trigger_upsert if omitted).",
        },
        channelId: { type: "string", description: "For kind=channel: channel ID." },
        bindingId: { type: "string", description: "For kind=channel: session binding ID." },
        from: { type: "string", description: "For kind=channel: sender filter." },
        topic: { type: "string", description: "For kind=board: topic substring filter." },
    },
};

const EVENT_AND_TRIGGER_TOOL_DESCRIPTORS: readonly DriverToolDescriptor[] = [
    {
        name: "event_wait",
        description:
            "Block synchronously in the current turn until any/all specified events match (background task exit/pattern, subagent completion/message, timer, HTTP callback, channel message, or board post). Emits periodic progress heartbeats so long waits do not time out.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["events"],
            properties: {
                events: {
                    type: "array",
                    items: EVENT_MATCHER_JSON_SCHEMA,
                    description: "One or more event matchers to wait on.",
                },
                match: {
                    type: "string",
                    enum: ["any", "all"],
                    description:
                        "Resolve on first matching event ('any', default) or wait for all ('all').",
                },
                timeoutMs: {
                    type: "number",
                    description: "Optional maximum wait duration in milliseconds.",
                },
            },
        },
    },
    {
        name: "trigger_upsert",
        description:
            "Create or update a persistent async event trigger for this session (timer/cron, HTTP callback, task, agent, channel, or board). Never blocks; when matched, delivers a wakeup message into this session's message queue.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["label", "matchers"],
            properties: {
                id: { type: "string", description: "Existing trigger ID to update (optional)." },
                label: { type: "string", description: "Human-readable label for this trigger." },
                enabled: {
                    type: "boolean",
                    description: "Whether trigger is active (default true).",
                },
                once: {
                    type: "boolean",
                    description: "If true, atomically disables after firing once (default false).",
                },
                match: { type: "string", enum: ["any", "all"] },
                matchers: {
                    type: "array",
                    items: EVENT_MATCHER_JSON_SCHEMA,
                },
                deliveryMode: {
                    type: "string",
                    enum: ["followUp", "steer", "interrupt"],
                    description: "Queue delivery mode when session is busy (default 'followUp').",
                },
                contextMode: {
                    type: "string",
                    enum: ["shared", "isolated"],
                    description:
                        "Deliver directly into session ('shared', default) or isolated child turn ('isolated').",
                },
                prompt: {
                    type: "string",
                    description:
                        "Optional instruction included when the trigger wakes this session.",
                },
                callbackId: {
                    type: "string",
                    description:
                        "Optional callback ID for callback matchers (auto-generated if omitted).",
                },
                callbackSecret: {
                    type: "string",
                    description:
                        "Optional callback secret (auto-generated for callback triggers if omitted).",
                },
            },
        },
    },
    {
        name: "trigger_list",
        description: "List persistent async triggers attached to the current session.",
        source: "bridge",
        inputSchema: {
            type: "object",
            properties: {},
        },
    },
    {
        name: "trigger_delete",
        description: "Delete a persistent async trigger belonging to the current session.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["triggerId"],
            properties: {
                triggerId: { type: "string" },
            },
        },
    },
];

const CHANNEL_TOOL_DESCRIPTORS: readonly DriverToolDescriptor[] = [
    {
        name: "channel_list",
        description:
            "List IM and webhook channels bound to the current session, including binding IDs, allowed chats, and outbound permissions.",
        source: "bridge",
        inputSchema: {
            type: "object",
            properties: {},
        },
    },
    {
        name: "channel_reply",
        description:
            "Explicitly reply to the inbound IM/webhook channel that triggered the current turn (prevents duplicate fallback auto-reply).",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["text"],
            properties: {
                text: { type: "string", description: "Message text to send." },
                parseMode: { type: "string", enum: ["plain", "markdown"] },
            },
        },
    },
    {
        name: "channel_send",
        description:
            "Send an outbound message to a channel bound to this session (enforces outboundEnabled and chatId allowlist).",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["text"],
            properties: {
                bindingId: { type: "string", description: "Target SessionChannelBinding ID." },
                channelId: { type: "string", description: "Target bound channel ID." },
                chatId: {
                    type: "string",
                    description:
                        "Optional chat ID override (must be in binding/channel allowlist).",
                },
                text: { type: "string", description: "Message text to send." },
                parseMode: { type: "string", enum: ["plain", "markdown"] },
            },
        },
    },
];

const BOARD_TOOL_DESCRIPTORS: readonly DriverToolDescriptor[] = [
    {
        name: "board_post",
        description: "Post a shared update to the current session's collaboration board.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["title", "content"],
            properties: {
                title: { type: "string" },
                content: { type: "string" },
            },
        },
    },
    {
        name: "board_read",
        description: "Read recent posts from the current session's collaboration board.",
        source: "bridge",
        inputSchema: {
            type: "object",
            properties: {
                limit: { type: "number" },
            },
        },
    },
];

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
        let threadTokens = this.#tokensByThread.get(grant.threadId);
        if (!threadTokens) {
            threadTokens = new Set();
            this.#tokensByThread.set(grant.threadId, threadTokens);
        }
        threadTokens.add(token);
        return { token, scope: grant };
    }

    resolveScope(token: string): BridgeScopeGrant | undefined {
        return this.#scopesByToken.get(token);
    }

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
            for (const token of tokens) {
                this.#scopesByToken.delete(token);
                this.#closeSessionsForToken(token);
            }
            this.#tokensByThread.delete(threadId);
        }
        this.#loadedToolsBySession.delete(`thread:${threadId}`);
    }

    notifyToolsListChanged(threadId: string): void {
        for (const session of this.#sessionsById.values()) {
            if (session.threadId !== threadId) continue;
            const scope = this.#scopesByToken.get(session.token);
            if (!scope) continue;
            const nextDigest = this.#computeToolNamesDigest(scope, {
                ...(session.exposureMode !== undefined
                    ? { exposureMode: session.exposureMode }
                    : {}),
                sessionId: session.sessionId,
            });
            if (nextDigest === session.toolNamesDigest) continue;
            session.toolNamesDigest = nextDigest;
            const frame = `data: ${JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/tools/list_changed",
            })}\n\n`;
            for (const stream of [...session.sseStreams]) {
                if (stream.writableEnded) {
                    this.#detachSseStream(session, stream);
                    continue;
                }
                try {
                    stream.write(frame);
                } catch {
                    this.#detachSseStream(session, stream);
                }
            }
        }
    }

    /**
     * In-process `DriverToolExecutor` for NativeDriver (zero HTTP/MCP overhead,
     * invoking the exact same tool definitions & ACL checks as `/mcp/bridge`).
     */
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
        const isPlanMode = policy.approvalProfile === "plan";
        const tools: DriverToolDescriptor[] = [];

        // 1. DevShell Tools (skipped in devshell-disabled, filtered by hidden internals and plan mode)
        if (scope.executionMode !== "devshell-disabled" && scope.toolSurface) {
            for (const dsTool of scope.toolSurface.tools) {
                if (HIDDEN_INTERNAL_BRIDGE_TOOLS.has(dsTool.name)) {
                    continue;
                }
                if (isPlanMode && isMutatingBridgeTool(dsTool.name)) {
                    continue;
                }
                tools.push({
                    name: dsTool.name,
                    description: dsTool.description,
                    inputSchema: dsTool.inputSchema,
                    source: "bridge",
                });
            }
        }

        // 2. Unified Memory Tools (always exposed in full searchable catalog)
        tools.push(...MEMORY_TOOL_DESCRIPTORS);

        // 3. Heterogeneous Agent Collaboration 4-Primitives (progressive disclosure)
        const canSpawnEffective =
            scope.canSpawn &&
            policy.boundary.canSpawn &&
            scope.currentDepth < scope.maxDepth &&
            policy.boundary.maxDepth > 0;
        if (canSpawnEffective) {
            tools.push(AGENT_SPAWN_DESCRIPTOR);
        }

        const hasChildren = this.#host.store.listChildThreads(scope.threadId).length > 0;
        const hasPeers = this.#host.store.listSessionThreads(scope.sid).length > 1;
        const hasCrossSession = scope.allowedSessions.length > 0;
        const hasParent = scope.parentPath !== undefined;

        if (hasChildren || hasPeers || hasCrossSession || hasParent) {
            tools.push(...AGENT_COLLAB_EXPANDED_DESCRIPTORS);
        }

        if (canSpawnEffective || hasChildren || hasPeers || hasParent) {
            tools.push(...BOARD_TOOL_DESCRIPTORS);
        }

        // 4. Unified Event Wait, Persistent Async Triggers, and Bound Channel Messaging
        tools.push(...EVENT_AND_TRIGGER_TOOL_DESCRIPTORS);
        tools.push(...CHANNEL_TOOL_DESCRIPTORS);

        return tools;
    }

    listToolsForScope(
        scope: BridgeScopeGrant,
        options?: BridgeToolListOptions,
    ): readonly DriverToolDescriptor[] {
        const mode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        const allTools = this.listAllAvailableTools(scope);
        if (mode === "eager") {
            return allTools;
        }

        const { directTools, deferredTools } = this.#partitionToolsForScope(
            scope,
            allTools,
            options,
        );
        if (deferredTools.length === 0) {
            return directTools;
        }

        const toolSearchDescriptor = buildToolSearchDescriptor(deferredTools, mode);
        if (mode === "deferred-proxy") {
            return [...directTools, toolSearchDescriptor, TOOL_CALL_DESCRIPTOR];
        }

        // mode === "deferred": include any session-loaded deferred tools + tool_search
        const loaded = this.#getLoadedToolsForSession(
            this.#resolveLoadedSessionKey(scope, options?.sessionId),
        );
        const loadedDeferredTools = loaded
            ? deferredTools.filter((tool) => loaded.has(tool.name))
            : [];
        return [...directTools, ...loadedDeferredTools, toolSearchDescriptor];
    }

    getToolSurfaceStats(
        scope: BridgeScopeGrant,
        options?: BridgeToolListOptions,
    ): ThreadToolSurfaceStats {
        const exposureMode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        const allTools = this.listAllAvailableTools(scope);
        const devshellEnabled =
            scope.executionMode !== "devshell-disabled" && scope.toolSurface !== undefined;
        if (exposureMode === "eager") {
            return {
                directCount: allTools.length,
                searchableCount: 0,
                exposureMode,
                devshellEnabled,
            };
        }
        const { deferredTools } = this.#partitionToolsForScope(scope, allTools, options);
        const listed = this.listToolsForScope(scope, options);
        return {
            directCount: listed.length,
            searchableCount: deferredTools.length,
            exposureMode,
            devshellEnabled,
        };
    }

    async callToolForScope(
        scope: BridgeScopeGrant,
        toolName: string,
        rawInput: JsonValue,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
        options?: BridgeToolListOptions,
    ): Promise<DriverToolExecutionResult> {
        signal.throwIfAborted();
        const input: Record<string, unknown> = isRecord(rawInput) ? rawInput : {};

        // Group 0: Progressive tool discovery meta-tools (tool_search / tool_call)
        if (toolName === TOOL_SEARCH_NAME) {
            return this.#handleToolSearch(scope, input, options);
        }
        if (toolName === TOOL_CALL_NAME) {
            return await this.#handleToolCall(scope, input, signal, onProgress, options);
        }

        // Group 1: DevShell bridge tools (enforces CapabilityBoundary + ApprovalProfile + PermissionRules, B-2)
        if (
            scope.executionMode !== "devshell-disabled" &&
            !HIDDEN_INTERNAL_BRIDGE_TOOLS.has(toolName) &&
            scope.toolSurface?.tools.some((tool) => tool.name === toolName)
        ) {
            const gateError = await this.#enforceBridgeToolPolicy(scope, toolName, rawInput);
            if (gateError !== undefined) {
                return toErrorResult(gateError);
            }
            try {
                const res = await scope.toolSurface.callTool({
                    toolName,
                    input: rawInput,
                    signal,
                    ...(onProgress !== undefined ? { onProgress } : {}),
                });
                let outputText = res.text;
                if (
                    toolName === "ds_bash_run" &&
                    !res.isError &&
                    DETACHED_TASK_OUTPUT_PATTERN.test(outputText) &&
                    this.#isToolDeferredInScope(scope, "ds_task_inspect", options)
                ) {
                    outputText = `${outputText}${DETACHED_TASK_HINT}`;
                }
                return {
                    output: outputText,
                    ...(res.isError ? { isError: true } : {}),
                    ...(res.structured !== undefined ? { raw: res.structured } : {}),
                };
            } catch (error: unknown) {
                const message = error instanceof Error ? error.message : String(error);
                return toErrorResult(message);
            }
        }

        // Group 2: Unified Memory Tools
        switch (toolName) {
            case "memory_search":
                return this.#handleMemorySearch(scope, input);
            case "memory_get":
                return this.#handleMemoryGet(scope, input);
            case "memory_upsert":
                return await this.#handleMemoryUpsert(scope, input);
            case "recall_threads":
                return this.#handleRecallThreads(scope, input);
        }

        // Group 3: Agent Collaboration + Board
        switch (toolName) {
            case "agent_spawn":
                return await this.#handleAgentSpawn(scope, input);
            case "agent_poll":
                return await this.#handleAgentPoll(scope, input, signal);
            case "agent_interact":
                return await this.#handleAgentInteract(scope, input);
            case "agent_manage":
                return await this.#handleAgentManage(scope, input);
            case "agent_read_transcript":
                return this.#handleAgentReadTranscript(scope, input);
            case "board_post":
                return await this.#handleBoardPost(scope, input);
            case "board_read":
                return this.#handleBoardRead(scope, input);
        }

        // Group 4: Unified EventKernel Wait, Persistent Triggers, and Channel Messaging
        switch (toolName) {
            case "event_wait":
                return await this.#handleEventWait(scope, input, signal, onProgress);
            case "trigger_upsert":
                return await this.#handleTriggerUpsert(scope, input);
            case "trigger_list":
                return this.#handleTriggerList(scope);
            case "trigger_delete":
                return await this.#handleTriggerDelete(scope, input);
            case "channel_list":
                return this.#handleChannelList(scope);
            case "channel_reply":
                return await this.#handleChannelReply(scope, input);
            case "channel_send":
                return await this.#handleChannelSend(scope, input);
        }

        return toErrorResult(`Unknown or unavailable bridge tool: ${toolName}`);
    }

    /**
     * Streamable HTTP JSON-RPC 2.0 MCP endpoint (`POST` / `GET` SSE / `DELETE /mcp/bridge`).
     * Supports `Mcp-Session-Id` session lifecycle aligned with MCP Streamable HTTP & DevShell MCP.
     */
    async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const httpMethod = req.method ?? "GET";
        if (httpMethod !== "POST" && httpMethod !== "GET" && httpMethod !== "DELETE") {
            writeJsonRpc(
                res,
                405,
                {
                    jsonrpc: "2.0",
                    id: null,
                    error: {
                        code: -32600,
                        message: "Method Not Allowed; use GET, POST, or DELETE.",
                    },
                },
                { allow: "GET, POST, DELETE" },
            );
            return;
        }

        const token = extractBearerToken(req);
        if (!token) {
            writeJsonRpc(res, 401, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32001, message: "Missing scoped bridge Bearer token." },
            });
            return;
        }

        const scope = this.resolveScope(token);
        if (!scope) {
            writeJsonRpc(res, 401, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32001, message: "Invalid or expired bridge token." },
            });
            return;
        }

        const requestedSessionId = extractSessionId(req);
        const requestedExposureMode = extractToolExposureMode(req);

        if (httpMethod === "DELETE") {
            if (!requestedSessionId) {
                writeJsonRpc(res, 400, {
                    jsonrpc: "2.0",
                    id: null,
                    error: { code: -32600, message: "Missing Mcp-Session-Id header." },
                });
                return;
            }
            const existingSession = this.#sessionsById.get(requestedSessionId);
            if (!existingSession || existingSession.token !== token) {
                writeJsonRpc(res, 404, {
                    jsonrpc: "2.0",
                    id: null,
                    error: { code: -32001, message: "Unknown or expired MCP session." },
                });
                return;
            }
            this.#closeSession(requestedSessionId);
            res.writeHead(204);
            res.end();
            return;
        }

        if (httpMethod === "GET") {
            if (!requestedSessionId) {
                writeJsonRpc(res, 400, {
                    jsonrpc: "2.0",
                    id: null,
                    error: {
                        code: -32600,
                        message: "Missing Mcp-Session-Id header for SSE stream.",
                    },
                });
                return;
            }
            const existingSession = this.#sessionsById.get(requestedSessionId);
            if (!existingSession || existingSession.token !== token) {
                writeJsonRpc(res, 404, {
                    jsonrpc: "2.0",
                    id: null,
                    error: { code: -32001, message: "Unknown or expired MCP session." },
                });
                return;
            }
            res.writeHead(200, {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache, no-transform",
                connection: "keep-alive",
                "mcp-session-id": existingSession.sessionId,
            });
            res.write(": connected\n\n");
            existingSession.sseStreams.add(res);
            const timer = setInterval(() => {
                if (res.writableEnded) {
                    this.#detachSseStream(existingSession, res);
                    return;
                }
                try {
                    res.write(": keepalive\n\n");
                } catch {
                    this.#detachSseStream(existingSession, res);
                }
            }, MCP_SSE_KEEPALIVE_MS);
            timer.unref();
            existingSession.keepaliveTimers.set(res, timer);
            res.on("close", () => {
                this.#detachSseStream(existingSession, res);
            });
            return;
        }

        let body: unknown;
        try {
            body = await readJsonBody(req);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            writeJsonRpc(res, 400, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32700, message: `Parse error: ${message}` },
            });
            return;
        }

        if (!isRecord(body)) {
            writeJsonRpc(res, 400, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Invalid JSON-RPC request object." },
            });
            return;
        }

        const rpc = body as JsonRpcRequest;
        const id = rpc.id ?? null;
        const method = asString(rpc.method);
        if (!method) {
            writeJsonRpc(res, 400, {
                jsonrpc: "2.0",
                id,
                error: { code: -32600, message: "Missing JSON-RPC method." },
            });
            return;
        }

        let activeSession: McpBridgeSession | undefined;
        if (method !== "initialize" && requestedSessionId !== undefined) {
            const found = this.#sessionsById.get(requestedSessionId);
            if (!found || found.token !== token) {
                writeJsonRpc(res, 404, {
                    jsonrpc: "2.0",
                    id,
                    error: { code: -32001, message: "Unknown or expired MCP session." },
                });
                return;
            }
            activeSession = found;
        }

        const sessionHeaders =
            activeSession !== undefined ? { "mcp-session-id": activeSession.sessionId } : undefined;

        const abortController = new AbortController();
        // B-6: listen on res.close rather than req.close so completed POST body does not falsely abort long-poll
        const onClose = () => {
            if (!res.writableEnded) {
                abortController.abort();
            }
        };
        res.on("close", onClose);

        try {
            switch (method) {
                case "initialize": {
                    const sessionId = randomBytes(16).toString("hex");
                    const sessionExposureMode = requestedExposureMode ?? scope.exposureMode;
                    const session: McpBridgeSession = {
                        sessionId,
                        token,
                        threadId: scope.threadId,
                        ...(sessionExposureMode !== undefined
                            ? { exposureMode: sessionExposureMode }
                            : {}),
                        toolNamesDigest: this.#computeToolNamesDigest(scope, {
                            ...(sessionExposureMode !== undefined
                                ? { exposureMode: sessionExposureMode }
                                : {}),
                            sessionId,
                        }),
                        sseStreams: new Set(),
                        keepaliveTimers: new Map(),
                    };
                    this.#sessionsById.set(sessionId, session);
                    writeJsonRpc(
                        res,
                        200,
                        {
                            jsonrpc: "2.0",
                            id,
                            result: {
                                protocolVersion: MCP_PROTOCOL_VERSION,
                                capabilities: {
                                    tools: { listChanged: true },
                                },
                                serverInfo: {
                                    name: "devshell-harness-bridge",
                                    version: "0.1.0",
                                },
                            },
                        },
                        { "mcp-session-id": sessionId },
                    );
                    return;
                }

                case "notifications/initialized": {
                    res.writeHead(202, sessionHeaders);
                    res.end();
                    return;
                }

                case "ping": {
                    writeJsonRpc(
                        res,
                        200,
                        {
                            jsonrpc: "2.0",
                            id,
                            result: {},
                        },
                        sessionHeaders,
                    );
                    return;
                }

                case "tools/list": {
                    if (activeSession && requestedExposureMode !== undefined) {
                        activeSession.exposureMode = requestedExposureMode;
                    }
                    const effectiveExposureMode =
                        requestedExposureMode ?? activeSession?.exposureMode ?? scope.exposureMode;
                    const descriptors = this.listToolsForScope(scope, {
                        ...(effectiveExposureMode !== undefined
                            ? { exposureMode: effectiveExposureMode }
                            : {}),
                        ...(activeSession !== undefined
                            ? { sessionId: activeSession.sessionId }
                            : {}),
                    });
                    if (activeSession) {
                        activeSession.toolNamesDigest = descriptors.map((d) => d.name).join(",");
                    }
                    const tools = descriptors.map((descriptor) => ({
                        name: descriptor.name,
                        description: descriptor.description,
                        inputSchema: descriptor.inputSchema,
                    }));
                    writeJsonRpc(
                        res,
                        200,
                        {
                            jsonrpc: "2.0",
                            id,
                            result: { tools },
                        },
                        sessionHeaders,
                    );
                    return;
                }

                case "tools/call": {
                    if (activeSession && requestedExposureMode !== undefined) {
                        activeSession.exposureMode = requestedExposureMode;
                    }
                    const effectiveExposureMode =
                        requestedExposureMode ?? activeSession?.exposureMode ?? scope.exposureMode;
                    const params = isRecord(rpc.params) ? rpc.params : {};
                    const toolName = asString(params.name);
                    if (!toolName) {
                        writeJsonRpc(
                            res,
                            200,
                            {
                                jsonrpc: "2.0",
                                id,
                                error: {
                                    code: -32602,
                                    message: "Missing params.name for tools/call.",
                                },
                            },
                            sessionHeaders,
                        );
                        return;
                    }
                    const args = (params.arguments ?? {}) as JsonValue;
                    const meta = isRecord(params._meta) ? params._meta : undefined;
                    const progressToken =
                        meta?.progressToken !== undefined &&
                        (typeof meta.progressToken === "string" ||
                            typeof meta.progressToken === "number")
                            ? meta.progressToken
                            : undefined;
                    let progressCounter = 0;
                    const onProgress =
                        activeSession !== undefined && progressToken !== undefined
                            ? (chunk: string) => {
                                  progressCounter += 1;
                                  const frame = `data: ${JSON.stringify({
                                      jsonrpc: "2.0",
                                      method: "notifications/progress",
                                      params: {
                                          progressToken,
                                          progress: progressCounter,
                                          message: chunk,
                                      },
                                  })}\n\n`;
                                  for (const stream of [...activeSession.sseStreams]) {
                                      if (stream.writableEnded) {
                                          this.#detachSseStream(activeSession, stream);
                                          continue;
                                      }
                                      try {
                                          stream.write(frame);
                                      } catch {
                                          this.#detachSseStream(activeSession, stream);
                                      }
                                  }
                              }
                            : undefined;
                    const result = await this.callToolForScope(
                        scope,
                        toolName,
                        args,
                        abortController.signal,
                        onProgress,
                        {
                            ...(effectiveExposureMode !== undefined
                                ? { exposureMode: effectiveExposureMode }
                                : {}),
                            ...(activeSession !== undefined
                                ? { sessionId: activeSession.sessionId }
                                : {}),
                        },
                    );
                    writeJsonRpc(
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
                        sessionHeaders,
                    );
                    return;
                }

                default: {
                    writeJsonRpc(
                        res,
                        200,
                        {
                            jsonrpc: "2.0",
                            id,
                            error: { code: -32601, message: `Method not found: ${method}` },
                        },
                        sessionHeaders,
                    );
                    return;
                }
            }
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            if (!res.headersSent) {
                writeJsonRpc(
                    res,
                    200,
                    {
                        jsonrpc: "2.0",
                        id,
                        error: { code: -32603, message },
                    },
                    sessionHeaders,
                );
            }
        } finally {
            res.off("close", onClose);
        }
    }

    #computeToolNamesDigest(scope: BridgeScopeGrant, options?: BridgeToolListOptions): string {
        return this.listToolsForScope(scope, options)
            .map((descriptor) => descriptor.name)
            .join(",");
    }

    #partitionToolsForScope(
        scope: BridgeScopeGrant,
        allTools: readonly DriverToolDescriptor[],
        options?: BridgeToolListOptions,
    ): {
        readonly directTools: readonly DriverToolDescriptor[];
        readonly deferredTools: readonly DriverToolDescriptor[];
    } {
        const includeCoreDevshell =
            scope.executionMode !== "devshell-disabled" &&
            (scope.driverKind === "native" || scope.executionMode === "devshell-strict");
        const enablePtc =
            options?.enableProgrammaticToolCalling ?? scope.enableProgrammaticToolCalling ?? false;

        const directTools: DriverToolDescriptor[] = [];
        const directNames = new Set<string>();
        for (const tool of allTools) {
            const isCoreDevshell = includeCoreDevshell && DEVSHELL_CORE_DIRECT_TOOLS.has(tool.name);
            const isPromotedPtc =
                enablePtc &&
                scope.executionMode !== "devshell-disabled" &&
                tool.name === "ds_code_eval";
            const isDirectAgentSpawn = tool.name === AGENT_SPAWN_DESCRIPTOR.name;
            if (isCoreDevshell || isPromotedPtc || isDirectAgentSpawn) {
                directTools.push(tool);
                directNames.add(tool.name);
            }
        }

        const deferredTools = allTools.filter((tool) => !directNames.has(tool.name));
        return { directTools, deferredTools };
    }

    #resolveLoadedSessionKey(scope: BridgeScopeGrant, sessionId?: string): string {
        return sessionId ?? `thread:${scope.threadId}`;
    }

    #getLoadedToolsForSession(sessionKey: string): ReadonlySet<string> | undefined {
        const existing = this.#loadedToolsBySession.get(sessionKey);
        if (!existing) return undefined;
        // Refresh LRU position
        this.#loadedToolsBySession.delete(sessionKey);
        this.#loadedToolsBySession.set(sessionKey, existing);
        return existing;
    }

    #recordLoadedToolsForSession(sessionKey: string, toolNames: readonly string[]): boolean {
        if (toolNames.length === 0) return false;
        let existing = this.#loadedToolsBySession.get(sessionKey);
        if (existing) {
            this.#loadedToolsBySession.delete(sessionKey);
        } else {
            existing = new Set<string>();
        }
        let added = false;
        for (const name of toolNames) {
            if (!existing.has(name)) {
                existing.add(name);
                added = true;
            }
        }
        this.#loadedToolsBySession.set(sessionKey, existing);
        while (this.#loadedToolsBySession.size > MAX_DEFERRED_TOOL_SESSIONS) {
            const oldestKey = this.#loadedToolsBySession.keys().next().value;
            if (oldestKey === undefined) break;
            this.#loadedToolsBySession.delete(oldestKey);
        }
        return added;
    }

    #isToolDeferredInScope(
        scope: BridgeScopeGrant,
        toolName: string,
        options?: BridgeToolListOptions,
    ): boolean {
        const mode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        if (mode === "eager") {
            return false;
        }
        const allTools = this.listAllAvailableTools(scope);
        const { deferredTools } = this.#partitionToolsForScope(scope, allTools, options);
        if (!deferredTools.some((tool) => tool.name === toolName)) {
            return false;
        }
        if (mode === "deferred") {
            const loaded = this.#getLoadedToolsForSession(
                this.#resolveLoadedSessionKey(scope, options?.sessionId),
            );
            if (loaded?.has(toolName)) {
                return false;
            }
        }
        return true;
    }

    #handleToolSearch(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
        options?: BridgeToolListOptions,
    ): DriverToolExecutionResult {
        const rawQuery = asString(input.query) ?? "";
        const trimmed = rawQuery.trim();
        const mode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        const allTools = this.listAllAvailableTools(scope).filter(
            (tool) => tool.name !== TOOL_SEARCH_NAME && tool.name !== TOOL_CALL_NAME,
        );
        const { deferredTools } = this.#partitionToolsForScope(scope, allTools, options);

        const terms = trimmed
            .toLowerCase()
            .split(/[^a-z0-9_]+/u)
            .filter(Boolean);

        if (terms.length === 0 || trimmed === "*" || trimmed.toLowerCase() === "list") {
            const catalog = deferredTools.length > 0 ? deferredTools : allTools;
            return packToolSearchResult({
                query: trimmed.length > 0 ? trimmed : "*",
                candidates: catalog,
                totalMatches: catalog.length,
                includeSchemas: false,
            });
        }

        const normalizedQuery = trimmed.toLowerCase();
        const scored: Array<{
            readonly tool: DriverToolDescriptor;
            readonly score: number;
            readonly prefixMatch: boolean;
            readonly index: number;
        }> = [];

        for (let i = 0; i < allTools.length; i += 1) {
            const tool = allTools[i]!;
            const nameLower = tool.name.toLowerCase();
            const descLower = tool.description.toLowerCase();
            let score = 0;

            if (nameLower === normalizedQuery) {
                score += 100;
            }
            for (const term of terms) {
                if (nameLower === term) {
                    if (nameLower !== normalizedQuery) {
                        score += 100;
                    }
                } else if (nameLower.includes(term)) {
                    score += 3;
                }
                if (descLower.includes(term)) {
                    score += 1;
                }
            }

            if (score > 0) {
                const prefixMatch =
                    nameLower.startsWith(normalizedQuery) ||
                    terms.some((term) => nameLower.startsWith(term));
                scored.push({ tool, score, prefixMatch, index: i });
            }
        }

        scored.sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            if (a.prefixMatch !== b.prefixMatch) return a.prefixMatch ? -1 : 1;
            return a.index - b.index;
        });

        const totalMatches = scored.length;
        const topMatches = scored.slice(0, MAX_TOOL_SEARCH_RESULTS).map((entry) => entry.tool);

        if (mode === "deferred") {
            if (topMatches.length > 0) {
                const sessionKey = this.#resolveLoadedSessionKey(scope, options?.sessionId);
                this.#recordLoadedToolsForSession(
                    sessionKey,
                    topMatches.map((tool) => tool.name),
                );
                this.notifyToolsListChanged(scope.threadId);
            }
            return packToolSearchResult({
                query: trimmed,
                candidates: topMatches,
                totalMatches,
                includeSchemas: false,
            });
        }

        return packToolSearchResult({
            query: trimmed,
            candidates: topMatches,
            totalMatches,
            includeSchemas: true,
        });
    }

    async #handleToolCall(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
        options?: BridgeToolListOptions,
    ): Promise<DriverToolExecutionResult> {
        const targetName = asString(input.name)?.trim();
        if (!targetName) {
            return toErrorResult('tool_call requires a non-empty string "name".');
        }
        if (targetName === TOOL_SEARCH_NAME || targetName === TOOL_CALL_NAME) {
            return toErrorResult(
                `Recursive invocation of "${targetName}" via tool_call is not permitted.`,
            );
        }

        const available = this.listAllAvailableTools(scope);
        if (!available.some((tool) => tool.name === targetName)) {
            return toErrorResult(`Unknown or unavailable bridge tool: ${targetName}`);
        }

        const args =
            input.arguments !== undefined && input.arguments !== null
                ? (input.arguments as JsonValue)
                : ({} as JsonValue);
        return await this.callToolForScope(scope, targetName, args, signal, onProgress, options);
    }

    #detachSseStream(session: McpBridgeSession, stream: ServerResponse): void {
        session.sseStreams.delete(stream);
        const timer = session.keepaliveTimers.get(stream);
        if (timer !== undefined) {
            clearInterval(timer);
            session.keepaliveTimers.delete(stream);
        }
    }

    #closeSession(sessionId: string): void {
        const session = this.#sessionsById.get(sessionId);
        if (!session) return;
        this.#sessionsById.delete(sessionId);
        this.#loadedToolsBySession.delete(sessionId);
        for (const stream of [...session.sseStreams]) {
            this.#detachSseStream(session, stream);
            if (!stream.writableEnded) {
                try {
                    stream.end();
                } catch {
                    // ignore
                }
            }
        }
    }

    #closeSessionsForToken(token: string): void {
        for (const [sessionId, session] of [...this.#sessionsById.entries()]) {
            if (session.token === token) {
                this.#closeSession(sessionId);
            }
        }
    }

    // ---- Policy & Approval Gate for DevShell Bridge Tools (B-2 / INV-8) ----

    #resolveEffectivePolicy(scope: BridgeScopeGrant): EffectivePermissionPolicy {
        if (this.#host.getEffectivePolicy) {
            return this.#host.getEffectivePolicy(scope);
        }
        if (scope.policy) {
            return {
                ...scope.policy,
                rules: this.#host.store.listEffectivePermissionRules(
                    scope.projectId,
                    scope.threadId,
                ),
            };
        }
        const thread = this.#host.store.getThread(scope.threadId);
        const approvalProfile: ApprovalProfile =
            thread?.approvalProfile ?? scope.approvalProfile ?? "workspace-auto";
        const boundary = thread?.capabilityBoundary ?? {
            executionMode: scope.executionMode,
            ...(scope.allowedInstances !== undefined
                ? { allowedInstances: scope.allowedInstances }
                : {}),
            workspaceScope: "project-root",
            canSpawn: scope.canSpawn,
            maxDepth: Math.max(0, scope.maxDepth - scope.currentDepth),
        };
        const rules = this.#host.store.listEffectivePermissionRules(
            scope.projectId,
            scope.threadId,
        );
        return {
            approvalProfile,
            boundary,
            rules,
        };
    }

    async #enforceBridgeToolPolicy(
        scope: BridgeScopeGrant,
        toolName: string,
        rawInput: JsonValue,
    ): Promise<string | undefined> {
        const policy = this.#resolveEffectivePolicy(scope);
        const primaryInstance =
            scope.primaryInstance ?? scope.toolSurface?.session.instance ?? "local";

        // 1. Physical CapabilityBoundary checks (apply to ALL profiles, including full-auto)
        let requestedInstance: string | undefined;
        try {
            requestedInstance = extractRequestedInstance({
                toolName,
                input: rawInput,
            });
        } catch (error: unknown) {
            return error instanceof Error ? error.message : "Unknown or unavailable instance.";
        }

        const effectiveAllowedInstances =
            policy.boundary.allowedInstances ?? scope.allowedInstances;
        if (
            effectiveAllowedInstances !== undefined &&
            !isInstanceAllowed(requestedInstance, {
                allowedInstances: effectiveAllowedInstances,
                primaryInstance,
            })
        ) {
            return "Unknown or unavailable instance.";
        }

        const effectiveTargetInstance = requestedInstance ?? primaryInstance;
        let isRemoteTarget: boolean;
        if (this.#host.isLocalInstance) {
            isRemoteTarget = !(await this.#host.isLocalInstance(effectiveTargetInstance));
        } else if (
            scope.isLocalHost !== undefined &&
            (requestedInstance === undefined || requestedInstance === primaryInstance)
        ) {
            isRemoteTarget = !scope.isLocalHost;
        } else {
            isRemoteTarget =
                requestedInstance !== undefined && requestedInstance !== primaryInstance;
        }
        const mutating = isMutatingBridgeTool(toolName);

        // Enforce workspaceScope confinement for local paths (including symlinks, patch headers, globs, grep paths)
        if (
            !isRemoteTarget &&
            policy.boundary.workspaceScope !== "unrestricted" &&
            scope.workspacePath !== undefined &&
            scope.workspacePath.length > 0
        ) {
            for (const candidatePath of extractInputPaths(rawInput)) {
                if (!(await isPathWithinRootReal(scope.workspacePath, candidatePath))) {
                    return `Path "${candidatePath}" escapes the permitted ${policy.boundary.workspaceScope} boundary.`;
                }
            }
        }

        // 2. Plan mode: hard read-only — block any mutating/exec tool
        if (policy.approvalProfile === "plan" && mutating) {
            return `Plan mode is read-only; tool "${toolName}" is not permitted.`;
        }

        // 3. Explicit PermissionRules (deny always wins)
        const ruleDecision = evaluatePermissionRules(policy.rules, toolName, rawInput);
        if (ruleDecision === "deny") {
            return `Tool "${toolName}" is denied by permission policy.`;
        }

        // Read-only tools are auto-allowed inside boundary
        if (!mutating) {
            return undefined;
        }

        // 4. Approval profile evaluation for mutating/exec tools
        if (policy.approvalProfile === "full-auto") {
            return undefined;
        }

        if (ruleDecision === "allow") {
            return undefined;
        }

        if (
            policy.approvalProfile === "workspace-auto" &&
            WORKSPACE_FILE_EDIT_TOOLS.has(toolName) &&
            !isRemoteTarget
        ) {
            return undefined;
        }

        // Otherwise prompt via unified ApprovalQueue (INV-8)
        if (!this.#host.requestBridgeApproval) {
            return `Tool "${toolName}" requires approval, but approval handler is unavailable.`;
        }

        const suggestedRule = suggestPermissionRule(toolName, rawInput);
        const decision = await this.#host.requestBridgeApproval(scope, {
            toolName,
            summary: buildBridgeApprovalSummary(toolName, rawInput),
            input: rawInput,
            suggestedRule,
        });

        if (decision === "deny") {
            return `Execution of "${toolName}" was denied by approval policy.`;
        }

        return undefined;
    }

    // ---- Internal Tool Implementations ----

    #handleMemorySearch(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const requestedScope = asString(input.scope) as MemoryScope | undefined;
        const query = asString(input.query);
        const limit = asNumber(input.limit) ?? 20;

        let records: MemoryRecord[];
        if (requestedScope === "global") {
            records = this.#host.store.searchMemories({ scope: "global", query, limit });
        } else if (requestedScope === "project") {
            records = this.#host.store.searchMemories({
                scope: "project",
                projectId: scope.projectId,
                query,
                limit,
            });
        } else if (requestedScope === "thread") {
            records = this.#host.store.searchMemories({
                scope: "thread",
                threadId: scope.threadId,
                query,
                limit,
            });
        } else {
            // Search across global + current project + current thread without leaking other projects/threads
            const globalRecs = this.#host.store.searchMemories({ scope: "global", query, limit });
            const projectRecs = this.#host.store.searchMemories({
                scope: "project",
                projectId: scope.projectId,
                query,
                limit,
            });
            const threadRecs = this.#host.store.searchMemories({
                scope: "thread",
                threadId: scope.threadId,
                query,
                limit,
            });
            const merged = new Map<string, MemoryRecord>();
            for (const rec of [...threadRecs, ...projectRecs, ...globalRecs]) {
                merged.set(rec.id, rec);
            }
            records = [...merged.values()].slice(0, limit);
        }

        return toCappedJsonResult({ memories: records });
    }

    #handleMemoryGet(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const id = asString(input.id);
        if (id) {
            const found = this.#host.store.getMemory(id);
            if (!found || !this.#canReadMemory(scope, found)) {
                return toErrorResult("Memory not found.");
            }
            return toJsonResult({ memory: found });
        }

        const key = asString(input.key);
        const memScope = (asString(input.scope) as MemoryScope | undefined) ?? "project";
        if (!key) {
            return toErrorResult("Provide either 'id' or 'key' to memory_get.");
        }

        const found = this.#host.store.findMemoryByKey(
            memScope,
            key,
            memScope === "project" ? scope.projectId : undefined,
            memScope === "thread" ? scope.threadId : undefined,
        );
        if (!found) {
            return toErrorResult("Memory not found.");
        }
        return toJsonResult({ memory: found });
    }

    async #handleMemoryUpsert(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const memScope = asString(input.scope) as MemoryScope | undefined;
        const key = asString(input.key)?.trim();
        const title = asString(input.title)?.trim();
        const content = asString(input.content);
        if (
            !memScope ||
            (memScope !== "global" && memScope !== "project" && memScope !== "thread")
        ) {
            return toErrorResult(
                'Invalid memory scope; expected "global", "project", or "thread".',
            );
        }
        if (!key || !title || content === undefined) {
            return toErrorResult("memory_upsert requires scope, key, title, and content.");
        }

        // B-5: prevent IDOR overwrite of another project's/thread's memory by id
        const id = asString(input.id);
        if (id) {
            const existing = this.#host.store.getMemory(id);
            if (existing && !this.#canReadMemory(scope, existing)) {
                return toErrorResult("Memory not found.");
            }
        }

        try {
            const record = await this.#host.upsertMemory(scope, {
                id,
                scope: memScope,
                key,
                title,
                content,
                tags: asStringArray(input.tags),
            });
            return toJsonResult({ memory: record });
        } catch (error: unknown) {
            return toErrorResult(error instanceof Error ? error.message : String(error));
        }
    }

    #handleRecallThreads(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const query = asString(input.query) ?? "";
        const limit = asNumber(input.limit) ?? 15;
        const threads = this.#host.store.searchThreads(query, {
            projectId: scope.projectId,
            limit,
        });
        return toCappedJsonResult({
            threads: threads.map((t) => ({
                id: t.id,
                sid: t.sid,
                path: t.path,
                title: t.title,
                driverKind: t.driverKind,
                runState: t.runState,
                lifecycle: t.lifecycle,
                updatedAt: t.updatedAt,
            })),
        });
    }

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
        ) {
            return toErrorResult(
                `Agent spawning is disabled or maxDepth (${scope.maxDepth}) reached.`,
            );
        }
        const name = asString(input.name)?.trim();
        const task = asString(input.task)?.trim();
        if (!name || !task) {
            return toErrorResult("agent_spawn requires non-empty 'name' and 'task'.");
        }

        // B-5: strict enum validation
        const rawDriver = asString(input.driver);
        if (rawDriver !== undefined && !VALID_DRIVER_KINDS.has(rawDriver)) {
            return toErrorResult(
                `Invalid driver "${rawDriver}"; expected "native", "claude", "codex", or "acp".`,
            );
        }
        if (
            rawDriver !== undefined &&
            policy.boundary.allowedDrivers !== undefined &&
            !policy.boundary.allowedDrivers.includes(rawDriver as DriverKind)
        ) {
            return toErrorResult(`Driver "${rawDriver}" is not permitted by capability boundary.`);
        }

        const rawExecutionMode = asString(input.executionMode);
        if (rawExecutionMode !== undefined && !VALID_EXECUTION_MODES.has(rawExecutionMode)) {
            return toErrorResult(
                `Invalid executionMode "${rawExecutionMode}"; expected "local-hybrid", "devshell-strict", or "devshell-disabled".`,
            );
        }

        const rawApprovalProfile = asString(input.approvalProfile);
        if (rawApprovalProfile !== undefined && !VALID_APPROVAL_PROFILES.has(rawApprovalProfile)) {
            return toErrorResult(
                `Invalid approvalProfile "${rawApprovalProfile}"; expected "plan", "supervised", "workspace-auto", or "full-auto".`,
            );
        }

        const rawReasoningEffort = asString(input.reasoningEffort);
        if (rawReasoningEffort !== undefined && !VALID_REASONING_EFFORTS.has(rawReasoningEffort)) {
            return toErrorResult(
                `Invalid reasoningEffort "${rawReasoningEffort}"; expected "none", "low", "medium", "high", "xhigh", or "max".`,
            );
        }

        const spawnInput: AgentSpawnInput = {
            name,
            task,
            ...(asString(input.profile) !== undefined ? { profile: asString(input.profile) } : {}),
            ...(asBoolean(input.fork) !== undefined ? { fork: asBoolean(input.fork) } : {}),
            ...(rawDriver !== undefined ? { driver: rawDriver as DriverKind } : {}),
            ...(asString(input.driverInstanceId) !== undefined
                ? { driverInstanceId: asString(input.driverInstanceId) }
                : {}),
            ...(asString(input.model) !== undefined ? { model: asString(input.model) } : {}),
            ...(asBoolean(input.worktree) !== undefined
                ? { worktree: asBoolean(input.worktree) }
                : {}),
            ...(rawExecutionMode !== undefined
                ? { executionMode: rawExecutionMode as ExecutionMode }
                : {}),
            ...(rawApprovalProfile !== undefined
                ? { approvalProfile: rawApprovalProfile as ApprovalProfile }
                : {}),
            ...(rawReasoningEffort !== undefined
                ? { reasoningEffort: rawReasoningEffort as ReasoningEffort }
                : {}),
        };

        try {
            const result = await this.#host.spawnAgent(scope, spawnInput);
            this.notifyToolsListChanged(scope.threadId);
            return toJsonResult(result);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return toErrorResult(message);
        }
    }

    async #handleAgentPoll(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
        signal: AbortSignal,
    ): Promise<DriverToolExecutionResult> {
        const requestedAgents = asStringArray(input.agents);
        const cursor = Math.max(0, Math.floor(asNumber(input.cursor) ?? 0));
        const rawTimeout = asNumber(input.timeoutMs) ?? 0;
        const timeoutMs = Math.min(Math.max(0, Math.floor(rawTimeout)), MAX_AGENT_POLL_TIMEOUT_MS);

        const targetThreads = new Map<string, ThreadRecord>();
        const callerThread = this.#host.store.getThread(scope.threadId);
        if (callerThread) {
            targetThreads.set(callerThread.id, callerThread);
        }

        if (requestedAgents && requestedAgents.length > 0) {
            for (const ref of requestedAgents) {
                const resolved = this.#resolveAuthorizedThread(scope, ref);
                if (!resolved) {
                    return toErrorResult("Unknown Agent");
                }
                targetThreads.set(resolved.id, resolved);
            }
        } else {
            for (const child of this.#host.store.listChildThreads(scope.threadId)) {
                targetThreads.set(child.id, child);
            }
        }

        const targetIds = new Set(targetThreads.keys());
        const targetIdList = [...targetIds];
        const collectEvents = (
            afterSeq: number,
        ): { events: AgentPollEvent[]; highestScannedSeq: number } => {
            const listed = this.#host.store.listPollEventsAfter(
                this.#host.store.eventLogId,
                afterSeq,
                targetIdList,
                200,
            );
            if (!listed.valid) {
                return {
                    events: [],
                    highestScannedSeq: Math.max(afterSeq, this.#host.store.latestSeq),
                };
            }
            const events: AgentPollEvent[] = [];
            for (const env of listed.events) {
                const pollEvent = this.#envelopeToPollEvent(env, targetIds, scope.threadId);
                if (pollEvent) {
                    events.push(pollEvent);
                }
            }
            return { events, highestScannedSeq: listed.highestScannedSeq };
        };

        let collected = collectEvents(cursor);

        if (collected.events.length === 0 && timeoutMs > 0 && !signal.aborted) {
            await new Promise<void>((resolveWait) => {
                let done = false;
                const finish = () => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    unsubscribe();
                    signal.removeEventListener("abort", finish);
                    resolveWait();
                };
                const unsubscribe = this.#host.store.subscribe((env) => {
                    if (env.seq <= cursor) return;
                    if (this.#envelopeToPollEvent(env, targetIds, scope.threadId)) {
                        finish();
                    }
                });
                const timer = setTimeout(finish, timeoutMs);
                signal.addEventListener("abort", finish, { once: true });
            });
            collected = collectEvents(cursor);
        }

        // Refresh latest agent states
        const agents: AgentPollAgentState[] = [];
        for (const id of targetIds) {
            if (id === scope.threadId) continue;
            const latest = this.#host.store.getThread(id);
            if (!latest) continue;
            agents.push({
                agent: latest.path,
                threadId: latest.id,
                lifecycle: latest.lifecycle,
                runState: latest.runState,
                pendingApprovalCount: latest.pendingApprovalCount,
            });
        }

        const result: AgentPollResult = {
            self: scope.selfPath,
            cursor: collected.highestScannedSeq,
            events: collected.events,
            agents,
        };
        return toCappedJsonResult(result);
    }

    async #handleAgentInteract(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const agentRef = asString(input.agent)?.trim();
        const message = asString(input.message);
        const mode = (asString(input.mode) as InteractMode | undefined) ?? "followUp";
        if (!agentRef || !message) {
            return toErrorResult("agent_interact requires 'agent' and 'message'.");
        }
        if (mode !== "followUp" && mode !== "steer" && mode !== "interrupt") {
            return toErrorResult('Invalid mode; expected "followUp", "steer", or "interrupt".');
        }

        const target = this.#resolveAuthorizedThread(scope, agentRef);
        if (!target) {
            return toErrorResult("Unknown Agent");
        }

        // B-5: forbid self-targeting and forbid interrupting non-descendants
        if (target.id === scope.threadId) {
            return toErrorResult("Cannot execute agent_interact on self.");
        }
        if (
            mode === "interrupt" &&
            (target.sid !== scope.sid || !isDescendantPath(target.path, scope.selfPath))
        ) {
            return toErrorResult(
                'Mode "interrupt" is only permitted for descendant agents within the same session.',
            );
        }

        try {
            const result = await this.#host.interactAgent(scope, target, {
                agent: target.path,
                message,
                mode,
            });
            return toJsonResult(result);
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error);
            return toErrorResult(msg);
        }
    }

    async #handleAgentManage(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const agentRef = asString(input.agent)?.trim();
        const action = asString(input.action) as AgentManageAction | undefined;
        const reason = asString(input.reason);
        if (!agentRef || (action !== "interrupt" && action !== "terminate")) {
            return toErrorResult(
                'agent_manage requires "agent" and action ("interrupt" | "terminate").',
            );
        }

        const target = this.#resolveAuthorizedThread(scope, agentRef);
        if (!target) {
            return toErrorResult("Unknown Agent");
        }

        // B-5: unconditional same-session descendant requirement (never self, ancestor, sibling, or cross-session)
        if (target.id === scope.threadId) {
            return toErrorResult("Cannot execute agent_manage on self.");
        }
        if (target.sid !== scope.sid || !isDescendantPath(target.path, scope.selfPath)) {
            return toErrorResult("Unknown Agent");
        }

        try {
            const result = await this.#host.manageAgent(scope, target, {
                agent: target.path,
                action,
                ...(reason !== undefined ? { reason } : {}),
            });
            return toJsonResult(result);
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error);
            return toErrorResult(msg);
        }
    }

    #handleAgentReadTranscript(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const agentRef = asString(input.agent)?.trim();
        if (!agentRef) {
            return toErrorResult("agent_read_transcript requires 'agent'.");
        }
        const target = this.#resolveAuthorizedThread(scope, agentRef);
        if (!target) {
            return toErrorResult("Unknown Agent");
        }
        const rawLimit = Math.floor(asNumber(input.limit) ?? 30);
        const limit = Math.min(Math.max(1, rawLimit), 100);
        const rawMaxChars = Math.floor(asNumber(input.maxChars) ?? 2_000);
        const maxChars = Math.min(Math.max(200, rawMaxChars), 8_000);

        const allItems = this.#host.store.listItems(target.id);
        const slice = allItems.slice(-limit);
        const clip = (text: string): string =>
            text.length > maxChars ? `${text.slice(0, maxChars)}...` : text;

        const items = slice.map((item) => {
            switch (item.kind) {
                case "user_message":
                case "assistant_message":
                case "thinking":
                case "system_notice":
                    return {
                        id: item.id,
                        seq: item.seq,
                        kind: item.kind,
                        ...(item.turnId !== undefined ? { turnId: item.turnId } : {}),
                        text: clip(item.text),
                        createdAt: item.createdAt,
                    };
                case "tool_call":
                    return {
                        id: item.id,
                        seq: item.seq,
                        kind: item.kind,
                        ...(item.turnId !== undefined ? { turnId: item.turnId } : {}),
                        toolName: item.toolName,
                        status: item.status,
                        ...(item.output !== undefined ? { output: clip(item.output) } : {}),
                        ...(item.error !== undefined ? { error: clip(item.error) } : {}),
                        createdAt: item.createdAt,
                    };
                case "agent_event":
                    return {
                        id: item.id,
                        seq: item.seq,
                        kind: item.kind,
                        targetPath: item.targetPath,
                        eventKind: item.eventKind,
                        summary: clip(item.summary),
                        createdAt: item.createdAt,
                    };
                case "approval":
                    return {
                        id: item.id,
                        seq: item.seq,
                        kind: item.kind,
                        toolName: item.toolName,
                        status: item.status,
                        summary: clip(item.summary),
                        createdAt: item.createdAt,
                    };
                case "diff_summary":
                    return {
                        id: item.id,
                        seq: item.seq,
                        kind: item.kind,
                        fileCount: item.files.length,
                        files: item.files.map((f) => ({
                            path: f.path,
                            additions: f.additions,
                            deletions: f.deletions,
                        })),
                        createdAt: item.createdAt,
                    };
            }
        });

        return toCappedJsonResult({
            agent: target.path,
            threadId: target.id,
            lifecycle: target.lifecycle,
            runState: target.runState,
            totalItems: allItems.length,
            items,
        });
    }

    async #handleBoardPost(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const title = asString(input.title)?.trim();
        const content = asString(input.content);
        if (!title || content === undefined) {
            return toErrorResult("board_post requires 'title' and 'content'.");
        }
        const post = await this.#host.postBoard(scope, title, content);
        return toJsonResult({ post });
    }

    #handleBoardRead(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const limit = asNumber(input.limit) ?? 30;
        const posts = this.#host.store.listBoardPosts(scope.sid, limit);
        return toCappedJsonResult({ sid: scope.sid, posts });
    }

    // ---- EventKernel & Trigger Tools ----

    async #handleEventWait(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
    ): Promise<DriverToolExecutionResult> {
        if (!this.#host.waitForEvents) {
            return toErrorResult("event_wait is not available on this bridge host.");
        }
        if (!Array.isArray(input.events) || input.events.length === 0) {
            return toErrorResult('event_wait requires a non-empty array "events".');
        }
        let matchers: EventMatcher[];
        try {
            matchers = input.events.map((item, idx) =>
                validateEventMatcher(item, `events[${idx}]`),
            );
        } catch (error: unknown) {
            return toErrorResult(error instanceof Error ? error.message : String(error));
        }

        const rawMatch = asString(input.match);
        if (rawMatch !== undefined && rawMatch !== "any" && rawMatch !== "all") {
            return toErrorResult('Invalid "match" mode; expected "any" or "all".');
        }

        const rawTimeout = asNumber(input.timeoutMs);
        if (rawTimeout !== undefined && rawTimeout < 0) {
            return toErrorResult('Field "timeoutMs" must be non-negative.');
        }

        try {
            const result = await this.#host.waitForEvents(
                scope,
                {
                    events: matchers,
                    ...(rawMatch !== undefined ? { match: rawMatch } : {}),
                    ...(rawTimeout !== undefined ? { timeoutMs: rawTimeout } : {}),
                },
                signal,
                onProgress,
            );
            return toCappedJsonResult(result);
        } catch (error: unknown) {
            return toErrorResult(error instanceof Error ? error.message : String(error));
        }
    }

    async #handleTriggerUpsert(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        if (!this.#host.upsertTrigger) {
            return toErrorResult("trigger_upsert is not available on this bridge host.");
        }
        const label = asString(input.label)?.trim();
        if (!label) {
            return toErrorResult('trigger_upsert requires a non-empty "label".');
        }
        if (!Array.isArray(input.matchers) || input.matchers.length === 0) {
            return toErrorResult('trigger_upsert requires a non-empty "matchers" array.');
        }

        let matchers: EventMatcher[];
        try {
            matchers = input.matchers.map((item, idx) =>
                validateEventMatcher(item, `matchers[${idx}]`),
            );
        } catch (error: unknown) {
            return toErrorResult(error instanceof Error ? error.message : String(error));
        }

        const rawMatch = asString(input.match);
        if (rawMatch !== undefined && rawMatch !== "any" && rawMatch !== "all") {
            return toErrorResult('Invalid "match" mode; expected "any" or "all".');
        }

        const rawDelivery = asString(input.deliveryMode);
        if (
            rawDelivery !== undefined &&
            rawDelivery !== "followUp" &&
            rawDelivery !== "steer" &&
            rawDelivery !== "interrupt"
        ) {
            return toErrorResult(
                'Invalid "deliveryMode"; expected "followUp", "steer", or "interrupt".',
            );
        }

        const rawContext = asString(input.contextMode);
        if (rawContext !== undefined && rawContext !== "shared" && rawContext !== "isolated") {
            return toErrorResult('Invalid "contextMode"; expected "shared" or "isolated".');
        }

        // Prevent cross-session IDOR when updating an existing trigger by id
        const id = asString(input.id)?.trim() || undefined;
        if (id) {
            const existing = this.#host.store.getTrigger(id);
            if (existing && existing.threadId !== scope.threadId) {
                return toErrorResult("Trigger not found.");
            }
        }

        try {
            const res = await this.#host.upsertTrigger(scope, {
                ...(id !== undefined ? { id } : {}),
                label,
                ...(asBoolean(input.enabled) !== undefined
                    ? { enabled: asBoolean(input.enabled) }
                    : {}),
                ...(asBoolean(input.once) !== undefined ? { once: asBoolean(input.once) } : {}),
                ...(rawMatch !== undefined ? { match: rawMatch } : {}),
                matchers,
                ...(rawDelivery !== undefined ? { deliveryMode: rawDelivery } : {}),
                ...(rawContext !== undefined
                    ? { contextMode: rawContext as TriggerContextMode }
                    : {}),
                ...(asString(input.prompt) !== undefined ? { prompt: asString(input.prompt) } : {}),
                ...(asString(input.callbackId) !== undefined
                    ? { callbackId: asString(input.callbackId) }
                    : {}),
                ...(asString(input.callbackSecret) !== undefined
                    ? { callbackSecret: asString(input.callbackSecret) }
                    : {}),
            });
            return toJsonResult(res);
        } catch (error: unknown) {
            return toErrorResult(error instanceof Error ? error.message : String(error));
        }
    }

    #handleTriggerList(scope: BridgeScopeGrant): DriverToolExecutionResult {
        const triggers = this.#host.listTriggers
            ? this.#host.listTriggers(scope)
            : this.#host.store.listTriggers({ threadId: scope.threadId });
        return toCappedJsonResult({
            threadId: scope.threadId,
            triggers,
        });
    }

    async #handleTriggerDelete(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const triggerId = asString(input.triggerId)?.trim();
        if (!triggerId) {
            return toErrorResult('trigger_delete requires a non-empty "triggerId".');
        }
        const existing = this.#host.store.getTrigger(triggerId);
        if (!existing || existing.threadId !== scope.threadId) {
            return toErrorResult("Trigger not found.");
        }
        if (this.#host.deleteTrigger) {
            const res = await this.#host.deleteTrigger(scope, triggerId);
            return toJsonResult(res);
        }
        const deleted = this.#host.store.deleteTrigger(triggerId);
        return toJsonResult({ triggerId, deleted });
    }

    // ---- Session-Bound Channel Tools (Strict Allowlist) ----

    #handleChannelList(scope: BridgeScopeGrant): DriverToolExecutionResult {
        if (this.#host.listBoundChannels) {
            const channels = this.#host.listBoundChannels(scope);
            return toCappedJsonResult({
                threadId: scope.threadId,
                channels,
            });
        }
        const bindings = this.#host.store.listChannelBindings({ threadId: scope.threadId });
        const channels = bindings.map((binding) => {
            const bot = this.#host.store.getBotConfig(binding.channelId);
            return {
                binding,
                channelName: bot?.name ?? binding.channelId,
                channelKind: bot?.kind ?? "custom",
                connected: bot?.enabled ?? false,
            };
        });
        return toCappedJsonResult({
            threadId: scope.threadId,
            channels,
        });
    }

    async #handleChannelReply(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const text = asString(input.text);
        if (!text || text.trim().length === 0) {
            return toErrorResult('channel_reply requires a non-empty "text".');
        }
        const parseMode = asString(input.parseMode);
        if (parseMode !== undefined && parseMode !== "plain" && parseMode !== "markdown") {
            return toErrorResult('Invalid "parseMode"; expected "plain" or "markdown".');
        }
        if (!this.#host.sendChannelMessage) {
            return toErrorResult("channel_reply is not available on this bridge host.");
        }
        try {
            const res = await this.#host.sendChannelMessage(scope, {
                text,
                ...(parseMode !== undefined ? { parseMode } : {}),
                isReply: true,
            });
            return res.ok ? toJsonResult(res) : toErrorResult(res.detail);
        } catch (error: unknown) {
            return toErrorResult(error instanceof Error ? error.message : String(error));
        }
    }

    async #handleChannelSend(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const text = asString(input.text);
        if (!text || text.trim().length === 0) {
            return toErrorResult('channel_send requires a non-empty "text".');
        }
        const parseMode = asString(input.parseMode);
        if (parseMode !== undefined && parseMode !== "plain" && parseMode !== "markdown") {
            return toErrorResult('Invalid "parseMode"; expected "plain" or "markdown".');
        }

        const bindingId = asString(input.bindingId)?.trim() || undefined;
        const channelId = asString(input.channelId)?.trim() || undefined;
        const requestedChatId = asString(input.chatId)?.trim() || undefined;

        // Strict session-scoped outbound allowlist check (defense-in-depth against exfiltration)
        const threadBindings = this.#host.store.listChannelBindings({ threadId: scope.threadId });
        let binding: SessionChannelBinding | undefined;
        if (bindingId) {
            binding = threadBindings.find((b) => b.id === bindingId);
            if (!binding) {
                return toErrorResult(
                    `Permission denied: channel binding "${bindingId}" is not bound to this session.`,
                );
            }
        } else if (channelId) {
            const matching = threadBindings.filter((b) => b.channelId === channelId);
            if (matching.length === 0) {
                return toErrorResult(
                    `Permission denied: channel "${channelId}" is not bound to this session.`,
                );
            }
            if (requestedChatId) {
                binding =
                    matching.find(
                        (b) =>
                            b.outboundEnabled &&
                            (b.targetChatId === requestedChatId ||
                                b.allowedChatIds?.includes(requestedChatId)),
                    ) ??
                    matching.find((b) => b.outboundEnabled) ??
                    matching[0];
            } else {
                binding = matching.find((b) => b.outboundEnabled) ?? matching[0];
            }
        } else {
            const outbound = threadBindings.filter((b) => b.outboundEnabled);
            if (outbound.length === 0) {
                return toErrorResult(
                    "Permission denied: this session has no outbound-enabled channel bindings.",
                );
            }
            if (outbound.length > 1) {
                return toErrorResult(
                    "Multiple outbound channel bindings exist on this session; specify bindingId or channelId.",
                );
            }
            binding = outbound[0];
        }

        if (!binding || !binding.outboundEnabled) {
            return toErrorResult(
                `Permission denied: outbound messaging is disabled for binding "${binding?.id ?? bindingId ?? channelId ?? ""}".`,
            );
        }

        const channelConfig = this.#host.store.getBotConfig(binding.channelId);
        if (requestedChatId) {
            const allowedByBinding =
                binding.targetChatId === requestedChatId ||
                (binding.allowedChatIds !== undefined &&
                    binding.allowedChatIds.includes(requestedChatId));
            const bindingHasExplicitScope =
                (binding.targetChatId !== undefined && binding.targetChatId.trim().length > 0) ||
                (binding.allowedChatIds !== undefined && binding.allowedChatIds.length > 0);
            const allowedByChannel =
                !bindingHasExplicitScope &&
                channelConfig?.allowedChatIds !== undefined &&
                channelConfig.allowedChatIds.includes(requestedChatId);
            if (!allowedByBinding && !allowedByChannel) {
                return toErrorResult(
                    `Permission denied: chatId "${requestedChatId}" is not in the authorized allowlist for channel "${binding.channelId}".`,
                );
            }
        }

        if (!this.#host.sendChannelMessage) {
            return toErrorResult("channel_send is not available on this bridge host.");
        }

        try {
            const res = await this.#host.sendChannelMessage(scope, {
                bindingId: binding.id,
                channelId: binding.channelId,
                ...(requestedChatId !== undefined
                    ? { chatId: requestedChatId }
                    : binding.targetChatId !== undefined
                      ? { chatId: binding.targetChatId }
                      : {}),
                text,
                ...(parseMode !== undefined ? { parseMode } : {}),
                isReply: false,
            });
            return res.ok ? toJsonResult(res) : toErrorResult(res.detail);
        } catch (error: unknown) {
            return toErrorResult(error instanceof Error ? error.message : String(error));
        }
    }

    #resolveAuthorizedThread(scope: BridgeScopeGrant, ref: string): ThreadRecord | undefined {
        let resolvedPath: string;
        let parsed: ReturnType<typeof parseAgentPath>;
        try {
            resolvedPath = resolveAgentReference(ref, scope.selfPath);
            parsed = parseAgentPath(resolvedPath);
        } catch {
            return undefined;
        }

        // Cross-session ACL: zero info leak ("Unknown Agent" for unauthorized sid)
        if (parsed.sid !== scope.sid && !scope.allowedSessions.includes(parsed.sid)) {
            return undefined;
        }

        return this.#host.store.resolveActiveThreadByPath(resolvedPath);
    }

    #canReadMemory(scope: BridgeScopeGrant, memory: MemoryRecord): boolean {
        if (memory.scope === "global") return true;
        if (memory.scope === "project") return memory.projectId === scope.projectId;
        return memory.threadId === scope.threadId;
    }

    #envelopeToPollEvent(
        env: StoredEventEnvelope,
        targetIds: ReadonlySet<string>,
        callerThreadId: string,
    ): AgentPollEvent | undefined {
        const event = env.event;
        switch (event.type) {
            case "thread.created": {
                if (!targetIds.has(event.thread.id) || event.thread.id === callerThreadId) {
                    return undefined;
                }
                return {
                    seq: env.seq,
                    agent: event.thread.path,
                    threadId: event.thread.id,
                    kind: "spawned",
                    state: event.thread.runState,
                    summary: `Spawned ${event.thread.path} (${event.thread.driverKind})`,
                    timestamp: env.timestamp,
                };
            }
            case "turn.completed": {
                if (!targetIds.has(event.turn.threadId) || event.turn.threadId === callerThreadId) {
                    return undefined;
                }
                const thread = this.#host.store.getThread(event.turn.threadId);
                if (!thread) return undefined;
                const kind =
                    event.turn.state === "failed"
                        ? "failed"
                        : event.turn.state === "aborted" || event.turn.state === "interrupted"
                          ? "interrupted"
                          : "completed";
                let summary = event.turn.error ?? `Turn ${event.turn.state}`;
                if (!event.turn.error && kind === "completed") {
                    const items = this.#host.store.listItems(thread.id);
                    let matchedText: string | undefined;
                    for (let i = items.length - 1; i >= 0; i -= 1) {
                        const item = items[i]!;
                        if (item.kind !== "assistant_message") continue;
                        if (item.turnId === event.turn.id && item.text.trim().length > 0) {
                            matchedText = item.text.trim();
                            break;
                        }
                        if (matchedText === undefined && item.text.trim().length > 0) {
                            matchedText = item.text.trim();
                        }
                    }
                    if (matchedText !== undefined) {
                        summary =
                            matchedText.length > AGENT_POLL_ASSISTANT_EXCERPT_CHARS
                                ? `${matchedText.slice(0, AGENT_POLL_ASSISTANT_EXCERPT_CHARS)}...`
                                : matchedText;
                    }
                }
                return {
                    seq: env.seq,
                    agent: thread.path,
                    threadId: thread.id,
                    kind,
                    state: event.turn.state,
                    summary,
                    timestamp: env.timestamp,
                };
            }
            case "item.appended": {
                const item = event.item;
                if (!targetIds.has(item.threadId)) return undefined;
                // Always include caller's own incoming user/agent_event messages so main agent never goes deaf
                if (
                    item.threadId === callerThreadId &&
                    (item.kind === "user_message" || item.kind === "agent_event")
                ) {
                    const thread = this.#host.store.getThread(item.threadId);
                    if (!thread) return undefined;
                    return {
                        seq: env.seq,
                        agent: thread.path,
                        threadId: thread.id,
                        kind: item.kind === "agent_event" ? item.eventKind : "message",
                        state: thread.runState,
                        summary: item.kind === "agent_event" ? item.summary : item.text,
                        timestamp: env.timestamp,
                    };
                }
                return undefined;
            }
            default:
                return undefined;
        }
    }
}

export function isJsonObject(value: JsonValue): value is JsonObject {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
