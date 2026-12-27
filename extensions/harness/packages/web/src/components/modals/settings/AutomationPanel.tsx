import type { HarnessClientState } from "@portable-devshell/harness-client-runtime";
import { useI18n } from "../../../lib/i18n.js";
import * as Ic from "../../ui/Icons.js";
import { Btn, Dot, Tag } from "../../ui/Primitives.js";

export function AutomationPanel(p: {
    channels: HarnessClientState["channels"];
    onOpenBotsView?: () => void;
}) {
    const { t } = useI18n();
    return (
        <div className="settings-stack">
            {p.onOpenBotsView && (
                <div className="settings-bots-banner" data-testid="settings-bots-banner">
                    <div className="settings-bots-banner-copy">
                        <div className="settings-bots-banner-title">
                            <Ic.BotIcon size={14} />
                            <span>{t("Messaging Bots & Webhooks")}</span>
                        </div>
                        <div className="settings-bots-banner-desc">
                            {t(
                                "Configure Bot Sessions, triggers, Telegram, Feishu, Discord, and webhook channels in the dedicated Bots view.",
                            )}
                        </div>
                    </div>
                    <Btn variant="primary" onClick={p.onOpenBotsView}>
                        {t("Manage Bots →")}
                    </Btn>
                </div>
            )}
            <section id="global-bot-channels" className="settings-group">
                <div className="settings-card-row">
                    <div>
                        <h3 className="settings-section-title">{t("Bot Channels")}</h3>
                        <div className="settings-section-sub">
                            {t("Connected IM adapters and outbound webhook channels ({count}).", {
                                count: p.channels.length,
                            })}
                        </div>
                    </div>
                    {p.onOpenBotsView && (
                        <Btn icon={<Ic.BotIcon size={12} />} onClick={p.onOpenBotsView}>
                            {t("Open Bots Manager")} <Ic.ArrowUpRightIcon size={12} />
                        </Btn>
                    )}
                </div>
                {!p.channels.length ? (
                    <div className="settings-card settings-muted">
                        {t("No IM or webhook channels configured.")}
                    </div>
                ) : (
                    <div className="settings-list">
                        {p.channels.map((ch) => (
                            <div key={ch.id} className="settings-card">
                                <div className="settings-card-row">
                                    <div className="settings-card-left">
                                        <Dot status={ch.connected ? "completed" : "idle"} />
                                        <span className="settings-card-name">{ch.name}</span>
                                        <Tag mono>{ch.kind}</Tag>
                                    </div>
                                    <Tag variant={ch.connected ? "emerald" : "neutral"}>
                                        {t(ch.connected ? "Connected" : "Idle")}
                                    </Tag>
                                </div>
                                {ch.detail && <div className="settings-muted">{ch.detail}</div>}
                            </div>
                        ))}
                    </div>
                )}
            </section>
        </div>
    );
}
