import { statelessMcpContextId } from "@portable-devshell/shared";
import type { TuiUiIntent } from "../../../state/Interaction.js";
import type { TuiAppStore } from "../../../state/store/App.js";
import type { TuiPageId } from "../../../state/Ui.js";
import type { TuiInteractionProjection } from "../../Projection.js";
import type { TuiFocusManager } from "../../focus/Manager.js";
import type { TuiCommandDispatcherFocus } from "./Focus.js";
import { TuiCommandDispatcherOverlay } from "../Overlay.js";
import { TuiCommandDispatcherViewport } from "./Viewport.js";
import { selectTuiOverviewInstanceName } from "../../../state/route/Overview.js";
import { topTuiOverlay } from "../../../state/Overlay.js";
import {
    currentTuiRoute,
    currentTuiRouteScrollKey,
} from "../../../state/route/State.js";
import {
    contextMessageDraftKey,
    readContextMessageDraft,
} from "../../../state/editor/MessageDraft.js";
import {
    nextTuiGraphemeCursor,
    normalizeTuiGraphemeCursor,
    previousTuiGraphemeCursor,
} from "../../selection/Model.js";
import { buildContextualHelpLines } from "../../../state/route/Help.js";

export interface TuiCommandDispatcherNavigationOptions {
    dispatch?(intent: TuiUiIntent): Promise<boolean>;
    focus: TuiCommandDispatcherFocus;
    focusManager: TuiFocusManager;
    onContextMessage?(
        instance: string,
        ctxId: string,
        text: string,
    ): Promise<void>;
    onPageReload(page: TuiPageId, instance: string | undefined): Promise<void>;
    onRedraw(): void;
    projection: TuiInteractionProjection;
    store: TuiAppStore;
}

export class TuiCommandDispatcherNavigation {
    readonly #pendingMessages = new Set<string>();
    readonly #focus: TuiCommandDispatcherFocus;
    readonly #focusManager: TuiFocusManager;
    readonly #onContextMessage?: TuiCommandDispatcherNavigationOptions["onContextMessage"];
    readonly #onPageReload: TuiCommandDispatcherNavigationOptions["onPageReload"];
    readonly #onRedraw: () => void;
    readonly #projection: TuiInteractionProjection;
    readonly #overlay: TuiCommandDispatcherOverlay;
    readonly #store: TuiAppStore;
    readonly #viewport: TuiCommandDispatcherViewport;

