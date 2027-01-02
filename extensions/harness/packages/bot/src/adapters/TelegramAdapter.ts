import { createHash } from "node:crypto";

import type { AdapterCapabilities } from "./ChannelAdapter.js";

export const TELEGRAM_CAPABILITIES: AdapterCapabilities = Object.freeze({
    supportsTopics: true,
    supportsStreamingEdit: true,
    supportsButtons: true,
    supportsReactions: true,
    supportsAttachments: true,
    supportsTyping: true,
    typingIntervalMs: 4_000,
    maxMessageLength: 4_096,
    formatMode: "telegram_html",
});

// TG-1: Global serialized single-poller lock keyed by token digest to prevent 409 Conflict across instances
const pollerLockTails = new Map<string, Promise<void>>();

function tokenDigest(token: string): string {
    return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

/**
 * TG-1: Synchronously reserve a serialized lock per token digest so concurrent pollers
 * never race or trigger Telegram 409 Conflict.
 */
export async function acquireTelegramPollerLock(token: string): Promise<() => void> {
    const digest = tokenDigest(token);
    const prev = pollerLockTails.get(digest) ?? Promise.resolve();
    let releaseFn!: () => void;
    const next = new Promise<void>((resolve) => {
        releaseFn = resolve;
    });
    const chained = prev.then(() => next);
    pollerLockTails.set(digest, chained);
    await prev.catch(() => undefined);
    return () => {
        releaseFn();
        if (pollerLockTails.get(digest) === chained) {
            pollerLockTails.delete(digest);
        }
    };
}
