import type * as C from "@portable-devshell/harness-contracts";
import * as Fmt from "../../lib/format.js";

export const AUTO_COLLAPSE_THRESHOLD = 6;
export const KEEP_RECENT_TURNS = 5;

export interface TurnSection {
    key: string;
    turnId?: string;
    anchorItemId: string;
    itemIds: string[];
    blocks: Fmt.TranscriptBlock[];
    userPrompt: string;
    assistantPreview: string;
}

export const isRemoteInstance = (
    name: string | undefined,
    instances: readonly C.InstanceStatusEntry[],
): boolean => {
    if (!name) return false;
    const found = instances.find((i) => i.name === name);
    return found ? Boolean(found.kind && found.kind !== "local") : name !== "local";
};

export function filterByVisibility(
    items: readonly C.StepItem[],
    vis: C.ToolCallVisibility,
): C.StepItem[] {
    if (vis === "showAll") return [...items];
    return items.filter((item) =>
        vis === "hideSuccessful"
            ? !(item.kind === "tool_call" && item.status === "completed")
            : vis === "hideAll"
              ? item.kind !== "tool_call"
              : item.kind !== "tool_call" &&
                item.kind !== "thinking" &&
                item.kind !== "agent_event" &&
                !(
                    item.kind === "system_notice" &&
                    item.level === "info" &&
                    !item.handoff &&
                    !item.id.startsWith("notice:handoff:")
                ),
    );
}

export const compactPreview = (raw: string, maxLen: number): string => {
    const clean = raw.replace(/\s+/gu, " ").trim();
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
};

export function resolveLaunchDefaults(
    proj: C.ProjectRecord | undefined,
    drivers: readonly C.DriverStatusEntry[],
    gs: C.GlobalSettings,
    driverOverride?: string,
) {
    const driverId =
        driverOverride ??
        proj?.defaultDriverInstanceId ??
        (Fmt.pickBestDefaultDriverId(drivers) || (drivers[0]?.config.id ?? ""));
    const drv = drivers.find((d) => d.config.id === driverId);
    return {
        projectId: proj?.id ?? "",
        driverId,
        model: proj?.defaultModel ?? drv?.config.model,
        effort: proj?.defaultReasoningEffort ?? drv?.config.defaultReasoningEffort,
        profile:
            proj?.defaultApprovalProfile ??
            drv?.config.defaultApprovalProfile ??
            gs.defaultApprovalProfile,
        mode:
            proj?.defaultExecutionMode ??
            drv?.config.defaultExecutionMode ??
            gs.defaultExecutionMode,
        worktree: proj?.gitWorktreeDefault ?? gs.defaultWorktree,
    };
}

export function groupTurnSections(
    blocks: readonly Fmt.TranscriptBlock[],
    fallbackLabel: string,
): TurnSection[] {
    const sections: TurnSection[] = [];
    const seen = new Set<string>();
    const claim = (preferred: string, fallback: string): string => {
        const base = preferred || fallback;
        let key = base;
        for (let n = 2; seen.has(key); n += 1) key = `${base}-${n}`;
        seen.add(key);
        return key;
    };

    let current: TurnSection | undefined;
    for (const block of blocks) {
        if (block.kind === "item" && block.item.kind === "user_message") {
            const { item } = block;
            current = {
                key: claim(item.turnId || item.id, item.id),
                turnId: item.turnId || undefined,
                anchorItemId: item.id,
                itemIds: [item.id],
                blocks: [block],
                userPrompt: compactPreview(item.text, 120),
                assistantPreview: "",
            };
            sections.push(current);
            continue;
        }
        if (!current) {
            const firstId =
                block.kind === "item" ? block.item.id : (block.items[0]?.id ?? block.id);
            const inferredTurnId =
                block.kind === "item"
                    ? "turnId" in block.item
                        ? block.item.turnId
                        : undefined
                    : block.turnId;
            current = {
                key: claim(firstId, block.kind === "work_group" ? block.id : firstId),
                turnId: inferredTurnId || undefined,
                anchorItemId: firstId,
                itemIds: [],
                blocks: [],
                userPrompt: fallbackLabel,
                assistantPreview: "",
            };
            sections.push(current);
        }
        current.blocks.push(block);
        if (block.kind === "item") {
            current.itemIds.push(block.item.id);
            if (block.item.kind === "assistant_message" && block.item.text.trim())
                current.assistantPreview = compactPreview(block.item.text, 220);
            else if (block.item.kind === "ui_render") {
                const txt = Fmt.getStepItemSearchableText(block.item);
                if (txt.trim()) current.assistantPreview = compactPreview(txt, 220);
            }
        } else {
            for (const sub of block.items) current.itemIds.push(sub.id);
            if (!current.assistantPreview) {
                const summary = Fmt.summarizeWorkGroupSemantic(block.items);
                if (summary) current.assistantPreview = compactPreview(summary, 220);
            }
        }
    }
    return sections;
}

export function computeFailedTurnMaps(
    turns: readonly C.TurnRecord[],
    items: readonly C.StepItem[],
    turnSections: readonly TurnSection[],
) {
    const failedTurnById = new Map<string, C.TurnRecord>();
    for (const tr of turns) {
        if (
            tr.state === "failed" &&
            tr.error?.trim() &&
            !items.some(
                (e) => e.kind === "system_notice" && e.level === "error" && e.turnId === tr.id,
            )
        )
            failedTurnById.set(tr.id, tr);
    }
    const lastSectionIdxByTurnId = new Map<string, number>();
    turnSections.forEach((sec, idx) => {
        if (sec.turnId) lastSectionIdxByTurnId.set(sec.turnId, idx);
    });
    const latestTurnId = turns[turns.length - 1]?.id;
    const unanchoredFailedTurns = [...failedTurnById.values()].filter(
        (tr) => !lastSectionIdxByTurnId.has(tr.id) && tr.id === latestTurnId,
    );
    return { failedTurnById, lastSectionIdxByTurnId, unanchoredFailedTurns };
}
