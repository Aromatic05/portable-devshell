import type * as C from "@portable-devshell/harness-contracts";

import type { ControlClientLike, ControlInstanceInfo } from "./ControlConnector.js";
import * as E from "./Errors.js";
import type {
    BridgeToolCallRequest,
    BridgeToolDefinition,
    BridgeToolResult,
    ControlBridgeSession,
} from "./WorkspaceSession.js";

export const BRIDGE_TOOL_PREFIX = "ds_";
export const BRIDGE_INSTANCE_LIST_TOOL_NAME = "ds_instance_list";

const KNOWN_DS_TOOLS =
    "bash_run file_read file_edit file_glob file_grep task_input task_inspect task_manage code_eval environ_info environ_remote".split(
        " ",
    );

export const DEVSHELL_TO_BRIDGE_TOOL_NAMES: ReadonlyMap<string, string> = new Map(
    KNOWN_DS_TOOLS.map((ds) => [ds, `${BRIDGE_TOOL_PREFIX}${ds}`] as const),
);
export const BRIDGE_TO_DEVSHELL_TOOL_NAMES: ReadonlyMap<string, string> = new Map(
    KNOWN_DS_TOOLS.map((ds) => [`${BRIDGE_TOOL_PREFIX}${ds}`, ds] as const),
);

export const LOCAL_BUILTIN_BRIDGE_TOOLS: ReadonlySet<string> = new Set(
    "ds_bash_run ds_file_read ds_file_edit ds_file_glob ds_file_grep".split(" "),
);
export const DEVSHELL_CORE_DIRECT_TOOLS: ReadonlySet<string> = new Set(LOCAL_BUILTIN_BRIDGE_TOOLS);
export const HIDDEN_INTERNAL_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
    "ds_environ_info",
    "ds_environ_remote",
]);
export const INSTANCE_PROPERTY_DESCRIPTION =
    "Remote instance name (omit for primary workspace; never a path).";

export interface InstanceAclOptions {
    readonly allowedInstances?: readonly string[];
    readonly primaryInstance?: string;
}
export interface ToolProjectionOptions extends InstanceAclOptions {
    readonly executionMode: C.ExecutionMode;
    readonly excludeLocalBuiltins?: boolean;
    readonly remoteManagement?: boolean;
    readonly codeMode?: boolean;
    readonly includeInstanceList?: boolean;
    readonly attachedEnvironments?: readonly C.ProjectAttachedEnvironment[];
}
export interface BridgeToolSurfaceOptions {
    readonly client?: ControlClientLike;
    readonly session: ControlBridgeSession;
    readonly executionMode: C.ExecutionMode;
    readonly excludeLocalBuiltins?: boolean;
    readonly codeMode?: boolean;
    readonly includeInstanceList?: boolean;
    readonly allowedInstances?: readonly string[];
    readonly attachedEnvironments?: readonly C.ProjectAttachedEnvironment[];
}

export const isBridgeToolName = (n: string): boolean =>
    n.startsWith(BRIDGE_TOOL_PREFIX) && n.length > BRIDGE_TOOL_PREFIX.length;

export const isLocalBuiltinBridgeTool = (n: string): boolean =>
    LOCAL_BUILTIN_BRIDGE_TOOLS.has(toBridgeToolName(n));

export function toBridgeToolName(devshellName: string): string {
    const t = devshellName.trim();
    if (t === BRIDGE_INSTANCE_LIST_TOOL_NAME || t === "instance_list")
        return BRIDGE_INSTANCE_LIST_TOOL_NAME;
    if (isBridgeToolName(t)) return t;
    const s = t.startsWith("devshell_") ? t.slice(9) : t;
    return DEVSHELL_TO_BRIDGE_TOOL_NAMES.get(s) ?? `${BRIDGE_TOOL_PREFIX}${s}`;
}

export function toDevshellToolName(toolName: string): string | undefined {
    const t = toolName.trim();
    if (!t || t === BRIDGE_INSTANCE_LIST_TOOL_NAME || t === "instance_list") return undefined;
    const mapped = BRIDGE_TO_DEVSHELL_TOOL_NAMES.get(t);
    if (mapped !== undefined) return mapped;
    if (isBridgeToolName(t)) return t.slice(BRIDGE_TOOL_PREFIX.length);
    const s = t.startsWith("devshell_") ? t.slice(9) : t;
    return DEVSHELL_TO_BRIDGE_TOOL_NAMES.has(s) ? s : undefined;
}

