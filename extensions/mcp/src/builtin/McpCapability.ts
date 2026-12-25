import { randomUUID } from "node:crypto";

import { ExtensionError, type ExtensionJsonValue } from "@portable-devshell/extension";
import {
    Type,
    defineCapabilityObject,
    type TSchema,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import { ContextScopeTracker } from "@portable-devshell/extension/context";

import {
    McpHttpClientFactory,
    type McpClientFactory,
    type McpClientPort,
} from "./McpClientRuntime.js";
import { McpProfileStore, validateMcpProfile, type McpProfile } from "./McpProfileStore.js";

const MAX_SCHEMA_DEPTH = 4;
const RESERVED_HANDLE_NAMES = new Set(["help", "describe", "tools", "listTools", "then"]);

const MCP_TOOL_RESULT_DTS = [
    "interface McpToolResult {",
    "  content: Array<{ type: string; text?: string; [k: string]: unknown }>;",
    "  structuredContent?: unknown;",
    "  isError?: boolean;",
    "}",
];

const CALLABLE_INTERFACE = [
    ...MCP_TOOL_RESULT_DTS,
    "interface McpProfileHandle {",
    "  /** Render TypeScript signatures for remote MCP tools (optional substring filter). */",
    "  help(filter?: string | { filter?: string }): Promise<string>;",
    "  /** List raw MCP tool definitions from the connected server. */",
    "  tools(): Promise<{ tools: unknown[] }>;",
    "  describe(filter?: string | { filter?: string }): Promise<string>;",
    "  listTools(): Promise<{ tools: unknown[] }>;",
    "  // Use handle.help() for remote methods. For help, describe, tools, listTools or then use devshell.mcp.call({ name, tool, arguments }).",
    "}",
].join("\n");

const nonEmpty = Type.String({ minLength: 1 });
const obj = (props: Record<string, TSchema>) => Type.Object(props, { additionalProperties: false });
const freeObj = Type.Object({}, { additionalProperties: true });
const headersSchema = Type.Record(nonEmpty, Type.String());
const optTimeoutMs = Type.Optional(Type.Integer({ maximum: 600_000, minimum: 1 }));
const nameSchema = obj({ name: nonEmpty });

export const mcpCapability = defineCapabilityObject({
    callable: true,
    callableExample:
        'const remote = devshell.mcp("ops"); await remote.help(); const res = await remote.some_tool({ arg: 1 });',
    callableInterface: CALLABLE_INTERFACE,
    callableSignature: "(target: string | { name: string }): McpProfileHandle",
    cli: { summary: "Manage MCP client profiles and requests", title: "MCP Client" },
    id: "mcp",
    methods: [
        {
            cli: { aliases: ["ls"], optionalInstance: true },
            example: "await devshell.mcp.list()",
            maintenanceWhenDisabled: true,
            name: "list",
            summary: "List configured MCP server profiles.",
        },
        {
            cli: { optionalInstance: true, positionals: ["name"] },
            example: "await devshell.mcp.get({ name: 'github' })",
            input: nameSchema,
            maintenanceWhenDisabled: true,
            name: "get",
            summary: "Get one configured MCP server profile by name.",
        },
        {
            audiences: ["native"],
            cli: { optionalInstance: true, positionals: ["name", "url"] },
            example: "await devshell.mcp.add({ name: 'github', url: 'https://example.com/mcp' })",
            input: obj({
                headers: Type.Optional(headersSchema),
                name: nonEmpty,
                timeoutMs: optTimeoutMs,
                url: nonEmpty,
            }),
            mutating: true,
            name: "add",
            summary: "Add a Streamable HTTP MCP server profile (native local owner only).",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: { optionalInstance: true, positionals: ["name"] },
            example:
                "await devshell.mcp.update({ name: 'github', url: 'https://example.com/mcp', timeoutMs: 30000 })",
            input: obj({
                headers: Type.Optional(headersSchema),
                name: nonEmpty,
                timeoutMs: optTimeoutMs,
                url: Type.Optional(nonEmpty),
            }),
            mutating: true,
            name: "update",
            summary: "Update a configured MCP server profile (native local owner only).",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: { aliases: ["rm"], optionalInstance: true, positionals: ["name"] },
            example: "await devshell.mcp.remove({ name: 'github' })",
            input: nameSchema,
            maintenanceWhenDisabled: true,
            mutating: true,
            name: "remove",
            summary: "Remove a configured MCP server profile (native local owner only).",
            visibility: "owner",
        },
        {
            cli: { optionalInstance: true, positionals: ["name"] },
            example: "await devshell.mcp.tools({ name: 'github' })",
            input: nameSchema,
            name: "tools",
            summary: "Connect to a configured MCP profile and list its available tools.",
        },
        {
            cli: { optionalInstance: true, positionals: ["name", "tool", "arguments"] },
            example:
                "await devshell.mcp.call({ name: 'github', tool: 'echo', arguments: { text: 'hello' } })",
            input: obj({
                arguments: Type.Optional(freeObj),
                input: Type.Optional(freeObj),
                name: nonEmpty,
                tool: nonEmpty,
            }),
            mutating: true,
            name: "call",
            summary: "Connect to a configured MCP profile and call one remote tool.",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "instance",
    summary:
        "Manage MCP server profiles and invoke remote MCP tools; call devshell.mcp(name) to open a reusable scoped connection handle.",
});

export const mcpCapabilityDescriptor = mcpCapability.descriptor;

export interface McpCapabilityRuntime {
    clients: McpClientFactory;
    profiles: McpProfileStore;
}
export interface McpCapabilityController {
    readonly binding: CodeObjectBinding;
    closeAll(): Promise<void>;
    retireContext(instance: string, ctxId: string, reason?: string): Promise<void>;
    retireInstance(instance: string, reason?: string): Promise<void>;
}

export function createMcpRuntime(stateDirectory: string, version: string): McpCapabilityRuntime {
    return {
        clients: new McpHttpClientFactory(version),
        profiles: new McpProfileStore(stateDirectory),
    };
}

interface OpenMcpHandle {
    readonly client: McpClientPort;
    readonly profileName: string;
    readonly scopeInstance: string;
}
interface RemoteToolDefinition {
    readonly description?: string;
    readonly inputSchema?: ExtensionJsonValue;
    readonly name: string;
}

const DEFAULT_SCOPE_INSTANCE = "@control";

export function createMcpCapabilityBinding(runtime: McpCapabilityRuntime): McpCapabilityController {
    const handles = new Map<string, OpenMcpHandle>();
    const scopes = new ContextScopeTracker();

    const closeHandleById = async (handleId: string): Promise<void> => {
        const handle = handles.get(handleId);
        scopes.clearSession(handleId);
        if (handle === undefined) return;
        handles.delete(handleId);
        await handle.client.close();
    };

    const binding = mcpCapability.bind(
        {
            add: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                requireNativeLocalOwner(ctx);
                const headers = readOptionalHeaders(args.headers);
                const timeoutMs = readOptionalTimeoutMs(args.timeoutMs);
                return presentProfile(
                    await runtime.profiles.add(
                        validateMcpProfile(
                            requireString(args, "name"),
                            requireString(args, "url"),
                            {
                                ...(headers === undefined ? {} : { headers }),
                                ...(timeoutMs === undefined ? {} : { timeoutMs }),
                            },
                        ),
                    ),
                    ctx,
                );
            },
            call: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                assertNativeOwnerIfNative(ctx, "call");
                if (args.arguments !== undefined && args.input !== undefined)
                    throw new TypeError("mcp.call cannot combine arguments and input.");
                const profile = await requireProfile(runtime.profiles, requireString(args, "name"));
                const tool = requireString(args, "tool");
                const toolArgs = (args.arguments ?? args.input ?? {}) as Record<
                    string,
                    ExtensionJsonValue
                >;
                const scopeInstance = ctx.instance ?? DEFAULT_SCOPE_INSTANCE;
                return await scopes.run(scopeInstance, ctx.ctxId, ctx.signal, (signal) =>
                    withClient(runtime.clients, profile, signal, (client) =>
                        client.callTool(tool, toolArgs, signal),
                    ),
                );
            },
            get: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                return presentProfile(
                    await requireProfile(runtime.profiles, requireString(args, "name")),
                    ctx,
                );
            },
            list: async (_args, ctx) => {
                ctx.signal.throwIfAborted();
                return (await runtime.profiles.list()).map((profile) =>
                    presentProfile(profile, ctx),
                );
            },
            remove: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                requireNativeLocalOwner(ctx);
                return presentProfile(
                    await runtime.profiles.remove(requireString(args, "name")),
                    ctx,
                );
            },
            tools: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                assertNativeOwnerIfNative(ctx, "tools");
                const profile = await requireProfile(runtime.profiles, requireString(args, "name"));
                const scopeInstance = ctx.instance ?? DEFAULT_SCOPE_INSTANCE;
                return await scopes.run(scopeInstance, ctx.ctxId, ctx.signal, (signal) =>
                    withClient(runtime.clients, profile, signal, (client) =>
                        client.listTools(signal),
                    ),
                );
            },
            update: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                requireNativeLocalOwner(ctx);
                const headers = readOptionalHeaders(args.headers);
                const timeoutMs = readOptionalTimeoutMs(args.timeoutMs);
                const url = typeof args.url === "string" ? args.url : undefined;
                return presentProfile(
                    await runtime.profiles.update(requireString(args, "name"), {
                        ...(headers === undefined ? {} : { headers }),
                        ...(timeoutMs === undefined ? {} : { timeoutMs }),
                        ...(url === undefined ? {} : { url }),
                    }),
                    ctx,
                );
            },
        },
        {
            closeHandle: async (handleId) => {
                await closeHandleById(handleId);
            },
            invokeHandle: async (handleId, method, input, ctx) => {
                ctx.signal.throwIfAborted();
                assertNativeOwnerIfNative(ctx, "invokeHandle");
                const handle = handles.get(handleId);
                if (handle === undefined) throw new Error(`MCP handle ${handleId} is not open.`);
                return await scopes.run(
                    handle.scopeInstance,
                    ctx.ctxId,
                    ctx.signal,
                    async (signal) => {
                        if (method === "tools" || method === "listTools")
                            return await handle.client.listTools(signal);
                        if (method === "help" || method === "describe") {
                            const listed = await handle.client.listTools(signal);
                            return formatRemoteToolsDts(
                                handle.profileName,
                                extractTools(listed),
                                extractFilter(input),
                            );
                        }
                        if (!isRecord(input))
                            throw new TypeError(
                                `Arguments for MCP tool ${method} must be a JSON object.`,
                            );
                        const result = await handle.client.callTool(method, input, signal);
                        if (method === "call" && isUnknownToolErrorResult(result)) {
                            throw new TypeError(
                                `Remote MCP server "${handle.profileName}" has no tool named "call". ` +
                                    "Invoke remote tools directly as methods on the handle (e.g. await handle.<toolName>(args)), " +
                                    "or run await handle.help() to inspect available tool signatures.",
                            );
                        }
                        return result;
                    },
                );
            },
            openHandle: async (target, ctx) => {
                ctx.signal.throwIfAborted();
                assertNativeOwnerIfNative(ctx, "openHandle");
                const profile = await requireProfile(runtime.profiles, parseHandleTarget(target));
                const scopeInstance = ctx.instance ?? DEFAULT_SCOPE_INSTANCE;
                const client = await scopes.run(scopeInstance, ctx.ctxId, ctx.signal, (signal) =>
                    runtime.clients.connect(profile, signal),
                );
                const handleId = `mcp:${profile.name}:${randomUUID()}`;
                handles.set(handleId, { client, profileName: profile.name, scopeInstance });
                scopes.attachSession(handleId, scopeInstance, ctx.ctxId);
                return handleId;
            },
        },
    );

    return {
        binding,
        closeAll: async () => {
            await scopes.retireInstance(undefined, new Error("MCP extension deactivated."));
            const openHandles = [...handles.values()];
            handles.clear();
            await Promise.allSettled(openHandles.map((handle) => handle.client.close()));
        },
        retireContext: async (instance, ctxId, reason) => {
            const error = new Error(reason ?? `Context ${ctxId} retired on instance ${instance}.`);
            await scopes.retireContext(instance, ctxId, error, closeHandleById);
            if (instance !== DEFAULT_SCOPE_INSTANCE) {
                await scopes.retireContext(DEFAULT_SCOPE_INSTANCE, ctxId, error, closeHandleById);
            }
        },
        retireInstance: async (instance, reason) => {
            const error = new Error(reason ?? `Instance ${instance} generation retired.`);
            const toClose = [...handles.entries()]
                .filter(([, handle]) => handle.scopeInstance === instance)
                .map(([handleId]) => handleId);
            await scopes.retireInstance(instance, error);
            await Promise.allSettled(toClose.map((handleId) => closeHandleById(handleId)));
        },
    };
}

