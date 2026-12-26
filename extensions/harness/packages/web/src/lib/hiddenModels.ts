const HIDDEN_MODELS_STORAGE_KEY = "devshell.harness.hiddenModels.v1";

export type HiddenModelsMap = Readonly<Record<string, readonly string[]>>;

const listeners = new Set<() => void>();

export function loadHiddenModelsMap(): HiddenModelsMap {
    try {
        if (typeof globalThis.localStorage === "undefined") {
            return {};
        }
        const raw = globalThis.localStorage.getItem(HIDDEN_MODELS_STORAGE_KEY);
        if (raw === null || raw.length === 0) {
            return {};
        }
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return {};
        }
        const result: Record<string, string[]> = {};
        for (const [driverId, list] of Object.entries(parsed as Record<string, unknown>)) {
            if (Array.isArray(list)) {
                const cleaned = list.filter(
                    (entry): entry is string => typeof entry === "string" && entry.length > 0,
                );
                if (cleaned.length > 0) {
                    result[driverId] = cleaned;
                }
            }
        }
        return result;
    } catch {
        return {};
    }
}

export function saveHiddenModelsMap(next: HiddenModelsMap): void {
    try {
        if (typeof globalThis.localStorage === "undefined") {
            return;
        }
        globalThis.localStorage.setItem(HIDDEN_MODELS_STORAGE_KEY, JSON.stringify(next));
    } catch {
        // Ignore storage quota or restricted-mode errors
    }
    for (const listener of listeners) {
        listener();
    }
}

export function toggleHiddenModel(driverId: string, modelId: string): HiddenModelsMap {
    const current = loadHiddenModelsMap();
    const existing = current[driverId] ?? [];
    const nextForDriver = existing.includes(modelId)
        ? existing.filter((id) => id !== modelId)
        : [...existing, modelId];
    const next: Record<string, readonly string[]> = { ...current };
    if (nextForDriver.length === 0) {
        delete next[driverId];
    } else {
        next[driverId] = nextForDriver;
    }
    saveHiddenModelsMap(next);
    return next;
}

export function isModelHidden(map: HiddenModelsMap, driverId: string, modelId: string): boolean {
    const list = map[driverId];
    return list !== undefined && list.includes(modelId);
}

export function subscribeHiddenModels(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
