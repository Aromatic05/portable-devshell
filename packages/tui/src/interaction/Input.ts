import type { TuiMode, TuiUiIntent } from "../state/Interaction.js";
import { pageFromShortcut } from "../state/route/Navigation.js";

export interface TuiKeyPress {
    input: string;
    paste?: boolean;
    key: {
        backspace?: boolean;
        ctrl?: boolean;
        delete?: boolean;
        downArrow?: boolean;
        escape?: boolean;
        end?: boolean;
        home?: boolean;
        leftArrow?: boolean;
        pageDown?: boolean;
        pageUp?: boolean;
        return?: boolean;
        rightArrow?: boolean;
        shift?: boolean;
        tab?: boolean;
        upArrow?: boolean;
    };
}

export class TuiKeyDispatcher {
    dispatch(mode: TuiMode, press: TuiKeyPress): TuiUiIntent[] {
        if (mode === "terminal") {
            return [];
        }
        if (press.paste) {
            switch (mode) {
                case "contextMessage": return [{ text: press.input, type: "contextMessage.append" }];
                case "form":
                case "wizard": return [{ text: press.input, type: "editor.append" }];
                case "search": return [{ text: press.input, type: "search.append" }];
                case "toolForm": return [{ text: press.input, type: "toolForm.append" }];
                case "reverseInvitesForm": return [{ text: press.input, type: "reverseInvites.form.append" }];
                case "reverseMigrationForm": return [{ text: press.input, type: "reverseMigration.form.append" }];
                default: return [];
            }
        }
        return normalizeKeyPresses(press).flatMap((normalized) =>
            this.#dispatchNormalized(mode, normalized),
        );
    }

