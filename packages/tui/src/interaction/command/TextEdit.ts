import type { TuiUiIntent } from "../../state/Interaction.js";
import {
    nextTuiGraphemeCursor,
    normalizeTuiGraphemeCursor,
    previousTuiGraphemeCursor,
} from "../selection/Model.js";

export type TextEdit = Extract<
    TuiUiIntent,
    {
        type: `${"search" | "toolForm" | "reverseMigration.form" | "editor" | "contextMessage"}.${"append" | "backspace" | "delete" | "cursorMove"}`;
    }
>;

export function editText(value: string, position: number | undefined, edit: TextEdit) {
    const cursor = normalizeTuiGraphemeCursor(value, position ?? value.length);
    if ("direction" in edit) {
        const move = edit.direction === "left" ? previousTuiGraphemeCursor : nextTuiGraphemeCursor;
        return { value, cursor: move(value, cursor) };
    }
    const start = edit.type.endsWith(".backspace")
        ? previousTuiGraphemeCursor(value, cursor)
        : cursor;
    const end = edit.type.endsWith(".delete") ? nextTuiGraphemeCursor(value, cursor) : cursor;
    const inserted = "text" in edit ? edit.text : "";
    const next = value.slice(0, start) + inserted + value.slice(end);
    return { value: next, cursor: normalizeTuiGraphemeCursor(next, start + inserted.length) };
}
