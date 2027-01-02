import {
    BOT_SLASH_COMMANDS,
    MatrixAdapter,
    OneBotAdapter,
    resolveMatrixConfig,
    resolveOneBotConfig,
    resolveTelegramToken,
    type ChannelFetchLike,
    type InboundEnvelope,
    type OneBotPlatformEvent,
    type OutboundPayload,
    type TelegramAdapterFactory,
    type TelegramBotAdapter,
    type TelegramInboundMessage,
} from "@portable-devshell/harness-bot";
import type { BotRecord } from "@portable-devshell/harness-contracts";
import { assertSafeUrl } from "@portable-devshell/shared";

import type { BotPersistenceStore } from "./BotPersistenceStore.js";
import { connectOneBotForwardWs } from "./PlatformAdapters.js";

export interface ChannelAdapterHost {
    readonly isClosed: () => boolean;
    readonly isStarted: () => boolean;
    readonly getBot: (botId: string) => BotRecord | undefined;
    readonly botPersistence?: BotPersistenceStore;
    readonly fetchImpl: ChannelFetchLike;
    readonly createTelegramAdapter: TelegramAdapterFactory;
    readonly cryptoStoreDir?: string;
    readonly nowFn: () => number;
    readonly isEffectiveOwner: (bot: BotRecord, userId: string) => boolean;
    readonly onTelegramInbound: (bot: BotRecord, msg: TelegramInboundMessage) => Promise<void>;
    readonly onEnvelopeInbound: (bot: BotRecord, env: InboundEnvelope) => Promise<void>;
    readonly onOneBotPlatformEvent: (ev: OneBotPlatformEvent) => Promise<void>;
    readonly fireAsync: (fn: () => unknown, context: string) => void;
    readonly reportError: (error: unknown, context: string) => void;
}

export class ChannelAdapterManager {
    private readonly telegramAdapters = new Map<
        string,
        { readonly token: string; readonly adapter: TelegramBotAdapter; pollingStarted: boolean }
    >();
    private readonly matrixAdapters = new Map<
        string,
        { readonly key: string; readonly adapter: MatrixAdapter }
    >();
    private readonly onebotAdapters = new Map<
        string,
        { readonly key: string; readonly adapter: OneBotAdapter }
    >();
    private readonly stoppingAdapters = new Map<string, Promise<void>>();
    private readonly botGen = new Map<string, number>();

    constructor(private readonly host: ChannelAdapterHost) {}

    getMatrixAdapter(botId: string): MatrixAdapter | undefined {
        return this.matrixAdapters.get(botId)?.adapter;
    }

    getOneBotAdapter(botId: string): OneBotAdapter | undefined {
        return this.onebotAdapters.get(botId)?.adapter;
    }

    tryTelegramAdapter(bot: BotRecord): TelegramBotAdapter | undefined {
        const token = resolveTelegramToken(bot.config);
        return token ? this.getOrCreateTelegramAdapter(bot, token) : undefined;
    }

    requireTelegramAdapter(bot: BotRecord): TelegramBotAdapter {
        const adapter = this.tryTelegramAdapter(bot);
        if (!adapter) throw new Error(`Telegram bot "${bot.id}" is missing token`);
        return adapter;
    }

    async requireMatrixAdapter(bot: BotRecord): Promise<MatrixAdapter> {
        const cfg = resolveMatrixConfig(bot.config);
        if (!cfg) throw new Error(`Matrix bot "${bot.id}" is missing credentials`);
        await assertSafeUrl(cfg.homeserverUrl);
        const adapter = this.getOrCreateMatrixAdapter(bot);
        if (!adapter) throw new Error(`Matrix bot "${bot.id}" is missing credentials`);
        return adapter;
    }

    getOrCreateTelegramAdapter(bot: BotRecord, token: string): TelegramBotAdapter {
        if (this.host.isClosed()) throw new Error("Channel domain is closed");
        const existing = this.telegramAdapters.get(bot.id);
        if (existing && existing.token === token) return existing.adapter;
        if (existing) this.stopAdapterAsync(bot.id, this.telegramAdapters, "telegram");
        const adapter = this.host.createTelegramAdapter(bot, token);
        this.telegramAdapters.set(bot.id, { token, adapter, pollingStarted: false });
        return adapter;
    }

