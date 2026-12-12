import type { TuiInteractionProjection } from "../Projection.js";
import { tuiApprovalFields, tuiConfirmationBodyText, tuiOverlayBodyLayout } from "../../layout/Overlay.js";
import type { TuiUiIntent } from "../../state/Interaction.js";
import { errorMessage } from "@portable-devshell/shared";
import type { TuiAppStore } from "../../state/store/App.js";
import {
    topTuiOverlay,
    type TuiConfirmationOverlay,
    type TuiTextDetailOverlay,
} from "../../state/Overlay.js";
import { isTuiSearchablePage } from "../../state/route/Navigation.js";
import { wrapTerminalText, tuiTextDetailBodyRows } from "../../terminal/Public.js";
import type { TuiFocusManager } from "../focus/Manager.js";
import type { TuiCommandDispatcherFocus } from "./navigation/Focus.js";

export interface TuiCommandDispatcherOverlayOptions {
    projection: TuiInteractionProjection;
    dispatch?(intent: TuiUiIntent): Promise<boolean>;
    focus: TuiCommandDispatcherFocus;
    focusManager: TuiFocusManager;
    store: TuiAppStore;
}

export class TuiCommandDispatcherOverlay {
    readonly #projection: TuiInteractionProjection;
    readonly #dispatch?: (intent: TuiUiIntent) => Promise<boolean>;
    readonly #focus: TuiCommandDispatcherFocus;
    readonly #focusManager: TuiFocusManager;
    readonly #store: TuiAppStore;

    constructor(options: TuiCommandDispatcherOverlayOptions) {
        this.#projection = options.projection;
        this.#dispatch = options.dispatch;
        this.#focus = options.focus;
        this.#focusManager = options.focusManager;
        this.#store = options.store;
    }

    async dispatch(intent: TuiUiIntent): Promise<boolean | undefined> {
        switch (intent.type) {
            case "overlay.scroll":
                return this.#scrollOverlay(intent.delta);
            case "search.open":
                return this.#openSearch();
            case "search.append":
                return this.#editSearch(intent.text, false);
            case "search.backspace":
                return this.#editSearch("", true);
            case "search.cursorMove":
                return this.#moveSearchCursor(intent.direction);
            case "search.submit":
                return this.#closeOverlay("search");
            case "confirm.focus":
                return this.#focusConfirmation(intent.button);
            case "confirm.accept":
                return await this.#acceptConfirm();
            case "confirm.cancel":
            case "overlay.closeConfirm":
                return this.#closeConfirmation();
            case "overlay.openConfirm":
                this.#openConfirmation(intent);
                return true;
            case "textDetail.open":
                this.#openTextDetail(intent);
                return true;
            case "textDetail.close":
                return this.#closeOverlay("text-detail");
            case "textDetail.scroll":
                return this.#scrollTextDetail(intent.delta);
            default:
                return undefined;
        }
    }

    cancelPassiveScope(): boolean {
        const overlay = topTuiOverlay(
            this.#store.getState().interaction.overlays,
        );
        if (overlay === undefined) return false;
        if (overlay.kind === "confirmation") return this.#closeConfirmation();
        return this.#closeOverlay(overlay.kind);
    }

