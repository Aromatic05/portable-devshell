import type {
    BotEndpointInfo,
    BotOutboxRecord,
    BotPairingChallenge,
    BotPrincipalRecord,
    BotProfile,
    BotRecord,
    ChannelBinding,
    DiscoveredChat,
    TriggerRecord,
} from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useHarnessClient, useI18n, useRunAction } from "../../context/HarnessContext.js";
import type { BindingPatch } from "./botConfigUtils.js";

/** Runs an async loader with request-sequence cancellation and unmount safety. */
export function useSeqAsync<T>(
    loader: () => Promise<T>,
    initial: T,
    enabled = true,
    revision?: number,
): { readonly data: T; readonly loading: boolean; readonly reload: () => Promise<void> } {
    const [data, setData] = useState<T>(initial);
    const [loading, setLoading] = useState(false);
    const seqRef = useRef(0);
    const mountedRef = useRef(true);
    const initialRef = useRef(initial);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const reload = useCallback(async () => {
        if (!enabled) {
            seqRef.current += 1;
            setData(initialRef.current);
            setLoading(false);
            return;
        }
        const seq = ++seqRef.current;
        const isCurrent = () => mountedRef.current && seqRef.current === seq;
        setLoading(true);
        try {
            const next = await loader();
            if (isCurrent()) setData(next);
        } catch {
            // Preserve last good state on transient error.
        } finally {
            if (isCurrent()) setLoading(false);
        }
    }, [enabled, loader]);

    useEffect(() => {
        void reload();
    }, [reload]);

    const prevRevRef = useRef(revision);
    useEffect(() => {
        if (revision !== undefined && revision !== prevRevRef.current) {
            prevRevRef.current = revision;
            void reload();
        }
    }, [revision, reload]);

    return { data, loading, reload };
}

export function useDiscoveredChats(botId: string | undefined, enabled: boolean) {
    const { client } = useHarnessClient();
    const loader = useCallback(
        () =>
            botId
                ? client.channels.discoverChats({ botId }).catch(() => [] as DiscoveredChat[])
                : Promise.resolve([] as DiscoveredChat[]),
        [botId, client],
    );
    const {
        data: discovered,
        loading,
        reload,
    } = useSeqAsync<readonly DiscoveredChat[]>(loader, [], enabled && Boolean(botId));
    return { discovered, loading, reload };
}

export function useBindingActions(onReload: () => Promise<unknown>) {
    const { client } = useHarnessClient();
    const { t } = useI18n();
    const run = useRunAction();

    const updateBinding = useCallback(
        (bindingId: string, patch: BindingPatch) => {
            void run(async () => {
                await client.channels.updateBinding({ bindingId, ...patch });
                await onReload();
            }, t("Saved"));
        },
        [client, onReload, run, t],
    );

    const removeBinding = useCallback(
        (bindingId: string) => {
            void run(async () => {
                await client.channels.deleteBinding({ bindingId });
                await onReload();
            });
        },
        [client, onReload, run],
    );

    return { updateBinding, removeBinding };
}

