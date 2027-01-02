import {
    evaluatePolicy,
    matchGlob,
    type ApprovalProfile,
    type CapabilityBoundary,
    type DriverKind,
    type ExecutionMode,
    type GlobalSettings,
    type JsonValue,
} from "@portable-devshell/harness-contracts";
import type {
    DriverInteractionRequest,
    DriverInteractionResolution,
    DriverToolDescriptor,
} from "@portable-devshell/harness-driver-core";

export type McpExposureMode = "eager" | "deferred-proxy";

export interface McpScope {
    readonly scopeId: string;
    readonly token: string;
    readonly threadId: string;
    readonly sessionId: string;
    readonly projectId: string;
    readonly memoryScopeId?: string;
    readonly originBindingId?: string;
    readonly driverKind: DriverKind;
    readonly model?: string;
    readonly supportsSearchTool: boolean;
    readonly executionMode: ExecutionMode;
    readonly approvalProfile: ApprovalProfile;
    readonly boundary?: CapabilityBoundary;
    readonly skillAllowedTools?: readonly string[];
    readonly hasRemoteInstances: boolean;
    readonly isRemotePrimaryWorkspace: boolean;
    readonly hasAttachedEnvironments?: boolean;
    readonly workspacePath?: string;
    readonly enableProgrammaticToolCalling?: boolean;
}

export interface ToolRegistryOptions {
    readonly resolveSettings?: () => Partial<Pick<GlobalSettings, "enableProgrammaticToolCalling">>;
}

export type ToolTier = "direct" | "deferred" | ((scope: McpScope) => boolean);

export interface ToolCallContext {
    readonly scope: McpScope;
    readonly signal: AbortSignal;
    readonly requestInteraction?: (
        req: DriverInteractionRequest,
    ) => Promise<DriverInteractionResolution>;
}

export interface ToolExecutionResult {
    readonly output?: string;
    readonly structured?: JsonValue | object;
    readonly isError?: boolean;
}

export interface ToolSpec {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
    readonly tier?: ToolTier;
    readonly available?: (scope: McpScope) => boolean;
    readonly readOnly?: boolean;
    readonly execute: (
        input: JsonValue,
        ctx: ToolCallContext,
    ) => Promise<ToolExecutionResult> | ToolExecutionResult;
}

export interface RegisteredTool extends ToolSpec {
    readonly domain: string;
    readonly inputSchema: Record<string, unknown>;
}

export interface ToolDomainRegistration {
    readonly domain: string;
    readonly capabilityHint?: string;
    readonly available?: (scope: McpScope) => boolean;
    readonly tools: readonly ToolSpec[];
}

export interface ScopeToolListing {
    readonly exposureMode: McpExposureMode;
    readonly directTools: readonly DriverToolDescriptor[];
    readonly deferredTools: readonly DriverToolDescriptor[];
    readonly exposedTools: readonly DriverToolDescriptor[];
}

export interface DeferredToolMatch {
    readonly name: string;
    readonly domain: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
}

const ALWAYS_DIRECT_TOOLS = new Set([
    "agent_inspect",
    "agent_interact",
    "agent_spawn",
    "ui_render",
    "memory",
]);

export const TOOL_SEARCH_NAME = "tool_search";
export const TOOL_CALL_NAME = "tool_call";

export const TOOL_SEARCH_DESCRIPTOR: DriverToolDescriptor = {
    name: TOOL_SEARCH_NAME,
    description: "Search deferred harness tools by keyword and return matching schemas.",
    inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
            query: { type: "string", description: "Optional keyword filter" },
            limit: { type: "integer", minimum: 1, maximum: 50 },
        },
    },
};

export const TOOL_CALL_DESCRIPTOR: DriverToolDescriptor = {
    name: TOOL_CALL_NAME,
    description: "Invoke a deferred harness tool discovered via tool_search.",
    inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["name"],
        properties: {
            name: { type: "string", description: "Exact deferred tool name" },
            arguments: {
                type: "object",
                description: "JSON arguments object for the target tool",
            },
        },
    },
};

/**
 * Ensures every registered tool schema is a closed JSON object schema
 * (`additionalProperties: false`).
 */
export function ensureClosedSchema(schema: Record<string, unknown>): Record<string, unknown> {
    const type = schema.type ?? "object";
    if (type !== "object") return { ...schema };
    return {
        ...schema,
        type: "object",
        additionalProperties: false,
        ...(schema.properties ? { properties: schema.properties } : { properties: {} }),
    };
}

/**
 * 4-driver exposure matrix (`/b5fp2755/main`):
 * - Claude Code & Codex (`supportsSearchTool === true`): `eager` (host handles deferred loading)
 * - Codex (`supportsSearchTool !== true`), `agy`, `opencode`, `pi`, `native`: `deferred-proxy`
 */
