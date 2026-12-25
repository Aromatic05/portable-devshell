import type {
    InstanceCreateDraft,
    InstanceCreateSchema,
    InstanceCreateSummary,
    ConfigBatchUpdateRequest,
    ConfigDraft,
    ArtifactViewImageResult,
    MessagePreferencesPatch,
    JsonValue,
    ReverseInviteCreateInput,
    ReverseInviteCreateResult,
    ReverseInviteRecord,
    ReverseMigrationDirective,
    ToolCallRecord,
} from "@portable-devshell/shared";

import type { TuiFocusManager } from "../focus/Manager.js";
import { editText, type TextEdit } from "./TextEdit.js";
import type { TuiUiIntent } from "../../state/Interaction.js";
import type { TuiAppStore } from "../../state/store/App.js";
import { topTuiOverlay } from "../../state/Overlay.js";
import type { TuiPageId } from "../../state/Ui.js";
import { currentTuiRoute } from "../../state/route/State.js";
import type { TuiInteractionProjection } from "../Projection.js";
import { TuiCommandDispatcherAudit, type TuiArtifactViewImageRequest } from "./action/Audit.js";
import { TuiCommandDispatcherDetail } from "./action/Detail.js";
import { TuiCommandDispatcherEditor } from "./action/Editor.js";
import { TuiCommandDispatcherReverse } from "./action/Reverse.js";
import { TuiCommandDispatcherFocus } from "./navigation/Focus.js";
import { TuiCommandDispatcherNavigation } from "./navigation/Navigation.js";

export interface TuiCommandDispatcherOptions {
    focusManager: TuiFocusManager;
    mainBoxInnerColumns?(): number;
    mainContentColumns?(): number;
    onApprovalDecision(
        instance: string,
        approvalId: string,
        decision: "approve" | "deny",
    ): Promise<void>;
    onArtifactRevokeShare?(shareId: string): Promise<void>;
    onArtifactShareUrl?(shareId: string): Promise<string>;
    onArtifactCancelTransfer?(transferId: string): Promise<void>;
    onArtifactViewImage?(
        instance: string,
        input: TuiArtifactViewImageRequest,
    ): Promise<ArtifactViewImageResult>;
    onInstanceAction(
        action: "refresh" | "restart" | "start" | "stop",
        instance: string,
    ): Promise<void>;
    onCreateReverseCode?(
        instance: string,
    ): Promise<import("@portable-devshell/shared").ReverseDeviceCodeResult>;
    onRevokeReverseToken?(instance: string): Promise<void>;
    onListReverseInvites?(): Promise<{ invites: ReverseInviteRecord[] }>;
    onCreateReverseInvite?(input?: ReverseInviteCreateInput): Promise<ReverseInviteCreateResult>;
    onRevokeReverseInvite?(inviteId: string): Promise<{ inviteId: string; revoked: true }>;
    onGetReverseMigrationStatus?(): Promise<{
        migration: ReverseMigrationDirective | null;
    }>;
    onStartReverseMigration?(input: {
        controllerUrl: string;
        spkiSha256?: string;
    }): Promise<ReverseMigrationDirective>;
    onCancelReverseMigration?(): Promise<{ cancelled: boolean }>;
    onOpenTerminal(instance: string): Promise<void>;
    onTerminalKill?(instance: string): Promise<void>;
    mainViewportRows(): number;
    onPageReload(page: TuiPageId, instance: string | undefined): Promise<void>;
    onAuditLoadOlder?(instance: string, ctxId: string): Promise<number>;
    onMessageLoadOlder?(instance: string, ctxId: string): Promise<number>;
    onQuit(): Promise<void>;
    onRedraw(): void;
    onToolCall(instance: string, toolName: string, input: string): Promise<boolean>;
    onToolCallDetail?(instance: string, callId: string): Promise<ToolCallRecord | undefined>;
    onContextMessage?(instance: string, ctxId: string, text: string): Promise<void>;
    onContextDisable?(instance: string, ctxId: string): Promise<void>;
    onContextRenew?(instance: string, ctxId: string): Promise<void>;
    onContextSecrets?(instance: string, ctxId: string): Promise<string>;
    onMessagePreferencesUpdate?(patch: MessagePreferencesPatch): Promise<void>;
    onControlRestart?(): Promise<void>;
    onCreateInstance?(draft: InstanceCreateDraft): Promise<string | undefined>;
    onGetInstanceCreateSchema?(): Promise<InstanceCreateSchema>;
    onConfigUpdate?(request: ConfigBatchUpdateRequest): Promise<JsonValue>;
    onInstanceDangerAction?(action: "delete", instance: string): Promise<void>;
    onInstanceEnabledChange?(instance: string, enabled: boolean): Promise<void>;
    onExtensionManage?(
        action: "disable" | "enable" | "install" | "purge" | "reload" | "remove",
        extensionId: string,
    ): Promise<string | void>;
    onExtensionPageAction?(pageId: string, actionId: string, itemId?: string): Promise<void>;
    onOAuthApprovalDecision?(approvalId: string, decision: "approve" | "deny"): Promise<void>;
    onValidateConfigDraft?(draft: ConfigDraft): Promise<void>;
    onValidateInstanceCreateDraft?(draft: InstanceCreateDraft): Promise<InstanceCreateSummary>;
    projection: TuiInteractionProjection;
    store: TuiAppStore;
}

