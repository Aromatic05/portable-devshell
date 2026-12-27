import type * as C from "@portable-devshell/harness-contracts";
import { compactObj, formatErrorMessage } from "@portable-devshell/harness-driver-core";

import type { EffectWorker } from "../EffectWorker.js";
import type { EventStore } from "../storage/EventStore.js";
import { TelegramChannelAdapter } from "./TelegramAdapter.js";
import {
    WebhookChannelAdapter,
    type BotAdapterFactory,
    type BotTestResult,
    type ChannelAdapter,
    type ChannelAdapterHost,
    type InboundChannelMessageInput,
    type InboundChannelMessageRouteResult,
} from "./WebhookAdapter.js";

type CfgFieldTuple = readonly [string, string, string, boolean?, boolean?];
const ADAPTER_SPECS: ReadonlyArray<
    readonly [C.ChannelKind, string, string, boolean, boolean, readonly CfgFieldTuple[]]
> = [
    [
        "webhook",
        "Webhook",
        "HTTP inbound & outbound webhook adapter with shared secret verification",
        true,
        true,
        [],
    ],
    [
        "telegram",
        "Telegram Bot",
        "Telegram Bot API long-polling adapter with inline approval buttons",
        true,
        true,
        [
            ["botTokenRef", "Bot Token (env var or token)", "TELEGRAM_BOT_TOKEN", true, true],
            ["apiBaseUrl", "API Base URL (optional)", "https://api.telegram.org"],
        ],
    ],
    [
        "discord",
        "Discord Bot",
        "Discord Gateway / interactions adapter slot",
        false,
        true,
        [
            ["botTokenRef", "Bot Token (env var)", "DISCORD_BOT_TOKEN", true, true],
            ["guildId", "Guild ID", "123456789012345678"],
        ],
    ],
    [
        "feishu",
        "Feishu / Lark Bot",
        "Feishu event callback / card approval adapter slot",
        false,
        true,
        [
            ["appId", "App ID", "cli_xxxxxxxxxxxx", false, true],
            ["appSecretRef", "App Secret (env var)", "FEISHU_APP_SECRET", true, true],
        ],
    ],
    [
        "qq",
        "QQ / OneBot v11",
        "OneBot v11 WebSocket / HTTP adapter slot",
        false,
        false,
        [
            ["endpointUrl", "Endpoint URL", "ws://127.0.0.1:3001", false, true],
            ["accessTokenRef", "Access Token (env var)", "ONEBOT_ACCESS_TOKEN", true],
        ],
    ],
];

export const BUILTIN_BOT_ADAPTERS: readonly C.BotAdapterDescriptor[] = ADAPTER_SPECS.map(
    ([kind, label, description, implemented, supportsApprovals, fields]) => ({
        kind,
        label,
        description,
        implemented,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals,
        configFields: fields.map(([key, fl, placeholder, secret, required]) => ({
            key,
            label: fl,
            placeholder,
            ...(secret ? { secret: true } : {}),
            ...(required ? { required: true } : {}),
        })),
    }),
);

export interface ChannelManagerOptions {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetch?: typeof fetch;
    readonly disableTelegramPolling?: boolean;
    readonly onInboundChannelMessage?: (
        input: InboundChannelMessageInput,
    ) => Promise<InboundChannelMessageRouteResult>;
}

interface ManagedBotRuntime {
    config?: C.BotConfigRecord;
    adapter?: ChannelAdapter;
    manual?: boolean;
    status: C.BotRuntimeStatus;
    detail?: string;
    lastError?: string;
}

export class ChannelManager {
    readonly #store: EventStore;
    readonly #effects: EffectWorker;
    readonly #runtimes = new Map<string, ManagedBotRuntime>();
    readonly #descriptors = new Map<C.ChannelKind, C.BotAdapterDescriptor>();
    readonly #factories = new Map<C.ChannelKind, BotAdapterFactory>();
    #host?: ChannelAdapterHost;
    #unsubscribeStore?: () => void;

