import type { ModelDescriptor, ReasoningEffort } from "@portable-devshell/harness-contracts";

import { compactObj } from "./JsonUtils.js";

export const REASONING_EFFORT_ORDER: readonly ReasoningEffort[] = [
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];

const EFFORT_SUFFIX_REGEX = /-(none|low|medium|high|xhigh|max)$/iu;
const EFFORT_LABEL_SUFFIX_REGEX = /\s*\((none|low|medium|high|xhigh|max)\)\s*$/iu;

export interface RawModelEntry {
    readonly id: string;
    readonly label?: string;
    readonly description?: string;
    readonly isDefault?: boolean;
    readonly contextWindow?: number;
    readonly supportsVision?: boolean;
}

export interface FoldModelOptions {
    readonly inferContextWindow?: (modelId: string) => number;
    readonly defaultSupportsVision?: boolean;
    readonly ensureDefault?: boolean;
}

export function inferEffortFromModelId(id: string): ReasoningEffort | undefined {
    const lower = id.toLowerCase();
    for (let i = REASONING_EFFORT_ORDER.length - 1; i >= 0; i -= 1) {
        const level = REASONING_EFFORT_ORDER[i];
        if (lower.endsWith(`-${level}`) || lower.includes(`(${level})`)) {
            return level;
        }
    }
    return undefined;
}

export function stripEffortSuffix(id: string): { stem: string; effort?: ReasoningEffort } {
    const match = EFFORT_SUFFIX_REGEX.exec(id);
    if (!match?.[1]) return { stem: id };
    const effort = match[1].toLowerCase() as ReasoningEffort;
    return { stem: id.slice(0, -(effort.length + 1)), effort };
}

export function inferModelContextWindow(modelId: string): number {
    const lower = modelId.trim().toLowerCase();
    if (lower.startsWith("gemini-")) return 1_000_000;
    if (lower.startsWith("gpt-")) return 400_000;
    return 200_000;
}

export function foldEffortSuffixedModels(
    entries: readonly RawModelEntry[],
    options: FoldModelOptions = {},
): ModelDescriptor[] {
    interface ModelGroup {
        readonly stem: string;
        baseLabel?: string;
        description?: string;
        contextWindow?: number;
        supportsVision?: boolean;
        readonly efforts: Set<ReasoningEffort>;
        readonly rawEntries: RawModelEntry[];
        isDefault: boolean;
    }

    const groups: ModelGroup[] = [];
    const byStem = new Map<string, ModelGroup>();

    for (const entry of entries) {
        const { stem, effort } = stripEffortSuffix(entry.id);
        const strippedLabel = entry.label
            ? entry.label.replace(EFFORT_LABEL_SUFFIX_REGEX, "").trim() || entry.label
            : undefined;
        let group = byStem.get(stem);
        if (!group) {
            group = {
                stem,
                baseLabel: strippedLabel,
                description: entry.description,
                contextWindow: entry.contextWindow,
                supportsVision: entry.supportsVision,
                efforts: new Set(),
                rawEntries: [],
                isDefault: entry.isDefault === true,
            };
            byStem.set(stem, group);
            groups.push(group);
        } else {
            group.baseLabel ??= strippedLabel;
            group.description ??= entry.description;
            group.contextWindow ??= entry.contextWindow;
            group.supportsVision ??= entry.supportsVision;
            if (entry.isDefault === true) group.isDefault = true;
        }
        if (effort) group.efforts.add(effort);
        group.rawEntries.push(entry);
    }

    const resolveCtx = options.inferContextWindow ?? inferModelContextWindow;
    const descriptors: ModelDescriptor[] = [];

    for (const group of groups) {
        const orderedEfforts = REASONING_EFFORT_ORDER.filter((lvl) => group.efforts.has(lvl));
        if (group.rawEntries.length >= 2 && orderedEfforts.length > 0) {
            const defaultEffort: ReasoningEffort = orderedEfforts.includes("high")
                ? "high"
                : orderedEfforts.includes("medium")
                  ? "medium"
                  : orderedEfforts[0];
            descriptors.push({
                id: group.stem,
                ...compactObj({
                    label: group.baseLabel,
                    description: group.description,
                    isDefault: group.isDefault ? true : undefined,
                    supportsVision: group.supportsVision ?? options.defaultSupportsVision,
                }),
                reasoningLevels: orderedEfforts,
                defaultEffort,
                contextWindow: group.contextWindow ?? resolveCtx(group.stem),
            });
            continue;
        }

        const single = group.rawEntries[0];
        if (!single) continue;
        const inferred = inferEffortFromModelId(single.id);
        descriptors.push({
            id: single.id,
            ...compactObj({
                label: single.label,
                description: single.description,
                defaultEffort: inferred,
                reasoningLevels: inferred ? [inferred] : undefined,
                isDefault: single.isDefault ? true : undefined,
                supportsVision: single.supportsVision ?? options.defaultSupportsVision,
            }),
            contextWindow: single.contextWindow ?? resolveCtx(single.id),
        });
    }

    if (
        options.ensureDefault !== false &&
        descriptors.length > 0 &&
        !descriptors.some((item) => item.isDefault === true)
    ) {
        descriptors[0] = { ...descriptors[0], isDefault: true };
    }
    return descriptors;
}

export function collectReasoningLevels(
    descriptors: readonly ModelDescriptor[],
    fallback: readonly ReasoningEffort[] = [],
): ReasoningEffort[] {
    const found = new Set<ReasoningEffort>();
    for (const descriptor of descriptors) {
        for (const level of descriptor.reasoningLevels ?? []) {
            found.add(level);
        }
    }
    const ordered = REASONING_EFFORT_ORDER.filter((lvl) => found.has(lvl));
    return ordered.length > 0 ? ordered : [...fallback];
}

export function resolveModelLabel(
    models: readonly ModelDescriptor[] | undefined,
    modelId?: string,
    fallback = "Default",
): string {
    const trimmed = modelId?.trim();
    if (trimmed) {
        const matched = models?.find((m) => m.id === trimmed);
        return matched?.label?.trim() || trimmed;
    }
    if (models && models.length > 0) {
        const chosen = models.find((m) => m.isDefault === true) ?? models[0];
        return chosen.label?.trim() || chosen.id;
    }
    return fallback;
}

export function mergeModelDescriptors(
    discovered: readonly ModelDescriptor[],
    configured?: readonly string[],
): { models: string[]; modelDescriptors: ModelDescriptor[] } {
    const byId = new Map<string, ModelDescriptor>();
    for (const d of discovered) if (d.id && !byId.has(d.id)) byId.set(d.id, d);
    for (const rawId of configured ?? []) {
        const id = rawId.trim();
        if (id && !byId.has(id)) {
            byId.set(id, { id, ...compactObj({ defaultEffort: inferEffortFromModelId(id) }) });
        }
    }
    const modelDescriptors = [...byId.values()];
    return { models: modelDescriptors.map((item) => item.id), modelDescriptors };
}
