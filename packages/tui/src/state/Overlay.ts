import {
    type ArtifactViewImageResult,
    type ReverseInviteRecord,
    type ReverseMigrationDirective,
} from "@portable-devshell/shared";
import { type TuiUiIntent } from "./Interaction.js";
import { type TuiAppState } from "./store/Model.js";

export type TuiOverlay =
    | TuiConfirmationOverlay
    | TuiApprovalOverlay
    | TuiTextDetailOverlay
    | TuiSearchOverlay
    | TuiToolFormOverlay
    | TuiReverseInvitesOverlay
    | TuiReverseMigrationOverlay;

export const TUI_REVERSE_INVITE_TTL_PRESETS = [
    { label: "2h", seconds: 2 * 60 * 60 },
    { label: "24h", seconds: 24 * 60 * 60 },
    { label: "3d", seconds: 3 * 24 * 60 * 60 },
    { label: "7d", seconds: 7 * 24 * 60 * 60 },
] as const;

export type TuiReverseInviteFormField = "label" | "maxUses" | "ttlSeconds";

export interface TuiReverseInviteFormState {
    readonly error?: string;
    readonly focusedField: TuiReverseInviteFormField;
    readonly label: string;
    readonly maxUses: string;
    readonly submitting?: boolean;
    readonly ttlSeconds: string;
}

export interface TuiReverseInvitesOverlay {
    readonly error?: string;
    readonly form?: TuiReverseInviteFormState;
    readonly invites: readonly ReverseInviteRecord[];
    readonly kind: "reverse-invites";
    readonly loading: boolean;
    readonly selectedIndex: number;
    readonly status?: string;
}

export type TuiReverseMigrationFormField = "controllerUrl" | "spkiSha256";

export interface TuiReverseMigrationFormState {
    readonly controllerUrl: string;
    readonly cursor?: number;
    readonly error?: string;
    readonly focusedField: TuiReverseMigrationFormField;
    readonly spkiSha256: string;
}

export interface TuiReverseMigrationOverlay {
    readonly error?: string;
    readonly form?: TuiReverseMigrationFormState;
    readonly kind: "reverse-migration";
    readonly loading: boolean;
    readonly migration?: ReverseMigrationDirective | null;
    readonly scrollOffset: number;
    readonly status?: string;
}

export type TuiReverseInviteStatus =
    | "active"
    | "revoked"
    | "expired"
    | "exhausted";

export function reverseInviteStatus(
    invite: ReverseInviteRecord,
    nowMs = Date.now(),
): TuiReverseInviteStatus {
    if (invite.revoked) return "revoked";
    const expiresAtMs = Date.parse(invite.expiresAt);
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs) return "expired";
    if (invite.usedCount >= invite.maxUses) return "exhausted";
    return "active";
}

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
    readonly cursor?: number;
    readonly kind: "search";
    readonly page: string;
}

export interface TuiToolFormOverlay {
    readonly cursor?: number;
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

export function findTuiOverlayByKind<K extends TuiOverlay["kind"]>(
    overlays: readonly TuiOverlay[],
    kind: K,
): Extract<TuiOverlay, { kind: K }> | undefined {
    for (let index = overlays.length - 1; index >= 0; index -= 1) {
        const candidate = overlays[index];
        if (candidate?.kind === kind) {
            return candidate as Extract<TuiOverlay, { kind: K }>;
        }
    }
    return undefined;
}

export function updateTuiOverlayByKind<K extends TuiOverlay["kind"]>(
    state: TuiAppState,
    kind: K,
    update: (
        overlay: Extract<TuiOverlay, { kind: K }>,
    ) => Extract<TuiOverlay, { kind: K }>,
): TuiAppState {
    const overlays = state.interaction.overlays;
    for (let index = overlays.length - 1; index >= 0; index -= 1) {
        const candidate = overlays[index];
        if (candidate?.kind === kind) {
            const next = update(candidate as Extract<TuiOverlay, { kind: K }>);
            if (next === candidate) return state;
            const copy = overlays.slice();
            copy[index] = next;
            return {
                ...state,
                interaction: {
                    ...state.interaction,
                    overlays: copy,
                },
            };
        }
    }
    return state;
}
