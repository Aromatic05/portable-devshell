import type {
    ConfigInstancePatch,
    ConfigView,
    ConfigMcpPatch,
    JsonValue,
} from "@portable-devshell/shared";

export type McpModelOutputBudget = NonNullable<ConfigMcpPatch["modelOutput"]>;

const nullableInstancePatchFields = [
    "alerts",
    "approvalPolicy",
    "container",
    "description",
    "dockerBinary",
    "env",
    "execution",
    "logs",
    "podmanBinary",
    "ssh",
    "tags",
    "tools",
] as const;

export type RemoteAccessMode = "all" | "allowlist" | "none";

export function stripViewOnlyInstanceFields(
    value: Record<string, JsonValue>,
): Record<string, JsonValue> {
    const clone = structuredClone(value) as Record<string, JsonValue>;
    const security = asRecord(clone.security);
    if (security !== undefined) {
        delete security.effectiveMode;
        clone.security = security;
    }
    return clone;
}

export function buildInstancePatch(
    value: Record<string, JsonValue>,
    baseline?: Record<string, JsonValue>,
): ConfigInstancePatch {
    const clone = stripViewOnlyInstanceFields(value);
    delete clone.name;

    if (typeof clone.description === "string") {
        const trimmed = clone.description.trim();
        if (trimmed.length === 0) delete clone.description;
        else clone.description = trimmed;
    }

    if (Array.isArray(clone.tags)) {
        const normalized = normalizeStringList(clone.tags);
        if (normalized !== undefined) {
            if (normalized.length === 0) delete clone.tags;
            else clone.tags = normalized;
        }
    }

    const security = asRecord(clone.security);
    if (security !== undefined && security.remote !== undefined) {
        security.remote = normalizeSecurityRemoteValue(security.remote);
        clone.security = security;
    }

    if (baseline !== undefined) {
        for (const key of nullableInstancePatchFields) {
            if (baseline[key] !== undefined && clone[key] === undefined) {
                clone[key] = null;
            }
        }
    }

    return clone as ConfigInstancePatch;
}

export function parseTagList(raw: string): string[] | undefined {
    const items = deduplicateStrings(splitCommaList(raw));
    return items.length === 0 ? undefined : items;
}

export function remoteAccessMode(
    value: JsonValue | undefined,
): RemoteAccessMode {
    if (value === undefined || value === "*") return "all";
    if (value === false) return "none";
    if (Array.isArray(value)) {
        if (value.length === 0) return "none";
        if (value.includes("*")) return "all";
        return "allowlist";
    }
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.length === 0 || trimmed.toLowerCase() === "false") {
            return "none";
        }
        return trimmed === "*" ? "all" : "allowlist";
    }
    return "all";
}

export function parseRemoteInstanceList(raw: string): string[] {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.toLowerCase() === "false") return [];
    const items = deduplicateStrings(splitCommaList(raw));
    return items.includes("*") ? ["*"] : items;
}

export function formatRemoteInstanceList(
    value: JsonValue | undefined,
): string {
    if (!Array.isArray(value)) return "";
    const items = value.filter(
        (entry): entry is string => typeof entry === "string" && entry !== "*",
    );
    return items.join(", ");
}

export function normalizeSecurityRemoteValue(value: JsonValue): JsonValue {
    if (value === false) return [];
    if (typeof value === "string") {
        return parseRemoteInstanceList(value);
    }
    if (Array.isArray(value)) {
        const normalized = normalizeStringList(value);
        if (normalized === undefined) return value;
        return normalized.includes("*") ? ["*"] : normalized;
    }
    return value;
}

export function normalizeMcpModelOutput(
    value: unknown,
): McpModelOutputBudget | undefined {
    const record = asRecord(value);
    if (record === undefined) return undefined;
    const defaultTokens =
        typeof record.defaultTokens === "number"
            ? record.defaultTokens
            : undefined;
    const maxTokens =
        typeof record.maxTokens === "number" ? record.maxTokens : undefined;
    const rawByTool = asRecord(record.byTool);
    const byToolEntries =
        rawByTool === undefined
            ? []
            : Object.entries(rawByTool).filter(
                  (entry): entry is [string, number] =>
                      typeof entry[1] === "number",
              );
    const byTool =
        byToolEntries.length === 0
            ? undefined
            : Object.fromEntries(byToolEntries);
    if (
        defaultTokens === undefined &&
        maxTokens === undefined &&
        byTool === undefined
    ) {
        return undefined;
    }
    return {
        ...(defaultTokens === undefined ? {} : { defaultTokens }),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(byTool === undefined ? {} : { byTool }),
    };
}

export function updateMcpModelOutput(
    current: McpModelOutputBudget | undefined,
    patch: Partial<Pick<McpModelOutputBudget, "defaultTokens" | "maxTokens">>,
): McpModelOutputBudget | undefined {
    const next: McpModelOutputBudget = {
        ...(current ?? {}),
        ...patch,
    };
    if (next.defaultTokens === undefined) delete next.defaultTokens;
    if (next.maxTokens === undefined) delete next.maxTokens;
    if (next.byTool !== undefined && Object.keys(next.byTool).length === 0) {
        delete next.byTool;
    }
    return Object.keys(next).length === 0 ? undefined : next;
}

function splitCommaList(value: string): string[] {
    return value
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
}

function deduplicateStrings(values: readonly string[]): string[] {
    return Array.from(new Set(values));
}

function normalizeStringList(values: readonly JsonValue[]): string[] | undefined {
    if (!values.every((entry): entry is string => typeof entry === "string")) {
        return undefined;
    }
    return deduplicateStrings(
        values.map((entry) => entry.trim()).filter((entry) => entry.length > 0),
    );
}

export function configInstances(
    view: ConfigView | undefined,
): Array<Record<string, JsonValue> & { name: string }> {
    const values = view?.instances;
    if (!Array.isArray(values)) return [];
    return values.flatMap((value) => {
        const record = asRecord(value);
        return record !== undefined && typeof record.name === "string"
            ? [{ ...record, name: record.name }]
            : [];
    });
}

export function asRecord(value: unknown): Record<string, JsonValue> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, JsonValue>)
        : undefined;
}