export function enhanceInstanceInInputSchema(schema: C.JsonValue): C.JsonValue {
    if (
        !E.isJsonObject(schema) ||
        !E.isJsonObject(schema.properties) ||
        !E.isJsonObject(schema.properties.instance)
    )
        return schema;
    return {
        ...schema,
        properties: {
            ...schema.properties,
            instance: { ...schema.properties.instance, description: INSTANCE_PROPERTY_DESCRIPTION },
        },
    };
}

export function stripInstanceFromInputSchema(schema: C.JsonValue): C.JsonValue {
    if (
        !E.isJsonObject(schema) ||
        !E.isJsonObject(schema.properties) ||
        !("instance" in schema.properties)
    )
        return schema;
    const { instance: _removed, ...properties } = schema.properties;
    const next: C.JsonObject = { ...schema, properties };
    if (Array.isArray(schema.required))
        next.required = schema.required.filter((e) => e !== "instance");
    return next;
}

export const createInstanceListToolDefinition = (): BridgeToolDefinition => ({
    name: BRIDGE_INSTANCE_LIST_TOOL_NAME,
    devshellName: "instance_list",
    description: "List available DevShell instances accessible in this session.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    supportsRemote: false,
});

export function hasAllowedRemoteTarget(
    allowedInstances: readonly string[] | undefined,
    primaryInstance: string | undefined,
): boolean {
    if (allowedInstances === undefined) return true;
    const primary = primaryInstance?.trim();
    return allowedInstances.some((n) => {
        const t = n.trim();
        return t.length > 0 && (!primary || t !== primary);
    });
}

export function resolveEffectiveAllowedInstances(
    allowedInstances: readonly string[] | undefined,
    attachedEnvironments: readonly C.ProjectAttachedEnvironment[] | undefined,
    primaryInstance: string | undefined,
    preserveExplicitRemoteAllowlist = false,
): readonly string[] | undefined {
    if (attachedEnvironments === undefined)
        return allowedInstances ? [...allowedInstances] : undefined;
    if (
        preserveExplicitRemoteAllowlist &&
        allowedInstances &&
        hasAllowedRemoteTarget(allowedInstances, primaryInstance)
    )
        return [...allowedInstances];
    const attached = new Set(
        [primaryInstance, ...attachedEnvironments.map((e) => e.instance)]
            .map((v) => v?.trim() ?? "")
            .filter(Boolean),
    );
    return allowedInstances === undefined
        ? [...attached]
        : [...new Set(allowedInstances.map((c) => c.trim()).filter((c) => c && attached.has(c)))];
}

export function resolveRemoteAccessPolicy(opts: {
    readonly primaryInstance?: string;
    readonly allowedInstances?: readonly string[];
    readonly attachedEnvironments?: readonly C.ProjectAttachedEnvironment[];
    readonly remoteManagement?: boolean;
}) {
    const primary = opts.primaryInstance?.trim() || undefined;
    const effPrimary = primary ?? "local";
    const hasRemoteAttached =
        opts.attachedEnvironments?.some((e) => {
            const n = e.instance.trim();
            return n.length > 0 && n !== effPrimary;
        }) ?? false;
    const explicitRemoteOverride =
        opts.attachedEnvironments !== undefined &&
        !hasRemoteAttached &&
        opts.remoteManagement === true &&
        opts.allowedInstances !== undefined &&
        hasAllowedRemoteTarget(opts.allowedInstances, primary);
    const effectiveAllowedInstances = resolveEffectiveAllowedInstances(
        opts.allowedInstances,
        opts.attachedEnvironments,
        primary,
        explicitRemoteOverride,
    );
    const remoteEnabled =
        opts.attachedEnvironments !== undefined && !hasRemoteAttached
            ? explicitRemoteOverride
            : (opts.remoteManagement ?? true) &&
              hasAllowedRemoteTarget(effectiveAllowedInstances, primary);
    return { hasRemoteAttached, explicitRemoteOverride, effectiveAllowedInstances, remoteEnabled };
}

