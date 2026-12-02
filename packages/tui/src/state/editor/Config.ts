import {
    parseConfigDraft,
    parseConfigInstanceDraft,
    parseConfigInstancePatch,
    parseConfigMcpPatch,
    parseConfigWebPatch,
    type ConfigDraft,
    type ConfigInstanceDraft,
    type ConfigInstancePatch,
    type ConfigMcpPatch,
    type ConfigWebPatch,
    type JsonValue,
} from "@portable-devshell/shared";

import { cloneRecord } from "./Draft.js";

export function coerceTuiEditorRecord(
    value: Record<string, JsonValue>,
): Record<string, JsonValue> {
    return coerceRecord(value);
}

export function parseTuiConfigDraft(
    value: Record<string, JsonValue>,
): ConfigDraft {
    const { restartControlRequired: _restartControlRequired, ...draft } =
        coerceTuiEditorRecord(value);
    return parseConfigDraft(draft);
}

export function parseTuiInstanceDraft(
    value: Record<string, JsonValue>,
): ConfigInstanceDraft {
    return parseConfigInstanceDraft(
        stripDerivedInstanceFields(coerceTuiEditorRecord(value)),
    );
}

export function parseTuiInstancePatch(
    value: Record<string, JsonValue>,
): ConfigInstancePatch {
    const { name: _name, ...patch } = stripDerivedInstanceFields(
        coerceTuiEditorRecord(value),
    );
    return parseConfigInstancePatch(patch);
}

export function parseTuiMcpPatch(
    value: Record<string, JsonValue>,
): ConfigMcpPatch {
    return parseConfigMcpPatch(coerceTuiEditorRecord(value));
}

export function parseTuiWebPatch(
    value: Record<string, JsonValue>,
): ConfigWebPatch {
    return parseConfigWebPatch(coerceTuiEditorRecord(value));
}

export function toTuiInstanceEditorRecord(
    value: Record<string, JsonValue>,
): Record<string, JsonValue> {
    return stripDerivedInstanceFields(cloneRecord(value));
}

export function normalizeTuiInstanceEditorRecord(
    value: Record<string, JsonValue>,
): Record<string, JsonValue> {
    return stripDerivedInstanceFields(coerceTuiEditorRecord(value));
}

export function tuiEditorRecordsEqual(
    previous: Record<string, JsonValue>,
    next: Record<string, JsonValue>,
    instance = false,
): boolean {
    const normalize = instance
        ? normalizeTuiInstanceEditorRecord
        : coerceTuiEditorRecord;
    return semanticJson(normalize(previous)) === semanticJson(normalize(next));
}

function stripDerivedInstanceFields(
    value: Record<string, JsonValue>,
): Record<string, JsonValue> {
    const draft = cloneRecord(value);
    const security = asRecord(draft.security);
    if (security !== undefined) {
        const { effectiveMode: _effectiveMode, ...persistedSecurity } =
            security;
        draft.security = persistedSecurity;
    }
    return draft;
}

function semanticJson(value: JsonValue): string {
    if (Array.isArray(value)) {
        return `[${value.map(semanticJson).join(",")}]`;
    }
    if (typeof value === "object" && value !== null) {
        return `{${Object.entries(value)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(
                ([key, entry]) =>
                    `${JSON.stringify(key)}:${semanticJson(entry)}`,
            )
            .join(",")}}`;
    }
    return JSON.stringify(value);
}

function coerceRecord(
    value: Record<string, JsonValue>,
    parentKey?: string,
): Record<string, JsonValue> {
    if (parentKey === "env") {
        return { ...value };
    }
    const result: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
        if (
            parentKey === undefined &&
            key === "description" &&
            typeof entry === "string"
        ) {
            const trimmed = entry.trim();
            if (trimmed.length === 0) continue;
            result[key] = trimmed;
            continue;
        }
        if (parentKey === undefined && key === "tags") {
            const tags = coerceTagList(entry);
            if (tags === undefined) continue;
            result[key] = tags;
            continue;
        }
        if (parentKey === "security" && key === "remote") {
            result[key] = coerceSecurityRemote(entry);
            continue;
        }
        if (
            (parentKey === undefined || parentKey === "mcp") &&
            key === "modelOutput"
        ) {
            const budget = coerceModelOutput(entry);
            if (budget === undefined) continue;
            result[key] = budget;
            continue;
        }
        if (
            (parentKey === undefined || parentKey === "mcp") &&
            key === "additionalBaseUrls"
        ) {
            const urls = coerceTagList(entry);
            if (urls === undefined) continue;
            result[key] = urls;
            continue;
        }
        result[key] = coerceValue(key, entry);
    }
    return result;
}

