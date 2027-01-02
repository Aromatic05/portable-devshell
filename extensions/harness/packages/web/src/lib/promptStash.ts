export const PROMPT_STASH_MAX_ENTRIES = 20;

export interface PromptStashEntry {
    readonly id: string;
    readonly text: string;
    readonly createdAt: string;
}

export function stashStorageKey(projectId?: string): string {
    return `harness:prompt-stash:v1:${projectId || "global"}`;
}

function getStorage(): Storage | undefined {
    try {
        return typeof window !== "undefined" ? window.localStorage : undefined;
    } catch {
        return undefined;
    }
}

function writeEntries(projectId: string | undefined, entries: readonly PromptStashEntry[]): void {
    const storage = getStorage();
    if (!storage) return;
    const key = stashStorageKey(projectId);
    if (entries.length === 0) {
        try {
            storage.removeItem(key);
        } catch {
            // Ignore private-mode or storage errors
        }
        return;
    }
    for (let limit = entries.length; limit >= 1; limit = Math.floor(limit / 2)) {
        try {
            storage.setItem(key, JSON.stringify(entries.slice(0, limit)));
            return;
        } catch {
            if (limit === 1) return;
        }
    }
}

export function readPromptStash(projectId?: string): readonly PromptStashEntry[] {
    const storage = getStorage();
    if (!storage) return [];
    try {
        const raw = storage.getItem(stashStorageKey(projectId));
        if (!raw) return [];
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter(
                (item): item is PromptStashEntry =>
                    typeof item === "object" &&
                    item !== null &&
                    typeof (item as Record<string, unknown>).id === "string" &&
                    typeof (item as Record<string, unknown>).text === "string" &&
                    typeof (item as Record<string, unknown>).createdAt === "string",
            )
            .slice(0, PROMPT_STASH_MAX_ENTRIES);
    } catch {
        return [];
    }
}

export function pushPromptStash(
    projectId: string | undefined,
    text: string,
    nowIso = new Date().toISOString(),
): readonly PromptStashEntry[] {
    const trimmed = text.trim();
    if (!trimmed) return readPromptStash(projectId);
    const current = readPromptStash(projectId);
    const entry: PromptStashEntry = {
        id: `st_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        text: trimmed,
        createdAt: nowIso,
    };
    const next = [entry, ...current].slice(0, PROMPT_STASH_MAX_ENTRIES);
    writeEntries(projectId, next);
    return next;
}

export function removePromptStash(
    projectId: string | undefined,
    id: string,
): readonly PromptStashEntry[] {
    const next = readPromptStash(projectId).filter((e) => e.id !== id);
    writeEntries(projectId, next);
    return next;
}