    #scrollOverlay(delta: number): boolean {
        const overlay = topTuiOverlay(this.#store.getState().interaction.overlays);
        if (overlay?.kind !== "approval" && overlay?.kind !== "confirmation") return false;
        let body: string;
        if (overlay.kind === "confirmation") {
            body = tuiConfirmationBodyText(overlay);
        } else {
            const approval = this.#projection.domains.approval(overlay.instance).approvals
                .find((item) => item.approvalId === overlay.approvalId);
            if (approval === undefined) return false;
            const call = this.#projection.domains.toolCalls.instances[overlay.instance]?.calls
                .find((item) => item.callId === approval.callId);
            body = tuiApprovalFields(approval, call).map(([label, value]) => `${label}: ${value}`).join("\n");
        }
        const layout = tuiOverlayBodyLayout(body, this.#focus.mainContentColumns(),
            this.#focus.mainViewportRows(), overlay.scrollOffset,
            overlay.kind === "confirmation"
                ? wrapTerminalText(overlay.title, Math.max(1, this.#focus.mainContentColumns() - 4)).length : 1);
        const scrollOffset = Math.max(0, Math.min(layout.offset + delta, layout.total - layout.rows));
        this.#store.replaceTopOverlay({ ...overlay, scrollOffset });
        return true;
    }

    #openSearch(): boolean {
        const page = this.#store.getState().ui.selectedPage;
        if (!isTuiSearchablePage(page)) return false;
        const current = this.#store.getState().ui.searchQueries[page] ?? "";
        this.#focusManager.pushRestore("search");
        this.#store.pushOverlay({ cursor: current.length, kind: "search", page });
        return true;
    }

    #editSearch(text: string, backspace: boolean): boolean {
        const page = this.#store.getState().ui.selectedPage;
        const current = this.#store.getState().ui.searchQueries[page] ?? "";
        const overlay = topTuiOverlay(this.#store.getState().interaction.overlays);
        const rawCursor =
            overlay?.kind === "search" && overlay.cursor !== undefined
                ? overlay.cursor
                : current.length;
        const cursor = Math.max(0, Math.min(rawCursor, current.length));
        let nextValue = current;
        let nextCursor = cursor;
        if (backspace) {
            if (cursor > 0) {
                nextValue = `${current.slice(0, cursor - 1)}${current.slice(cursor)}`;
                nextCursor = cursor - 1;
            }
        } else if (text.length > 0) {
            nextValue = `${current.slice(0, cursor)}${text}${current.slice(cursor)}`;
            nextCursor = cursor + text.length;
        }
        this.#store.setSearchQuery(page, nextValue);
        if (overlay?.kind === "search") {
            this.#store.replaceTopOverlay({ ...overlay, cursor: nextCursor });
        }
        this.#focus.syncMainFocus();
        return true;
    }

    #moveSearchCursor(direction: "left" | "right"): boolean {
        const overlay = topTuiOverlay(this.#store.getState().interaction.overlays);
        if (overlay?.kind !== "search") return false;
        const page = this.#store.getState().ui.selectedPage;
        const current = this.#store.getState().ui.searchQueries[page] ?? "";
        const cursor = Math.max(
            0,
            Math.min(overlay.cursor ?? current.length, current.length),
        );
        const nextCursor =
            direction === "left"
                ? Math.max(0, cursor - 1)
                : Math.min(current.length, cursor + 1);
        this.#store.replaceTopOverlay({ ...overlay, cursor: nextCursor });
        return true;
    }

    #openConfirmation(
        intent: Extract<TuiUiIntent, { type: "overlay.openConfirm" }>,
    ): void {
        this.#focusManager.pushRestore("confirm");
        this.#store.pushOverlay({
            body: intent.body,
            cancelLabel: intent.cancelLabel ?? "Cancel",
            confirmIntent: intent.confirmIntent,
            confirmLabel: intent.confirmLabel ?? "Confirm",
            kind: "confirmation",
            selectedAction: "cancel",
            title: intent.title,
        });
    }

    #focusConfirmation(button: "cancel" | "confirm"): boolean {
        const overlay = topTuiOverlay(
            this.#store.getState().interaction.overlays,
        );
        if (overlay?.kind !== "confirmation") return false;
        if (overlay.busy === true) return true;
        this.#store.replaceTopOverlay({ ...overlay, selectedAction: button });
        return true;
    }

    async #acceptConfirm(): Promise<boolean> {
        const overlay = topTuiOverlay(
            this.#store.getState().interaction.overlays,
        );
        if (overlay?.kind !== "confirmation") return false;
        if (overlay.busy === true) return true;
        if (overlay.selectedAction === "cancel")
            return this.#closeOverlay("confirmation");
        const confirmIntent = overlay.confirmIntent;
        if (this.#dispatch === undefined) return false;
        const operation: TuiConfirmationOverlay = {
            ...overlay,
            busy: true,
            error: undefined,
        };
        this.#store.replaceTopOverlay(operation);
        try {
            const succeeded = await this.#dispatch(confirmIntent);
            const actionChangedFocus =
                this.#focusManager.currentMode() !== "confirm";
            const current = topTuiOverlay(
                this.#store.getState().interaction.overlays,
            );
            if (current !== operation) return succeeded;
            if (succeeded) {
                const closed = actionChangedFocus
                    ? this.#closeConfirmationWithoutRestore()
                    : this.#closeOverlay("confirmation");
                if (confirmationOwnsApprovalDetail(confirmIntent)) {
                    await this.#dispatch({ type: "approval.back" });
                }
                return closed;
            }
            this.#store.replaceTopOverlay({
                ...current,
                busy: false,
                error: "Action could not be completed.",
            });
            return true;
        } catch (error) {
            const current = topTuiOverlay(
                this.#store.getState().interaction.overlays,
            );
            if (current === operation) {
                this.#store.replaceTopOverlay({
                    ...current,
                    busy: false,
                    error: errorMessage(error),
                });
            }
            return true;
        }
    }

    #closeConfirmation(): boolean {
        const overlay = topTuiOverlay(
            this.#store.getState().interaction.overlays,
        );
        if (overlay?.kind !== "confirmation") return false;
        return overlay.busy === true
            ? true
            : this.#closeOverlay("confirmation");
    }

    #closeConfirmationWithoutRestore(): boolean {
        const overlay = topTuiOverlay(
            this.#store.getState().interaction.overlays,
        );
        if (overlay?.kind !== "confirmation") return false;
        this.#store.popOverlay();
        this.#focusManager.discardRestore();
        return true;
    }

    #openTextDetail(
        intent: Extract<TuiUiIntent, { type: "textDetail.open" }>,
    ): void {
        this.#focusManager.pushRestore("textDetail");
        this.#store.pushOverlay({
            body: intent.body,
            image: intent.image,
            ...(intent.imageGallery === undefined
                ? {}
                : { imageGallery: intent.imageGallery }),
            ...(intent.imageSessionId === undefined
                ? {}
                : { imageSessionId: intent.imageSessionId }),
            kind: "text-detail",
            scrollOffset: 0,
            title: intent.title,
        });
    }

    #scrollTextDetail(delta: number): boolean {
        const overlay = topTuiOverlay(
            this.#store.getState().interaction.overlays,
        );
        if (overlay?.kind !== "text-detail") return false;
        const width = Math.max(20, this.#focus.mainContentColumns());
        const viewportRows = tuiTextDetailBodyRows(
            this.#focus.mainViewportRows(),
            overlay.image !== undefined,
        );
        const maxOffset = Math.max(
            0,
            wrapTerminalText(overlay.body, width).length - viewportRows,
        );
        const nextOffset = Math.min(
            Math.max(0, overlay.scrollOffset + delta),
            maxOffset,
        );
        if (nextOffset === overlay.scrollOffset) return true;
        this.#store.replaceTopOverlay({
            ...overlay,
            scrollOffset: nextOffset,
        });
        return true;
    }

    #closeOverlay(
        expectedKind:
            | TuiConfirmationOverlay["kind"]
            | TuiTextDetailOverlay["kind"]
            | "search"
            | "tool-form"
            | "approval"
            | "reverse-invites"
            | "reverse-migration",
    ): boolean {
        const overlay = topTuiOverlay(
            this.#store.getState().interaction.overlays,
        );
        if (overlay?.kind !== expectedKind) return false;
        this.#store.popOverlay();
        this.#focusManager.restore();
        return true;
    }
}

function confirmationOwnsApprovalDetail(intent: TuiUiIntent): boolean {
    return (
        intent.type === "approval.decide" ||
        intent.type === "approval.confirmDeny"
    );
}
