import {
    popTuiOverlay,
    pushTuiOverlay,
    replaceTopTuiOverlay,
    updateTuiOverlayByKind,
} from "../../../Overlay.js";
import type { TuiAppAction, TuiAppState } from "../../Model.js";

export function reduceTuiStoreReducerOverlay(
    state: TuiAppState,
    action: TuiAppAction,
): TuiAppState | undefined {
    switch (action.type) {
        case "overlay.push":
            return pushTuiOverlay(state, action.overlay);
        case "overlay.replaceTop":
            return replaceTopTuiOverlay(state, action.overlay);
        case "overlay.updateByKind":
            return updateTuiOverlayByKind(
                state,
                action.kind,
                action.update as never,
            );
        case "overlay.pop":
            return popTuiOverlay(state);
    }
}
