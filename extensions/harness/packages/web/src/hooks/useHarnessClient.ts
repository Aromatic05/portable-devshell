import {
    HarnessClient,
    type HarnessClientState,
    type SendCommandOptions,
} from "@portable-devshell/harness-client-runtime";
import type { HarnessCommand, JsonValue } from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { getStoredToken, resolveHarnessEndpoints } from "../lib/endpoint.js";

type CommandPayload<T extends HarnessCommand["type"]> = Omit<
    Extract<HarnessCommand, { type: T }>,
    "type"
>;

export interface UseHarnessClientResult {
    client: HarnessClient;
    state: HarnessClientState;
    createThread: (
        input: CommandPayload<"thread.create">,
        options?: SendCommandOptions,
    ) => Promise<JsonValue>;
    updateThread: (
        input: CommandPayload<"thread.update">,
        options?: SendCommandOptions,
    ) => Promise<JsonValue>;
    upsertTrigger: (
        input: CommandPayload<"trigger.upsert">,
        options?: SendCommandOptions,
    ) => Promise<JsonValue>;
    deleteTrigger: (triggerId: string, options?: SendCommandOptions) => Promise<JsonValue>;
    setTriggerEnabled: (
        triggerId: string,
        enabled: boolean,
        options?: SendCommandOptions,
    ) => Promise<JsonValue>;
    fireTrigger: (
        triggerId: string,
        payload?: JsonValue,
        options?: SendCommandOptions,
    ) => Promise<JsonValue>;
    upsertChannelBinding: (
        input: CommandPayload<"channel_binding.upsert">,
        options?: SendCommandOptions,
    ) => Promise<JsonValue>;
    deleteChannelBinding: (bindingId: string, options?: SendCommandOptions) => Promise<JsonValue>;
}

export function useHarnessClient(injectedClient?: HarnessClient): UseHarnessClientResult {
    const { client, ownsLifecycle } = useMemo(() => {
        if (injectedClient !== undefined) return { client: injectedClient, ownsLifecycle: false };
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
        if (!ownsLifecycle) return undefined;
        client.connect();
        const onVis = () => {
            if (typeof document !== "undefined" && document.visibilityState === "visible")
                void client.probeConnection();
        };
        const onOnline = () => void client.probeConnection();
        if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
        if (typeof window !== "undefined") window.addEventListener("online", onOnline);
        return () => {
            if (typeof document !== "undefined")
                document.removeEventListener("visibilitychange", onVis);
            if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
            client.disconnect();
        };
    }, [client, ownsLifecycle]);

    const state = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);

    useEffect(() => {
        if (state.connectionState === "connected") {
            void client.refreshMemories({ limit: 100 }).catch(() => {});
        }
    }, [client, state.connectionState]);

    return {
        client,
        state,
        createThread: client.createThread,
        updateThread: client.updateThread,
        upsertTrigger: client.upsertTrigger,
        deleteTrigger: client.deleteTrigger,
        setTriggerEnabled: client.setTriggerEnabled,
        fireTrigger: client.fireTrigger,
        upsertChannelBinding: client.upsertChannelBinding,
        deleteChannelBinding: client.deleteChannelBinding,
    };
}