async function withClient<T>(
    factory: McpClientFactory,
    profile: McpProfile,
    signal: AbortSignal,
    op: (client: McpClientPort) => Promise<T>,
): Promise<T> {
    const client = await factory.connect(profile, signal);
    try {
        return await op(client);
    } finally {
        await client.close();
    }
}

async function requireProfile(store: McpProfileStore, name: string): Promise<McpProfile> {
    const profile = await store.get(name);
    if (profile === undefined) throw new Error(`MCP profile ${name} does not exist.`);
    return profile;
}

function requireNativeLocalOwner(ctx: CodeObjectInvocationContext): void {
    if (ctx.audience !== "native" || !ctx.localOwner) {
        throw new ExtensionError({
            code: "control.ownerAccessDenied",
            message: "MCP profile mutations are restricted to the native local owner CLI.",
            retryable: false,
        });
    }
}

function assertNativeOwnerIfNative(ctx: CodeObjectInvocationContext, method: string): void {
    if (ctx.audience === "native" && !ctx.localOwner) {
        throw new ExtensionError({
            code: "control.ownerAccessDenied",
            message: `Method "mcp.${method}" requires local owner authority for native callers.`,
            retryable: false,
        });
    }
}

function parseHandleTarget(target: ExtensionJsonValue): string {
    if (typeof target === "string" && target.trim().length > 0) return target;
    if (isRecord(target)) return requireString(target, "name");
    throw new TypeError(
        "MCP handle target must be a profile name string or an object { name: string }.",
    );
}

