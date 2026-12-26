import type {
    ExecutionMode,
    JsonObject,
    JsonValue,
    ProjectAttachedEnvironment,
} from "@portable-devshell/harness-contracts";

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

const KNOWN_TOOL_PAIRS: readonly (readonly [string, string])[] = [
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
    KNOWN_TOOL_PAIRS.map(([ds, br]) => [br, ds] as const),
);

export const LOCAL_BUILTIN_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
    "ds_bash_run",
    "ds_file_read",
    "ds_file_edit",
    "ds_file_glob",
    "ds_file_grep",
]);

export const DEVSHELL_CORE_DIRECT_TOOLS: ReadonlySet<string> = new Set([
    "ds_file_read",
    "ds_file_edit",
    "ds_file_glob",
    "ds_file_grep",
    "ds_bash_run",
]);

export const HIDDEN_INTERNAL_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
    "ds_environ_info",
    "ds_environ_remote",
]);

export const INSTANCE_PROPERTY_DESCRIPTION =
    "Optional remote DevShell instance name (e.g. from ds_instance_list). Omit for the primary local workspace; never pass a filesystem path.";

export interface ToolProjectionOptions {
    readonly executionMode: ExecutionMode;
    readonly excludeLocalBuiltins?: boolean;
    readonly remoteManagement?: boolean;
    readonly codeMode?: boolean;
    readonly includeInstanceList?: boolean;
    readonly allowedInstances?: readonly string[];
    readonly attachedEnvironments?: readonly ProjectAttachedEnvironment[];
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
    readonly attachedEnvironments?: readonly ProjectAttachedEnvironment[];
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

export function isJsonObject(value: unknown): value is JsonObject {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function compactProps<T extends Record<string, unknown>>(obj: T): Partial<T> {
    const out: Partial<T> = {};
    for (const key of Object.keys(obj) as Array<keyof T>) {
        if (obj[key] !== undefined) out[key] = obj[key];
    }
    return out;
}

export const isBridgeToolName = (toolName: string): boolean =>
    toolName.startsWith(BRIDGE_TOOL_PREFIX) && toolName.length > BRIDGE_TOOL_PREFIX.length;

export const isLocalBuiltinBridgeTool = (toolName: string): boolean =>
    LOCAL_BUILTIN_BRIDGE_TOOLS.has(toBridgeToolName(toolName));

export function toBridgeToolName(devshellName: string): string {
    const trimmed = devshellName.trim();
    if (trimmed === BRIDGE_INSTANCE_LIST_TOOL_NAME || trimmed === "instance_list") {
        return BRIDGE_INSTANCE_LIST_TOOL_NAME;
    }
    if (isBridgeToolName(trimmed)) return trimmed;
    const stripped = trimmed.startsWith("devshell_") ? trimmed.slice("devshell_".length) : trimmed;
    return DEVSHELL_TO_BRIDGE_TOOL_NAMES.get(stripped) ?? `${BRIDGE_TOOL_PREFIX}${stripped}`;
}

export function toDevshellToolName(toolName: string): string | undefined {
    const trimmed = toolName.trim();
    if (!trimmed || trimmed === BRIDGE_INSTANCE_LIST_TOOL_NAME || trimmed === "instance_list") {
        return undefined;
    }
    const mapped = BRIDGE_TO_DEVSHELL_TOOL_NAMES.get(trimmed);
    if (mapped !== undefined) return mapped;
    if (isBridgeToolName(trimmed)) return trimmed.slice(BRIDGE_TOOL_PREFIX.length);
    const stripped = trimmed.startsWith("devshell_") ? trimmed.slice("devshell_".length) : trimmed;
    return DEVSHELL_TO_BRIDGE_TOOL_NAMES.has(stripped) ? stripped : undefined;
}

export function enhanceInstanceInInputSchema(schema: JsonValue): JsonValue {
    if (
        !isJsonObject(schema) ||
        !isJsonObject(schema.properties) ||
        !("instance" in schema.properties)
    ) {
        return schema;
    }
    const instanceProp = schema.properties.instance;
    if (!isJsonObject(instanceProp)) return schema;
    return {
        ...schema,
        properties: {
            ...schema.properties,
            instance: { ...instanceProp, description: INSTANCE_PROPERTY_DESCRIPTION },
        },
    };
}

export function stripInstanceFromInputSchema(schema: JsonValue): JsonValue {
    if (
        !isJsonObject(schema) ||
        !isJsonObject(schema.properties) ||
        !("instance" in schema.properties)
    ) {
        return schema;
    }
    const { instance: _removed, ...restProperties } = schema.properties;
    const nextSchema: JsonObject = { ...schema, properties: restProperties };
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
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        supportsRemote: false,
    };
}

export function hasAllowedRemoteTarget(
    allowedInstances: readonly string[] | undefined,
    primaryInstance: string | undefined,
): boolean {
    if (allowedInstances === undefined) return true;
    const normalizedPrimary = primaryInstance?.trim();
    return allowedInstances.some((name) => {
        const trimmed = name.trim();
        return trimmed.length > 0 && (!normalizedPrimary || trimmed !== normalizedPrimary);
    });
}

export function resolveEffectiveAllowedInstances(
    allowedInstances: readonly string[] | undefined,
    attachedEnvironments: readonly ProjectAttachedEnvironment[] | undefined,
    primaryInstance: string | undefined,
    preserveExplicitRemoteAllowlist = false,
): readonly string[] | undefined {
    if (attachedEnvironments === undefined) {
        return allowedInstances === undefined ? undefined : [...allowedInstances];
    }
    if (
        preserveExplicitRemoteAllowlist &&
        allowedInstances !== undefined &&
        hasAllowedRemoteTarget(allowedInstances, primaryInstance)
    ) {
        return [...allowedInstances];
    }
    const attachedSet = new Set<string>();
    const normalizedPrimary = primaryInstance?.trim();
    if (normalizedPrimary) attachedSet.add(normalizedPrimary);
    for (const env of attachedEnvironments) {
        const name = env.instance.trim();
        if (name) attachedSet.add(name);
    }
    if (allowedInstances === undefined) return [...attachedSet];
    return [
        ...new Set(allowedInstances.map((c) => c.trim()).filter((c) => c && attachedSet.has(c))),
    ];
}

export function resolveRemoteAccessPolicy(options: {
    readonly primaryInstance?: string;
    readonly allowedInstances?: readonly string[];
    readonly attachedEnvironments?: readonly ProjectAttachedEnvironment[];
    readonly remoteManagement?: boolean;
}): {
    readonly hasRemoteAttached: boolean;
    readonly explicitRemoteOverride: boolean;
    readonly effectiveAllowedInstances: readonly string[] | undefined;
    readonly remoteEnabled: boolean;
} {
    const normalizedPrimary = options.primaryInstance?.trim() || undefined;
    const effectivePrimary = normalizedPrimary ?? "local";
    const hasRemoteAttached =
        options.attachedEnvironments?.some((env) => {
            const name = env.instance.trim();
            return name.length > 0 && name !== effectivePrimary;
        }) ?? false;
    const explicitRemoteOverride =
        options.attachedEnvironments !== undefined &&
        !hasRemoteAttached &&
        options.remoteManagement === true &&
        options.allowedInstances !== undefined &&
        hasAllowedRemoteTarget(options.allowedInstances, normalizedPrimary);
    const effectiveAllowedInstances = resolveEffectiveAllowedInstances(
        options.allowedInstances,
        options.attachedEnvironments,
        normalizedPrimary,
        explicitRemoteOverride,
    );
    const remoteEnabled =
        options.attachedEnvironments !== undefined
            ? hasRemoteAttached
                ? (options.remoteManagement ?? true) &&
                  hasAllowedRemoteTarget(effectiveAllowedInstances, normalizedPrimary)
                : explicitRemoteOverride
            : (options.remoteManagement ?? true) &&
              hasAllowedRemoteTarget(effectiveAllowedInstances, normalizedPrimary);
    return { hasRemoteAttached, explicitRemoteOverride, effectiveAllowedInstances, remoteEnabled };
}

export function projectBridgeTools(
    tools: readonly BridgeToolDefinition[],
    options: ToolProjectionOptions,
): readonly BridgeToolDefinition[] {
    if (options.executionMode === "devshell-disabled") return [];
    const { remoteEnabled } = resolveRemoteAccessPolicy(options);
    const excludeLocalOnly =
        options.executionMode === "local-hybrid" && options.excludeLocalBuiltins === true;
    const shouldIncludeInstanceList =
        options.includeInstanceList === true ||
        (options.includeInstanceList !== false && remoteEnabled);

    const projected: BridgeToolDefinition[] = [];
    const seen = new Set<string>();

    for (const tool of tools) {
        const bridgeName = toBridgeToolName(tool.name);
        if (seen.has(bridgeName)) continue;
        if (
            HIDDEN_INTERNAL_BRIDGE_TOOLS.has(bridgeName) ||
            HIDDEN_INTERNAL_BRIDGE_TOOLS.has(toBridgeToolName(tool.devshellName))
        ) {
            continue;
        }
        if (bridgeName === BRIDGE_INSTANCE_LIST_TOOL_NAME && !shouldIncludeInstanceList) continue;
        if (options.codeMode === false && bridgeName === "ds_code_eval") continue;

        const effectiveSupportsRemote = remoteEnabled && tool.supportsRemote;
        if (
            excludeLocalOnly &&
            LOCAL_BUILTIN_BRIDGE_TOOLS.has(bridgeName) &&
            (!remoteEnabled || !effectiveSupportsRemote)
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
                ? enhanceInstanceInInputSchema(tool.inputSchema)
                : stripInstanceFromInputSchema(tool.inputSchema),
            supportsRemote: effectiveSupportsRemote,
        });
        seen.add(bridgeName);
    }

