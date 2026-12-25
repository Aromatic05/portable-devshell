import type { ExecutionMode, JsonValue } from "@portable-devshell/harness-contracts";

import type {
    BridgeToolCallRequest,
    BridgeToolDefinition,
    BridgeToolResult,
    ControlBridgeSession,
    ControlClientLike,
    ControlInstanceInfo,
} from "./ControlConnector.js";

export const BRIDGE_TOOL_PREFIX = "ds_";
export const BRIDGE_INSTANCE_LIST_TOOL_NAME = "ds_instance_list";

const KNOWN_TOOL_PAIRS: readonly (readonly [devshellName: string, bridgeName: string])[] = [
    ["bash_run", "ds_bash_run"],
    ["file_read", "ds_file_read"],
    ["file_edit", "ds_file_edit"],
    ["file_glob", "ds_file_glob"],
    ["file_grep", "ds_file_grep"],
    ["task_input", "ds_task_input"],
    ["task_inspect", "ds_task_inspect"],
    ["task_manage", "ds_task_manage"],
    ["code_eval", "ds_code_eval"],
    ["environ_info", "ds_environ_info"],
    ["environ_remote", "ds_environ_remote"],
];

export const DEVSHELL_TO_BRIDGE_TOOL_NAMES: ReadonlyMap<string, string> = new Map(KNOWN_TOOL_PAIRS);

export const BRIDGE_TO_DEVSHELL_TOOL_NAMES: ReadonlyMap<string, string> = new Map(
    KNOWN_TOOL_PAIRS.map(([devshellName, bridgeName]) => [bridgeName, devshellName] as const),
);

/**
 * Local file and shell tools that duplicate built-in tools in external CLIs
 * (such as Claude Code or Codex). In `local-hybrid` mode with
 * `excludeLocalBuiltins: true`, local-only versions of these tools are filtered
 * out so external CLIs preserve their native prompt-cached editing/shell flow.
 */
export const LOCAL_BUILTIN_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
    "ds_bash_run",
    "ds_file_read",
    "ds_file_edit",
    "ds_file_glob",
    "ds_file_grep",
]);

export interface ToolProjectionOptions {
    readonly executionMode: ExecutionMode;
    /**
     * In `local-hybrid` mode, filter out local-only file/bash tools so external
     * CLIs keep their native prompt-cached file/bash tools while retaining
     * `ds_code_eval`, `ds_task_*`, `ds_instance_list`, and remote-capable tools.
     * Ignored in `devshell-strict` mode.
     */
    readonly excludeLocalBuiltins?: boolean;
    /** Whether remote instance routing is enabled (defaults to true). */
    readonly remoteManagement?: boolean;
    /** Whether `ds_code_eval` is permitted by policy (defaults to true). */
    readonly codeMode?: boolean;
    /** Whether to include the synthetic `ds_instance_list` tool (defaults to true). */
    readonly includeInstanceList?: boolean;
    /** Optional allowlist of instance names accessible to this thread/session. */
    readonly allowedInstances?: readonly string[];
    /** Primary instance bound to the workspace session. */
    readonly primaryInstance?: string;
}

export interface InstanceAclOptions {
    readonly allowedInstances?: readonly string[];
    readonly primaryInstance?: string;
}

export interface BridgeToolSurfaceOptions {
    readonly client?: ControlClientLike;
    readonly session: ControlBridgeSession;
    readonly executionMode: ExecutionMode;
    readonly excludeLocalBuiltins?: boolean;
    readonly codeMode?: boolean;
    readonly includeInstanceList?: boolean;
    readonly allowedInstances?: readonly string[];
}

export class InstanceAccessDeniedError extends Error {
    readonly code = "bridge.instanceAccessDenied";

    constructor(message = "Unknown or unavailable instance.") {
        super(message);
        this.name = "InstanceAccessDeniedError";
    }
}

export class ToolUnavailableError extends Error {
    readonly code = "bridge.toolUnavailable";

    constructor(toolName: string) {
        super(`Unknown or unavailable bridge tool: ${toolName}`);
        this.name = "ToolUnavailableError";
    }
}

export function isBridgeToolName(toolName: string): boolean {
    return toolName.startsWith(BRIDGE_TOOL_PREFIX) && toolName.length > BRIDGE_TOOL_PREFIX.length;
}

export function isLocalBuiltinBridgeTool(toolName: string): boolean {
    const bridgeName = toBridgeToolName(toolName);
    return LOCAL_BUILTIN_BRIDGE_TOOLS.has(bridgeName);
}

