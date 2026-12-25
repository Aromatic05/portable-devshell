import { HarnessClient, type HarnessClientState } from "@portable-devshell/harness-client-runtime";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { resolveHarnessEndpoints } from "../lib/endpoint.js";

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
                token: endpoints.token,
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
        return () => {
            client.disconnect();
        };
    }, [client, ownsLifecycle]);

    const state = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);

    return { client, state };
}
