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
    options?: { localFallback?: boolean },
): ClientSnippet {
    const statelessEndpoint = `${baseInstanceEndpoint}/stateless`;
    const fallbackPrefix = options?.localFallback
        ? "Using local MCP listener (set mcp.publicBaseUrl for remote access). "
        : "";
    switch (client) {
        case "agy": {
            const agyEndpoint = `${baseInstanceEndpoint}/agy-session`;
            return {
                client,
                endpoint: agyEndpoint,
                note: `${fallbackPrefix}Add to Antigravity MCP config (uses /agy-session).`,
                snippet: JSON.stringify(
                    {
                        mcpServers: {
                            [`devshell-${instanceName}`]: {
                                serverUrl: agyEndpoint,
                            },
                        },
                    },
                    null,
                    2,
                ),
                title: "Antigravity (agy)",
            };
        }
        case "claude":
            return {
                client,
                endpoint: statelessEndpoint,
                note: `${fallbackPrefix}Uses stateless mode (recommended; append /explicit instead for stateful Context/Wait).`,
                snippet: `claude mcp add --transport http devshell-${instanceName} ${statelessEndpoint}`,
                title: "Claude Code",
            };
        case "cursor":
            return {
                client,
                endpoint: statelessEndpoint,
                note: `${fallbackPrefix}Add to .cursor/mcp.json (or global Cursor MCP settings).`,
                snippet: JSON.stringify(
                    {
                        mcpServers: {
                            [`devshell-${instanceName}`]: {
                                url: statelessEndpoint,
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
                endpoint: statelessEndpoint,
                note: `${fallbackPrefix}Registers an HTTP MCP server in Codex CLI (stateless mode).`,
                snippet: `codex mcp add devshell-${instanceName} --url ${statelessEndpoint}`,
                title: "Codex CLI",
            };
        case "gemini":
            return {
                client,
                endpoint: statelessEndpoint,
                note: `${fallbackPrefix}Use the stateless endpoint in Gemini Web (recommended) and approve OAuth with the approval token above.`,
                snippet: statelessEndpoint,
                title: "Gemini Web",
            };
        case "openai":
            return {
                client,
                endpoint: baseInstanceEndpoint,
                note: `${fallbackPrefix}Uses the default OpenAI session endpoint (supports MCP App).`,
                snippet: baseInstanceEndpoint,
                title: "OpenAI / ChatGPT",
            };
        case "agy": {
            const agyEndpoint = `${baseInstanceEndpoint}/agy-session`;
            return {
                client,
                endpoint: agyEndpoint,
                note: `${fallbackPrefix}Add to ~/.gemini/config/mcp_config.json (Antigravity MCP settings). Uses /agy-session for automatic per-conversation session binding.`,
                snippet: JSON.stringify(
                    {
                        mcpServers: {
                            [`devshell-${instanceName}`]: {
                                url: agyEndpoint,
                            },
                        },
                    },
                    null,
                    2,
                ),
                title: "Antigravity (agy)",
            };
        }
    }
}

export function renderClientSnippet(snippet: ClientSnippet): string[] {
    return [
        `Client setup (${snippet.title})`,
        `  ${snippet.note}`,
        ...snippet.snippet.split("\n").map((line) => `  ${line}`),
    ];
}
