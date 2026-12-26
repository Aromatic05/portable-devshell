import {
    bootstrapToolNamespace,
    processModelOutputHint,
    toolNamespace,
    toolSupportsRemoteInstance,
    type JsonValue,
    type ToolDefinition,
    Input,
} from "@portable-devshell/shared";

import type { McpAuthConfig } from "../../oauth/Config.js";
import { createMcpContextSelector, type McpContextSelector } from "../context/Selector.js";
import { getMcpModePolicy, type McpModePolicy } from "../ModePolicy.js";
import {
    mcpToolAnnotations,
    mcpToolHiddenInputProperties,
    mcpToolInputHints,
    mcpToolPreserveInputDescriptions,
    mcpToolInvocationStatus,
    mcpToolTitle,
} from "./Metadata.js";
import { McpToolSchemaAdapter, withMcpCommentOutputSchema, type McpTool } from "./Schema.js";
import {
    statelessCwdHint,
    withMcpContextId,
    withMcpInstanceTarget,
    withMcpProvenance,
    withStatelessCwd,
    withStatelessWorkspace,
} from "./Input.js";
import type { McpToolSource, McpToolSourceEntry } from "./Source.js";

export interface McpEndpointCatalogOptions {
    auth?: McpAuthConfig;
    appEnabled?: boolean | (() => boolean);
    contextSelector?: McpContextSelector;
    bootstrapPresentationResourceUri?: string;
    toolCallPresentationResourceUri?: string;
    toolCallPresentationResourceUriForTool?: (toolName: string) => string | undefined;
    instanceName: string;
    instanceRoutingEnabled?: boolean | (() => boolean);
    source: McpToolSource;
}

export interface McpEndpointCatalogSnapshot {
    entries: readonly McpToolSourceEntry[];
    instanceRoutingEnabled: boolean;
}

export class McpEndpointCatalog {
    readonly #auth: McpAuthConfig;
    readonly #bootstrapPresentationResourceUri?: string;
    readonly #toolCallPresentationResourceUri?: string;
    readonly #toolCallPresentationResourceUriForTool?: (toolName: string) => string | undefined;
    readonly #contextSelector: McpContextSelector;
    readonly #policy: McpModePolicy;
    readonly #explicitContextSelector: boolean;
    readonly #instanceName: string;
    readonly #instanceRoutingEnabled: () => boolean;
    readonly #source: McpToolSource;
    readonly #appEnabled: () => boolean;
    readonly #schemaAdapter = new McpToolSchemaAdapter();
    #cachedToolsKey?: string;
    #cachedTools?: readonly McpTool[];

    constructor(options: McpEndpointCatalogOptions) {
        this.#auth = options.auth ?? { enabled: false, provider: "none" };
        this.#bootstrapPresentationResourceUri = options.bootstrapPresentationResourceUri;
        this.#toolCallPresentationResourceUri = options.toolCallPresentationResourceUri;
        this.#toolCallPresentationResourceUriForTool =
            options.toolCallPresentationResourceUriForTool;
        this.#explicitContextSelector = options.contextSelector !== undefined;
        this.#contextSelector = options.contextSelector ?? createMcpContextSelector("explicit");
        this.#policy = getMcpModePolicy(this.#contextSelector.id);
        this.#instanceName = options.instanceName;
        const routing = options.instanceRoutingEnabled;
        this.#instanceRoutingEnabled =
            typeof routing === "function" ? routing : () => routing === true;
        this.#source = options.source;
        const appEnabled = options.appEnabled;
        const policyAllowsApp = this.#explicitContextSelector ? this.#policy.appEnabled : true;
        this.#appEnabled =
            typeof appEnabled === "function"
                ? () => policyAllowsApp && appEnabled()
                : () => policyAllowsApp && appEnabled !== false;
    }