    constructor(
        store: EventStore,
        effects: EffectWorker,
        dispatchCommand: (command: C.HarnessCommand) => Promise<C.JsonValue>,
        options: ChannelManagerOptions = {},
    ) {
        this.#store = store;
        this.#effects = effects;
        const env = options.env ?? process.env;
        const fetchImpl = options.fetch ?? globalThis.fetch;
        const disableTelegramPolling = options.disableTelegramPolling === true;
        for (const d of BUILTIN_BOT_ADAPTERS) this.#descriptors.set(d.kind, d);
        const common = (c: C.BotConfigRecord) => ({
            id: c.id,
            name: c.name,
            env,
            eventSubscriptions: c.eventSubscriptions,
            ...compactObj({
                defaultProjectId: c.defaultProjectId,
                defaultDriverInstanceId: c.defaultDriverInstanceId,
                defaultApprovalProfile: c.defaultApprovalProfile,
                defaultExecutionMode: c.defaultExecutionMode,
            }),
        });
        this.#factories.set(
            "webhook",
            (c) =>
                new WebhookChannelAdapter({
                    ...common(c),
                    fetch: fetchImpl,
                    ...compactObj({
                        outboundUrl: c.outboundUrl ?? c.config?.outboundUrl,
                        secretRef: c.secretRef ?? c.config?.secretRef,
                    }),
                }),
        );
        this.#factories.set(
            "telegram",
            (c) =>
                new TelegramChannelAdapter({
                    ...common(c),
                    fetchImpl,
                    disablePolling: disableTelegramPolling,
                    ...compactObj({
                        botTokenRef: c.config?.botTokenRef ?? c.secretRef,
                        secretRef: c.secretRef,
                        apiBaseUrl: c.config?.apiBaseUrl,
                        allowedChatIds: c.allowedChatIds,
                    }),
                }),
        );
        this.#host = {
            store,
            dispatchCommand,
            ...compactObj({ onInboundChannelMessage: options.onInboundChannelMessage }),
        };
    }

    setInboundMessageHandler(
        handler: (input: InboundChannelMessageInput) => Promise<InboundChannelMessageRouteResult>,
    ): void {
        if (this.#host) this.#host = { ...this.#host, onInboundChannelMessage: handler };
    }
    registerAdapter = (adapter: ChannelAdapter): void => {
        this.#runtimes.set(adapter.id, { adapter, manual: true, status: "stopped" });
    };
    getAdapter = (id: string): ChannelAdapter | undefined => this.#runtimes.get(id)?.adapter;
    listAdapterDescriptors = (): C.BotAdapterDescriptor[] => [...this.#descriptors.values()];

    #unimplementedDetail(kind: C.ChannelKind): string {
        const d = this.#descriptors.get(kind);
        return d
            ? `${d.label} adapter is a framework slot and not yet implemented.`
            : `Adapter kind "${kind}" is not registered.`;
    }
    #createAdapter(config: C.BotConfigRecord): ChannelAdapter | undefined {
        const d = this.#descriptors.get(config.kind);
        const f = this.#factories.get(config.kind);
        return d?.implemented && f ? f(config) : undefined;
    }

    async sendOutboundMessage(
        channelId: string,
        targetChatId: string | undefined,
        text: string,
        parseMode?: "plain" | "markdown",
    ): Promise<C.ChannelSendResult> {
        const adapter = this.getAdapter(channelId);
        if (!adapter) {
            const cfg = this.#store.getBotConfig(channelId);
            return {
                ok: false,
                channelId,
                detail: cfg
                    ? `Channel "${channelId}" is not currently running (enabled=${cfg.enabled}).`
                    : `Channel "${channelId}" not found.`,
                ...compactObj({ targetChatId }),
            };
        }
        if (!adapter.sendMessage)
            return {
                ok: false,
                channelId,
                detail: `Channel "${channelId}" (${adapter.kind}) does not support outbound messages.`,
                ...compactObj({ targetChatId }),
            };
        const res = await adapter.sendMessage(targetChatId, text, parseMode);
        return {
            ok: res.ok,
            channelId,
            detail: res.detail,
            ...compactObj({ targetChatId: res.targetChatId ?? targetChatId }),
        };
    }

    async loadFromStore(host?: ChannelAdapterHost): Promise<void> {
        if (host) this.#host = host;
        const configs = this.#store.listBotConfigs();
        const activeIds = new Set(configs.map((c) => c.id));
        for (const [id, rt] of [...this.#runtimes.entries()])
            if (!rt.manual && !activeIds.has(id)) await this.removeBot(id);
        for (const c of configs) await this.syncBot(c);
    }

    async syncBot(config: C.BotConfigRecord): Promise<C.BotStatusEntry> {
        await this.#runtimes
            .get(config.id)
            ?.adapter?.stop()
            .catch(() => undefined);
        const setRt = (rt: ManagedBotRuntime): C.BotStatusEntry => {
            this.#runtimes.set(config.id, rt);
            return this.#toEntry(rt, config);
        };
        const d = this.#descriptors.get(config.kind);
        const f = this.#factories.get(config.kind);
        if (!d?.implemented || !f)
            return setRt({
                config,
                status: "unconfigured",
                detail: this.#unimplementedDetail(config.kind),
            });
        if (!config.enabled) return setRt({ config, status: "stopped", detail: "Disabled" });
        try {
            const adapter = f(config);
            if (this.#host) await adapter.start(this.#host);
            const st = adapter.getStatus();
            return setRt({
                config,
                adapter,
                status: adapter.getRuntimeStatus?.() ?? (st.connected ? "running" : "stopped"),
                ...compactObj({ detail: st.detail }),
            });
        } catch (error) {
            const msg = formatErrorMessage(error);
            return setRt({ config, status: "error", detail: msg, lastError: msg });
        }
    }

    async removeBot(botId: string): Promise<void> {
        const rt = this.#runtimes.get(botId);
        if (!rt || rt.manual) return;
        await rt.adapter?.stop().catch(() => undefined);
        this.#runtimes.delete(botId);
    }

    async testBot(botId: string): Promise<BotTestResult> {
        const cfg = this.#store.getBotConfig(botId) ?? this.#runtimes.get(botId)?.config;
        if (!cfg) return { ok: false, detail: `Bot "${botId}" not found.`, status: "error" };
        if (!this.#descriptors.get(cfg.kind)?.implemented)
            return {
                ok: false,
                detail: this.#unimplementedDetail(cfg.kind),
                status: "unconfigured",
            };
        const rt = this.#runtimes.get(botId);
        const adapter = rt?.adapter ?? this.#createAdapter(cfg);
        if (adapter?.test) return await adapter.test();
        if (rt?.adapter) {
            const st = rt.adapter.getStatus();
            return {
                ok: st.connected,
                detail: st.detail ?? (st.connected ? "Connected" : "Stopped"),
                status: st.connected ? "running" : rt.status,
            };
        }
        return {
            ok: false,
            detail: rt?.lastError ?? rt?.detail ?? "Bot is not running.",
            status: rt?.status ?? "stopped",
        };
    }

    listBotStatuses(): C.BotStatusEntry[] {
        return this.#store.listBotConfigs().map((config) => {
            const rt = this.#runtimes.get(config.id);
            if (rt && !rt.manual) return this.#toEntry(rt, config);
            if (!this.#descriptors.get(config.kind)?.implemented)
                return {
                    config,
                    status: "unconfigured",
                    connected: false,
                    detail: this.#unimplementedDetail(config.kind),
                };
            return {
                config,
                status: "stopped",
                connected: false,
                detail: config.enabled ? "Not started" : "Disabled",
            };
        });
    }

    onEvent(envelope: C.StoredEventEnvelope): void {
        if (envelope.event.type === "item.delta") return;
        for (const rt of this.#runtimes.values()) {
            const adapter = rt.adapter;
            if (!adapter?.onEvent) continue;
            const fn = adapter.onEvent.bind(adapter);
            void this.#effects
                .enqueue("channel", adapter.id, async () => fn(envelope))
                .catch(() => undefined);
        }
    }

    async start(): Promise<void> {
        if (!this.#host) return;
        for (const rt of this.#runtimes.values())
            if (rt.manual && rt.adapter) await rt.adapter.start(this.#host);
        await this.loadFromStore(this.#host);
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = this.#store.subscribe((env) => this.onEvent(env));
    }

    async stop(): Promise<void> {
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = undefined;
        await Promise.allSettled(
            [...this.#runtimes.values()]
                .filter((rt) => rt.adapter)
                .map(async (rt) => {
                    await rt.adapter!.stop();
                    rt.status = "stopped";
                }),
        );
    }

    listStatuses(): C.ChannelAdapterStatus[] {
        const map = new Map<string, C.ChannelAdapterStatus>();
        for (const rt of this.#runtimes.values())
            if (rt.manual && rt.adapter) map.set(rt.adapter.id, rt.adapter.getStatus());
        for (const e of this.listBotStatuses())
            map.set(e.config.id, {
                id: e.config.id,
                kind: e.config.kind,
                name: e.config.name,
                connected: e.connected,
                ...compactObj({ detail: e.detail }),
            });
        return [...map.values()];
    }

    async handleInboundWebhook(
        channelId: string,
        payload: C.JsonValue,
        headers: Readonly<Record<string, string | undefined>>,
    ): Promise<C.JsonValue> {
        const adapter = this.getAdapter(channelId);
        if (!adapter?.handleWebhook) throw new Error(`Webhook channel "${channelId}" not found.`);
        return await adapter.handleWebhook(payload, headers);
    }

    #toEntry(rt: ManagedBotRuntime, config: C.BotConfigRecord): C.BotStatusEntry {
        const st = rt.adapter?.getStatus();
        const metrics = rt.adapter?.getMetrics?.();
        const connected = st?.connected ?? false;
        const status: C.BotRuntimeStatus =
            rt.adapter?.getRuntimeStatus?.() ??
            (rt.status === "unconfigured" || rt.status === "error"
                ? rt.status
                : connected
                  ? "running"
                  : "stopped");
        return {
            config,
            status,
            connected,
            ...compactObj({
                detail: st?.detail ?? rt.detail,
                lastError: metrics?.lastError ?? rt.lastError,
                lastActivityAt: metrics?.lastActivityAt,
                messagesIn: metrics?.messagesIn,
                messagesOut: metrics?.messagesOut,
                recentDeliveries: metrics?.recentDeliveries,
            }),
        };
    }
}
