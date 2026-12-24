import { record } from "./ToolCallModel.js";

export interface McpAppSession {
    ctxId: string;
    token: string;
    liveBaseUrl: string;
}

export function readMcpAppSession(result: unknown): McpAppSession | undefined {
    const envelope = record(result);
    const metadata = record(envelope?._meta);
    const capability = record(metadata?.["portable-devshell/mcpapp"]);
    if (
        typeof capability?.ctxId !== "string" ||
        !capability.ctxId ||
        typeof capability.token !== "string" ||
        capability.token.length < 16 ||
        typeof capability.liveBaseUrl !== "string"
    )
        return undefined;
    let url: URL;
    try {
        url = new URL(capability.liveBaseUrl);
    } catch {
        return undefined;
    }
    if (
        url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
        return undefined;
    return {
        ctxId: capability.ctxId,
        token: capability.token,
        liveBaseUrl: url.href.replace(/\/+$/u, ""),
    };
}

/** ChatGPT exposes the full tool result through widget-only metadata. */
export function restoreMcpAppSession(): McpAppSession | undefined {
    if (typeof window === "undefined") return undefined;
    const openai = (
        window as Window & {
            openai?: {
                toolResponseMetadata?: unknown;
                widgetState?: { privateContent?: unknown };
            };
        }
    ).openai;
    const metadata = record(openai?.toolResponseMetadata);
    const envelope = record(metadata?.mcp_tool_result) ?? record(metadata?.call_tool_result);
    const fromTool =
        readMcpAppSession(envelope) ??
        readMcpAppSession({
            _meta: { "portable-devshell/mcpapp": metadata?.["portable-devshell/mcpapp"] },
        });
    if (fromTool) return fromTool;
    return readMcpAppSession({
        _meta: {
            "portable-devshell/mcpapp": readPrivateContent(openaiHost()).portableDevshellMcpApp,
        },
    });
}

/** Prevents a Host iframe remount from reopening a dismissed fullscreen
 * Workspace. An explicit mcpapp_open creates a fresh UI presentation.
 */
interface OpenAiWidgetHost {
    widgetState?: Record<string, unknown>;
    setWidgetState?: (state: unknown) => void;
}

function openaiHost(): OpenAiWidgetHost | undefined {
    if (typeof window === "undefined") return undefined;
    return (window as Window & { openai?: OpenAiWidgetHost }).openai;
}

const privateContentShadow = new WeakMap<
    OpenAiWidgetHost,
    { hostStateRef: unknown; privateContent: Record<string, unknown> }
>();

function readPrivateContent(openai: OpenAiWidgetHost | undefined): Record<string, unknown> {
    if (!openai) return {};
    const shadow = privateContentShadow.get(openai);
    if (shadow !== undefined && shadow.hostStateRef === openai.widgetState) {
        return shadow.privateContent;
    }
    return record(openai.widgetState?.privateContent) ?? {};
}

function updatePrivateContent(
    transform: (current: Record<string, unknown>) => Record<string, unknown>,
): void {
    const openai = openaiHost();
    if (!openai?.setWidgetState) return;
    const current = openai.widgetState ?? {};
    const nextPrivateContent = transform(readPrivateContent(openai));
    privateContentShadow.set(openai, {
        hostStateRef: openai.widgetState,
        privateContent: nextPrivateContent,
    });
    openai.setWidgetState({
        modelContent: current.modelContent ?? null,
        privateContent: nextPrivateContent,
        imageIds: Array.isArray(current.imageIds) ? current.imageIds : [],
    });
}

export function hasMcpAppFullscreenClaim(ctxId: string): boolean {
    return readPrivateContent(openaiHost()).portableDevshellFullscreenClaim === ctxId;
}

export function saveMcpAppFullscreenClaim(ctxId: string): void {
    updatePrivateContent((privateContent) => ({
        ...privateContent,
        portableDevshellFullscreenClaim: ctxId,
    }));
}

export function saveMcpAppSession(session: McpAppSession): void {
    updatePrivateContent((privateContent) => ({
        ...privateContent,
        portableDevshellMcpApp: session,
    }));
}

export function clearMcpAppSession(): void {
    updatePrivateContent((current) => {
        const {
            portableDevshellMcpApp: _capability,
            portableDevshellFullscreenClaim: _claim,
            portableDevshellPiPClaim: _legacyClaim,
            ...privateContent
        } = current;
        return privateContent;
    });
}
