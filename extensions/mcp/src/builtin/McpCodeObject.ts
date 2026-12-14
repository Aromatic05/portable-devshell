import { randomUUID } from "node:crypto";

import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import type { McpClientFactory, McpClientPort } from "./McpClientRuntime.js";
import type { McpCommandRuntime } from "./McpCommand.js";
import { validateMcpProfile, type McpProfileStore } from "./McpProfileStore.js";

const MAX_SCHEMA_DEPTH = 4;

interface OpenMcpHandle {
    readonly client: McpClientPort;
    readonly profileName: string;
}

interface RemoteToolDefinition {
    readonly description?: string;
    readonly inputSchema?: ExtensionJsonValue;
    readonly name: string;
}

export interface McpCodeObjectController {
    readonly binding: CodeObjectBinding;
    closeAll(): Promise<void>;
}

export function createMcpCodeObject(
    runtime: McpCommandRuntime,
): McpCodeObjectController {
    const handles = new Map<string, OpenMcpHandle>();

    const binding: CodeObjectBinding = Object.freeze({
        invoke: async (
            method: string,
            input: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> => {
            context.signal.throwIfAborted();
            const args = asRecord(input);
            switch (method) {
                case "list":
                    return toJson(await runtime.profiles.list());
                case "get": {
                    const name = requireString(args, "name");
                    return toJson(await requireProfile(runtime.profiles, name));
                }
                case "add": {
                    requireNativeLocalOwner(context);
                    const name = requireString(args, "name");
                    const url = requireString(args, "url");
                    const profile = validateMcpProfile(name, url);
                    return toJson(await runtime.profiles.add(profile));
                }
                case "remove": {
                    requireNativeLocalOwner(context);
                    const name = requireString(args, "name");
                    return toJson(await runtime.profiles.remove(name));
                }
                case "tools": {
                    const name = requireString(args, "name");
                    const profile = await requireProfile(
                        runtime.profiles,
                        name,
                    );
                    return await withClient(
                        runtime.clients,
                        profile,
                        context.signal,
                        async (client) =>
                            await client.listTools(context.signal),
                    );
                }
                case "call": {
                    const name = requireString(args, "name");
                    const tool = requireString(args, "tool");
                    const toolArgs = optionalRecord(args, "arguments") ?? {};
                    const profile = await requireProfile(
                        runtime.profiles,
                        name,
                    );
                    return await withClient(
                        runtime.clients,
                        profile,
                        context.signal,
                        async (client) =>
                            await client.callTool(
                                tool,
                                toolArgs,
                                context.signal,
                            ),
                    );
                }
                default:
                    throw new TypeError(`Unknown mcp method: ${method}`);
            }
        },

        openHandle: async (
            target: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<string> => {
            context.signal.throwIfAborted();
            const profileName = parseHandleTarget(target);
            const profile = await requireProfile(runtime.profiles, profileName);
            const client = await runtime.clients.connect(
                profile,
                context.signal,
            );
            const handleId = `mcp:${profile.name}:${randomUUID()}`;
            handles.set(handleId, { client, profileName: profile.name });
            return handleId;
        },

        invokeHandle: async (
            handleId: string,
            method: string,
            input: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> => {
            context.signal.throwIfAborted();
            const handle = handles.get(handleId);
            if (handle === undefined) {
                throw new Error(`MCP handle ${handleId} is not open.`);
            }
            if (method === "tools" || method === "listTools") {
                return await handle.client.listTools(context.signal);
            }
            if (method === "help" || method === "describe") {
                const listed = await handle.client.listTools(context.signal);
                const tools = extractTools(listed);
                const filter = extractFilter(input);
                return formatRemoteToolsDts(handle.profileName, tools, filter);
            }
            const inputRecord = asHandleToolArguments(input, method);
            const result = await handle.client.callTool(
                method,
                inputRecord,
                context.signal,
            );
            if (method === "call" && isUnknownToolErrorResult(result)) {
                throw new TypeError(
                    `Remote MCP server "${handle.profileName}" has no tool named "call". ` +
                        `Invoke remote tools directly as methods on the handle (e.g. await handle.<toolName>(args)), ` +
                        `or run await handle.help() to inspect available tool signatures.`,
                );
            }
            return result;
        },

        closeHandle: async (handleId: string): Promise<void> => {
            const handle = handles.get(handleId);
            if (handle === undefined) return;
            handles.delete(handleId);
            await handle.client.close();
        },
    });

    return {
        binding,
        closeAll: async (): Promise<void> => {
            const openHandles = [...handles.values()];
            handles.clear();
            await Promise.allSettled(
                openHandles.map(async (handle) => await handle.client.close()),
            );
        },
    };
}

async function withClient<T>(
    factory: McpClientFactory,
    profile: { name: string; url: string },
    signal: AbortSignal,
    operation: (client: McpClientPort) => Promise<T>,
): Promise<T> {
    const client = await factory.connect(profile, signal);
    try {
        return await operation(client);
    } finally {
        await client.close();
    }
}

async function requireProfile(store: McpProfileStore, name: string) {
    const profile = await store.get(name);
    if (profile === undefined) {
        throw new Error(`MCP profile ${name} does not exist.`);
    }
    return profile;
}

function requireNativeLocalOwner(context: CodeObjectInvocationContext): void {
    if (context.audience !== "native" || !context.localOwner) {
        throw new Error(
            "MCP profile mutations are restricted to the native local owner CLI.",
        );
    }
}

function parseHandleTarget(target: ExtensionJsonValue): string {
    if (typeof target === "string" && target.trim().length > 0) {
        return target;
    }
    if (isRecord(target)) {
        return requireString(target, "name");
    }
    throw new TypeError(
        'MCP handle target must be a profile name string or an object { name: string }.',
    );
}

function extractFilter(input: ExtensionJsonValue): string | undefined {
    if (typeof input === "string") {
        const trimmed = input.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }
    if (isRecord(input) && typeof input.filter === "string") {
        const trimmed = input.filter.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }
    return undefined;
}

function extractTools(
    listed: ExtensionJsonValue,
): readonly RemoteToolDefinition[] {
    const rawList = Array.isArray(listed)
        ? listed
        : isRecord(listed) && Array.isArray(listed.tools)
          ? listed.tools
          : [];
    const tools: RemoteToolDefinition[] = [];
    for (const candidate of rawList) {
        if (!isRecord(candidate) || typeof candidate.name !== "string")
            continue;
        tools.push({
            ...(typeof candidate.description === "string" &&
            candidate.description.trim().length > 0
                ? { description: candidate.description.trim() }
                : {}),
            ...(candidate.inputSchema !== undefined
                ? { inputSchema: candidate.inputSchema }
                : {}),
            name: candidate.name,
        });
    }
    return tools;
}

const reservedHandleNames = new Set(["help", "describe", "tools", "listTools", "then"]);

function formatRemoteToolsDts(
    profileName: string,
    tools: readonly RemoteToolDefinition[],
    filter?: string,
): string {
    const query = filter?.trim().toLowerCase();
    const matched =
        query === undefined || query.length === 0
            ? tools
            : tools.filter(
                  (tool) =>
                      tool.name.toLowerCase().includes(query) ||
                      (tool.description?.toLowerCase().includes(query) ??
                          false),
              );

    const lines: string[] = [
        `// MCP profile "${profileName}" remote tools (${matched.length} matching)`,
        "// Methods reuse this connection. For reserved names use devshell.mcp.call as shown below.",
        "interface McpToolResult {",
        "  content: Array<{ type: string; text?: string; [k: string]: unknown }>;",
        "  structuredContent?: unknown;",
        "  isError?: boolean;",
        "}",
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
            if (reservedHandleNames.has(tool.name)) {
                lines.push(`  // Reserved name: await devshell.mcp.call({ name: ${JSON.stringify(profileName)}, tool: ${JSON.stringify(tool.name)}, arguments: {} })`);
                continue;
            }
            if (tool.description !== undefined) {
                const safeComment = tool.description
                    .replace(/\r?\n+/gu, " ")
                    .replace(/\*\//gu, "*\\/");
                lines.push(`  /** ${safeComment} */`);
            }
            const methodName = isValidIdentifier(tool.name)
                ? tool.name
                : JSON.stringify(tool.name);
            lines.push(
                `  ${methodName}(${formatToolInputParam(tool.inputSchema)}): Promise<McpToolResult>;`,
            );
        }
    }
    lines.push("}");
    return lines.join("\n");
}

function formatToolInputParam(schema: ExtensionJsonValue | undefined): string {
    if (!isRecord(schema)) return "input?: Record<string, unknown>";
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const propCount = Object.keys(properties).length;
    if (propCount === 0 && required.length === 0) {
        return "input?: Record<string, unknown>";
    }
    const optional = required.length === 0 ? "?" : "";
    return `input${optional}: ${schemaToTsType(schema)}`;
}

function schemaToTsType(
    schema: ExtensionJsonValue | undefined,
    depth = 0,
): string {
    if (schema === undefined || schema === null) return "unknown";
    if (typeof schema === "boolean") return schema ? "unknown" : "never";
    if (!isRecord(schema)) return "unknown";
    if (depth >= MAX_SCHEMA_DEPTH) return "Record<string, unknown>";

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
    }
    if ("const" in schema && schema.const !== undefined) {
        return JSON.stringify(schema.const);
    }
    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
        return schema.anyOf
            .map((branch) => schemaToTsType(branch, depth + 1))
            .join(" | ");
    }
    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
        return schema.oneOf
            .map((branch) => schemaToTsType(branch, depth + 1))
            .join(" | ");
    }

    const type = schema.type;
    if (Array.isArray(type)) {
        return type
            .map((entry) =>
                typeof entry === "string"
                    ? schemaToTsType({ ...schema, type: entry }, depth)
                    : "unknown",
            )
            .join(" | ");
    }

    if (type === "string") return "string";
    if (type === "number" || type === "integer") return "number";
    if (type === "boolean") return "boolean";
    if (type === "null") return "null";
    if (type === "array") {
        const itemType = schemaToTsType(schema.items, depth + 1);
        return itemType.includes(" | ") ? `(${itemType})[]` : `${itemType}[]`;
    }
    if (type === "object" || isRecord(schema.properties)) {
        const properties = isRecord(schema.properties) ? schema.properties : {};
        const required = new Set(
            Array.isArray(schema.required)
                ? schema.required.filter(
                      (entry): entry is string => typeof entry === "string",
                  )
                : [],
        );
        const entries = Object.entries(properties);
        if (entries.length === 0) {
            if (isRecord(schema.additionalProperties)) {
                return `Record<string, ${schemaToTsType(schema.additionalProperties, depth + 1)}>`;
            }
            return "Record<string, unknown>";
        }
        const fields = entries.map(([key, propSchema]) => {
            const opt = required.has(key) ? "" : "?";
            const safeKey = isValidIdentifier(key) ? key : JSON.stringify(key);
            return `${safeKey}${opt}: ${schemaToTsType(propSchema, depth + 1)}`;
        });
        return `{ ${fields.join("; ")} }`;
    }

    return "unknown";
}