export function projectBridgeTools(
    tools: readonly BridgeToolDefinition[],
    options: ToolProjectionOptions,
): readonly BridgeToolDefinition[] {
    if (options.executionMode === "devshell-disabled") return [];
    const { remoteEnabled } = resolveRemoteAccessPolicy(options);
    const excludeLocal =
        options.executionMode === "local-hybrid" && options.excludeLocalBuiltins === true;
    const includeList =
        options.includeInstanceList === true ||
        (options.includeInstanceList !== false && remoteEnabled);

    const projected: BridgeToolDefinition[] = [];
    const seen = new Set<string>();
    for (const tool of tools) {
        const name = toBridgeToolName(tool.name);
        if (
            seen.has(name) ||
            HIDDEN_INTERNAL_BRIDGE_TOOLS.has(name) ||
            HIDDEN_INTERNAL_BRIDGE_TOOLS.has(toBridgeToolName(tool.devshellName)) ||
            (name === BRIDGE_INSTANCE_LIST_TOOL_NAME && !includeList) ||
            (options.codeMode === false && name === "ds_code_eval")
        )
            continue;
        const supportsRemote = remoteEnabled && tool.supportsRemote;
        if (excludeLocal && LOCAL_BUILTIN_BRIDGE_TOOLS.has(name) && !supportsRemote) continue;
        projected.push({
            name,
            devshellName:
                name === BRIDGE_INSTANCE_LIST_TOOL_NAME
                    ? "instance_list"
                    : (toDevshellToolName(tool.devshellName) ??
                      toDevshellToolName(name) ??
                      tool.devshellName),
            description: tool.description,
            inputSchema: supportsRemote
                ? enhanceInstanceInInputSchema(tool.inputSchema)
                : stripInstanceFromInputSchema(tool.inputSchema),
            supportsRemote,
        });
        seen.add(name);
    }
    if (includeList && !seen.has(BRIDGE_INSTANCE_LIST_TOOL_NAME))
        projected.push(createInstanceListToolDefinition());
    return projected;
}

function extractFileEditChangesInstances(changes: string): string[] {
    const instances: string[] = [];
    let inHunk = false;
    const capture = (m: RegExpExecArray | null) => {
        if (!m) return;
        const parsed = m[1].trim();
        if (!parsed) throw new E.InstanceAccessDeniedError();
        instances.push(parsed);
    };
    for (const line of changes.split(/\r?\n/u)) {
        if (/^\*{3}\s/u.test(line)) {
            inHunk = false;
            capture(/^\*{3}\s*instance\s*:\s*(.*)$/iu.exec(line));
        } else if (line.startsWith("@@")) inHunk = true;
        else if (!inHunk) capture(/^\s*instance\s*:\s*(.*)$/iu.exec(line));
        else if (!/^[+\- ]/u.test(line)) capture(/^instance\s*:\s*(.*)$/iu.exec(line));
    }
    return instances;
}

export function extractRequestedInstance(
    req: Pick<BridgeToolCallRequest, "input" | "instance"> & { readonly toolName?: string },
): string | undefined {
    const candidates: string[] = [];
    const push = (raw: unknown) => {
        if (typeof raw !== "string" || !raw.trim()) throw new E.InstanceAccessDeniedError();
        candidates.push(raw.trim());
    };
    if (req.instance !== undefined) push(req.instance);
    const rec = E.isJsonObject(req.input) ? req.input : undefined;
    if (rec?.instance !== undefined) push(rec.instance);
    const dsName = req.toolName === undefined ? undefined : toDevshellToolName(req.toolName);
    if (dsName === "environ_remote" && rec)
        for (const k of ["handle", "target", "targetInstance"] as const)
            if (rec[k] !== undefined) push(rec[k]);
    if ((dsName === undefined || dsName === "file_edit") && typeof rec?.changes === "string")
        candidates.push(...extractFileEditChangesInstances(rec.changes));
    if (!candidates.length) return undefined;
    if (candidates.some((c) => c !== candidates[0])) throw new E.InstanceAccessDeniedError();
    return candidates[0];
}

export function isInstanceAllowed(
    requested: string | undefined,
    options: InstanceAclOptions,
): boolean {
    if (options.allowedInstances === undefined) return true;
    const target = requested?.trim() ?? options.primaryInstance?.trim();
    return Boolean(target && options.allowedInstances.some((c) => c.trim() === target));
}

export function assertInstanceAllowed(
    requested: string | undefined,
    options: InstanceAclOptions,
): void {
    if (options.allowedInstances !== undefined && !isInstanceAllowed(requested, options))
        throw new E.InstanceAccessDeniedError();
}