export function resolveExposureMode(scope: McpScope): McpExposureMode {
    if (scope.driverKind === "claude") return "eager";
    if (scope.driverKind === "codex" && scope.supportsSearchTool) return "eager";
    return "deferred-proxy";
}

function isRemoteOrStrictDirect(scope: McpScope): boolean {
    return (
        scope.isRemotePrimaryWorkspace ||
        Boolean(scope.hasAttachedEnvironments) ||
        scope.executionMode === "devshell-strict" ||
        scope.driverKind === "native"
    );
}

/**
 * Evaluates whether a tool should be directly exposed in `deferred-proxy` mode.
 */
export function isDirectToolForScope(
    tool: RegisteredTool,
    scope: McpScope,
    ptcEnabled?: boolean,
): boolean {
    if (ALWAYS_DIRECT_TOOLS.has(tool.name)) return true;

    if (tool.name === "ds_code_eval") {
        const enabled = ptcEnabled ?? scope.enableProgrammaticToolCalling ?? false;
        return enabled && scope.executionMode !== "local-only";
    }

    // 4 classes of ds_* tools (/b5fp2755/main):
    // 1. ds_instance_list & 2. ds_bash_run -> direct when remote instances are available (or strict/remote/native)
    if (tool.name === "ds_instance_list" || tool.name === "ds_bash_run") {
        return scope.hasRemoteInstances || isRemoteOrStrictDirect(scope);
    }
    // 3. ds_task_* & 4. ds_file_* -> direct when remote primary / attachedEnvironments / devshell-strict / native
    if (tool.name.startsWith("ds_task_") || tool.name.startsWith("ds_file_")) {
        return isRemoteOrStrictDirect(scope);
    }

    if (typeof tool.tier === "function") return tool.tier(scope);
    return tool.tier === "direct";
}

function toDescriptor(tool: RegisteredTool): DriverToolDescriptor {
    return {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
    };
}

export class ToolRegistry {
    private readonly domains = new Map<
        string,
        {
            readonly capabilityHint?: string;
            readonly available?: (scope: McpScope) => boolean;
            readonly toolNames: string[];
        }
    >();
    private readonly tools = new Map<string, RegisteredTool>();
    private readonly listeners = new Set<() => void>();
    private readonly resolveSettings?: ToolRegistryOptions["resolveSettings"];

    constructor(options: ToolRegistryOptions = {}) {
        this.resolveSettings = options.resolveSettings;
    }

    isPtcActive(scope: McpScope): boolean {
        const enabled =
            scope.enableProgrammaticToolCalling ??
            this.resolveSettings?.()?.enableProgrammaticToolCalling ??
            false;
        return enabled && scope.executionMode !== "local-only";
    }

    notifyToolsChanged(): void {
        this.notifyChanged();
    }

    register(reg: ToolDomainRegistration): () => void {
        const domain = reg.domain.trim();
        if (!domain) throw new Error("ToolDomainRegistration.domain must not be empty");
        this.unregisterDomain(domain, true);

        const toolNames: string[] = [];
        for (const spec of reg.tools) {
            const name = spec.name.trim();
            if (!name || name === TOOL_SEARCH_NAME || name === TOOL_CALL_NAME) {
                throw new Error(`Invalid or reserved tool name: "${spec.name}"`);
            }
            const existing = this.tools.get(name);
            if (existing && existing.domain !== domain) {
                throw new Error(
                    `Tool "${name}" is already registered by domain "${existing.domain}"`,
                );
            }
            const registered: RegisteredTool = {
                ...spec,
                name,
                domain,
                inputSchema: ensureClosedSchema(spec.inputSchema),
            };
            this.tools.set(name, registered);
            toolNames.push(name);
        }

        this.domains.set(domain, {
            ...(reg.capabilityHint?.trim() ? { capabilityHint: reg.capabilityHint.trim() } : {}),
            ...(reg.available ? { available: reg.available } : {}),
            toolNames,
        });
        this.notifyChanged();
        return () => this.unregisterDomain(domain);
    }

    unregisterDomain(domain: string, silent = false): void {
        const entry = this.domains.get(domain);
        if (!entry) return;
        for (const name of entry.toolNames) {
            this.tools.delete(name);
        }
        this.domains.delete(domain);
        if (!silent) this.notifyChanged();
    }

    getTool(name: string): RegisteredTool | undefined {
        return this.tools.get(name);
    }

    listAllTools(): RegisteredTool[] {
        return Array.from(this.tools.values());
    }

