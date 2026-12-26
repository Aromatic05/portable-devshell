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

    test("key dispatcher supports left/right and y/n/i in approval overlays, j/k across main scopes, and global a approval jump", () => {
        const dispatcher = new TuiKeyDispatcher();
        const left = { input: "", key: { leftArrow: true } };
        const right = { input: "", key: { rightArrow: true } };

        assert.deepEqual(dispatcher.dispatch("approvalDetail", left), [
            { direction: "previous", type: "focus.move" },
        ]);
        assert.deepEqual(dispatcher.dispatch("approvalDetail", right), [
            { direction: "next", type: "focus.move" },
        ]);
        assert.deepEqual(dispatcher.dispatch("approvalDetail", { input: "y", key: {} }), [
            { action: "approve", type: "approval.activateAction" },
        ]);
        assert.deepEqual(dispatcher.dispatch("approvalDetail", { input: "n", key: {} }), [
            { action: "deny", type: "approval.activateAction" },
        ]);
        assert.deepEqual(dispatcher.dispatch("approvalDetail", { input: "i", key: {} }), [
            { action: "input", type: "approval.activateAction" },
        ]);
        assert.deepEqual(dispatcher.dispatch("denyConfirm", { input: "y", key: {} }), []);
        assert.deepEqual(dispatcher.dispatch("denyConfirm", { input: "n", key: {} }), [
            { action: "deny", type: "approval.activateAction" },
        ]);

        for (const scope of [
            "sidebarContext",
            "sidebarInstances",
            "mainBoxes",
            "boxDetail",
        ] as const) {
            assert.deepEqual(dispatcher.dispatch(scope, { input: "j", key: {} }), [
                { direction: "down", type: "focus.move" },
            ]);
            assert.deepEqual(dispatcher.dispatch(scope, { input: "k", key: {} }), [
                { direction: "up", type: "focus.move" },
            ]);
            assert.deepEqual(dispatcher.dispatch(scope, { input: "K", key: {} }), [
                { type: "terminal.requestKill" },
            ]);
            assert.deepEqual(dispatcher.dispatch(scope, { input: "a", key: {} }), [
                { type: "approval.jumpPending" },
            ]);
        }

        // Regression: form & wizard must keep typing j/k verbatim; Ctrl+j/k/a must not trigger main-scope shortcuts.
        for (const editorMode of ["form", "wizard"] as const) {
            assert.deepEqual(dispatcher.dispatch(editorMode, { input: "j", key: {} }), [
                { text: "j", type: "editor.append" },
            ]);
            assert.deepEqual(dispatcher.dispatch(editorMode, { input: "k", key: {} }), [
                { text: "k", type: "editor.append" },
            ]);
        }
        assert.deepEqual(dispatcher.dispatch("mainBoxes", { input: "j", key: { ctrl: true } }), []);
        assert.deepEqual(dispatcher.dispatch("mainBoxes", { input: "k", key: { ctrl: true } }), []);
        assert.deepEqual(dispatcher.dispatch("mainBoxes", { input: "a", key: { ctrl: true } }), []);
    });
}