export function toBridgeToolName(devshellName: string): string {
    const trimmed = devshellName.trim();
    if (trimmed === BRIDGE_INSTANCE_LIST_TOOL_NAME || trimmed === "instance_list") {
        return BRIDGE_INSTANCE_LIST_TOOL_NAME;
    }
    if (isBridgeToolName(trimmed)) {
        return trimmed;
    }
    const stripped = trimmed.startsWith("devshell_") ? trimmed.slice("devshell_".length) : trimmed;
    return DEVSHELL_TO_BRIDGE_TOOL_NAMES.get(stripped) ?? `${BRIDGE_TOOL_PREFIX}${stripped}`;
}

export function toDevshellToolName(toolName: string): string | undefined {
    const trimmed = toolName.trim();
    if (trimmed.length === 0) return undefined;
    if (trimmed === BRIDGE_INSTANCE_LIST_TOOL_NAME || trimmed === "instance_list") {
        return undefined;
    }
    const mapped = BRIDGE_TO_DEVSHELL_TOOL_NAMES.get(trimmed);
    if (mapped !== undefined) return mapped;
    if (isBridgeToolName(trimmed)) {
        return trimmed.slice(BRIDGE_TOOL_PREFIX.length);
    }
    const stripped = trimmed.startsWith("devshell_") ? trimmed.slice("devshell_".length) : trimmed;
    if (DEVSHELL_TO_BRIDGE_TOOL_NAMES.has(stripped)) {
        return stripped;
    }
    return undefined;
}

export function stripInstanceFromInputSchema(schema: JsonValue): JsonValue {
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
        return schema;
    }
    const properties = schema.properties;
    if (
        typeof properties !== "object" ||
        properties === null ||
        Array.isArray(properties) ||
        !("instance" in properties)
    ) {
        return schema;
    }
    const nextProperties: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(properties)) {
        if (key !== "instance") {
            nextProperties[key] = value;
        }
    }
    const nextSchema: Record<string, JsonValue> = {
        ...schema,
        properties: nextProperties,
    };
    if (Array.isArray(schema.required)) {
        nextSchema.required = schema.required.filter((entry) => entry !== "instance");
    }
    return nextSchema;
}

export function createInstanceListToolDefinition(): BridgeToolDefinition {
    return {
        name: BRIDGE_INSTANCE_LIST_TOOL_NAME,
        devshellName: "instance_list",
        description: "List available DevShell instances accessible in this session.",
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
        },
        supportsRemote: false,
    };
}

export function projectBridgeTools(
    tools: readonly BridgeToolDefinition[],
    options: ToolProjectionOptions,
): readonly BridgeToolDefinition[] {
    const remoteEnabled =
        (options.remoteManagement ?? true) &&
        hasAllowedRemoteTarget(options.allowedInstances, options.primaryInstance);
    const excludeLocalOnly =
        options.executionMode === "local-hybrid" && options.excludeLocalBuiltins === true;

    const projected: BridgeToolDefinition[] = [];
    const seen = new Set<string>();

    for (const tool of tools) {
        const bridgeName = toBridgeToolName(tool.name);
        if (seen.has(bridgeName)) continue;

        if (options.codeMode === false && bridgeName === "ds_code_eval") {
            continue;
        }

        const effectiveSupportsRemote =
            remoteEnabled && (tool.supportsRemote || bridgeName === "ds_environ_remote");
        if (
            excludeLocalOnly &&
            LOCAL_BUILTIN_BRIDGE_TOOLS.has(bridgeName) &&
            !effectiveSupportsRemote
        ) {
            continue;
        }

        const devshellName =
            bridgeName === BRIDGE_INSTANCE_LIST_TOOL_NAME
                ? "instance_list"
                : (toDevshellToolName(tool.devshellName) ??
                  toDevshellToolName(bridgeName) ??
                  tool.devshellName);

        projected.push({
            name: bridgeName,
            devshellName,
            description: tool.description,
            inputSchema: effectiveSupportsRemote
                ? tool.inputSchema
                : stripInstanceFromInputSchema(tool.inputSchema),
            supportsRemote: effectiveSupportsRemote,
        });
        seen.add(bridgeName);
    }

    if (options.includeInstanceList !== false && !seen.has(BRIDGE_INSTANCE_LIST_TOOL_NAME)) {
        projected.push(createInstanceListToolDefinition());
    }

    return projected;
}

