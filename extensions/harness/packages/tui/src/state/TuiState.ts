export const GLOBAL_DRAFT_KEY = "__global__";
export type TuiOverlay = "none" | "sessions" | "models" | "subagents" | "approvals" | "help";

export interface TuiNotice {
    readonly text: string;
    readonly level: "info" | "error";
    readonly ts: number;
}

export interface TuiCommandOutput {
    readonly title: string;
    readonly body: string;
}

/** Pure TUI presentation state. ALL server/business state lives in HarnessClient / ClientStore. */
export interface TuiState {
    readonly overlay: TuiOverlay;
    readonly overlayIndex: number;
    readonly scrollOffset: number;
    readonly composerCursor: number;
    readonly slashMenuDismissed: boolean;
    readonly slashMenuIndex: number;
    readonly expandedIds: readonly string[];
    readonly mouseEnabled: boolean;
    readonly notice?: TuiNotice;
    readonly commandOutput?: TuiCommandOutput;
}

export type TuiAction =
    | { readonly type: "open_overlay"; readonly overlay: Exclude<TuiOverlay, "none"> }
    | { readonly type: "close_overlay" }
    | { readonly type: "move_overlay_index"; readonly delta: number; readonly count: number }
    | { readonly type: "scroll_by"; readonly delta: number; readonly maxOffset: number }
    | { readonly type: "scroll_bottom" }
    | { readonly type: "set_composer_cursor"; readonly cursor: number }
    | { readonly type: "composer_text_changed"; readonly cursor: number }
    | { readonly type: "dismiss_slash_menu" }
    | { readonly type: "move_slash_menu_index"; readonly delta: number; readonly count: number }
    | { readonly type: "toggle_expanded"; readonly id: string }
    | { readonly type: "set_mouse_enabled"; readonly enabled: boolean }
    | { readonly type: "set_notice"; readonly text: string; readonly level?: "info" | "error" }
    | { readonly type: "clear_notice" }
    | { readonly type: "set_command_output"; readonly title: string; readonly body: string }
    | { readonly type: "clear_command_output" };

export const createInitialTuiState = (): TuiState => ({
    overlay: "none",
    overlayIndex: 0,
    scrollOffset: 0,
    composerCursor: 0,
    slashMenuDismissed: false,
    slashMenuIndex: 0,
    expandedIds: [],
    mouseEnabled: false,
});

export function reduceTuiState(state: TuiState, action: TuiAction): TuiState {
    switch (action.type) {
        case "open_overlay":
            return { ...state, overlay: action.overlay, overlayIndex: 0, slashMenuDismissed: true };
        case "close_overlay":
            return state.overlay === "none"
                ? state
                : { ...state, overlay: "none", overlayIndex: 0 };
        case "move_overlay_index": {
            const next = Math.max(0, Math.min(action.count - 1, state.overlayIndex + action.delta));
            return next === state.overlayIndex ? state : { ...state, overlayIndex: next };
        }
        case "scroll_by": {
            const max = Math.max(0, action.maxOffset);
            const next = Math.max(
                0,
                Math.min(max, Math.min(state.scrollOffset, max) + action.delta),
            );
            return next === state.scrollOffset ? state : { ...state, scrollOffset: next };
        }
        case "scroll_bottom":
            return state.scrollOffset === 0 ? state : { ...state, scrollOffset: 0 };
        case "set_composer_cursor": {
            const cursor = Math.max(0, action.cursor);
            return cursor === state.composerCursor ? state : { ...state, composerCursor: cursor };
        }
        case "composer_text_changed":
            return {
                ...state,
                composerCursor: Math.max(0, action.cursor),
                slashMenuDismissed: false,
                slashMenuIndex: 0,
            };
        case "dismiss_slash_menu":
            return state.slashMenuDismissed && state.slashMenuIndex === 0
                ? state
                : { ...state, slashMenuDismissed: true, slashMenuIndex: 0 };
        case "move_slash_menu_index": {
            const next = Math.max(
                0,
                Math.min(action.count - 1, state.slashMenuIndex + action.delta),
            );
            return next === state.slashMenuIndex ? state : { ...state, slashMenuIndex: next };
        }
        case "toggle_expanded":
            return {
                ...state,
                expandedIds: state.expandedIds.includes(action.id)
                    ? state.expandedIds.filter((id) => id !== action.id)
                    : [...state.expandedIds, action.id],
            };
        case "set_mouse_enabled":
            return state.mouseEnabled === action.enabled
                ? state
                : { ...state, mouseEnabled: action.enabled };
        case "set_notice":
            return {
                ...state,
                notice: { text: action.text, level: action.level ?? "info", ts: Date.now() },
            };
        case "clear_notice": {
            if (!state.notice) return state;
            const { notice: _drop, ...rest } = state;
            return rest;
        }
        case "set_command_output":
            return { ...state, commandOutput: { title: action.title, body: action.body } };
        case "clear_command_output": {
            if (!state.commandOutput) return state;
            const { commandOutput: _drop, ...rest } = state;
            return rest;
        }
    }
}