    constructor(options: TuiCommandDispatcherNavigationOptions) {
        this.#focus = options.focus;
        this.#focusManager = options.focusManager;
        this.#onContextMessage = options.onContextMessage;
        this.#onPageReload = options.onPageReload;
        this.#onRedraw = options.onRedraw;
        this.#projection = options.projection;
        this.#store = options.store;
        this.#overlay = new TuiCommandDispatcherOverlay({
            projection: options.projection,
            dispatch: options.dispatch,
            focus: options.focus,
            focusManager: options.focusManager,
            store: options.store,
        });
        this.#viewport = new TuiCommandDispatcherViewport({
            focus: options.focus,
            focusManager: options.focusManager,
            projection: options.projection,
            store: options.store,
        });
    }

    async dispatch(intent: TuiUiIntent): Promise<boolean | undefined> {
        switch (intent.type) {
            case "page.select":
                return await this.#selectPage(intent.page);
            case "instance.selectIndex":
                return this.#selectInstanceIndex(intent.index);
            case "sidebar.scroll":
                return this.#scrollSidebar(intent.section, intent.delta);
            case "page.reload":
                return await this.#reloadPage();
            case "ui.help":
                return (
                    (await this.#overlay.dispatch({
                        body: buildContextualHelpLines(
                            this.#store.getState(),
                        ).join("\n"),
                        title: `${this.#store.getState().ui.selectedPage} · help`,
                        type: "textDetail.open",
                    })) ?? false
                );
            case "ui.redraw":
                this.#store.bumpRedrawNonce();
                this.#onRedraw();
                return true;
            case "focus.scope.set":
                this.#store.setFocusScope(intent.focusScope);
                return true;
            case "mainFocus.set":
                this.#store.setMainFocusId(intent.id);
                return true;
            case "ui.toggleExpanded":
                this.#store.toggleExpanded(intent.key);
                return true;
            case "screen.setStatus":
                this.#store.setScreenStatus(intent.page, intent.status);
                return true;
            case "screen.clearStatus":
                this.#store.setScreenStatus(
                    this.#store.getState().ui.selectedPage,
                    undefined,
                );
                return true;
            case "contextMessage.openCurrent":
                return this.#openContextMessage();
            case "contextMessage.edit":
                return this.#startContextMessageEditing();
            case "contextMessage.append":
                return this.#editContextMessageDraft(intent.text, false);
            case "contextMessage.backspace":
                return this.#editContextMessageDraft("", true);
            case "contextMessage.cursorMove":
                return this.#moveContextMessageCursor(intent.direction);
            case "contextMessage.submit":
                return await this.#submitContextMessage();
            default:
                break;
        }

        const overlayResult = await this.#overlay.dispatch(intent);
        return overlayResult ?? this.#viewport.dispatch(intent);
    }

    async activateSidebarSelection(): Promise<boolean> {
        const cursor = this.#store.getState().interaction.sidebarCursor;
        if (cursor?.kind === "context") {
            const entry = this.#projection
                .selectSidebarModel(this.#store.getState())
                .context.items.find((candidate) => candidate.id === cursor.id);
            if (entry === undefined) return false;
            switch (entry.target.kind) {
                case "page":
                    return await this.#selectPage(entry.target.page);
                case "root":
                    this.#store.setSidebarLevel("root");
                    this.#store.setSidebarCursor({
                        id: this.#store.getState().ui.selectedPage,
                        kind: "context",
                    });
                    this.#store.setFocusScope("sidebarContext");
                    return true;
                case "messageScope":
                    this.#store.setMessageScope(entry.target.scope);
                    this.#store.resetRoute();
                    this.#store.setSidebarCursor(cursor);
                    this.#store.setFocusScope("sidebarContext");
                    return true;
                case "messageProject":
                    this.#store.toggleMessageProject(entry.target.workspaceKey);
                    this.#store.setSidebarCursor(cursor);
                    this.#store.setFocusScope("sidebarContext");
                    return true;
                case "messageSession": {
                    const current = currentTuiRoute(this.#store.getState());
                    if (current.page !== "messages") return false;
                    if (current.view === "contexts") {
                        this.#store.pushRoute(entry.target.route);
                    } else {
                        this.#store.replaceRoute(entry.target.route);
                    }
                    this.#store.setSidebarCursor(cursor);
                    this.#store.setScrollOffset(
                        currentTuiRouteScrollKey(this.#store.getState()),
                        Number.MAX_SAFE_INTEGER,
                    );
                    this.#store.setFocusScope("sidebarContext");
                    this.#startContextMessageEditing();
                    return true;
                }
                case "route": {
                    const current = currentTuiRoute(this.#store.getState());
                    if (current.page !== entry.target.route.page) return false;
                    if (current.view === "contexts") {
                        this.#store.pushRoute(entry.target.route);
                    } else {
                        this.#store.replaceRoute(entry.target.route);
                    }
                    this.#store.setSidebarCursor(cursor);
                    if (
                        entry.target.route.page === "messages" &&
                        entry.target.route.view === "thread"
                    ) {
                        this.#store.setScrollOffset(
                            currentTuiRouteScrollKey(this.#store.getState()),
                            Number.MAX_SAFE_INTEGER,
                        );
                        this.#store.setFocusScope("sidebarContext");
                        this.#startContextMessageEditing();
                        return true;
                    }
                    this.#store.setFocusScope("sidebarContext");
                    this.#focus.syncMainFocus();
                    return true;
                }
            }
        } else if (cursor?.kind === "instance") {
            this.#store.setSelectedInstance(cursor.id);
        } else {
            return false;
        }
        this.#focus.syncMainFocus();
        return true;
    }

    cancelPassiveScope(): boolean {
        if (
            topTuiOverlay(this.#store.getState().interaction.overlays) !==
            undefined
        ) {
            return this.#overlay.cancelPassiveScope();
        }
        if (this.#store.popRoute()) {
            this.#focus.syncMainFocus();
            return true;
        }
        if (
            this.#store.getState().interaction.focusScope ===
                "sidebarContext" &&
            this.#store.getState().ui.sidebarLevel === "section"
        ) {
            this.#store.setSidebarLevel("root");
            this.#store.setSidebarCursor({
                id: this.#store.getState().ui.selectedPage,
                kind: "context",
            });
            return true;
        }
        return this.#viewport.cancelPassiveScope();
    }

    openFocusedRoute(): boolean {
        const state = this.#store.getState();
        if (state.ui.selectedPage === "overview") {
            const instance = selectTuiOverviewInstanceName(
                state.ui.mainFocusId,
            );
            if (instance === undefined) {
                this.#store.setScreenStatus(
                    "overview",
                    "Select an instance row first.",
                );
                return false;
            }
            this.#store.setSelectedInstance(instance);
            this.#store.setSelectedPage("instances");
            this.#store.setMainFocusId(`instance:${instance}`);
            this.#focus.syncMainFocus();
            return true;
        }
        const box = this.#projection
            .selectMainScreenModel(state)
            .boxes.find((candidate) => candidate.id === state.ui.mainFocusId);
        if (box?.primaryAction?.kind !== "navigate" || box.disabled === true) {
            this.#store.setScreenStatus(
                state.ui.selectedPage,
                "This box has no detail page.",
            );
            return false;
        }
        this.#store.pushRoute(box.primaryAction.route);
        this.#focus.syncMainFocus();
        return true;
    }

    returnToSidebar(): void {
        this.#viewport.returnToSidebar();
    }

    async #selectPage(page: TuiPageId): Promise<boolean> {
        this.#store.setSelectedPage(page);
        this.#store.setFocusScope("sidebarContext");
        this.#store.setSidebarFocus("context");
        const context = this.#projection
            .selectSidebarModel(this.#store.getState()).context.items;
        const cursor = context.find((entry) => entry.selected) ?? context[0];
        this.#store.setSidebarCursor(
            cursor === undefined
                ? undefined
                : { id: cursor.id, kind: "context" },
        );
        this.#focus.syncMainFocus();
        return true;
    }

    #selectInstanceIndex(index: number): boolean {
        const entry = this.#projection.domains.instances.instances[index];
        if (entry === undefined) {
            this.#store.setScreenStatus(
                this.#store.getState().ui.selectedPage,
                `Instance ${index + 1} is unavailable.`,
            );
            return false;
        }
        this.#store.setSelectedInstance(entry.name);
        this.#store.setSidebarCursor({ id: entry.name, kind: "instance" });
        this.#focus.syncMainFocus();
        return true;
    }

    #scrollSidebar(section: "context" | "instances", delta: number): boolean {
        const state = this.#store.getState();
        const sidebar = this.#projection.selectSidebarModel(state);
        const items =
            section === "context" ? sidebar.context.items : sidebar.instances;
        if (items.length === 0) return false;

        const cursor = state.interaction.sidebarCursor;
        const cursorIndex = items.findIndex((item) =>
            section === "context"
                ? cursor?.kind === "context" && cursor.id === item.id
                : cursor?.kind === "instance" && cursor.id === item.id,
        );
        const selectedIndex = items.findIndex((item) => item.selected);
        const currentIndex =
            cursorIndex >= 0
                ? cursorIndex
                : selectedIndex >= 0
                  ? selectedIndex
                  : 0;
        const nextIndex = Math.min(
            Math.max(0, currentIndex + Math.trunc(delta)),
            items.length - 1,
        );
        if (nextIndex === currentIndex) return true;
        const item = items[nextIndex]!;
        return this.#focusManager.setFocus(
            section === "context"
                ? { id: item.id, kind: "context" }
                : { id: item.id, kind: "instance" },
        );
    }

    #openContextMessage(): boolean {
        const state = this.#store.getState();
        const route = currentTuiRoute(state);
        const instance = state.ui.selectedInstance;
        if (
            instance === undefined ||
            route.page !== "audit" ||
            route.view !== "context" ||
            route.scope !== "context" ||
            route.ctxId === statelessMcpContextId
        ) {
            return false;
        }
        this.#store.pushRoute({
            ctxId: route.ctxId,
            page: "audit",
            scope: "context",
            view: "message",
        });
        const key = contextMessageDraftKey(instance, route.ctxId);
        if (typeof this.#store.getState().ui.formDrafts[key] !== "string") {
            this.#store.setFormDraft(key, "", false);
        }
        this.#store.setMainFocusId("message-composer");
        this.#store.setFocusScope("mainBoxes");
        return true;
    }

    #startContextMessageEditing(): boolean {
        const target = this.#contextMessageTarget();
        if (target === undefined) return false;
        const state = this.#store.getState();
        const draft = readContextMessageDraft(
            state,
            target.instance,
            target.ctxId,
        );
        this.#store.setEditor({
            cursor: draft.length,
            editing: true,
            key: contextMessageDraftKey(target.instance, target.ctxId),
            kind: "comment",
        });
        this.#store.setFocusScope("contextMessage");
        return true;
    }

    #editContextMessageDraft(input: string, backspace: boolean): boolean {
        const target = this.#contextMessageTarget();
        const editor = this.#store.getState().interaction.editor;
        if (
            target === undefined ||
            editor?.kind !== "comment" ||
            editor.editing !== true
        )
            return false;
        const draft = readContextMessageDraft(
            this.#store.getState(),
            target.instance,
            target.ctxId,
        );
        const cursor = normalizeTuiGraphemeCursor(
            draft,
            editor.cursor ?? draft.length,
        );
        const previous = previousTuiGraphemeCursor(draft, cursor);
        const next = backspace
            ? `${draft.slice(0, previous)}${draft.slice(cursor)}`
            : `${draft.slice(0, cursor)}${input}${draft.slice(cursor)}`;
        this.#store.setFormDraft(
            contextMessageDraftKey(target.instance, target.ctxId),
            next,
            true,
        );
        this.#store.setEditor({
            ...editor,
            cursor: backspace ? previous : cursor + input.length,
        });
        this.#store.setScreenStatus(target.page, undefined);
        return true;
    }

    #moveContextMessageCursor(direction: "left" | "right"): boolean {
        const target = this.#contextMessageTarget();
        const editor = this.#store.getState().interaction.editor;
        if (
            target === undefined ||
            editor?.kind !== "comment" ||
            editor.editing !== true
        )
            return false;
        const draft = readContextMessageDraft(
            this.#store.getState(),
            target.instance,
            target.ctxId,
        );
        const cursor = normalizeTuiGraphemeCursor(
            draft,
            editor.cursor ?? draft.length,
        );
        this.#store.setEditor({
            ...editor,
            cursor:
                direction === "left"
                    ? previousTuiGraphemeCursor(draft, cursor)
                    : nextTuiGraphemeCursor(draft, cursor),
        });
        return true;
    }

    async #submitContextMessage(): Promise<boolean> {
        const target = this.#contextMessageTarget();
        if (target === undefined) return false;
        const state = this.#store.getState();
        const text = readContextMessageDraft(
            state,
            target.instance,
            target.ctxId,
        ).trim();
        if (text.length === 0) {
            this.#store.setScreenStatus(
                target.page,
                "Comment cannot be empty.",
            );
            return false;
        }
        if (this.#onContextMessage === undefined) {
            this.#store.setScreenStatus(
                target.page,
                "Context Comment service is unavailable.",
            );
            return false;
        }
        const key = contextMessageDraftKey(target.instance, target.ctxId);
        if (this.#pendingMessages.has(key)) return false;
        const draft = state.ui.formDrafts[key];
        this.#pendingMessages.add(key);
        this.#store.setScreenStatus(target.page, "Queuing comment…");
        // The local input queue must not wait for a remote acknowledgement.
        void (async () => {
            try {
                await this.#onContextMessage!(target.instance, target.ctxId, text);
                const current = this.#store.getState();
                if (current.ui.formDrafts[key] === draft) {
                    this.#store.setFormDraft(key, "", false);
                    const editor = current.interaction.editor;
                    if (editor?.key === key) {
                        this.#store.setEditor({ ...editor, cursor: 0 });
                    }
                }
                this.#store.setScreenStatus(target.page, "Comment queued.");
            } catch (error) {
                this.#store.setScreenStatus(
                    target.page,
                    `Comment failed: ${readErrorMessage(error)}`,
                );
            } finally {
                this.#pendingMessages.delete(key);
            }
        })();
        return true;
    }

    #contextMessageTarget():
        | {
              ctxId: string;
              instance: string;
              page: "audit" | "messages";
          }
        | undefined {
        const state = this.#store.getState();
        const route = currentTuiRoute(state);
        if (route.page === "messages" && route.view === "thread") {
            return {
                ctxId: route.ctxId,
                instance: route.instance,
                page: "messages",
            };
        }
        if (state.ui.selectedInstance === undefined) return undefined;
        if (
            route.page === "audit" &&
            route.view === "message" &&
            route.scope === "context"
        ) {
            return {
                ctxId: route.ctxId,
                instance: state.ui.selectedInstance,
                page: "audit",
            };
        }
        return undefined;
    }

    async #reloadPage(): Promise<boolean> {
        const state = this.#store.getState();
        try {
            await this.#onPageReload(
                state.ui.selectedPage,
                state.ui.selectedInstance,
            );
            this.#store.setScreenStatus(
                state.ui.selectedPage,
                "Page reloaded.",
            );
            this.#focus.syncMainFocus();
            return true;
        } catch (error) {
            this.#store.setScreenStatus(
                state.ui.selectedPage,
                `Reload failed: ${readErrorMessage(error)}`,
            );
            return false;
        }
    }
}

function readErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
