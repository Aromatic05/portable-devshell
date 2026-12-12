import type { TuiUiIntent } from "../../state/Interaction.js";
import {
    nextTuiGraphemeCursor,
    normalizeTuiGraphemeCursor,
    previousTuiGraphemeCursor,
} from "../selection/Model.js";

export type OverlayTextEdit = Extract<TuiUiIntent, {
    type: `${"search" | "toolForm" | "reverseMigration.form"}.${"append" | "backspace" | "cursorMove"}`;
}>;

export function editOverlayText(value: string, position: number | undefined, edit: OverlayTextEdit) {
    const cursor = normalizeTuiGraphemeCursor(value, position ?? value.length);
    if ("direction" in edit) {
        const move = edit.direction === "left" ? previousTuiGraphemeCursor : nextTuiGraphemeCursor;
        return { value, cursor: move(value, cursor) };
    }
    const start = "text" in edit ? cursor : previousTuiGraphemeCursor(value, cursor);
    const inserted = "text" in edit ? edit.text : "";
    const next = value.slice(0, start) + inserted + value.slice(cursor);
    return { value: next, cursor: normalizeTuiGraphemeCursor(next, start + inserted.length) };
}