    #dispatchNormalized(
        mode: Exclude<TuiMode, "terminal">,
        press: TuiKeyPress,
    ): TuiUiIntent[] {
        const globalIntent = this.#global(mode, press);
        if (globalIntent !== undefined) {
            return [globalIntent];
        }

        switch (mode) {
            case "confirm":
                return this.#forConfirm(press);
            case "textDetail":
                return this.#forTextDetail(press);
            case "reverseInvites":
                return this.#forReverseInvites(press);
            case "reverseInvitesForm":
                return this.#forReverseInvitesForm(press);
            case "reverseMigration":
                return this.#forReverseMigration(press);
            case "reverseMigrationForm":
                return this.#forReverseMigrationForm(press);
            case "approvalDetail":
            case "denyConfirm":
                return this.#forApprovalDetail(press);
            case "search":
                return this.#forSearch(press);
            case "toolForm":
                return this.#forToolForm(press);
            case "contextMessage":
                return this.#forContextMessage(press);
            case "form":
            case "wizard":
                return this.#forEditor(press, mode);
            case "sidebarContext":
            case "sidebarInstances":
            case "mainBoxes":
            case "boxDetail":
                return this.#forMainScopes(press);
        }
    }

    #global(mode: TuiMode, press: TuiKeyPress): TuiUiIntent | undefined {
        if (press.key.ctrl && press.input === "d") {
            return mode === "sidebarContext" ||
                mode === "sidebarInstances" ||
                mode === "mainBoxes" ||
                mode === "boxDetail" ||
                mode === "contextMessage"
                ? { type: "app.requestQuit" }
                : undefined;
        }
        if (press.key.escape || press.input === "\u001B") {
            return { type: "ui.cancel" };
        }
        if (press.key.ctrl && press.input === "[") {
            return { type: "ui.cancel" };
        }
        if (press.key.ctrl && (press.input === "l" || press.input === "L")) {
            return { type: "ui.redraw" };
        }
        return undefined;
    }

    #forTextDetail(press: TuiKeyPress): TuiUiIntent[] {
        if (press.key.upArrow) {
            return [{ delta: -1, type: "textDetail.scroll" }];
        }
        if (press.key.downArrow) {
            return [{ delta: 1, type: "textDetail.scroll" }];
        }
        if (
            press.key.leftArrow ||
            press.input === "p" ||
            press.input === "P" ||
            press.input === "["
        ) {
            return [{ delta: -1, type: "textDetail.stepImage" }];
        }
        if (
            press.key.rightArrow ||
            press.input === "n" ||
            press.input === "N" ||
            press.input === "]"
        ) {
            return [{ delta: 1, type: "textDetail.stepImage" }];
        }
        if (press.key.pageUp) {
            return [{ delta: -10, type: "textDetail.scroll" }];
        }
        if (press.key.pageDown) {
            return [{ delta: 10, type: "textDetail.scroll" }];
        }
        if (press.key.home) {
            return [{ delta: -1_000_000, type: "textDetail.scroll" }];
        }
        if (press.key.end) {
            return [{ delta: 1_000_000, type: "textDetail.scroll" }];
        }
        if (press.key.return) {
            return [{ type: "textDetail.close" }];
        }
        return [];
    }

    #forReverseInvites(press: TuiKeyPress): TuiUiIntent[] {
        if (press.key.upArrow || press.input === "k") {
            return [{ delta: -1, type: "reverseInvites.move" }];
        }
        if (press.key.downArrow || press.input === "j") {
            return [{ delta: 1, type: "reverseInvites.move" }];
        }
        if (press.key.pageUp) {
            return [{ delta: -10, type: "reverseInvites.move" }];
        }
        if (press.key.pageDown) {
            return [{ delta: 10, type: "reverseInvites.move" }];
        }
        if (press.key.home) {
            return [{ delta: -1_000_000, type: "reverseInvites.move" }];
        }
        if (press.key.end) {
            return [{ delta: 1_000_000, type: "reverseInvites.move" }];
        }
        if (press.input === "r" || press.input === "R") {
            return [{ type: "reverseInvites.refresh" }];
        }
        if (
            press.input === "c" ||
            press.input === "C" ||
            press.input === "n" ||
            press.input === "N"
        ) {
            return [{ type: "reverseInvites.openCreate" }];
        }
        if (
            press.input === "x" ||
            press.input === "X" ||
            press.input === "d" ||
            press.input === "D"
        ) {
            return [{ type: "reverseInvites.requestRevoke" }];
        }
        return [];
    }

    #forReverseInvitesForm(press: TuiKeyPress): TuiUiIntent[] {
        if ((press.key.tab && press.key.shift) || press.key.upArrow) {
            return [
                { direction: "previous", type: "reverseInvites.form.moveField" },
            ];
        }
        if (press.key.tab || press.key.downArrow) {
            return [
                { direction: "next", type: "reverseInvites.form.moveField" },
            ];
        }
        if (press.key.leftArrow) {
            return [{ delta: -1, type: "reverseInvites.form.stepValue" }];
        }
        if (press.key.rightArrow) {
            return [{ delta: 1, type: "reverseInvites.form.stepValue" }];
        }
        if (press.key.backspace || press.key.delete) {
            return [{ type: "reverseInvites.form.backspace" }];
        }
        if (press.key.return) {
            return [{ type: "reverseInvites.form.submit" }];
        }
        if (press.input.length > 0 && !press.key.ctrl) {
            return [
                { text: press.input, type: "reverseInvites.form.append" },
            ];
        }
        return [];
    }

    #forReverseMigration(press: TuiKeyPress): TuiUiIntent[] {
        if (press.key.upArrow || press.input === "k") {
            return [{ delta: -1, type: "reverseMigration.scroll" }];
        }
        if (press.key.downArrow || press.input === "j") {
            return [{ delta: 1, type: "reverseMigration.scroll" }];
        }
        if (press.key.pageUp) {
            return [{ delta: -10, type: "reverseMigration.scroll" }];
        }
        if (press.key.pageDown) {
            return [{ delta: 10, type: "reverseMigration.scroll" }];
        }
        if (press.key.home) {
            return [{ delta: -1_000_000, type: "reverseMigration.scroll" }];
        }
        if (press.key.end) {
            return [{ delta: 1_000_000, type: "reverseMigration.scroll" }];
        }
        if (press.input === "r" || press.input === "R") {
            return [{ type: "reverseMigration.refresh" }];
        }
        if (
            press.input === "s" ||
            press.input === "S" ||
            press.input === "n" ||
            press.input === "N"
        ) {
            return [{ type: "reverseMigration.openStart" }];
        }
        if (
            press.input === "x" ||
            press.input === "X" ||
            press.input === "c" ||
            press.input === "C"
        ) {
            return [{ type: "reverseMigration.requestCancel" }];
        }
        return [];
    }

    #forReverseMigrationForm(press: TuiKeyPress): TuiUiIntent[] {
        if ((press.key.tab && press.key.shift) || press.key.upArrow) {
            return [
                {
                    direction: "previous",
                    type: "reverseMigration.form.moveField",
                },
            ];
        }
        if (press.key.tab || press.key.downArrow) {
            return [
                { direction: "next", type: "reverseMigration.form.moveField" },
            ];
        }
        if (press.key.backspace || press.key.delete) {
            return [{ type: "reverseMigration.form.backspace" }];
        }
        if (press.key.leftArrow) {
            return [{ direction: "left", type: "reverseMigration.form.cursorMove" }];
        }
        if (press.key.rightArrow) {
            return [{ direction: "right", type: "reverseMigration.form.cursorMove" }];
        }
        if (press.key.return) {
            return [{ type: "reverseMigration.form.submit" }];
        }
        if (press.input.length > 0 && !press.key.ctrl) {
            return [
                { text: press.input, type: "reverseMigration.form.append" },
            ];
        }
        return [];
    }

    #forConfirm(press: TuiKeyPress): TuiUiIntent[] {
        const scroll = overlayScroll(press);
        if (scroll !== undefined) return [scroll];
        if ((press.key.tab && press.key.shift) || press.key.leftArrow) {
            return [{ direction: "previous", type: "focus.move" }];
        }
        if (press.key.tab || press.key.rightArrow) {
            return [{ direction: "next", type: "focus.move" }];
        }
        if (press.key.return) {
            return [{ type: "confirm.accept" }];
        }
        return [];
    }

    #forApprovalDetail(press: TuiKeyPress): TuiUiIntent[] {
        const scroll = overlayScroll(press);
        if (scroll !== undefined) return [scroll];
        if ((press.key.tab && press.key.shift) || press.key.upArrow) {
            return [{ direction: "previous", type: "focus.move" }];
        }
        if (press.key.tab || press.key.downArrow) {
            return [{ direction: "next", type: "focus.move" }];
        }
        if (press.key.return) {
            return [{ type: "focus.activate" }];
        }
        return [];
    }

    #forSearch(press: TuiKeyPress): TuiUiIntent[] {
        if (press.key.backspace || press.key.delete) {
            return [{ type: "search.backspace" }];
        }
        if (press.key.leftArrow) {
            return [{ direction: "left", type: "search.cursorMove" }];
        }
        if (press.key.rightArrow) {
            return [{ direction: "right", type: "search.cursorMove" }];
        }
        if (press.key.return) {
            return [{ type: "search.submit" }];
        }
        if (press.input.length > 0 && !press.key.ctrl) {
            return [{ text: press.input, type: "search.append" }];
        }
        return [];
    }

    #forContextMessage(press: TuiKeyPress): TuiUiIntent[] {
        if (press.key.ctrl && press.input.toLowerCase() === "o") return [{ type: "history.loadOlder" }];
        if (press.key.ctrl && press.input.toLowerCase() === "r") return [{ type: "page.reload" }];
        if (press.key.backspace || press.key.delete) {
            return [{ type: "contextMessage.backspace" }];
        }
        if (press.key.return) {
            return [{ type: "contextMessage.submit" }];
        }
        if (press.key.leftArrow) {
            return [
                { direction: "left", type: "contextMessage.cursorMove" },
            ];
        }
        if (press.key.rightArrow) {
            return [
                { direction: "right", type: "contextMessage.cursorMove" },
            ];
        }
        if (press.key.pageUp) return [{ type: "screen.pageUp" }];
        if (press.key.pageDown) return [{ type: "screen.pageDown" }];
        if (press.key.home) return [{ type: "screen.home" }];
        if (press.key.end) return [{ type: "screen.end" }];
        if (press.input.length > 0 && !press.key.ctrl) {
            return [{ text: press.input, type: "contextMessage.append" }];
        }
        return [];
    }

    #forToolForm(press: TuiKeyPress): TuiUiIntent[] {
        if (press.key.backspace || press.key.delete) {
            return [{ type: "toolForm.backspace" }];
        }
        if (press.key.leftArrow) {
            return [{ direction: "left", type: "toolForm.cursorMove" }];
        }
        if (press.key.rightArrow) {
            return [{ direction: "right", type: "toolForm.cursorMove" }];
        }
        if (press.key.return) {
            return [{ type: "toolForm.submit" }];
        }
        if (press.input.length > 0 && !press.key.ctrl) {
            return [{ text: press.input, type: "toolForm.append" }];
        }
        return [];
    }

    #forEditor(press: TuiKeyPress, _mode: "form" | "wizard"): TuiUiIntent[] {
        if (press.key.ctrl && (press.input === "s" || press.input === "S")) {
            return [{ type: "editor.save" }];
        }
        if (press.key.ctrl && press.input === "d") {
            return [{ type: "editor.discard" }];
        }
        if (press.key.tab && press.key.shift) {
            return [{ direction: "previous", type: "focus.move" }];
        }
        if (press.key.tab) {
            return [{ direction: "next", type: "focus.move" }];
        }
        if (press.key.upArrow) {
            return [{ direction: "up", type: "focus.move" }];
        }
        if (press.key.downArrow) {
            return [{ direction: "down", type: "focus.move" }];
        }
        if (press.key.return) {
            return [{ type: "focus.activate" }];
        }
        if (press.key.leftArrow) {
            return [{ direction: "left", type: "editor.cursorMove" }];
        }
        if (press.key.rightArrow) {
            return [{ direction: "right", type: "editor.cursorMove" }];
        }
        if (press.key.backspace || press.key.delete) {
            return [{ type: "editor.backspace" }];
        }
        if (press.input.length > 0 && !press.key.ctrl) {
            return [{ text: press.input, type: "editor.append" }];
        }
        return [];
    }

    #forMainScopes(press: TuiKeyPress): TuiUiIntent[] {
        if (press.key.ctrl && press.input.toLowerCase() === "o") return [{ type: "history.loadOlder" }];
        const instanceIndex = shiftedInstanceIndex(press);
        if (instanceIndex !== undefined) {
            return [{ index: instanceIndex, type: "instance.selectIndex" }];
        }
        if (press.input === "0") {
            return [{ page: "overview", type: "page.select" }];
        }
        if (isShortcutDigit(press.input)) {
            const page = pageFromShortcut(Number(press.input));
            return page === undefined ? [] : [{ page, type: "page.select" }];
        }
        if (press.key.tab && press.key.shift) {
            return [{ direction: "previous", type: "focus.move" }];
        }
        if (press.key.tab) {
            return [{ direction: "next", type: "focus.move" }];
        }
        if (press.key.upArrow) {
            return [{ direction: "up", type: "focus.move" }];
        }
        if (press.key.downArrow) {
            return [{ direction: "down", type: "focus.move" }];
        }
        if (press.key.leftArrow) {
            return [{ direction: "left", type: "focus.move" }];
        }
        if (press.key.rightArrow) {
            return [{ direction: "right", type: "focus.move" }];
        }
        if (press.key.pageUp) {
            return [{ type: "screen.pageUp" }];
        }
        if (press.key.pageDown) {
            return [{ type: "screen.pageDown" }];
        }
        if (press.key.home) {
            return [{ type: "screen.home" }];
        }
        if (press.key.end) {
            return [{ type: "screen.end" }];
        }
        if (press.key.return) {
            return [{ type: "focus.activate" }];
        }
        if (press.key.backspace) {
            return [{ type: "ui.cancel" }];
        }
        if (press.input === " ") {
            return [{ type: "screen.toggle" }];
        }
        if (press.input === "d") {
            return [{ type: "messages.hideFocused" }];
        }
        if (press.input === "u") {
            return [{ type: "messages.restoreFocused" }];
        }
        if (press.input === "m" || press.input === "M") {
            return [{ type: "contextMessage.openCurrent" }];
        }
        if (press.input === "l" || press.input === "L") {
            return [{ type: "history.loadOlder" }];
        }
        if (press.input === "/") {
            return [{ type: "search.open" }];
        }
        if (press.input === "?") {
            return [{ type: "ui.help" }];
        }
        if (press.input === "r" || press.input === "R") {
            return [{ type: "page.reload" }];
        }
        if (press.input === "K") {
            return [{ type: "terminal.requestKill" }];
        }
        if (press.input === "i" || press.input === "I") {
            return [{ type: "reverseInvites.open" }];
        }
        if (press.input === "g" || press.input === "G") {
            return [{ type: "reverseMigration.open" }];
        }
        return [];
    }
}

