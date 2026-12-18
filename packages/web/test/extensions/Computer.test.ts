import { expect, it, vi } from "vitest";
import { DesktopInput } from "../../../../extensions/computer/web/Input.js";

it("preserves Ctrl across clicks but releases input when capture is lost mid-drag", async () => {
    const canvas = document.createElement("canvas");
    canvas.setPointerCapture = vi.fn();
    const sent: unknown[] = [];
    new DesktopInput(
        canvas,
        () => ({ width: 100, height: 100 }),
        async ({ type }) => {
            sent.push(type);
        },
    );
    canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", code: "ControlLeft" }));
    for (const type of [
        "pointerdown",
        "pointerup",
        "lostpointercapture",
        "pointerdown",
        "lostpointercapture",
    ]) {
        canvas.dispatchEvent(new PointerEvent(type, { pointerId: 1, button: 0, ctrlKey: true }));
    }
    await vi.waitFor(() => expect(sent).toEqual(["keyDown", "down", "up", "down", "releaseAll"]));
});