export function filterAllowedInstances(
    instances: readonly ControlInstanceInfo[],
    allowedInstances?: readonly string[],
): readonly ControlInstanceInfo[] {
    if (allowedInstances === undefined) return instances;
    const allowed = new Set(allowedInstances.map((n) => n.trim()).filter(Boolean));
    return instances.filter((e) => allowed.has(e.name));
}

export class BridgeToolSurface {
    readonly #client?: ControlClientLike;
    readonly #session: ControlBridgeSession;
    readonly #allowedInstances?: readonly string[];
    readonly #tools: readonly BridgeToolDefinition[];
    readonly #toolsByName: ReadonlyMap<string, BridgeToolDefinition>;

    constructor(opts: BridgeToolSurfaceOptions) {
        this.#client = opts.client;
        this.#session = opts.session;
        const policy = resolveRemoteAccessPolicy({
            primaryInstance: opts.session.instance,
            allowedInstances: opts.allowedInstances,
            attachedEnvironments: opts.attachedEnvironments,
            remoteManagement: opts.session.remoteManagement,
        });
        this.#allowedInstances = policy.effectiveAllowedInstances;
        this.#tools = projectBridgeTools(opts.session.tools, {
            executionMode: opts.executionMode,
            remoteManagement: opts.session.remoteManagement,
            primaryInstance: opts.session.instance,
            ...E.compactProps({
                excludeLocalBuiltins: opts.excludeLocalBuiltins,
                codeMode: opts.codeMode,
                includeInstanceList: opts.includeInstanceList,
                allowedInstances: opts.allowedInstances,
                attachedEnvironments: opts.attachedEnvironments,
            }),
        });
        this.#toolsByName = new Map(this.#tools.map((t) => [t.name, t] as const));
    }

    get tools(): readonly BridgeToolDefinition[] {
        return this.#tools;
    }
    get session(): ControlBridgeSession {
        return this.#session;
    }

    async callTool(request: BridgeToolCallRequest): Promise<BridgeToolResult> {
        const tool = this.#toolsByName.get(toBridgeToolName(request.toolName));
        if (!tool) throw new E.ToolUnavailableError(request.toolName);
        if (tool.name === BRIDGE_INSTANCE_LIST_TOOL_NAME)
            return this.#handleInstanceList(request.signal);

        const requested = extractRequestedInstance({
            toolName: tool.name,
            input: request.input,
            ...E.compactProps({ instance: request.instance }),
        });
        if (tool.devshellName === "environ_remote") {
            const cmd =
                E.isJsonObject(request.input) && typeof request.input.command === "string"
                    ? request.input.command.trim().toLowerCase()
                    : "";
            if (
                cmd !== "help" &&
                (!this.#session.remoteManagement ||
                    (this.#allowedInstances !== undefined && requested === undefined))
            )
                throw new E.InstanceAccessDeniedError();
        }
        assertInstanceAllowed(requested, {
            ...E.compactProps({ allowedInstances: this.#allowedInstances }),
            primaryInstance: this.#session.instance,
        });
        if (requested !== undefined && requested !== this.#session.instance && !tool.supportsRemote)
            throw new E.InstanceAccessDeniedError();

        return this.#session.callTool({
            ...request,
            toolName: tool.name,
            ...(requested === undefined || tool.devshellName === "environ_remote"
                ? {}
                : { instance: requested }),
        });
    }

    async #handleInstanceList(signal?: AbortSignal): Promise<BridgeToolResult> {
        const raw = this.#client
            ? await this.#client.listInstances(signal)
            : [{ name: this.#session.instance, ready: true }];
        const visible = filterAllowedInstances(raw, this.#allowedInstances);
        const structured: C.JsonValue = {
            instances: visible.map((i) => ({
                name: i.name,
                ready: i.ready,
                ...E.compactProps({
                    kind: i.kind,
                    homeDirectory: i.homeDirectory,
                    remoteAllowed: i.remoteAllowed,
                }),
            })),
        };
        if (!visible.length) return { text: "No DevShell instances are available.", structured };
        return {
            text: visible
                .map(
                    (i) =>
                        `- ${[
                            i.name,
                            i.ready ? "ready" : "not-ready",
                            ...(i.kind !== undefined ? [`kind=${i.kind}`] : []),
                            ...(i.name === this.#session.instance ? ["primary"] : []),
                        ].join(" | ")}`,
                )
                .join("\n"),
            structured,
        };
    }
}