function isShortcutDigit(
    input: string,
): input is "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" {
    return (
        input === "1" ||
        input === "2" ||
        input === "3" ||
        input === "4" ||
        input === "5" ||
        input === "6" ||
        input === "7" ||
        input === "8" ||
        input === "9"
    );
}

function normalizeKeyPresses(press: TuiKeyPress): TuiKeyPress[] {
    const normalizedKey =
        press.key.delete && !press.key.backspace
            ? { ...press.key, backspace: true, delete: false }
            : press.key;
    if (normalizedKey.return) {
        return [
            {
                ...press,
                input: press.input.replace(/[\r\n]+$/u, ""),
                key: normalizedKey,
            },
        ];
    }
    const trailingNewline = /[\r\n]+$/u.exec(press.input);
    if (trailingNewline === null) {
        return [{ ...press, key: normalizedKey }];
    }
    const text = press.input.slice(0, trailingNewline.index);
    return [
        ...(text.length === 0
            ? []
            : [{ ...press, input: text, key: normalizedKey }]),
        { ...press, input: "", key: { ...normalizedKey, return: true } },
    ];
}

function shiftedInstanceIndex(press: TuiKeyPress): number | undefined {
    if (press.key.shift && isShortcutDigit(press.input)) {
        return Number(press.input) - 1;
    }

    if (press.input.length !== 1) {
        return undefined;
    }
    const symbols = "!@#$%^&*()";
    const index = symbols.indexOf(press.input);
    return index === -1 ? undefined : index;
}

function overlayScroll(press: TuiKeyPress): TuiUiIntent | undefined {
    if (press.key.pageUp) return { delta: -10, type: "overlay.scroll" };
    if (press.key.pageDown) return { delta: 10, type: "overlay.scroll" };
    if (press.key.home) return { delta: -1_000_000, type: "overlay.scroll" };
    if (press.key.end) return { delta: 1_000_000, type: "overlay.scroll" };
    return undefined;
}