    getOrCreateMatrixAdapter(bot: BotRecord): MatrixAdapter | undefined {
        if (this.host.isClosed()) return undefined;
        const cfg = resolveMatrixConfig(bot.config);
        if (!cfg) return undefined;
        const key = `${cfg.homeserverUrl}|${cfg.accessToken}|${cfg.userId ?? ""}`;
        const existing = this.matrixAdapters.get(bot.id);
        if (existing && existing.key === key) return existing.adapter;
        if (existing) this.stopAdapterAsync(bot.id, this.matrixAdapters, "matrix");
        const savedCursor = this.host.botPersistence?.getSyncCursor(bot.id, "matrix_next_batch");
        const adapter = new MatrixAdapter({
            botId: bot.id,
            homeserverUrl: cfg.homeserverUrl,
            accessToken: cfg.accessToken,
            ...(cfg.userId ? { userId: cfg.userId } : {}),
            ...(cfg.deviceId ? { deviceId: cfg.deviceId } : {}),
            ...(this.host.cryptoStoreDir ? { cryptoStoreDir: this.host.cryptoStoreDir } : {}),
            ...(savedCursor?.cursorValue ? { initialSince: savedCursor.cursorValue } : {}),
            fetchImpl: this.host.fetchImpl,
            now: this.host.nowFn,
            isAllowedVerifier: (userId) => {
                const latest = this.host.getBot(bot.id);
                return Boolean(latest && this.host.isEffectiveOwner(latest, userId));
            },
            onInbound: (env) => this.forwardEnvelopeInbound(bot.id, env),
            onSyncCursor: (nextBatch) => {
                this.host.botPersistence?.setSyncCursor(bot.id, "matrix_next_batch", nextBatch);
            },
            onError: (err, ctx) => this.host.reportError(err, ctx),
        });
        this.matrixAdapters.set(bot.id, { key, adapter });
        return adapter;
    }

    getOrCreateOneBotAdapter(bot: BotRecord): OneBotAdapter {
        const cfg = resolveOneBotConfig(bot.config);
        const key = `${cfg.mode}|${cfg.wsUrl ?? ""}|${cfg.accessToken ?? ""}|${cfg.selfId ?? ""}|${cfg.allowPrivateNetwork ? "1" : "0"}`;
        const existing = this.onebotAdapters.get(bot.id);
        if (existing && existing.key === key) return existing.adapter;
        if (existing) this.stopAdapterAsync(bot.id, this.onebotAdapters, "onebot");
        const adapter = new OneBotAdapter({
            botId: bot.id,
            mode: cfg.mode,
            ...(cfg.wsUrl ? { wsUrl: cfg.wsUrl } : {}),
            ...(cfg.accessToken ? { accessToken: cfg.accessToken } : {}),
            ...(cfg.selfId ? { selfId: cfg.selfId } : {}),
            connectForwardWs: (url, headers) =>
                connectOneBotForwardWs(url, headers, 15_000, cfg.allowPrivateNetwork === true),
            now: this.host.nowFn,
            onInbound: (env) => this.forwardEnvelopeInbound(bot.id, env),
            onPlatformEvent: (ev) => this.host.onOneBotPlatformEvent(ev),
            onError: (err, ctx) => this.host.reportError(err, ctx),
        });
        this.onebotAdapters.set(bot.id, { key, adapter });
        return adapter;
    }

    async sendViaChannelAdapter(bot: BotRecord, payload: OutboundPayload) {
        return bot.platform === "matrix"
            ? (await this.requireMatrixAdapter(bot)).send(payload)
            : this.getOrCreateOneBotAdapter(bot).send(payload);
    }

    reconcileBot(bot: BotRecord): void {
        if (bot.platform === "telegram") {
            this.reconcileTelegramBot(bot);
        } else if (bot.platform === "matrix") {
            const cfg = resolveMatrixConfig(bot.config);
            if (!bot.enabled || !cfg) {
                this.stopAdapterAsync(bot.id, this.matrixAdapters, "matrix");
                return;
            }
            this.scheduleAdapterStart(bot.id, `matrix:start:${bot.id}`, async (latest) => {
                await assertSafeUrl(cfg.homeserverUrl);
                await this.getOrCreateMatrixAdapter(latest)?.start();
            });
        } else if (bot.platform === "onebot") {
            if (!bot.enabled) {
                this.stopAdapterAsync(bot.id, this.onebotAdapters, "onebot");
                return;
            }
            this.scheduleAdapterStart(bot.id, `onebot:start:${bot.id}`, async (latest) => {
                await this.getOrCreateOneBotAdapter(latest).start();
            });
        }
    }

    stopBot(botId: string): void {
        this.stopAdapterAsync(botId, this.telegramAdapters, "telegram");
        this.stopAdapterAsync(botId, this.matrixAdapters, "matrix");
        this.stopAdapterAsync(botId, this.onebotAdapters, "onebot");
    }

    async closeAll(): Promise<void> {
        const maps = [this.telegramAdapters, this.matrixAdapters, this.onebotAdapters] as const;
        const stops: Promise<void>[] = [...this.stoppingAdapters.values()];
        for (const m of maps) {
            for (const [id, e] of m) {
                this.bumpBotGen(id);
                stops.push(e.adapter.stop());
            }
            m.clear();
        }
        this.stoppingAdapters.clear();
        await Promise.allSettled(stops);
    }

    private async forwardEnvelopeInbound(botId: string, env: InboundEnvelope): Promise<void> {
        if (this.host.isClosed()) return;
        const latest = this.host.getBot(botId);
        if (latest?.enabled) await this.host.onEnvelopeInbound(latest, env);
    }

