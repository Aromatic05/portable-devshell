const DRAFT_PREFIX = "devshell.harness.draft.";
const PINNED_THREADS_KEY = "devshell.harness.pinnedThreads";

export function loadThreadDraft(key: string): string {
    try {
        return globalThis.localStorage?.getItem(`${DRAFT_PREFIX}${key}`) ?? "";
    } catch {
        return "";
    }
}

export function saveThreadDraft(key: string, value: string): void {
    try {
        if (value.length === 0) {
            globalThis.localStorage?.removeItem(`${DRAFT_PREFIX}${key}`);
        } else {
            globalThis.localStorage?.setItem(`${DRAFT_PREFIX}${key}`, value);
        }
    } catch {
        // Ignore storage quota / restriction errors
    }
}

export function loadPinnedThreadIds(): string[] {
    try {
        const raw = globalThis.localStorage?.getItem(PINNED_THREADS_KEY);
        if (raw === null || raw.length === 0) {
            return [];
        }
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
            return [];
        }
        return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
    } catch {
        return [];
    }
}

export function savePinnedThreadIds(ids: readonly string[]): void {
    try {
        globalThis.localStorage?.setItem(PINNED_THREADS_KEY, JSON.stringify(ids));
    } catch {
        // Ignore storage errors
    }
}