    if (shouldIncludeInstanceList && !seen.has(BRIDGE_INSTANCE_LIST_TOOL_NAME)) {
        projected.push(createInstanceListToolDefinition());
    }
    return projected;
}

function extractFileEditChangesInstances(changes: string): string[] {
    const instances: string[] = [];
    let inHunk = false;
    const capture = (match: RegExpExecArray | null): void => {
        if (!match) return;
        const parsed = match[1].trim();
        if (!parsed) throw new InstanceAccessDeniedError();
        instances.push(parsed);
    };
    for (const line of changes.split(/\r?\n/u)) {
        if (/^\*{3}\s/u.test(line)) {
            inHunk = false;
            capture(/^\*{3}\s*instance\s*:\s*(.*)$/iu.exec(line));
            continue;
        }
        if (line.startsWith("@@")) {
            inHunk = true;
            continue;
        }
        if (inHunk) {
            if (!line.startsWith("+") && !line.startsWith("-") && !line.startsWith(" ")) {
                capture(/^instance\s*:\s*(.*)$/iu.exec(line));
            }
            continue;
        }
        capture(/^\s*instance\s*:\s*(.*)$/iu.exec(line));
    }
    return instances;
}

export function extractRequestedInstance(
    request: Pick<BridgeToolCallRequest, "input" | "instance"> & { readonly toolName?: string },
): string | undefined {
    const candidates: string[] = [];
    const pushNonEmpty = (raw: unknown): void => {
        if (typeof raw !== "string" || !raw.trim()) throw new InstanceAccessDeniedError();
        candidates.push(raw.trim());
    };

    if (request.instance !== undefined) pushNonEmpty(request.instance);

    const inputRecord = isJsonObject(request.input) ? request.input : undefined;
    if (inputRecord && "instance" in inputRecord && inputRecord.instance !== undefined) {
        pushNonEmpty(inputRecord.instance);
    }

    const resolvedDevshellName =
        request.toolName === undefined ? undefined : toDevshellToolName(request.toolName);
    if (resolvedDevshellName === "environ_remote" && inputRecord) {
        for (const key of ["handle", "target", "targetInstance"] as const) {
            if (key in inputRecord && inputRecord[key] !== undefined)
                pushNonEmpty(inputRecord[key]);
        }
    }
    if (
        (resolvedDevshellName === undefined || resolvedDevshellName === "file_edit") &&
        inputRecord &&
        typeof inputRecord.changes === "string"
    ) {
        candidates.push(...extractFileEditChangesInstances(inputRecord.changes));
    }

    if (candidates.length === 0) return undefined;
    const first = candidates[0];
    if (candidates.some((c) => c !== first)) throw new InstanceAccessDeniedError();
    return first;
}