function extractFilter(input: ExtensionJsonValue): string | undefined {
    const raw =
        typeof input === "string"
            ? input
            : isRecord(input) && typeof input.filter === "string"
              ? input.filter
              : "";
    return raw.trim() || undefined;
}

function extractTools(listed: ExtensionJsonValue): readonly RemoteToolDefinition[] {
    const rawList = Array.isArray(listed)
        ? listed
        : isRecord(listed) && Array.isArray(listed.tools)
          ? listed.tools
          : [];
    return rawList.flatMap((c): RemoteToolDefinition[] =>
        isRecord(c) && typeof c.name === "string"
            ? [
                  {
                      ...(typeof c.description === "string" && c.description.trim().length > 0
                          ? { description: c.description.trim() }
                          : {}),
                      ...(c.inputSchema !== undefined ? { inputSchema: c.inputSchema } : {}),
                      name: c.name,
                  },
              ]
            : [],
    );
}

function formatRemoteToolsDts(
    profileName: string,
    tools: readonly RemoteToolDefinition[],
    filter?: string,
): string {
    const query = filter?.trim().toLowerCase();
    const matched = !query
        ? tools
        : tools.filter(
              (t) =>
                  t.name.toLowerCase().includes(query) ||
                  (t.description?.toLowerCase().includes(query) ?? false),
          );
    const lines = [
        `// MCP profile "${profileName}" remote tools (${matched.length} matching)`,
        "// Methods reuse this connection. For reserved names use devshell.mcp.call as shown below.",
        ...MCP_TOOL_RESULT_DTS,
        "declare interface McpProfileHandle {",
        "  /** List raw MCP tool definitions from the connected server. */",
        "  tools(): Promise<{ tools: unknown[] }>;",
        "  /** Render TypeScript signatures for remote MCP tools. */",
        "  help(filter?: string | { filter?: string }): Promise<string>;",
    ];
    if (matched.length === 0) {
        lines.push("  // No matching remote tools.");
    } else {
        for (const tool of matched) {
            if (RESERVED_HANDLE_NAMES.has(tool.name)) {
                lines.push(
                    `  // Reserved name: await devshell.mcp.call({ name: ${JSON.stringify(profileName)}, tool: ${JSON.stringify(tool.name)}, arguments: {} })`,
                );
                continue;
            }
            if (tool.description !== undefined)
                lines.push(
                    `  /** ${tool.description.replace(/\r?\n+/gu, " ").replace(/\*\//gu, "*\\/")} */`,
                );
            lines.push(
                `  ${isValidIdentifier(tool.name) ? tool.name : JSON.stringify(tool.name)}(${formatToolInputParam(tool.inputSchema)}): Promise<McpToolResult>;`,
            );
        }
    }
    lines.push("}");
    return lines.join("\n");
}