export function useChannelState(options?: {
    readonly includeEndpointInfo?: boolean;
    readonly activeBotId?: string | null;
    readonly channelRevision?: number;
}) {
    const { client } = useHarnessClient();
    const includeEndpointInfo = options?.includeEndpointInfo ?? false;
    const activeBotId = options?.activeBotId ?? null;
    const channelRevision = options?.channelRevision ?? 0;

    const [bots, setBots] = useState<readonly BotRecord[]>([]);
    const [bindings, setBindings] = useState<readonly ChannelBinding[]>([]);
    const [profiles, setProfiles] = useState<readonly BotProfile[]>([]);
    const [allPairings, setAllPairings] = useState<readonly BotPairingChallenge[]>([]);
    const [triggers, setTriggers] = useState<readonly TriggerRecord[]>([]);
    const [endpointInfo, setEndpointInfo] = useState<BotEndpointInfo | null>(null);
    const [outbox, setOutbox] = useState<readonly BotOutboxRecord[]>([]);
    const [outboxLoading, setOutboxLoading] = useState(false);
    const [outboxError, setOutboxError] = useState<string | null>(null);
    const [principals, setPrincipals] = useState<readonly BotPrincipalRecord[]>([]);
    const [accessLoading, setAccessLoading] = useState(false);

    const mountedRef = useRef(true);
    const stateSeq = useRef(0);
    const outboxSeq = useRef(0);
    const accessSeq = useRef(0);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const reloadChannelState = useCallback(async () => {
        const seq = ++stateSeq.current;
        const [nextBots, nextBindings, nextPairings, nextProfiles, nextTriggers, epInfo] =
            await Promise.all([
                client.channels.listBots().catch(() => [] as BotRecord[]),
                client.channels.listBindings().catch(() => [] as ChannelBinding[]),
                client.channels.listPairings({}).catch(() => [] as BotPairingChallenge[]),
                client.channels.listProfiles().catch(() => [] as BotProfile[]),
                client.automation.listTriggers().catch(() => [] as TriggerRecord[]),
                includeEndpointInfo
                    ? client.channels.endpointInfo().catch(() => null)
                    : Promise.resolve(null),
            ]);
        if (mountedRef.current && stateSeq.current === seq) {
            setBots(nextBots);
            setBindings(nextBindings);
            setAllPairings(nextPairings);
            setProfiles(nextProfiles);
            setTriggers(nextTriggers);
            if (epInfo) setEndpointInfo(epInfo);
        }
        return { nextBots, nextBindings };
    }, [client, includeEndpointInfo]);

    const loadOutbox = useCallback(
        async (botId: string) => {
            const seq = ++outboxSeq.current;
            const ok = () => mountedRef.current && outboxSeq.current === seq;
            setOutboxLoading(true);
            setOutboxError(null);
            try {
                const rows = await client.channels.listOutbox({ botId, limit: 25 });
                if (ok()) setOutbox(rows);
            } catch (err) {
                if (ok()) {
                    setOutbox([]);
                    setOutboxError(err instanceof Error ? err.message : String(err));
                }
            } finally {
                if (ok()) setOutboxLoading(false);
            }
        },
        [client],
    );

    const loadAccessState = useCallback(
        async (botId: string) => {
            const seq = ++accessSeq.current;
            const ok = () => mountedRef.current && accessSeq.current === seq;
            setAccessLoading(true);
            try {
                const [nextPairings, nextPrincipals] = await Promise.all([
                    client.channels.listPairings({}).catch(() => [] as BotPairingChallenge[]),
                    client.channels
                        .listPrincipals({ botId })
                        .catch(() => [] as BotPrincipalRecord[]),
                ]);
                if (ok()) {
                    setAllPairings(nextPairings);
                    setPrincipals(nextPrincipals);
                }
            } finally {
                if (ok()) setAccessLoading(false);
            }
        },
        [client],
    );

    const resetBotDetails = useCallback(() => {
        outboxSeq.current += 1;
        accessSeq.current += 1;
        setPrincipals([]);
        setOutbox([]);
        setOutboxError(null);
        setOutboxLoading(false);
        setAccessLoading(false);
    }, []);

    useEffect(() => {
        if (channelRevision <= 0) return;
        void reloadChannelState();
        if (activeBotId) {
            void loadAccessState(activeBotId);
            void loadOutbox(activeBotId);
        }
    }, [channelRevision, activeBotId, reloadChannelState, loadAccessState, loadOutbox]);

    const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

    return {
        bots,
        bindings,
        profiles,
        allPairings,
        triggers,
        endpointInfo,
        outbox,
        outboxLoading,
        outboxError,
        principals,
        accessLoading,
        botById,
        reloadChannelState,
        loadOutbox,
        loadAccessState,
        resetBotDetails,
    };
}
