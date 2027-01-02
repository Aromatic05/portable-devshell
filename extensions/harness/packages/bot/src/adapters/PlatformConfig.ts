import type { JsonObject } from "@portable-devshell/harness-contracts";

import { readConfigStr, resolveSecretRef } from "./TelegramTransport.js";

export interface ResolvedMatrixConfig {
    readonly homeserverUrl: string;
    readonly accessToken: string;
    readonly userId?: string;
    readonly deviceId?: string;
}

export function resolveMatrixConfig(config: JsonObject): ResolvedMatrixConfig | undefined {
    const homeserverUrl = readConfigStr(config, ["homeserverUrl", "homeserver", "url"]);
    const accessToken = resolveSecretRef(
        readConfigStr(config, [
            "accessTokenRef",
            "tokenRef",
            "accessToken",
            "matrixAccessToken",
            "token",
        ]),
    );
    if (!homeserverUrl || !accessToken) return undefined;
    const userId = readConfigStr(config, ["userId", "matrixUserId"]);
    const deviceId = readConfigStr(config, ["deviceId"]);
    return {
        homeserverUrl,
        accessToken,
        ...(userId ? { userId } : {}),
        ...(deviceId ? { deviceId } : {}),
    };
}

export interface ResolvedOneBotConfig {
    readonly mode: "reverse_ws" | "forward_ws";
    readonly wsUrl?: string;
    readonly accessToken?: string;
    readonly selfId?: string;
    readonly allowPrivateNetwork?: boolean;
    readonly allowUnauthenticatedWs?: boolean;
}

export function resolveOneBotConfig(config: JsonObject): ResolvedOneBotConfig {
    const rawMode = readConfigStr(config, ["mode", "wsMode"]);
    const wsUrl = readConfigStr(config, ["wsUrl", "url"]);
    const mode: "reverse_ws" | "forward_ws" =
        rawMode === "forward_ws" || (rawMode !== "reverse_ws" && Boolean(wsUrl))
            ? "forward_ws"
            : "reverse_ws";
    const accessToken = resolveSecretRef(
        readConfigStr(config, ["accessTokenRef", "secretRef", "accessToken", "secret", "token"]),
    );
    const selfId = readConfigStr(config, ["selfId", "self_id", "qq"]);
    return {
        mode,
        ...(wsUrl ? { wsUrl } : {}),
        ...(accessToken ? { accessToken } : {}),
        ...(selfId ? { selfId } : {}),
        ...(config.allowPrivateNetwork === true ? { allowPrivateNetwork: true } : {}),
        ...(config.allowUnauthenticatedWs === true ? { allowUnauthenticatedWs: true } : {}),
    };
}
