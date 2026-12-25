import { HarnessClient, type HarnessClientState } from "@portable-devshell/harness-client-runtime";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { getStoredToken, resolveHarnessEndpoints } from "../lib/endpoint.js";

export interface UseHarnessClientResult {
    client: HarnessClient;
    state: HarnessClientState;
}

export function useHarnessClient(injectedClient?: HarnessClient): UseHarnessClientResult {
    const { client, ownsLifecycle } = useMemo(() => {
        if (injectedClient !== undefined) {
            return { client: injectedClient, ownsLifecycle: false };
        }
        const endpoints = resolveHarnessEndpoints();
        return {
            client: new HarnessClient({
                baseUrl: endpoints.baseUrl,
                wsUrl: endpoints.wsUrl,
                rpcUrl: endpoints.rpcUrl,
                transportMode: "devshell-rpc",
                getToken: () => getStoredToken() ?? endpoints.token,
                clientKind: "web",
            }),
            ownsLifecycle: true,
        };
    }, [injectedClient]);

    useEffect(() => {
        if (!ownsLifecycle) {
            return undefined;
        }
        client.connect();

        const handleVisibilityChange = (): void => {
            if (typeof document !== "undefined" && document.visibilityState === "visible") {
                void client.probeConnection();
            }
        };
        const handleOnline = (): void => {
            void client.probeConnection();
        };

        if (typeof document !== "undefined") {
            document.addEventListener("visibilitychange", handleVisibilityChange);
        }
        if (typeof window !== "undefined") {
            window.addEventListener("online", handleOnline);
        }

        return () => {
            if (typeof document !== "undefined") {
                document.removeEventListener("visibilitychange", handleVisibilityChange);
            }
            if (typeof window !== "undefined") {
                window.removeEventListener("online", handleOnline);
            }
            client.disconnect();
        };
    }, [client, ownsLifecycle]);

    const state = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);

    // Hydrate memories into HarnessClient state (single source of truth) on connect
    useEffect(() => {
        if (state.connectionState !== "connected") {
            return undefined;
        }
        void client.refreshMemories({ limit: 100 }).catch(() => {
            // Ignore when daemon doesn't expose HTTP memories or in WS-only test mode
        });
        return undefined;
    }, [client, state.connectionState]);

    return { client, state };
}