export function isInstanceAllowed(
    requestedInstance: string | undefined,
    options: InstanceAclOptions,
): boolean {
    if (options.allowedInstances === undefined) return true;
    const target = requestedInstance?.trim() ?? options.primaryInstance?.trim();
    if (!target) return false;
    return options.allowedInstances.some((candidate) => candidate.trim() === target);
}

export function assertInstanceAllowed(
    requestedInstance: string | undefined,
    options: InstanceAclOptions,
): void {
    if (options.allowedInstances !== undefined && !isInstanceAllowed(requestedInstance, options)) {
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
        const policy = resolveRemoteAccessPolicy({
            primaryInstance: options.session.instance,
            allowedInstances: options.allowedInstances,
            attachedEnvironments: options.attachedEnvironments,
            remoteManagement: options.session.remoteManagement,
        });
        this.#allowedInstances = policy.effectiveAllowedInstances;
        this.#tools = projectBridgeTools(options.session.tools, {
            executionMode: options.executionMode,
            remoteManagement: options.session.remoteManagement,
            primaryInstance: options.session.instance,
            ...compactProps({
                excludeLocalBuiltins: options.excludeLocalBuiltins,
                codeMode: options.codeMode,
                includeInstanceList: options.includeInstanceList,
                allowedInstances: options.allowedInstances,
                attachedEnvironments: options.attachedEnvironments,
            }),
        });
        this.#toolsByName = new Map(this.#tools.map((tool) => [tool.name, tool] as const));
    }

    get tools(): readonly BridgeToolDefinition[] {
        return this.#tools;
    }

    get session(): ControlBridgeSession {
        return this.#session;
    }

    async callTool(request: BridgeToolCallRequest): Promise<BridgeToolResult> {
        const tool = this.#toolsByName.get(toBridgeToolName(request.toolName));
        if (!tool) throw new ToolUnavailableError(request.toolName);
        if (tool.name === BRIDGE_INSTANCE_LIST_TOOL_NAME) {
            return await this.#handleInstanceList(request.signal);
        }

        const requestedInstance = extractRequestedInstance({
            toolName: tool.name,
            input: request.input,
            ...compactProps({ instance: request.instance }),
        });

        if (tool.devshellName === "environ_remote") {
            const command =
                isJsonObject(request.input) && typeof request.input.command === "string"
                    ? request.input.command.trim().toLowerCase()
                    : "";
            if (command !== "help") {
                if (
                    !this.#session.remoteManagement ||
                    (this.#allowedInstances !== undefined && requestedInstance === undefined)
                ) {
                    throw new InstanceAccessDeniedError();
                }
            }
        }

        assertInstanceAllowed(requestedInstance, {
            ...compactProps({ allowedInstances: this.#allowedInstances }),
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
        const rawInstances: readonly ControlInstanceInfo[] = this.#client
            ? await this.#client.listInstances(signal)
            : [{ name: this.#session.instance, ready: true }];
        const visible = filterAllowedInstances(rawInstances, this.#allowedInstances);
        const structured: JsonValue = {
            instances: visible.map((item) => ({
                name: item.name,
                ready: item.ready,
                ...compactProps({
                    kind: item.kind,
                    homeDirectory: item.homeDirectory,
                    remoteAllowed: item.remoteAllowed,
                }),
            })),
        };
        if (visible.length === 0) {
            return { text: "No DevShell instances are available.", structured };
        }
        const lines = visible.map((item) => {
            const parts = [
                item.name,
                item.ready ? "ready" : "not-ready",
                ...(item.kind !== undefined ? [`kind=${item.kind}`] : []),
                ...(item.name === this.#session.instance ? ["primary"] : []),
            ];
            return `- ${parts.join(" | ")}`;
        });
        return { text: lines.join("\n"), structured };
    }
}
