import type {
    BotPrincipalCapabilities,
    BotPrincipalRole,
    TurnOrigin,
} from "@portable-devshell/harness-contracts";

export type BotQueueMode = "steer" | "interrupt" | "followup" | "collect";
export type QueueDropPolicy = "drop_oldest" | "drop_newest";

export interface QueuePolicyConfig {
    readonly defaultMode: BotQueueMode;
    readonly maxPendingPerSession: number;
    readonly dropPolicy: QueueDropPolicy;
}

export interface IncomingQueueRequest {
    readonly requestedMode?: BotQueueMode;
    readonly senderId: string;
    readonly senderRole: BotPrincipalRole;
    readonly senderCapabilities?: BotPrincipalCapabilities;
    readonly origin: TurnOrigin;
    readonly hasActiveTurn?: boolean;
    readonly activeTurnOrigin?: TurnOrigin;
    readonly currentPendingCount: number;
}

export type QueueResolution =
    | { readonly action: "steer" }
    | { readonly action: "interrupt_and_send" }
    | { readonly action: "followup" }
    | { readonly action: "collect" }
    | { readonly action: "drop_newest"; readonly reason: string }
    | { readonly action: "drop_oldest_then_enqueue"; readonly dropCount: number };

export const DEFAULT_QUEUE_POLICY: QueuePolicyConfig = Object.freeze({
    defaultMode: "followup",
    maxPendingPerSession: 20,
    dropPolicy: "drop_oldest",
});

function isSameBindingTarget(a?: TurnOrigin, b?: TurnOrigin): boolean {
    if (!a || !b) return false;
    return (
        a.botId === b.botId &&
        a.bindingId === b.bindingId &&
        (a.topicId ?? "") === (b.topicId ?? "")
    );
}

function isSameOrigin(a?: TurnOrigin, b?: TurnOrigin): boolean {
    if (!isSameBindingTarget(a, b)) return false;
    if (!a?.senderId?.trim() || !b?.senderId?.trim()) return false;
    return a.senderId === b.senderId;
}

function canPreemptActiveTurn(
    senderRole: BotPrincipalRole,
    senderCapabilities: BotPrincipalCapabilities | undefined,
    incomingOrigin: TurnOrigin,
    activeOrigin?: TurnOrigin,
): boolean {
    if (activeOrigin && isSameOrigin(incomingOrigin, activeOrigin)) return true;
    if (senderRole === "owner") return true;
    if (senderRole === "trusted" && senderCapabilities?.stopOthers) return true;
    return false;
}

/**
 * Resolve how an incoming message interacts with a busy session:
 * - `steer` ONLY merges into an active turn when both messages belong to the SAME binding+topic
 *   (and sender has authority), so multi-binding/multi-group sessions never mix replies across chats.
 * - `interrupt` allows owner / stopOthers to abort an active turn and start a fresh turn with the new origin.
 * - Enforces queue capacity cap with `drop_oldest` or `drop_newest`.
 */
export function resolveQueueAction(
    req: IncomingQueueRequest,
    config: QueuePolicyConfig = DEFAULT_QUEUE_POLICY,
): QueueResolution {
    const desired = req.requestedMode ?? config.defaultMode;
    const hasActive = Boolean(req.hasActiveTurn || req.activeTurnOrigin !== undefined);

    if (hasActive && (desired === "steer" || desired === "interrupt")) {
        const canPreempt = canPreemptActiveTurn(
            req.senderRole,
            req.senderCapabilities,
            req.origin,
            req.activeTurnOrigin,
        );
        if (canPreempt) {
            if (desired === "interrupt") return { action: "interrupt_and_send" };
            // Never steer across two different bindings/chats: downgrade to independent followup
            // so origin.bindingId and reply routing remain strictly isolated per turn.
            if (isSameBindingTarget(req.origin, req.activeTurnOrigin)) {
                return { action: "steer" };
            }
        }
        return enforceCap(req.currentPendingCount, config, "followup");
    }

    if (desired === "collect") {
        // Only collect within the same origin; cross-origin stays independent followup
        const mode = isSameOrigin(req.origin, req.activeTurnOrigin) ? "collect" : "followup";
        return enforceCap(req.currentPendingCount, config, mode);
    }

    return enforceCap(req.currentPendingCount, config, "followup");
}

function enforceCap(
    currentPending: number,
    config: QueuePolicyConfig,
    fallback: "followup" | "collect",
): QueueResolution {
    if (currentPending < config.maxPendingPerSession) {
        return { action: fallback };
    }
    if (config.dropPolicy === "drop_newest") {
        return {
            action: "drop_newest",
            reason: `Queue cap (${config.maxPendingPerSession}) reached`,
        };
    }
    return {
        action: "drop_oldest_then_enqueue",
        dropCount: currentPending - config.maxPendingPerSession + 1,
    };
}
