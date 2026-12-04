import {
    CONTROL_WEB_RPC_SUBPROTOCOL,
    connectBrowserControlChannel,
    type BrowserTransportLinkInfo,
    type Channel,
    type WebSocketClientLike,
} from "@portable-devshell/shared";

import { webRoutePath } from "./Route.js";

export type BrowserWebSocketFactory = (
    url: string,
    protocols: string[],
) => WebSocket;

export interface ConnectBrowserWebChannelOptions {
    readonly factory?: BrowserWebSocketFactory;
    readonly onLinkChange?: (link: BrowserTransportLinkInfo) => void;
    readonly url?: string;
    readonly webrtc?: boolean;
}

export async function connectBrowserWebChannel(
    signal?: AbortSignal,
    url = rpcUrl(),
    factory?: BrowserWebSocketFactory,
    options?: Omit<ConnectBrowserWebChannelOptions, "factory" | "url">,
): Promise<Channel> {
    const resolvedFactory =
        factory ??
        ((value: string, protocols: string[]) =>
            new WebSocket(value, protocols));
    // Preserve unit-test WebSocket injection behavior when a custom factory is supplied.
    const webrtc = options?.webrtc ?? factory === undefined;
    return await connectBrowserControlChannel(
        {
            onLinkChange: options?.onLinkChange,
            protocols: [CONTROL_WEB_RPC_SUBPROTOCOL],
            url,
            webSocketFactory: (value, protocols) =>
                resolvedFactory(
                    value,
                    protocols,
                ) as unknown as WebSocketClientLike,
            webrtc,
        },
        signal,
    );
}

export function rpcUrl(location: Location = window.location): string {
    const override = import.meta.env.VITE_DEVSHELL_RPC_URL;
    if (override) return override;
    const path = webRoutePath(location.pathname, "/rpc");
    return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${path}`;
}