function formatToolInputParam(schema: ExtensionJsonValue | undefined): string {
    if (!isRecord(schema)) return "input?: Record<string, unknown>";
    const props = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    return Object.keys(props).length === 0 && required.length === 0
        ? "input?: Record<string, unknown>"
        : `input${required.length === 0 ? "?" : ""}: ${schemaToTsType(schema)}`;
}

function schemaToTsType(schema: ExtensionJsonValue | undefined, depth = 0): string {
    if (schema === undefined || schema === null) return "unknown";
    if (typeof schema === "boolean") return schema ? "unknown" : "never";
    if (!isRecord(schema)) return "unknown";
    if (depth >= MAX_SCHEMA_DEPTH) return "Record<string, unknown>";
    if (Array.isArray(schema.enum) && schema.enum.length > 0)
        return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
    if ("const" in schema && schema.const !== undefined) return JSON.stringify(schema.const);
    const union =
        Array.isArray(schema.anyOf) && schema.anyOf.length > 0
            ? schema.anyOf
            : Array.isArray(schema.oneOf) && schema.oneOf.length > 0
              ? schema.oneOf
              : undefined;
    if (union !== undefined)
        return union.map((branch) => schemaToTsType(branch, depth + 1)).join(" | ");
    const type = schema.type;
    if (Array.isArray(type))
        return type
            .map((e) =>
                typeof e === "string" ? schemaToTsType({ ...schema, type: e }, depth) : "unknown",
            )
            .join(" | ");
    if (type === "string" || type === "boolean" || type === "null") return type;
    if (type === "number" || type === "integer") return "number";
    if (type === "array") {
        const item = schemaToTsType(schema.items, depth + 1);
        return item.includes(" | ") ? `(${item})[]` : `${item}[]`;
    }
    if (type === "object" || isRecord(schema.properties)) {
        const entries = Object.entries(isRecord(schema.properties) ? schema.properties : {});
        if (entries.length === 0) {
            return isRecord(schema.additionalProperties)
                ? `Record<string, ${schemaToTsType(schema.additionalProperties, depth + 1)}>`
                : "Record<string, unknown>";
        }
        const req = new Set(
            Array.isArray(schema.required)
                ? schema.required.filter((e): e is string => typeof e === "string")
                : [],
        );
        return `{ ${entries.map(([k, s]) => `${isValidIdentifier(k) ? k : JSON.stringify(k)}${req.has(k) ? "" : "?"}: ${schemaToTsType(s, depth + 1)}`).join("; ")} }`;
    }
    return "unknown";
}

