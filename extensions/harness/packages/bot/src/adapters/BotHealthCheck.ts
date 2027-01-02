import type { BotRecord, BotTestResult } from "@portable-devshell/harness-contracts";

import { resolveMatrixConfig, resolveOneBotConfig } from "./PlatformConfig.js";
import {
    readConfigStr,
    resolveTelegramToken,
    resolveWebhookSecret,
    type ChannelFetchLike,
} from "./TelegramTransport.js";

export interface BotHealthCheckDeps {
    readonly fetchImpl: ChannelFetchLike;
    readonly assertSafeUrl: (raw: string) => Promise<{ readonly url: URL }>;
    readonly getMatrixWhoami?: (
        bot: BotRecord,
        signal: AbortSignal,
    ) => Promise<{ readonly userId: string }>;
    readonly isOneBotConnected?: (botId: string) => boolean;
    readonly timeoutMs: number;
}

const errorMessage = (err: unknown): string =>
    err instanceof Error ? err.message : String(err ?? "Unknown error");

export async function testBotConnection(
    bot: BotRecord,
    deps: BotHealthCheckDeps,
    signal?: AbortSignal,
): Promise<BotTestResult> {
    const timeoutMs =
        Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : 10_000;
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;

    if (bot.platform === "telegram") {
        const token = resolveTelegramToken(bot.config);
        if (!token) {
            return {
                botId: bot.id,
                ok: false,
                detail: "Missing Telegram bot token",
                status: "missing_token",
            };
        }
        const rawApiBase =
            readConfigStr(bot.config, ["apiBaseUrl", "apiRoot"]) || "https://api.telegram.org";
        let parsedBase: URL;
        try {
            parsedBase = (await deps.assertSafeUrl(rawApiBase)).url;
        } catch (error) {
            return {
                botId: bot.id,
                ok: false,
                detail: errorMessage(error),
                status: "invalid_url",
            };
        }
        const baseStr = parsedBase.toString().replace(/\/+$/u, "");
        try {
            const res = await deps.fetchImpl(`${baseStr}/bot${encodeURIComponent(token)}/getMe`, {
                method: "GET",
                redirect: "manual",
                signal: combinedSignal,
            });
            if (res.status >= 300 && res.status < 400) {
                return {
                    botId: bot.id,
                    ok: false,
                    detail: `Telegram API returned redirect HTTP ${res.status} (redirects are blocked)`,
                    status: `http_${res.status}`,
                };
            }
            const body = (await res.json().catch(() => undefined)) as
                | {
                      readonly ok?: boolean;
                      readonly description?: string;
                      readonly result?: {
                          readonly id?: number;
                          readonly username?: string;
                          readonly first_name?: string;
                      };
                  }
                | undefined;
            if (res.ok && body?.ok) {
                const label = body.result?.username
                    ? `@${body.result.username}`
                    : (body.result?.first_name ?? String(body.result?.id ?? "ok"));
                return {
                    botId: bot.id,
                    ok: true,
                    detail: `Connected to Telegram bot ${label}`,
                    status: "connected",
                };
            }
            return {
                botId: bot.id,
                ok: false,
                detail: body?.description || `Telegram API returned HTTP ${res.status}`,
                status: `http_${res.status}`,
            };
        } catch (error) {
            return {
                botId: bot.id,
                ok: false,
                detail: errorMessage(error),
                status: "error",
            };
        }
    }

    if (bot.platform === "matrix") {
        const cfg = resolveMatrixConfig(bot.config);
        if (!cfg) {
            return {
                botId: bot.id,
                ok: false,
                detail: "Missing Matrix homeserverUrl or accessToken",
                status: "unconfigured",
            };
        }
        try {
            await deps.assertSafeUrl(cfg.homeserverUrl);
            if (!deps.getMatrixWhoami) {
                throw new Error("Matrix health check is not configured");
            }
            const who = await deps.getMatrixWhoami(bot, combinedSignal);
            return {
                botId: bot.id,
                ok: true,
                detail: `Connected as ${who.userId}`,
                status: "ok",
            };
        } catch (error) {
            return {
                botId: bot.id,
                ok: false,
                detail: errorMessage(error),
                status: "error",
            };
        }
    }

    if (bot.platform === "onebot") {
        const cfg = resolveOneBotConfig(bot.config);
        const connected = deps.isOneBotConnected?.(bot.id) ?? false;
        return {
            botId: bot.id,
            ok: connected || cfg.mode === "reverse_ws",
            detail: connected
                ? `OneBot ${cfg.mode} connected`
                : cfg.mode === "reverse_ws"
                  ? `Waiting for OneBot reverse WS at /api/ws/onebot/${bot.id}`
                  : `OneBot forward WS disconnected (${cfg.wsUrl ?? "missing wsUrl"})`,
            status: connected ? "ok" : cfg.mode === "reverse_ws" ? "waiting" : "disconnected",
        };
    }

    const url = readConfigStr(bot.config, ["webhookUrl", "outboundUrl", "url"]);
    if (!url) {
        return {
            botId: bot.id,
            ok: false,
            detail: "Missing webhookUrl in bot config",
            status: "missing_url",
        };
    }
    let safeUrl: URL;
    try {
        safeUrl = (await deps.assertSafeUrl(url)).url;
    } catch (error) {
        return {
            botId: bot.id,
            ok: false,
            detail: errorMessage(error),
            status: "invalid_url",
        };
    }

    const secret = resolveWebhookSecret(bot.config);
    try {
        const res = await deps.fetchImpl(safeUrl.toString(), {
            method: "HEAD",
            redirect: "manual",
            headers: secret ? { "x-webhook-secret": secret } : {},
            signal: combinedSignal,
        });
        if (res.status >= 300 && res.status < 400) {
            return {
                botId: bot.id,
                ok: false,
                detail: `Webhook endpoint returned redirect HTTP ${res.status} (redirects are blocked)`,
                status: String(res.status),
            };
        }
        const reachable = res.ok || res.status === 405;
        return {
            botId: bot.id,
            ok: reachable,
            detail: reachable
                ? `Webhook endpoint reachable (HTTP ${res.status})`
                : `Webhook endpoint responded with HTTP ${res.status}`,
            status: String(res.status),
        };
    } catch (error) {
        return {
            botId: bot.id,
            ok: false,
            detail: errorMessage(error),
            status: "unreachable",
        };
    }
}
