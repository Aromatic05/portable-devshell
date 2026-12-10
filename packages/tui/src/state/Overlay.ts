import { type ArtifactViewImageResult } from "@portable-devshell/shared";
import { type TuiUiIntent } from "./Interaction.js";
import { type TuiAppState } from "./store/Model.js";

export type TuiOverlay =
    | TuiConfirmationOverlay
    | TuiApprovalOverlay
    | TuiTextDetailOverlay
    | TuiSearchOverlay
    | TuiToolFormOverlay;

export interface TuiConfirmationOverlay {
    readonly scrollOffset?: number;
    readonly body: string;
    readonly busy?: boolean;
    readonly cancelLabel: string;
    readonly confirmIntent: TuiUiIntent;
    readonly confirmLabel: string;
    readonly error?: string;
    readonly kind: "confirmation";
    readonly selectedAction: "cancel" | "confirm";
    readonly title: string;
}

export interface TuiApprovalOverlay {
    readonly scrollOffset?: number;
    readonly approvalId: string;
    readonly instance: string;
    readonly kind: "approval";
    readonly selectedAction: "back" | "input" | "deny" | "approve";
}

export interface TuiTextDetailImageGallery {
    readonly activeIndex: number;
    readonly count: number;
    readonly error?: string;
    readonly loading?: boolean;
}

export interface TuiTextDetailOverlay {
    readonly body: string;
    readonly image?: ArtifactViewImageResult;
    readonly imageGallery?: TuiTextDetailImageGallery;
    readonly imageSessionId?: string;
    readonly kind: "text-detail";
    readonly scrollOffset: number;
    readonly title: string;
}

export interface TuiSearchOverlay {
    readonly kind: "search";
    readonly page: string;
}

export interface TuiToolFormOverlay {
    readonly input: string;
    readonly instance: string;
    readonly kind: "tool-form";
    readonly toolName: string;
}

export function topTuiOverlay(
    overlays: readonly TuiOverlay[],
): TuiOverlay | undefined {
    return overlays.at(-1);
}

export function pushTuiOverlay(
    state: TuiAppState,
    overlay: TuiOverlay,
): TuiAppState {
    return {
        ...state,
        interaction: {
            ...state.interaction,
            overlays: [...state.interaction.overlays, overlay],
        },
    };
}

export function replaceTopTuiOverlay(
    state: TuiAppState,
    overlay: TuiOverlay,
): TuiAppState {
    if (state.interaction.overlays.length === 0)
        return pushTuiOverlay(state, overlay);
    return {
        ...state,
        interaction: {
            ...state.interaction,
            overlays: [...state.interaction.overlays.slice(0, -1), overlay],
        },
    };
}

export function popTuiOverlay(state: TuiAppState): TuiAppState {
    if (state.interaction.overlays.length === 0) return state;
    return {
        ...state,
        interaction: {
            ...state.interaction,
            overlays: state.interaction.overlays.slice(0, -1),
        },
    };
}