    snapshot(): McpEndpointCatalogSnapshot {
        return {
            entries: this.#source
                .list(this.#instanceName)
                .filter((entry) => this.#allowsEntry(entry)),
            instanceRoutingEnabled: this.#instanceRoutingEnabled(),
        };
    }

    listTools(): McpTool[] {
        const revision = this.#source.revision?.(this.#instanceName);
        const routingEnabled = this.#instanceRoutingEnabled();
        const appEnabled = this.#appEnabled();
        const cacheKey =
            revision === undefined
                ? undefined
                : `${revision}|${routingEnabled ? 1 : 0}|${appEnabled ? 1 : 0}`;
        if (
            cacheKey !== undefined &&
            this.#cachedToolsKey === cacheKey &&
            this.#cachedTools !== undefined
        ) {
            return [...this.#cachedTools];
        }
        const entries = this.#source
            .list(this.#instanceName)
            .filter((entry) => this.#allowsEntry(entry));
        const adapted = entries.map((entry) =>
            this.adapt(this.#withRoutingTarget(entry, routingEnabled)),
        );
        if (cacheKey !== undefined) {
            this.#cachedToolsKey = cacheKey;
            this.#cachedTools = Object.freeze(adapted.map((tool) => deepFreeze(tool)));
        }
        return [...adapted];
    }

    getTool(
        toolName: string,
        instanceName: string = this.#instanceName,
    ): ToolDefinition | undefined {
        const entry = this.#source.get(instanceName, toolName);
        return entry !== undefined && this.#allowsEntry(entry) ? entry.definition : undefined;
    }

    getEntry(toolName: string): McpToolSourceEntry | undefined {
        const entry = this.#source.get(this.#instanceName, toolName);
        return entry !== undefined && this.#allowsEntry(entry) ? entry : undefined;
    }

    selectForCall(
        toolName: string,
    ): { entry: McpToolSourceEntry; instanceRoutingEnabled: boolean } | undefined {
        const entry = this.getEntry(toolName);
        if (entry === undefined) return undefined;
        return { entry, instanceRoutingEnabled: this.#instanceRoutingEnabled() };
    }

    #allowsEntry(entry: McpToolSourceEntry): boolean {
        const name = entry.definition.name;
        if (this.#policy.stateless)
            return entry.scope === this.#instanceName && statelessToolNames.has(name);
        if (name === "environ_remote" && !this.#instanceRoutingEnabled()) {
            return false;
        }
        if (this.#isLightweight()) {
            return (
                !name.startsWith("mcpapp_") &&
                name !== "workspace_goal" &&
                isModelFacingTool(entry.definition)
            );
        }
        return (
            this.#appEnabled() ||
            (!name.startsWith("mcpapp_") && isModelFacingTool(entry.definition))
        );
    }

    #isLightweight(): boolean {
        return !this.#appEnabled();
    }

    adapt(tool: ToolDefinition): McpTool {
        const stateless = this.#policy.stateless;
        const lightweight = this.#isLightweight();
        if (stateless && tool.name === "bash_run") tool = withStatelessCwd(tool);
        if (stateless && tool.name === "code_eval") tool = withStatelessWorkspace(tool);
        const appEnabled = this.#appEnabled();
        const modelTool = appEnabled
            ? withBootstrapPresentation(
                  tool,
                  this.#bootstrapPresentationResourceUri,
                  this.#toolCallPresentationResourceUri,
                  this.#toolCallPresentationResourceUriForTool,
              )
            : { ...tool, _meta: withoutAppMetadata(Input.asRecord(tool._meta)) };
        const exposeProvenance =
            !lightweight && (!this.#explicitContextSelector || this.#policy.exposeProvenance);
        const provenanceTool =
            !exposeProvenance || isBootstrapTool(modelTool.name) || !isModelFacingTool(modelTool)
                ? modelTool
                : withMcpProvenance(modelTool);
        const modelFacing = isModelFacingTool(provenanceTool);
        const explicit = this.#policy.requiresExplicitContextId;
        const contextualTool = !modelFacing
            ? withMcpContextId(provenanceTool, "Internal Context ID carried by the MCP App.")
            : explicit && !isBootstrapTool(provenanceTool.name)
              ? withMcpContextId(provenanceTool)
              : provenanceTool;
        const exposed =
            lightweight || isBootstrapTool(contextualTool.name)
                ? contextualTool
                : withMcpCommentOutputSchema(contextualTool);
        const description = (
            stateless
                ? (statelessToolDescriptions[exposed.name] ?? exposed.description)
                : exposed.description
        ).trim();
        const processResultHint =
            modelFacing && (exposed.name === "bash_run" || exposed.name === "task_input")
                ? " " + processModelOutputHint
                : "";
        const adapted = this.#schemaAdapter.toMcpTool(exposed, description + processResultHint, {
            hiddenInputProperties: [
                ...mcpToolHiddenInputProperties(exposed._meta),
                ...(!explicit && modelFacing ? ["ctxId"] : []),
                ...(lightweight && exposed.name === "file_edit" ? ["resultDetail"] : []),
            ],
            inputHints: {
                ...mcpToolInputHints(exposed._meta),
                ...(stateless ? statelessInputHints[exposed.name] : undefined),
            },
            modelFacing,
            omitMeta: lightweight,
            omitOutputSchema: lightweight,
            preserveInputDescriptions: mcpToolPreserveInputDescriptions(exposed._meta),
            exposeContextOutput: explicit && exposed.name === "environ_info",
        });
        if (lightweight) {
            return {
                annotations: mcpToolAnnotations(exposed._meta),
                description: adapted.description,
                inputSchema: adapted.inputSchema,
                name: adapted.name,
                title: mcpToolTitle(exposed.name, exposed._meta),
            };
        }
        const securitySchemes = mcpToolSecuritySchemes(this.#auth);
        const invocationStatus = mcpToolInvocationStatus(exposed._meta);
        const meta = {
            ...Input.asRecord(adapted._meta),
            ...(!appEnabled || invocationStatus === undefined
                ? {}
                : {
                      "openai/toolInvocation/invoked": invocationStatus.invoked,
                      "openai/toolInvocation/invoking": invocationStatus.invoking,
                  }),
            ...(securitySchemes === undefined ? {} : { securitySchemes }),
        };
        return {
            ...adapted,
            ...(Object.keys(meta).length === 0 ? {} : { _meta: meta }),
            ...(securitySchemes === undefined ? {} : { securitySchemes }),
            annotations: mcpToolAnnotations(exposed._meta),
            title: mcpToolTitle(exposed.name, exposed._meta),
        };
    }

    assertAdaptable(tool: ToolDefinition): void {
        this.adapt(tool);
    }

    #withRoutingTarget(entry: McpToolSourceEntry, instanceRoutingEnabled: boolean): ToolDefinition {
        return instanceRoutingEnabled &&
            entry.scope !== "*" &&
            toolSupportsRemoteInstance(entry.definition.name)
            ? withMcpInstanceTarget(entry.definition)
            : entry.definition;
    }
}

const statelessToolNames = new Set([
    "bash_run",
    "task_input",
    "task_inspect",
    "task_manage",
    "file_read",
    "file_edit",
    "file_glob",
    "file_grep",
    "code_eval",
]);

const statelessToolDescriptions: Readonly<Record<string, string>> = {
    code_eval:
        'Execute JavaScript in DevShell Code Mode (QuickJS sandbox, top-level await, last expression returns) with global `devshell` bound to the stateless `workspace`. Pass `workspace` (absolute Worker path) when evaluating `source`; pass `describe` ("", "file", "mcp", "file.read") to inspect `.d.ts` docs without executing.',
    task_input:
        "Read/poll output from any stateless pipe or PTY task (omit or pass empty input), or send tmux send-keys style input tokens to a stateless PTY task. Pass the returned cursor when polling to avoid replaying output from byte 0.",
    task_inspect:
        "PTY-only: inspect the visible terminal screen of a stateless PTY task or terminal without consuming its output. For non-PTY command output, use task_input without input.",
    file_read:
        "Read text/code files, images (PNG/JPEG/WebP/GIF), PDFs, Jupyter notebooks (.ipynb), or retained bash_run output paths using absolute Worker paths. Use nextSelector to continue a truncated read.",
    file_edit:
        "Apply one ordered change set using absolute Worker paths. No prior file_read is required; later operations do not execute after a failure.",
    file_glob:
        "Locate files and directories by absolute Worker paths or globs. Continue a paged traversal with cursor alone.",
    file_grep:
        "Search text across absolute Worker paths, directories or globs. Continue per-file truncation with startLine and traversal pages with cursor alone.",
};

const statelessInputHints: Readonly<Record<string, Record<string, string>>> = {
    bash_run: { cwd: statelessCwdHint },
    file_read: { path: "Absolute Worker file path or a retained bash_run output path." },
    file_glob: { patterns: "Absolute Worker paths or globs; required without cursor." },
    file_grep: { paths: "Absolute Worker paths or globs; required without cursor." },
    task_manage: {
        cwd: 'Required absolute Worker directory for command="create", or optional absolute directory prefix filter for command="list".',
    },
};

function isBootstrapTool(name: string): boolean {
    return toolNamespace(name) === bootstrapToolNamespace;
}

function withBootstrapPresentation(
    tool: ToolDefinition,
    workspaceResourceUri: string | undefined,
    toolCallResourceUri: string | undefined,
    toolCallResourceUriForTool: ((toolName: string) => string | undefined) | undefined,
): ToolDefinition {
    if (!isModelFacingTool(tool)) return tool;
    // Task input/output polling continues an existing task, not another presentation.
    if (tool.name === "task_input") return tool;
    const meta = Input.asRecord(tool._meta) ?? {};
    const ui = Input.asRecord(meta.ui) ?? {};
    // A tool's own MCP App binding always takes precedence.
    if (typeof ui.resourceUri === "string" || typeof meta["openai/outputTemplate"] === "string")
        return tool;
    const resourceUri =
        tool.name === "mcpapp_open"
            ? workspaceResourceUri
            : toolCallResourceUriForTool === undefined
              ? (toolCallResourceUri ??
                (tool.name === `${bootstrapToolNamespace}_info` ? workspaceResourceUri : undefined))
              : toolCallResourceUriForTool(tool.name);
    if (resourceUri === undefined) return tool;
    return {
        ...tool,
        _meta: {
            ...meta,
            ui: {
                ...ui,
                resourceUri,
                visibility: ["model", "app"],
            },
            "ui/resourceUri": resourceUri,
            "openai/outputTemplate": resourceUri,
            ...(tool.name === "mcpapp_open" ? { "openai/widgetAccessible": true } : {}),
        },
    };
}

function mcpToolSecuritySchemes(auth: McpAuthConfig): JsonValue[] | undefined {
    if (auth.provider === "none") return [{ type: "noauth" }];
    if (auth.provider === "oauth2") {
        return [{ type: "oauth2", scopes: [...auth.oauth2.requiredScopes] }];
    }
    return undefined;
}

export function withoutAppMetadata<T>(
    value: Record<string, T> | undefined,
): Record<string, T> | undefined {
    if (value === undefined) return undefined;
    const metadata = Object.fromEntries(
        Object.entries(value).filter(
            ([key]) =>
                key !== "ui" &&
                !key.startsWith("ui/") &&
                !key.startsWith("openai/") &&
                key !== "portable-devshell/widgetPayload" &&
                key !== "portable-devshell/mcpapp",
        ),
    );
    return Object.keys(metadata).length === 0 ? undefined : metadata;
}

function isModelFacingTool(tool: ToolDefinition): boolean {
    const visibility = Input.asRecord(Input.asRecord(tool._meta)?.ui)?.visibility;
    return !Array.isArray(visibility) || visibility.some((entry) => entry === "model");
}

function deepFreeze<T>(value: T): T {
    if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
        return value;
    }
    Object.freeze(value);
    for (const entry of Object.values(value as Record<string, unknown>)) {
        deepFreeze(entry);
    }
    return value;
}