    private bumpBotGen(botId: string): number {
        const next = (this.botGen.get(botId) ?? 0) + 1;
        this.botGen.set(botId, next);
        return next;
    }

    private stopAdapterAsync(
        botId: string,
        adapters: Map<string, { readonly adapter: { readonly stop: () => Promise<void> } }>,
        label: string,
    ): void {
        this.bumpBotGen(botId);
        const entry = adapters.get(botId);
        if (!entry) return;
        adapters.delete(botId);
        const prev = this.stoppingAdapters.get(botId) ?? Promise.resolve();
        const stopPromise = prev
            .then(() => entry.adapter.stop())
            .catch((err) => this.host.reportError(err, `${label}:stop:${botId}`))
            .finally(() => {
                if (this.stoppingAdapters.get(botId) === stopPromise) {
                    this.stoppingAdapters.delete(botId);
                }
            });
        this.stoppingAdapters.set(botId, stopPromise);
    }

    private scheduleAdapterStart(
        botId: string,
        label: string,
        startFn: (latest: BotRecord) => Promise<void>,
    ): void {
        if (!this.host.isStarted() || this.host.isClosed()) return;
        const gen = this.bumpBotGen(botId);
        const pendingStop = this.stoppingAdapters.get(botId) ?? Promise.resolve();
        this.host.fireAsync(async () => {
            await pendingStop;
            if (this.host.isClosed() || !this.host.isStarted() || this.botGen.get(botId) !== gen) {
                return;
            }
            const latest = this.host.getBot(botId);
            if (!latest?.enabled || this.botGen.get(botId) !== gen) return;
            await startFn(latest);
        }, label);
    }

    private pollingToken(bot: BotRecord): string | undefined {
        return bot.enabled &&
            bot.platform === "telegram" &&
            bot.config.mode !== "webhook" &&
            bot.config.polling !== false
            ? resolveTelegramToken(bot.config)
            : undefined;
    }

    private reconcileTelegramBot(bot: BotRecord): void {
        const token = resolveTelegramToken(bot.config);
        const pollToken = this.pollingToken(bot);
        const existing = this.telegramAdapters.get(bot.id);
        if (
            !bot.enabled ||
            !token ||
            (existing && existing.token !== token) ||
            (existing?.pollingStarted && !pollToken)
        ) {
            this.stopAdapterAsync(bot.id, this.telegramAdapters, "telegram");
        }
        if (!this.host.isStarted() || this.host.isClosed()) return;
        if (!pollToken && bot.enabled && token) {
            const adapter = this.getOrCreateTelegramAdapter(bot, token);
            if (adapter.getBotUsername) {
                this.host.fireAsync(() => adapter.getBotUsername!(), `telegram:getMe:${bot.id}`);
            }
            if (adapter.setMyCommands) {
                this.host.fireAsync(
                    () => adapter.setMyCommands!(BOT_SLASH_COMMANDS),
                    `telegram:setMyCommands:${bot.id}`,
                );
            }
            return;
        }
        if (!pollToken) return;

        const launch = (target: BotRecord): void => {
            const t = this.pollingToken(target);
            if (this.host.isClosed() || !this.host.isStarted() || !t) return;
            this.getOrCreateTelegramAdapter(target, t);
            const entry = this.telegramAdapters.get(target.id);
            if (!entry || entry.pollingStarted || !entry.adapter.startPolling) return;
            entry.pollingStarted = true;
            if (entry.adapter.setMyCommands) {
                this.host.fireAsync(
                    () => entry.adapter.setMyCommands!(BOT_SLASH_COMMANDS),
                    `telegram:setMyCommands:${target.id}`,
                );
            }
            const onFail = (error: unknown): void => {
                entry.pollingStarted = false;
                this.host.reportError(error, `telegram:start:${target.id}`);
                if (this.telegramAdapters.get(target.id) === entry) {
                    this.stopAdapterAsync(target.id, this.telegramAdapters, "telegram");
                }
            };
            try {
                const res = entry.adapter.startPolling(async (msg) => {
                    if (this.host.isClosed()) return;
                    const latest = this.host.getBot(target.id);
                    if (latest?.enabled) await this.host.onTelegramInbound(latest, msg);
                });
                if (res && typeof (res as PromiseLike<unknown>).then === "function") {
                    void Promise.resolve(res)
                        .then(() => {
                            entry.pollingStarted = false;
                        })
                        .catch(onFail);
                }
            } catch (error) {
                onFail(error);
            }
        };

        const pendingStop = this.stoppingAdapters.get(bot.id);
        if (!pendingStop) {
            launch(bot);
            return;
        }
        const gen = this.bumpBotGen(bot.id);
        void pendingStop.finally(() => {
            if (this.botGen.get(bot.id) !== gen) return;
            const latest = this.host.getBot(bot.id);
            if (latest) launch(latest);
        });
    }
}