function isValidIdentifier(value: string): boolean {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(value);
}

function asRecord(
    value: ExtensionJsonValue,
): Record<string, ExtensionJsonValue> {
    if (isRecord(value)) return value;
    throw new TypeError("Arguments must be a JSON object.");
}

function asHandleToolArguments(
    value: ExtensionJsonValue,
    tool: string,
): Record<string, ExtensionJsonValue> {
    if (value === null) return {};
    if (isRecord(value)) return value;
    throw new TypeError(`Arguments for MCP tool ${tool} must be a JSON object.`);
}

function requireString(
    record: Record<string, ExtensionJsonValue>,
    key: string,
): string {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
    throw new TypeError(`${key} must be a non-empty string.`);
}

function optionalRecord(
    record: Record<string, ExtensionJsonValue>,
    key: string,
): Record<string, ExtensionJsonValue> | undefined {
    const value = record[key];
    if (value === undefined) return undefined;
    if (isRecord(value)) return value;
    throw new TypeError(`${key} must be a JSON object.`);
}

function isRecord(
    value: ExtensionJsonValue | undefined,
): value is Record<string, ExtensionJsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnknownToolErrorResult(result: ExtensionJsonValue): boolean {
    if (!isRecord(result) || result.isError !== true) return false;
    if (!Array.isArray(result.content)) return false;
    return result.content.some(
        (entry) =>
            isRecord(entry) &&
            typeof entry.text === "string" &&
            /unknown tool|not found|does not exist/iu.test(entry.text),
    );
}

function toJson(value: unknown): ExtensionJsonValue {
    return JSON.parse(JSON.stringify(value)) as ExtensionJsonValue;
}