function coerceValue(key: string, value: JsonValue): JsonValue {
    if (Array.isArray(value)) {
        if (key === "instances") {
            return value.map((entry) => {
                const record = asRecord(entry);
                return record === undefined ? entry : coerceRecord(record);
            });
        }
        return value;
    }
    if (typeof value === "object" && value !== null) {
        return coerceRecord(value as Record<string, JsonValue>, key);
    }
    if (typeof value !== "string") {
        return value;
    }

    const normalizedMode =
        key === "mode" ? containerModeValue(value) : undefined;
    if (normalizedMode !== undefined) {
        return normalizedMode;
    }
    if (booleanFields.has(key) && (value === "true" || value === "false")) {
        return value === "true";
    }
    if (numericFields.has(key) && /^\d+$/u.test(value.trim())) {
        return Number(value.trim());
    }
    if (jsonFields.has(key) && value.trim().length > 0) {
        try {
            return JSON.parse(value) as JsonValue;
        } catch {
            return value;
        }
    }
    if (listFields.has(key)) {
        return value
            .split(",")
            .map((item) => item.trim())
            .filter((item) => item.length > 0);
    }
    return value;
}

function coerceTagList(value: JsonValue): JsonValue | undefined {
    if (value === null) return null;
    if (typeof value === "string") {
        const items = deduplicateStrings(
            value
                .split(",")
                .map((item) => item.trim())
                .filter((item) => item.length > 0),
        );
        return items.length === 0 ? undefined : items;
    }
    if (Array.isArray(value)) {
        if (!value.every((item): item is string => typeof item === "string")) {
            return value;
        }
        const items = deduplicateStrings(
            value
                .map((item) => item.trim())
                .filter((item) => item.length > 0),
        );
        return items.length === 0 ? undefined : items;
    }
    return value;
}

function coerceSecurityRemote(value: JsonValue): JsonValue {
    if (value === false) return [];
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.length === 0 || trimmed.toLowerCase() === "false") {
            return [];
        }
        if (trimmed === "*") return ["*"];
        const items = deduplicateStrings(
            trimmed
                .split(",")
                .map((item) => item.trim())
                .filter((item) => item.length > 0),
        );
        return items.includes("*") ? ["*"] : items;
    }
    if (Array.isArray(value)) {
        if (!value.every((item): item is string => typeof item === "string")) {
            return value;
        }
        const items = deduplicateStrings(
            value
                .map((item) => item.trim())
                .filter((item) => item.length > 0),
        );
        return items.includes("*") ? ["*"] : items;
    }
    return value;
}

function coerceModelOutput(value: JsonValue): JsonValue | undefined {
    if (value === null) return null;
    const record = asRecord(value);
    if (record === undefined) return value;
    const result: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(record)) {
        if (
            (key === "defaultTokens" || key === "maxTokens") &&
            typeof entry === "string" &&
            entry.trim().length === 0
        ) {
            continue;
        }
        result[key] = coerceValue(key, entry);
    }
    return Object.keys(result).length === 0 ? undefined : result;
}

function deduplicateStrings(values: readonly string[]): string[] {
    return Array.from(new Set(values));
}

const booleanFields = new Set([
    "adoptLifecycle",
    "artifactDirectTransfer",
    "enabled",
    "inlineToolCalls",
]);

const numericFields = new Set([
    "defaultTokens",
    "eventBufferSize",
    "listenPort",
    "maxBytes",
    "maxRunning",
    "maxRunningPerSession",
    "maxTokens",
    "queueDepth",
    "queueDepthPerSession",
    "queueTimeoutMs",
    "retentionDays",
]);

const jsonFields = new Set(["byTool", "env", "mounts", "rules"]);

const listFields = new Set(["model", "requiredScopes"]);

function containerModeValue(value: string): string | undefined {
    switch (value.trim().toLowerCase()) {
        case "distro preset":
            return "preset";
        case "dockerfile":
            return "dockerfile";
        case "compose":
            return "compose";
        case "existing image":
            return "existingImage";
        case "existing stopped container":
            return "existingStoppedContainer";
        default:
            return undefined;
    }
}

function asRecord(
    value: JsonValue | undefined,
): Record<string, JsonValue> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? value
        : undefined;
}

// Only these records are merged field by field by the config patch contract.
export function changedTuiConfigFields(
    previous: Record<string, JsonValue>,
    next: Record<string, JsonValue>,
    kind: "instance" | "mcp" | "web",
): Record<string, JsonValue> {
    const before = kind === "instance"
        ? normalizeTuiInstanceEditorRecord(previous)
        : coerceTuiEditorRecord(previous);
    const after = kind === "instance"
        ? normalizeTuiInstanceEditorRecord(next)
        : coerceTuiEditorRecord(next);
    const merged = kind === "instance"
        ? new Set(["mcp", "security", "workspace", "extensions"])
        : new Set(kind === "mcp" ? ["oauth2"] : []);
    const patch: Record<string, JsonValue> = {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (semanticJson(before[key] ?? null) === semanticJson(after[key] ?? null)) continue;
        const oldRecord = asRecord(before[key]);
        const newRecord = asRecord(after[key]);
        patch[key] = merged.has(key) && oldRecord !== undefined && newRecord !== undefined
            ? changedTuiConfigFields(oldRecord, newRecord, "web")
            : after[key] ?? null;
    }
    // Auth is a single replacement unit; credentials alone are not an auth patch.
    if (["auth", "token", "oauth2"].some((key) => Object.hasOwn(patch, key)) && after.auth !== undefined) {
        for (const key of ["auth", "token", "oauth2"]) {
            delete patch[key];
            if (after[key] !== undefined) patch[key] = after[key]!;
        }
    }
    if (after.approval === "tui") delete patch.token;
    return patch;
}
