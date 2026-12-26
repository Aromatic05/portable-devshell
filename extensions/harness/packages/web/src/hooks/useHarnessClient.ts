import {
    HarnessClient,
    type HarnessClientState,
    type SendCommandOptions,
} from "@portable-devshell/harness-client-runtime";
import type { HarnessCommand, JsonValue } from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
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

    const createThread = useCallback(
        (input: CommandPayload<"thread.create">, options?: SendCommandOptions) =>
            client.createThread(input, options),
        [client],
    );
    const updateThread = useCallback(
        (input: CommandPayload<"thread.update">, options?: SendCommandOptions) =>
            client.updateThread(input, options),
        [client],
    );
    const upsertTrigger = useCallback(
        (input: CommandPayload<"trigger.upsert">, options?: SendCommandOptions) =>
            client.upsertTrigger(input, options),
        [client],
    );
    const deleteTrigger = useCallback(
        (triggerId: string, options?: SendCommandOptions) =>
            client.deleteTrigger(triggerId, options),
        [client],
    );
    const setTriggerEnabled = useCallback(
        (triggerId: string, enabled: boolean, options?: SendCommandOptions) =>
            client.setTriggerEnabled(triggerId, enabled, options),
        [client],
    );
    const fireTrigger = useCallback(
        (triggerId: string, payload?: JsonValue, options?: SendCommandOptions) =>
            client.fireTrigger(triggerId, payload, options),
        [client],
    );
    const upsertChannelBinding = useCallback(
        (input: CommandPayload<"channel_binding.upsert">, options?: SendCommandOptions) =>
            client.upsertChannelBinding(input, options),
        [client],
    );
    const deleteChannelBinding = useCallback(
        (bindingId: string, options?: SendCommandOptions) =>
            client.deleteChannelBinding(bindingId, options),
        [client],
    );

    return {
        client,
        state,
        createThread,
        updateThread,
        upsertTrigger,
        deleteTrigger,
        setTriggerEnabled,
        fireTrigger,
        upsertChannelBinding,
        deleteChannelBinding,
    };
}
