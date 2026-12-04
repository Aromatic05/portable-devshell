import {
    type BrowserTransportLinkInfo,
    type Channel,
} from "@portable-devshell/shared";

import { WebDomainSession } from "../domain/Session.js";
import { connectBrowserWebChannel } from "./Socket.js";

export type WebChannelConnector = (
    signal?: AbortSignal,
    options?: {
        readonly onLinkChange?: (link: BrowserTransportLinkInfo) => void;
        readonly webrtc?: boolean;
    },
) => Promise<Channel>;

export function createWebDomainSession(
    connectChannel?: WebChannelConnector,
): WebDomainSession {
    if (connectChannel !== undefined) {
        return new WebDomainSession({
            connectChannel,
        });
    }
    return new WebDomainSession({
        connectChannel: (signal, options) =>
            connectBrowserWebChannel(signal, undefined, undefined, options),
    });
}
