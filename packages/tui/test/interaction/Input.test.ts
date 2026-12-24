import assert from "node:assert/strict";
import test from "node:test";
import { TuiKeyDispatcher } from "../../src/interaction/Input.ts";
import { TuiInputFramer } from "../../src/testing.ts";

{
    test("input framer splits burst and partial escape sequences", () => {
        const router = new TuiInputFramer();

        assert.deepEqual(router.push("4@"), [
            { data: "4", type: "data" },
            { data: "@", type: "data" },
        ]);

        router.reset();
        assert.deepEqual(router.push("\u001B[B\u001B[B"), [
            { data: "\u001B[B", type: "data" },
            { data: "\u001B[B", type: "data" },
        ]);

        router.reset();
        assert.deepEqual(router.push("\u001B\u001B[A"), [
            { data: "\u001B", type: "data" },
            { data: "\u001B[A", type: "data" },
        ]);

        router.reset();
        assert.deepEqual(router.push("\u001B["), []);
        assert.deepEqual(router.push("C"), [{ data: "\u001B[C", type: "data" }]);
    });

    test("input framer preserves mouse, text, and bracketed paste order", () => {
        const router = new TuiInputFramer();

        assert.deepEqual(router.push("a\u001B[<0;5;3Mb\u001B[200~x\u001B[B\u001B[201~c"), [
            { data: "a", type: "data" },
            { button: 0, kind: "press", type: "mouse", x: 5, y: 3 },
            { data: "b", type: "data" },
            { data: "x\u001B[B", type: "paste" },
            { data: "c", type: "data" },
        ]);
    });

    test("input framer preserves UTF-8 split across Buffer chunks", () => {
        const router = new TuiInputFramer();
        const bytes = Buffer.from("中文", "utf8");

        assert.deepEqual(router.push(bytes.subarray(0, 2)), []);
        assert.deepEqual(router.push(bytes.subarray(2)), [
            { data: "中", type: "data" },
            { data: "文", type: "data" },
        ]);
    });

    test("key dispatcher moves forward on Tab in confirm/approval overlays and guards Ctrl+D inside overlays", () => {
        const dispatcher = new TuiKeyDispatcher();
        const tab = { input: "\t", key: { tab: true } };
        const shiftTab = { input: "", key: { shift: true, tab: true } };
        const ctrlD = { input: "d", key: { ctrl: true } };

        assert.deepEqual(dispatcher.dispatch("confirm", tab), [
            { direction: "next", type: "focus.move" },
        ]);
        assert.deepEqual(dispatcher.dispatch("confirm", shiftTab), [
            { direction: "previous", type: "focus.move" },
        ]);
        assert.deepEqual(dispatcher.dispatch("approvalDetail", tab), [
            { direction: "next", type: "focus.move" },
        ]);
        assert.deepEqual(dispatcher.dispatch("approvalDetail", shiftTab), [
            { direction: "previous", type: "focus.move" },
        ]);
        assert.deepEqual(dispatcher.dispatch("form", ctrlD), [{ type: "editor.discard" }]);
        assert.deepEqual(dispatcher.dispatch("mainBoxes", ctrlD), [{ type: "app.requestQuit" }]);
        assert.deepEqual(dispatcher.dispatch("mainBoxes", { input: "q", key: {} }), [
            { type: "app.requestQuit" },
        ]);
        assert.deepEqual(dispatcher.dispatch("form", { input: "q", key: {} }), [
            { text: "q", type: "editor.append" },
        ]);
    });

    test("key dispatcher maps left/right arrows to cursor movement in search, toolForm, and reverseMigrationForm", () => {
        const dispatcher = new TuiKeyDispatcher();
        const left = { input: "", key: { leftArrow: true } };
        const right = { input: "", key: { rightArrow: true } };

        assert.deepEqual(dispatcher.dispatch("search", left), [
            { direction: "left", type: "search.cursorMove" },
        ]);
        assert.deepEqual(dispatcher.dispatch("search", right), [
            { direction: "right", type: "search.cursorMove" },
        ]);
        assert.deepEqual(dispatcher.dispatch("toolForm", left), [
            { direction: "left", type: "toolForm.cursorMove" },
        ]);
        assert.deepEqual(dispatcher.dispatch("toolForm", right), [
            { direction: "right", type: "toolForm.cursorMove" },
        ]);
        assert.deepEqual(dispatcher.dispatch("reverseMigrationForm", left), [
            { direction: "left", type: "reverseMigration.form.cursorMove" },
        ]);
        assert.deepEqual(dispatcher.dispatch("reverseMigrationForm", right), [
            { direction: "right", type: "reverseMigration.form.cursorMove" },
        ]);
    });
}
