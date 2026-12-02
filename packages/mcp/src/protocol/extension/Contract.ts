// MCP Apps wire constants (SEP-1865). The server only needs these identifiers,
// not the legacy SDK and application runtime behind ext-apps/server.
export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui";
export const MCP_APPS_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";

export interface McpExtensionResourceContent {
    readonly _meta?: Record<string, unknown>;
    readonly text: string;
}

export interface McpExtensionResource {
    readonly aliases?: readonly string[];
    readonly app?: boolean;
    /** Resolve versioned query variants of this declared resource. */
    readonly matchesUri?: (requestedUri: string) => boolean;
    readonly mimeType: string;
    readonly name: string;
    readonly uri: string;
    read(
        requestedUri: string,
    ): Promise<McpExtensionResourceContent> | McpExtensionResourceContent;
}

export interface McpExtensionPresentation {
    readonly bootstrap?: "environment";
    readonly resourceUri: string;
    readonly interactionResourceUri?: string;
    readonly toolCallResourceUri?: string;
    readonly toolCallResourceUriForTool?: (toolName: string) => string | undefined;
}

/**
 * One atomic MCP-facing contribution. Additional facets such as tools/live
 * can be added here while preserving one generation-owned contribution.
 */
export interface McpExtension {
    readonly id: string;
    readonly presentation?: McpExtensionPresentation;
    readonly resources?: readonly McpExtensionResource[];
}

export interface McpExtensionResourceDescriptor {
    readonly mimeType: string;
    readonly name: string;
    readonly uri: string;
}

export interface McpExtensionResourceReadResult
    extends McpExtensionResourceDescriptor,
        McpExtensionResourceContent {}
