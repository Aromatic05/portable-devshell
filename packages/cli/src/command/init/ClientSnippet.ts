import type { InitClientKind } from "./Parse.js";

export interface ClientSnippet {
    readonly client: InitClientKind;
    readonly endpoint: string;
    readonly note: string;
    readonly snippet: string;
    readonly title: string;
}

export function buildClientSnippet(
    client: InitClientKind,
    baseInstanceEndpoint: string,
    instanceName: string,
): ClientSnippet {
    const explicitEndpoint = `${baseInstanceEndpoint}/explicit`;
    switch (client) {
        case "claude":
            return {
                client,
                endpoint: explicitEndpoint,
                note: "Uses explicit context mode for general MCP clients.",
                snippet: `claude mcp add --transport http devshell-${instanceName} ${explicitEndpoint}`,
                title: "Claude Code",
            };
        case "cursor":
            return {
                client,
                endpoint: explicitEndpoint,
                note: "Add to .cursor/mcp.json (or global Cursor MCP settings).",
                snippet: JSON.stringify(
                    {
                        mcpServers: {
                            [`devshell-${instanceName}`]: {
                                url: explicitEndpoint,
                            },
                        },
                    },
                    null,
                    2,
                ),
                title: "Cursor",
            };
        case "codex":
            return {
                client,
                endpoint: explicitEndpoint,
                note: "Registers a remote HTTP MCP server in Codex CLI.",
                snippet: `codex mcp add devshell-${instanceName} --url ${explicitEndpoint}`,
                title: "Codex CLI",
            };
        case "gemini":
            return {
                client,
                endpoint: explicitEndpoint,
                note: "Use the explicit endpoint in Gemini Web and approve OAuth with the approval token above.",
                snippet: explicitEndpoint,
                title: "Gemini Web",
            };
        case "openai":
            return {
                client,
                endpoint: baseInstanceEndpoint,
                note: "Uses the default OpenAI session endpoint (supports MCP App).",
                snippet: baseInstanceEndpoint,
                title: "OpenAI / ChatGPT",
            };
    }
}

export function renderClientSnippet(snippet: ClientSnippet): string[] {
    return [
        `Client setup (${snippet.title})`,
        `  ${snippet.note}`,
        ...snippet.snippet.split("\n").map((line) => `  ${line}`),
    ];
}