export class TuiCommandDispatcher {
    readonly #audit: TuiCommandDispatcherAudit;
    readonly #detail: TuiCommandDispatcherDetail;
    readonly #editor: TuiCommandDispatcherEditor;
    readonly #focus: TuiCommandDispatcherFocus;
    readonly #focusManager: TuiFocusManager;
    readonly #navigation: TuiCommandDispatcherNavigation;
    readonly #options: TuiCommandDispatcherOptions;
    readonly #projection: TuiInteractionProjection;
    readonly #reverse: TuiCommandDispatcherReverse;
    readonly #store: TuiAppStore;

    constructor(options: TuiCommandDispatcherOptions) {
        this.#focusManager = options.focusManager;
        this.#options = options;
        this.#projection = options.projection;
        this.#store = options.store;
        this.#focus = new TuiCommandDispatcherFocus({
            mainBoxInnerColumns: options.mainBoxInnerColumns,
            mainContentColumns: options.mainContentColumns,
            mainViewportRows: options.mainViewportRows,
            projection: options.projection,
            store: this.#store,
        });
        this.#audit = new TuiCommandDispatcherAudit({
            dispatch: (intent) => this.dispatch(intent),
            focusManager: this.#focusManager,
            onArtifactViewImage: options.onArtifactViewImage,
            onToolCallDetail: options.onToolCallDetail,
            projection: options.projection,
            store: this.#store,
        });
        this.#editor = new TuiCommandDispatcherEditor({
            dispatch: (intent) => this.dispatch(intent),
            onCreateInstance: options.onCreateInstance ?? unavailable,
            onGetInstanceCreateSchema: options.onGetInstanceCreateSchema ?? unavailable,
            onInstanceAction: options.onInstanceAction,
            onConfigUpdate: options.onConfigUpdate ?? unavailable,
            onValidateConfigDraft: options.onValidateConfigDraft ?? unavailable,
            onValidateInstanceCreateDraft: options.onValidateInstanceCreateDraft ?? unavailable,
            projection: options.projection,
            store: this.#store,
            syncMainFocus: () => this.#focus.syncMainFocus(),
        });
        this.#detail = new TuiCommandDispatcherDetail({
            audit: this.#audit,
            dispatch: (intent) => this.dispatch(intent),
            editor: this.#editor,
            focus: this.#focus,
            onArtifactShareUrl: options.onArtifactShareUrl,
            onCreateReverseCode: options.onCreateReverseCode,
            projection: options.projection,
            store: this.#store,
        });
        this.#navigation = new TuiCommandDispatcherNavigation({
            dispatch: (intent) => this.dispatch(intent),
            focus: this.#focus,
            focusManager: this.#focusManager,
            onContextMessage: options.onContextMessage,
            onPageReload: options.onPageReload,
            onRedraw: options.onRedraw,
            projection: options.projection,
            store: this.#store,
        });
        this.#reverse = new TuiCommandDispatcherReverse({
            dispatch: (intent) => this.dispatch(intent),
            focus: this.#focus,
            focusManager: this.#focusManager,
            onCancelReverseMigration: options.onCancelReverseMigration,
            onCreateReverseInvite: options.onCreateReverseInvite,
            onGetReverseMigrationStatus: options.onGetReverseMigrationStatus,
            onListReverseInvites: options.onListReverseInvites,
            onRevokeReverseInvite: options.onRevokeReverseInvite,
            onStartReverseMigration: options.onStartReverseMigration,
            store: this.#store,
        });
    }

    async dispatch(intent: TuiUiIntent): Promise<boolean> {
        const overlay = topTuiOverlay(this.#store.getState().interaction.overlays);
        if (
            overlay?.kind === "confirmation" &&
            overlay.busy === true &&
            (intent.type === "focus.move" || intent.type === "focus.activate")
        ) {
            return true;
        }
        const navigationResult = await this.#navigation.dispatch(intent);
        if (navigationResult !== undefined) {
            return navigationResult;
        }
        const reverseResult = await this.#reverse.dispatch(intent);
        if (reverseResult !== undefined) {
            return reverseResult;
        }

        switch (intent.type) {
            case "history.loadOlder": {
                const state = this.#store.getState();
                const route = currentTuiRoute(state);
                const instance = state.ui.selectedInstance;
                if (
                    route.page === "messages" &&
                    route.view === "thread" &&
                    this.#options.onMessageLoadOlder !== undefined
                ) {
                    try {
                        const count = await this.#options.onMessageLoadOlder(
                            route.instance,
                            route.ctxId,
                        );
                        const current = currentTuiRoute(this.#store.getState());
                        if (
                            current.page === "messages" &&
                            current.view === "thread" &&
                            current.instance === route.instance &&
                            current.ctxId === route.ctxId
                        )
                            this.#store.setScreenStatus(
                                "messages",
                                count === 0
                                    ? "No older Comments or Reports remain."
                                    : `Loaded ${count} older Comments and Reports.`,
                            );
                    } catch (error) {
                        const current = currentTuiRoute(this.#store.getState());
                        if (
                            current.page === "messages" &&
                            current.view === "thread" &&
                            current.instance === route.instance &&
                            current.ctxId === route.ctxId
                        )
                            this.#store.setScreenStatus(
                                "messages",
                                `Could not load older messages: ${error instanceof Error ? error.message : String(error)}`,
                            );
                    }
                    return true;
                }
                if (
                    instance === undefined ||
                    route.page !== "audit" ||
                    route.view !== "context" ||
                    route.scope !== "context" ||
                    this.#options.onAuditLoadOlder === undefined
                )
                    return false;
                try {
                    const count = await this.#options.onAuditLoadOlder(instance, route.ctxId);
                    this.#store.setScreenStatus(
                        "audit",
                        count === 0
                            ? "No older Context Tool Calls remain."
                            : `Loaded ${count} older Context Tool Calls.`,
                    );
                } catch (error) {
                    this.#store.setScreenStatus(
                        "audit",
                        `Could not load older Context Tool Calls: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }
                return true;
            }
            case "app.requestQuit":
            case "app.quit":
                await this.#options.onQuit();
                return true;
            case "control.restart":
                await (this.#options.onControlRestart ?? unavailable)();
                this.#store.setControlRestartRequired(false);
                this.#store.setScreenStatus(
                    "connections",
                    "Control runtime restarted and MCP configuration reloaded.",
                );
                return true;
            case "focus.activate":
                return await this.#activateCurrentScope();
            case "textDetail.stepImage":
                return await this.#audit.stepImage(intent.delta);
            case "ui.cancel":
                return this.#cancel();
            case "messages.hideFocused":
                return await this.#updateFocusedMessageVisibility(true);
            case "messages.restoreFocused":
                return await this.#updateFocusedMessageVisibility(false);
            case "instance.start":
                await this.#options.onInstanceAction("start", intent.instance);
                return true;
            case "instance.restart":
                await this.#options.onInstanceAction("restart", intent.instance);
                return true;
            case "instance.stop":
                await this.#options.onInstanceAction("stop", intent.instance);
                return true;
            case "reverse.revokeToken":
                await (this.#options.onRevokeReverseToken ?? unavailable)(intent.instance);
                this.#store.setScreenStatus(
                    "connections",
                    `Credential for ${intent.instance} revoked; the remote Worker must re-enroll.`,
                );
                return true;
            case "instance.setEnabled":
                await (this.#options.onInstanceEnabledChange ?? unavailable)(
                    intent.instance,
                    intent.enabled,
                );
                return true;
            case "instance.openTerminal":
                await this.#options.onOpenTerminal(intent.instance);
                return true;
            case "terminal.requestKill": {
                const state = this.#store.getState();
                const instance = state.ui.selectedInstance;
                if (state.ui.selectedPage !== "terminal" || instance === undefined) {
                    return false;
                }
                return await this.dispatch({
                    body: `Kill the persistent terminal for ${instance}? This terminates the remote PTY and cannot be undone.`,
                    confirmIntent: { instance, type: "terminal.kill" },
                    confirmLabel: "Kill Terminal",
                    title: "Confirm Terminal Kill",
                    type: "overlay.openConfirm",
                });
            }
            case "terminal.kill":
                await (this.#options.onTerminalKill ?? unavailable)(intent.instance);
                this.#store.setScreenStatus(
                    "terminal",
                    `Terminal for ${intent.instance} was killed.`,
                );
                return true;
            case "instance.delete":
                await (this.#options.onInstanceDangerAction ?? unavailable)(
                    "delete",
                    intent.instance,
                );
                return true;
            case "extension.manage": {
                const customStatus = await (this.#options.onExtensionManage ?? unavailable)(
                    intent.action,
                    intent.extensionId,
                );
                const verb =
                    intent.action === "purge"
                        ? "removed and purged"
                        : intent.action === "install"
                          ? "installed"
                          : `${intent.action}d`;
                this.#store.setScreenStatus(
                    "extensions",
                    typeof customStatus === "string" && customStatus.length > 0
                        ? customStatus
                        : `Extension "${intent.extensionId}" ${verb}.`,
                );
                return true;
            }
            case "extensionPage.action":
                await (this.#options.onExtensionPageAction ?? unavailable)(
                    intent.pageId,
                    intent.actionId,
                    intent.itemId,
                );
                this.#store.setScreenStatus("extensions", `${intent.actionId} completed.`);
                return true;
            case "context.disable":
                await (this.#options.onContextDisable ?? unavailable)(
                    intent.instance,
                    intent.ctxId,
                );
                this.#store.setScreenStatus("audit", `Context ${intent.ctxId} disabled.`);
                return true;
            case "context.renew":
                await (this.#options.onContextRenew ?? unavailable)(intent.instance, intent.ctxId);
                this.#store.setScreenStatus("audit", `Context ${intent.ctxId} renewed.`);
                return true;
            case "context.secrets": {
                const body = await (this.#options.onContextSecrets ?? unavailable)(
                    intent.instance,
                    intent.ctxId,
                );
                return await this.dispatch({
                    body,
                    title: `Context Secrets (${intent.ctxId})`,
                    type: "textDetail.open",
                });
            }
            case "artifact.revokeShare":
                await (this.#options.onArtifactRevokeShare ?? unavailable)(intent.shareId);
                this.#store.setScreenStatus(
                    "instances",
                    `Artifact share ${intent.shareId} revoked.`,
                );
                return true;
            case "artifact.cancelTransfer":
                await (this.#options.onArtifactCancelTransfer ?? unavailable)(intent.transferId);
                this.#store.setScreenStatus(
                    "instances",
                    `Artifact transfer ${intent.transferId} cancellation requested.`,
                );
                return true;
            case "approval.open":
                this.#audit.openDetail(intent.instance, intent.approvalId);
                return true;
            case "approval.activateAction":
                return await this.#audit.activate(intent.action);
            case "approval.jumpPending":
                return this.#jumpToPendingApproval();
            case "approval.decide":
                return await this.#decideApproval(
                    intent.instance,
                    intent.approvalId,
                    intent.decision,
                );
            case "oauthApproval.decide":
                await (this.#options.onOAuthApprovalDecision ?? unavailable)(
                    intent.approvalId,
                    intent.decision,
                );
                this.#store.setScreenStatus(
                    "connections",
                    intent.decision === "approve"
                        ? "OAuth approval granted."
                        : "OAuth approval denied.",
                );
                return true;
            case "oauthApproval.configure":
                await (this.#options.onConfigUpdate ?? unavailable)({
                    mcp: {
                        oauth2:
                            intent.mode === "tui"
                                ? { approval: "tui" }
                                : {
                                      approval: "token",
                                      ...(intent.token === undefined
                                          ? {}
                                          : { token: intent.token }),
                                  },
                    },
                });
                this.#store.setScreenStatus(
                    "connections",
                    `OAuth2 approval mode changed to ${intent.mode}.`,
                );
                return true;
            case "approval.confirmDeny":
                return await this.#decideApproval(intent.instance, intent.approvalId, "deny");
            case "approval.back":
                this.#audit.returnToPage();
                return true;
            case "toolForm.open": {
                const initialInput = intent.toolName === "bash_run" ? '{"command":""}' : "{}";
                this.#focusManager.pushRestore("toolForm");
                this.#store.pushOverlay({
                    cursor: initialInput.length,
                    input: initialInput,
                    instance: intent.instance,
                    kind: "tool-form",
                    toolName: intent.toolName,
                });
                return true;
            }
            case "toolForm.append":
            case "toolForm.backspace":
            case "toolForm.delete":
            case "toolForm.cursorMove":
                return this.#editToolForm(intent);
            case "toolForm.submit":
                return await this.#submitToolForm();
            case "toolForm.cancel":
                if (
                    topTuiOverlay(this.#store.getState().interaction.overlays)?.kind !== "tool-form"
                )
                    return false;
                this.#store.popOverlay();
                this.#focusManager.restore();
                return true;
            case "editor.open":
                this.#store.setEditor({
                    editing: false,
                    key: intent.key,
                    kind: intent.kind,
                    ...(intent.schema === undefined ? {} : { schema: intent.schema }),
                    ...(intent.kind === "create" ? { step: 1 } : {}),
                });
                this.#store.setFocusScope(intent.kind === "create" ? "wizard" : "form");
                return true;
            case "editor.close":
                this.#editor.close();
                return true;
            case "editor.append":
            case "editor.backspace":
            case "editor.delete":
                return this.#editor.editFocusedField(intent);
            case "editor.cursorMove":
                return this.#editor.moveCursor(intent.direction);
            case "editor.validate":
                return await this.#editor.validate();
            case "editor.save":
                return await this.#editor.save(false);
            case "editor.saveAndRestart":
                return await this.#editor.save(true);
            case "editor.reload":
                return await this.#editor.reload(false);
            case "editor.reloadConfirmed":
                return await this.#editor.reload(true);
            case "editor.discard":
                return await this.#editor.discard();
            case "wizard.step":
                return this.#editor.changeStep(intent.direction);
            default:
                return false;
        }
    }

    async dispatchMany(intents: readonly TuiUiIntent[]): Promise<void> {
        for (const intent of intents) {
            await this.dispatch(intent);
        }
    }

    #cancel(): boolean {
        if (topTuiOverlay(this.#store.getState().interaction.overlays)?.kind === "confirmation") {
            return this.#navigation.cancelPassiveScope();
        }
        const scope = this.#store.getState().interaction.focusScope;
        if (scope === "contextMessage") {
            this.#store.setEditor(undefined);
            this.#store.setFocusScope(
                this.#store.getState().ui.selectedPage === "messages"
                    ? "sidebarContext"
                    : "mainBoxes",
            );
            return true;
        }
        if (scope === "approvalDetail" || scope === "denyConfirm") {
            this.#audit.returnToPage();
            return true;
        }
        if (scope === "form" || scope === "wizard") {
            void this.#editor.discard();
            return true;
        }
        if (scope === "reverseInvitesForm") {
            return this.#reverse.cancelInviteForm();
        }
        if (scope === "reverseMigrationForm") {
            return this.#reverse.cancelMigrationForm();
        }
        return this.#navigation.cancelPassiveScope();
    }

    async #activateCurrentScope(): Promise<boolean> {
        const scope = this.#store.getState().interaction.focusScope;
        if (scope === "sidebarContext" || scope === "sidebarInstances") {
            return await this.#navigation.activateSidebarSelection();
        }
        if (scope === "mainBoxes") {
            const focused = this.#focusManager.currentFocus();
            if (focused?.kind === "line") {
                return await this.#detail.activate();
            }
            if (this.#store.getState().ui.selectedPage === "overview") {
                return this.#navigation.openFocusedRoute();
            }
            const box = this.#options.projection
                .selectMainScreenModel(this.#store.getState())
                .boxes.find((candidate) => candidate.id === this.#store.getState().ui.mainFocusId);
            if (
                this.#store.getState().ui.selectedPage === "instances" &&
                box?.id === "create-instance"
            ) {
                return await this.#editor.openCreateWizard();
            }
            if (box?.primaryAction?.kind === "navigate" && box.disabled !== true) {
                return this.#navigation.openFocusedRoute();
            }
            return await this.dispatch({ type: "screen.toggle" });
        }
        if (scope === "boxDetail") {
            return await this.#detail.activate();
        }
        if (scope === "textDetail") {
            return await this.dispatch({ type: "textDetail.close" });
        }
        if (scope === "approvalDetail" || scope === "denyConfirm") {
            return await this.#audit.activate();
        }
        if (scope === "form" || scope === "wizard") {
            return await this.#editor.activate();
        }
        return true;
    }

    #jumpToPendingApproval(): boolean {
        const state = this.#store.getState();
        const domains = this.#projection.domains;
        const overviewInstances = domains.overview.overview?.instances ?? [];
        const candidates = [
            ...new Set([
                ...(state.ui.selectedInstance === undefined ? [] : [state.ui.selectedInstance]),
                ...overviewInstances
                    .filter((entry) => entry.pendingApprovals > 0)
                    .map((entry) => entry.name),
                ...domains.instances.instances.map((entry) => entry.name),
            ]),
        ];

        for (const instance of candidates) {
            const pending = domains
                .approval(instance)
                .approvals.find((approval) => approval.status === "pending");
            if (pending !== undefined) {
                const targetRoute =
                    pending.ctxId !== undefined && pending.ctxId.length > 0
                        ? ({
                              ctxId: pending.ctxId,
                              page: "audit",
                              scope: "context",
                              view: "context",
                          } as const)
                        : ({ page: "audit", scope: "unscoped", view: "context" } as const);
                this.#store.setSelectedInstance(instance);
                this.#store.setSelectedPage("audit");
                this.#store.resetRoute();
                this.#store.pushRoute(targetRoute);
                this.#store.setFocusScope("mainBoxes");
                this.#store.setMainFocusId(`approval-${pending.approvalId}`);
                this.#audit.openDetail(instance, pending.approvalId);
                return true;
            }
        }

        const pendingOverview = overviewInstances.find((entry) => entry.pendingApprovals > 0);
        if (pendingOverview !== undefined) {
            this.#store.setSelectedInstance(pendingOverview.name);
            this.#store.setSelectedPage("audit");
            this.#store.setFocusScope("mainBoxes");
            this.#focus.syncMainFocus();
            this.#store.setScreenStatus(
                "audit",
                `Jumped to pending approvals on ${pendingOverview.name}.`,
            );
            return true;
        }

        if (domains.mcp.approvals.some((approval) => approval.status === "pending")) {
            this.#store.setSelectedPage("connections");
            this.#store.setFocusScope("mainBoxes");
            this.#focus.syncMainFocus();
            this.#store.setScreenStatus("connections", "Jumped to pending OAuth approvals.");
            return true;
        }

        this.#store.setScreenStatus(state.ui.selectedPage, "No pending approvals.");
        return false;
    }

    async #decideApproval(
        instance: string,
        approvalId: string,
        decision: "approve" | "deny",
    ): Promise<boolean> {
        const overlay = topTuiOverlay(this.#store.getState().interaction.overlays);
        await this.#options.onApprovalDecision(instance, approvalId, decision);
        if (topTuiOverlay(this.#store.getState().interaction.overlays) === overlay) {
            this.#audit.returnToPage();
        }
        return true;
    }

    async #updateFocusedMessageVisibility(hidden: boolean): Promise<boolean> {
        const state = this.#store.getState();
        if (
            state.ui.selectedPage !== "messages" ||
            state.interaction.focusScope !== "sidebarContext" ||
            (hidden && state.ui.messageScope === "hidden") ||
            (!hidden && state.ui.messageScope !== "hidden")
        ) {
            return false;
        }
        const cursor = state.interaction.sidebarCursor;
        if (cursor?.kind !== "context") return false;
        const entry = this.#projection
            .selectSidebarModel(state)
            .context.items.find((candidate) => candidate.id === cursor.id);
        if (entry === undefined) return false;
        const ctxIds =
            entry.target.kind === "messageSession"
                ? [entry.target.route.ctxId]
                : entry.target.kind === "messageProject"
                  ? entry.target.ctxIds
                  : [];
        if (ctxIds.length === 0) return false;
        await (this.#options.onMessagePreferencesUpdate ?? unavailable)({
            hiddenContexts: Object.fromEntries(
                ctxIds.map((ctxId) => [ctxId, hidden ? true : null]),
            ),
        });
        const route = currentTuiRoute(this.#store.getState());
        if (
            hidden &&
            route.page === "messages" &&
            route.view === "thread" &&
            ctxIds.includes(route.ctxId)
        ) {
            this.#store.resetRoute();
        }
        this.#store.setSidebarCursor({
            id: `messages:scope:${this.#store.getState().ui.messageScope}`,
            kind: "context",
        });
        this.#store.setScreenStatus(
            "messages",
            `${ctxIds.length === 1 ? "Message" : `${ctxIds.length} messages`} ${hidden ? "hidden" : "restored"}.`,
        );
        return true;
    }

    #editToolForm(edit: TextEdit): boolean {
        const form = topTuiOverlay(this.#store.getState().interaction.overlays);
        if (form?.kind !== "tool-form") return false;
        const { value, cursor } = editText(form.input, form.cursor, edit);
        this.#store.replaceTopOverlay({ ...form, cursor, input: value });
        return true;
    }

    async #submitToolForm(): Promise<boolean> {
        const form = topTuiOverlay(this.#store.getState().interaction.overlays);
        if (form?.kind !== "tool-form") return false;
        if (await this.#options.onToolCall(form.instance, form.toolName, form.input)) {
            this.#store.popOverlay();
            this.#focusManager.restore();
        }
        return true;
    }
}

async function unavailable(): Promise<never> {
    throw new Error("Control RPC handler is unavailable.");
}