function extractFileEditChangesInstances(changes: string): string[] {
    const instances: string[] = [];
    let inHunk = false;
    for (const line of changes.split(/\r?\n/u)) {
        if (/^\*{3}\s/u.test(line)) {
            inHunk = false;
            const directiveMatch = /^\*{3}\s*instance\s*:\s*(.*)$/iu.exec(line);
            if (directiveMatch) {
                const parsed = directiveMatch[1].trim();
                if (parsed.length === 0) {
                    throw new InstanceAccessDeniedError();
                }
                instances.push(parsed);
            }
            continue;
        }
        if (line.startsWith("@@")) {
            inHunk = true;
            continue;
        }
        if (inHunk) {
            // Diff body lines inside an active hunk start with '+', '-', or ' '.
            if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) {
                continue;
            }
            const col0Match = /^instance\s*:\s*(.*)$/iu.exec(line);
            if (col0Match) {
                const parsed = col0Match[1].trim();
                if (parsed.length === 0) {
                    throw new InstanceAccessDeniedError();
                }
                instances.push(parsed);
            }
            continue;
        }
        const headerMatch = /^\s*instance\s*:\s*(.*)$/iu.exec(line);
        if (headerMatch) {
            const parsed = headerMatch[1].trim();
            if (parsed.length === 0) {
                throw new InstanceAccessDeniedError();
            }
            instances.push(parsed);
        }
    }
    return instances;
}

export function extractRequestedInstance(
    request: Pick<BridgeToolCallRequest, "input" | "instance"> & { readonly toolName?: string },
): string | undefined {
    const candidates: string[] = [];

    if (request.instance !== undefined) {
        const trimmed = request.instance.trim();
        if (trimmed.length === 0) {
            throw new InstanceAccessDeniedError();
        }
        candidates.push(trimmed);
    }

    const inputRecord =
        typeof request.input === "object" && request.input !== null && !Array.isArray(request.input)
            ? request.input
            : undefined;

    if (
        inputRecord !== undefined &&
        "instance" in inputRecord &&
        inputRecord.instance !== undefined
    ) {
        const raw = inputRecord.instance;
        if (typeof raw !== "string" || raw.trim().length === 0) {
            throw new InstanceAccessDeniedError();
        }
        candidates.push(raw.trim());
    }

    const resolvedDevshellName =
        request.toolName === undefined ? undefined : toDevshellToolName(request.toolName);

    // Inspect remote target fields on `ds_environ_remote` (`handle`, `target`, `targetInstance`).
    if (resolvedDevshellName === "environ_remote" && inputRecord !== undefined) {
        for (const key of ["handle", "target", "targetInstance"] as const) {
            if (key in inputRecord && inputRecord[key] !== undefined) {
                const raw = inputRecord[key];
                if (typeof raw !== "string" || raw.trim().length === 0) {
                    throw new InstanceAccessDeniedError();
                }
                candidates.push(raw.trim());
            }
        }
    }

    // Defense-in-depth: inspect `instance: <name>` headers across ALL lines/hunks of file_edit `changes`.
    if (
        (resolvedDevshellName === undefined || resolvedDevshellName === "file_edit") &&
        inputRecord !== undefined &&
        typeof inputRecord.changes === "string"
    ) {
        candidates.push(...extractFileEditChangesInstances(inputRecord.changes));
    }

    if (candidates.length === 0) {
        return undefined;
    }
    const first = candidates[0];
    for (let i = 1; i < candidates.length; i += 1) {
        if (candidates[i] !== first) {
            throw new InstanceAccessDeniedError();
        }
    }
    return first;
}

export function isInstanceAllowed(
    requestedInstance: string | undefined,
    options: InstanceAclOptions,
): boolean {
    if (options.allowedInstances === undefined) return true;
    const target = requestedInstance?.trim() ?? options.primaryInstance?.trim();
    if (target === undefined || target.length === 0) return false;
    return options.allowedInstances.some((candidate) => candidate.trim() === target);
}

export function assertInstanceAllowed(
    requestedInstance: string | undefined,
    options: InstanceAclOptions,
): void {
    if (options.allowedInstances === undefined) return;
    if (!isInstanceAllowed(requestedInstance, options)) {
        throw new InstanceAccessDeniedError();
    }
}

export function filterAllowedInstances(
    instances: readonly ControlInstanceInfo[],
    allowedInstances?: readonly string[],
): readonly ControlInstanceInfo[] {
    if (allowedInstances === undefined) return instances;
    const allowed = new Set(allowedInstances.map((name) => name.trim()).filter(Boolean));
    return instances.filter((entry) => allowed.has(entry.name));
}

export class BridgeToolSurface {
    readonly #client?: ControlClientLike;
    readonly #session: ControlBridgeSession;
    readonly #allowedInstances?: readonly string[];
    readonly #tools: readonly BridgeToolDefinition[];
    readonly #toolsByName: ReadonlyMap<string, BridgeToolDefinition>;