    isToolAvailable(tool: RegisteredTool, scope: McpScope): boolean {
        if (tool.name === "ds_code_eval" && !this.isPtcActive(scope)) return false;
        const domainEntry = this.domains.get(tool.domain);
        if (domainEntry?.available && !domainEntry.available(scope)) return false;
        if (tool.available && !tool.available(scope)) return false;
        const boundary = scope.boundary;
        if (boundary) {
            if (boundary.deniedTools?.some((pattern) => matchGlob(pattern, tool.name))) {
                return false;
            }
            if (
                boundary.allowedTools !== undefined &&
                !boundary.allowedTools.some((pattern) => matchGlob(pattern, tool.name))
            ) {
                return false;
            }
            const isExplicitChatReply =
                (tool.name === "chat_send" ||
                    tool.name === "chat_react" ||
                    tool.name === "chat_channels") &&
                Boolean(boundary.allowedTools?.includes(tool.name));
            const isMixedReadOnlyCapable = tool.name === "memory" || tool.name === "board";
            if (
                boundary.readOnly &&
                !tool.readOnly &&
                !isExplicitChatReply &&
                !isMixedReadOnlyCapable
            ) {
                return false;
            }
        }
        return true;
    }

    listToolsForScope(scope: McpScope): ScopeToolListing {
        const exposureMode = resolveExposureMode(scope);
        const ptcActive = this.isPtcActive(scope);
        const all = this.listAllTools().filter((t) => this.isToolAvailable(t, scope));

        if (exposureMode === "eager") {
            const exposed = all.map(toDescriptor);
            return {
                exposureMode,
                directTools: exposed,
                deferredTools: [],
                exposedTools: exposed,
            };
        }

        const directTools: DriverToolDescriptor[] = [];
        const deferredTools: DriverToolDescriptor[] = [];
        for (const tool of all) {
            if (isDirectToolForScope(tool, scope, ptcActive)) {
                directTools.push(toDescriptor(tool));
            } else {
                deferredTools.push(toDescriptor(tool));
            }
        }

        const exposedTools: DriverToolDescriptor[] =
            deferredTools.length > 0
                ? [...directTools, TOOL_SEARCH_DESCRIPTOR, TOOL_CALL_DESCRIPTOR]
                : directTools;

        return { exposureMode, directTools, deferredTools, exposedTools };
    }

    searchDeferredTools(scope: McpScope, query?: string, limit = 20): DeferredToolMatch[] {
        const { deferredTools } = this.listToolsForScope(scope);
        const max = Math.max(1, Math.min(Math.trunc(limit) || 20, 50));
        const terms = (query ?? "")
            .trim()
            .toLowerCase()
            .split(/\s+/u)
            .filter((t) => t.length > 0);

        const matches: DeferredToolMatch[] = [];
        for (const desc of deferredTools) {
            const tool = this.tools.get(desc.name);
            if (!tool) continue;
            if (scope.boundary) {
                const check = evaluatePolicy({
                    toolName: tool.name,
                    approvalProfile: "auto",
                    rules: [],
                    boundary: scope.boundary,
                    ...(tool.readOnly !== undefined ? { isReadOnlyTool: tool.readOnly } : {}),
                });
                if (check.decision === "deny") continue;
            }
            if (terms.length > 0) {
                const haystack = `${tool.name} ${tool.domain} ${tool.description}`.toLowerCase();
                if (!terms.every((t) => haystack.includes(t))) continue;
            }
            matches.push({
                name: tool.name,
                domain: tool.domain,
                description: tool.description,
                inputSchema: tool.inputSchema,
            });
            if (matches.length >= max) break;
        }
        return matches;
    }

    /**
     * Aggregates concise domain capability hints into MCP `initialize.instructions`.
     * Never embeds parameter JSON Schemas in prompt text.
     */
    buildInstructions(scope: McpScope): string {
        const hints: string[] = [];
        for (const [domain, entry] of this.domains.entries()) {
            if (!entry.capabilityHint) continue;
            const hasAvailableTool = entry.toolNames.some((name) => {
                const tool = this.tools.get(name);
                return tool ? this.isToolAvailable(tool, scope) : false;
            });
            if (hasAvailableTool) {
                hints.push(`- ${domain}: ${entry.capabilityHint}`);
            }
        }
        const listing = this.listToolsForScope(scope);
        const ptcTool = this.tools.get("ds_code_eval");
        if (ptcTool && this.isToolAvailable(ptcTool, scope)) {
            hints.push(
                "- programmatic_tool_calling: Use ds_code_eval to chain multi-step workspace, bash, and MCP operations in QuickJS with minimal round-trips (pass `describe` for API docs).",
            );
        }
        if (listing.exposureMode === "deferred-proxy" && listing.deferredTools.length > 0) {
            hints.push(
                "- deferred: Use tool_search to discover additional domain tools and tool_call to invoke them.",
            );
        }
        if (hints.length === 0) return "DevShell Harness MCP bridge.";
        return `DevShell Harness capabilities:\n${hints.join("\n")}`;
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private notifyChanged(): void {
        for (const listener of this.listeners) {
            try {
                listener();
            } catch {
                // isolate listener errors
            }
        }
    }
}