const isValidIdentifier = (v: string): boolean => /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(v);
const isRecord = (v: ExtensionJsonValue | undefined): v is Record<string, ExtensionJsonValue> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
const toJson = (v: unknown): ExtensionJsonValue =>
    JSON.parse(JSON.stringify(v)) as ExtensionJsonValue;

function presentProfile(profile: McpProfile, ctx: CodeObjectInvocationContext): ExtensionJsonValue {
    if (profile.headers === undefined || (ctx.audience === "native" && ctx.localOwner)) {
        return toJson(profile);
    }
    return toJson({
        ...profile,
        headers: Object.fromEntries(Object.keys(profile.headers).map((key) => [key, "<redacted>"])),
    });
}

function readOptionalHeaders(
    value: ExtensionJsonValue | undefined,
): Record<string, string> | undefined {
    if (value === undefined) return undefined;
    if (!isRecord(value)) throw new TypeError("headers must be a JSON object of strings.");
    const headers: Record<string, string> = {};
    for (const [key, entry] of Object.entries(value)) {
        if (typeof entry !== "string") throw new TypeError(`header "${key}" must be a string.`);
        headers[key] = entry;
    }
    return headers;
}

function readOptionalTimeoutMs(value: ExtensionJsonValue | undefined): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "number") throw new TypeError("timeoutMs must be an integer.");
    return value;
}

function requireString(record: Record<string, ExtensionJsonValue>, key: string): string {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
    throw new TypeError(`${key} must be a non-empty string.`);
}

function isUnknownToolErrorResult(result: ExtensionJsonValue): boolean {
    if (!isRecord(result) || result.isError !== true || !Array.isArray(result.content))
        return false;
    return result.content.some(
        (e) =>
            isRecord(e) &&
            typeof e.text === "string" &&
            /unknown tool|not found|does not exist/iu.test(e.text),
    );
}