    constructor(options: BridgeToolSurfaceOptions) {
        this.#client = options.client;
        this.#session = options.session;
        this.#allowedInstances = options.allowedInstances;
        const projected = projectBridgeTools(options.session.tools, {
            executionMode: options.executionMode,
            ...(options.excludeLocalBuiltins === undefined
                ? {}
                : { excludeLocalBuiltins: options.excludeLocalBuiltins }),
            ...(options.codeMode === undefined ? {} : { codeMode: options.codeMode }),
            remoteManagement: options.session.remoteManagement,
            ...(options.includeInstanceList === undefined
                ? {}
                : { includeInstanceList: options.includeInstanceList }),
            ...(options.allowedInstances === undefined
                ? {}
                : { allowedInstances: options.allowedInstances }),
            primaryInstance: options.session.instance,
        });
        this.#tools = projected;
        this.#toolsByName = new Map(this.#tools.map((tool) => [tool.name, tool] as const));
    }

    get tools(): readonly BridgeToolDefinition[] {
        return this.#tools;
    }

    get session(): ControlBridgeSession {
        return this.#session;
    }

    async callTool(request: BridgeToolCallRequest): Promise<BridgeToolResult> {
        const bridgeName = toBridgeToolName(request.toolName);
        const tool = this.#toolsByName.get(bridgeName);
        if (tool === undefined) {
            throw new ToolUnavailableError(request.toolName);
        }

        if (tool.name === BRIDGE_INSTANCE_LIST_TOOL_NAME) {
            return await this.#handleInstanceList(request.signal);
        }

        const requestedInstance = extractRequestedInstance({
            toolName: tool.name,
            input: request.input,
            ...(request.instance === undefined ? {} : { instance: request.instance }),
        });

        if (tool.devshellName === "environ_remote") {
            const command =
                typeof request.input === "object" &&
                request.input !== null &&
                !Array.isArray(request.input) &&
                typeof request.input.command === "string"
                    ? request.input.command.trim().toLowerCase()
                    : "";
            if (command !== "help") {
                if (!this.#session.remoteManagement) {
                    throw new InstanceAccessDeniedError();
                }
                if (this.#allowedInstances !== undefined && requestedInstance === undefined) {
                    throw new InstanceAccessDeniedError();
                }
            }
        }

        assertInstanceAllowed(requestedInstance, {
            ...(this.#allowedInstances === undefined
                ? {}
                : { allowedInstances: this.#allowedInstances }),
            primaryInstance: this.#session.instance,
        });

        if (
            requestedInstance !== undefined &&
            requestedInstance !== this.#session.instance &&
            !tool.supportsRemote
        ) {
            throw new InstanceAccessDeniedError();
        }

        return await this.#session.callTool({
            ...request,
            toolName: tool.name,
            ...(requestedInstance === undefined || tool.devshellName === "environ_remote"
                ? {}
                : { instance: requestedInstance }),
        });
    }

    async #handleInstanceList(signal?: AbortSignal): Promise<BridgeToolResult> {
        const rawInstances: readonly ControlInstanceInfo[] =
            this.#client !== undefined
                ? await this.#client.listInstances(signal)
                : [
                      {
                          name: this.#session.instance,
                          ready: true,
                      },
                  ];
        const visible = filterAllowedInstances(rawInstances, this.#allowedInstances);
        const structured: JsonValue = {
            instances: visible.map((item) => ({
                name: item.name,
                ready: item.ready,
                ...(item.kind === undefined ? {} : { kind: item.kind }),
                ...(item.homeDirectory === undefined ? {} : { homeDirectory: item.homeDirectory }),
                ...(item.remoteAllowed === undefined ? {} : { remoteAllowed: item.remoteAllowed }),
            })),
        };
        if (visible.length === 0) {
            return {
                text: "No DevShell instances are available.",
                structured,
            };
        }
        const lines = visible.map((item) => {
            const parts = [
                item.name,
                item.ready ? "ready" : "not-ready",
                ...(item.kind === undefined ? [] : [`kind=${item.kind}`]),
                ...(item.name === this.#session.instance ? ["primary"] : []),
            ];
            return `- ${parts.join(" | ")}`;
        });
        return {
            text: lines.join("\n"),
            structured,
        };
    }
}

export function hasAllowedRemoteTarget(
    allowedInstances: readonly string[] | undefined,
    primaryInstance: string | undefined,
): boolean {
    if (allowedInstances === undefined) return true;
    const normalizedPrimary = primaryInstance?.trim();
    if (normalizedPrimary === undefined || normalizedPrimary.length === 0) {
        return allowedInstances.some((name) => name.trim().length > 0);
    }
    return allowedInstances.some((name) => {
        const trimmed = name.trim();
        return trimmed.length > 0 && trimmed !== normalizedPrimary;
    });
}
