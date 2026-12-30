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

export function isModelHidden(map: HiddenModelsMap, driverId: string, modelId: string): boolean {
    const list = map[driverId];
    return list !== undefined && list.includes(modelId);
}

function writeHiddenModelsMap(next: Record<string, string[]>): void {
    try {
        if (typeof globalThis.localStorage !== "undefined") {
            globalThis.localStorage.setItem(HIDDEN_MODELS_STORAGE_KEY, JSON.stringify(next));
        }
    } catch {
        // Ignore restricted storage environments
    }
    for (const fn of listeners) fn();
}

export function hideModel(driverId: string, modelId: string): void {
    const cur = loadHiddenModelsMap();
    const list = [...(cur[driverId] ?? [])];
    if (list.includes(modelId)) return;
    list.push(modelId);
    writeHiddenModelsMap({ ...(cur as Record<string, string[]>), [driverId]: list });
}

export function unhideModel(driverId: string, modelId?: string): void {
    const cur = loadHiddenModelsMap();
    const next: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(cur)) {
        if (k !== driverId) {
            next[k] = [...v];
        } else if (modelId) {
            const rem = v.filter((id) => id !== modelId);
            if (rem.length) next[k] = rem;
        }
    }
    writeHiddenModelsMap(next);
}

export function subscribeHiddenModels(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
