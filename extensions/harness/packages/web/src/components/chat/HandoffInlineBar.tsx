import { selectThreadContext } from "@portable-devshell/harness-client-runtime";
import type { DriverInstanceConfig, DriverKind } from "@portable-devshell/harness-contracts";

import {
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { formatShortModelLabel } from "../../lib/format.js";
import styles from "../../styles/Chat.module.css";
import { ArrowLeftRightIcon, ProviderGlyph, XIcon } from "../ui/Icons.js";

function HandoffEndpoint({
    driverConfig,
    kind,
    model,
    fallbackId,
}: {
    readonly driverConfig?: DriverInstanceConfig;
    readonly kind: DriverKind;
    readonly model?: string;
    readonly fallbackId?: string;
}) {
    return (
        <span className={styles.handoffEndpoint}>
            <ProviderGlyph
                driver={kind}
                driverConfig={driverConfig}
                hint={driverConfig ? undefined : fallbackId}
                size={14}
            />
            <span>{formatShortModelLabel(driverConfig, model, kind)}</span>
        </span>
    );
}

export interface HandoffInlineBarProps {
    readonly sessionId: string;
    readonly threadId: string;
    readonly mode?: "switch" | "cache_expired";
}

export function HandoffInlineBar({ sessionId, threadId, mode = "switch" }: HandoffInlineBarProps) {
    const { client } = useHarnessClient();
    const { pendingSwitch, thread, threadContext, drivers, autoHandoff, minTokens } =
        useHarnessSelector(
            (st) => ({
                pendingSwitch: st.server.sessions[sessionId]?.pendingSwitch,
                thread: st.server.threads[threadId],
                threadContext: selectThreadContext(st, threadId),
                drivers: st.server.drivers,
                autoHandoff: st.server.settings.autoHandoffOnCacheExpiry,
                minTokens: st.server.settings.handoffMinTokens,
            }),
            (a, b) =>
                a.pendingSwitch === b.pendingSwitch &&
                a.thread === b.thread &&
                a.threadContext === b.threadContext &&
                a.drivers === b.drivers &&
                a.autoHandoff === b.autoHandoff &&
                a.minTokens === b.minTokens,
        );
    const { locale, t } = useI18n();
    const runAction = useRunAction();

    if (!thread) return null;
    const isCache = mode === "cache_expired";
    if (isCache) {
        if (pendingSwitch || thread.status === "running" || !autoHandoff) return null;
        const expiresMs = threadContext?.cacheExpiresAt
            ? Date.parse(threadContext.cacheExpiresAt)
            : Number.NaN;
        if (
            !Number.isFinite(expiresMs) ||
            expiresMs > Date.now() ||
            (threadContext?.inputTokens ?? 0) < (minTokens ?? 40_000)
        )
            return null;
    } else if (!pendingSwitch) {
        return null;
    }

    const fromDriver = drivers[thread.driverInstanceId];
    const toDriver = isCache ? fromDriver : drivers[pendingSwitch!.targetDriverInstanceId];
    const toKind: DriverKind = toDriver?.kind ?? thread.driverKind;
    const toModel = isCache ? thread.model : (pendingSwitch!.targetModel ?? toDriver?.defaultModel);
    const toFallback = isCache ? thread.driverInstanceId : pendingSwitch!.targetDriverInstanceId;
    const label = isCache
        ? locale === "zh"
            ? "缓存已过期 · 上下文交接待处理"
            : "Cache expired · Context handoff pending"
        : t("Provider switched · Context handoff pending");

    return (
        <div className={styles.handoffInlineWrap} data-testid="handoff-pending-row" role="status">
            <div className={styles.handoffInlineBar}>
                <div className={styles.handoffInlineRow}>
                    <ArrowLeftRightIcon size={14} className={styles.handoffInlineIcon} />
                    <span className={styles.handoffInlineLabel}>{label}</span>
                    <span className={styles.handoffRoute}>
                        <HandoffEndpoint
                            driverConfig={fromDriver}
                            kind={thread.driverKind}
                            model={thread.model}
                            fallbackId={thread.driverInstanceId}
                        />
                        <span className={styles.handoffArrow} aria-hidden="true">
                            →
                        </span>
                        <HandoffEndpoint
                            driverConfig={toDriver}
                            kind={toKind}
                            model={toModel}
                            fallbackId={toFallback}
                        />
                    </span>
                </div>
                {!isCache && (
                    <button
                        type="button"
                        className={styles.handoffCancelBtn}
                        data-testid="handoff-cancel-btn"
                        aria-label={t("Cancel switch")}
                        title={t("Cancel switch")}
                        onClick={() =>
                            void runAction(() => client.sessions.cancelPendingSwitch({ sessionId }))
                        }
                    >
                        <XIcon size={12} />
                    </button>
                )}
            </div>
        </div>
    );
}
