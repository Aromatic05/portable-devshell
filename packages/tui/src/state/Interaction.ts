import type {
    ArtifactViewImageResult,
    InstanceCreateSchema,
    InstanceCreateSummary,
} from "@portable-devshell/shared";

import type { TuiOverlay, TuiTextDetailImageGallery } from "./Overlay.js";
import type { TuiFocusScope, TuiPageId, TuiSidebarCursor } from "./Ui.js";

export type TuiEditorKind = "comment" | "config" | "connector" | "create";

export interface TuiEditorState {
    cursor?: number;
    editing: boolean;
    error?: string;
    key: string;
    kind: TuiEditorKind;
    schema?: InstanceCreateSchema;
    step?: number;
    summary?: InstanceCreateSummary;
}

export type TuiMode = TuiFocusScope;

export interface TuiInteractionState {
    dirty: boolean;
    editor?: TuiEditorState;
    focusScope: TuiFocusScope;
    overlays: readonly TuiOverlay[];
    redrawNonce: number;
    screenStatusByPage: Partial<Record<TuiPageId, string>>;
    selectedDetailLineIds: Record<string, string>;
    sidebarCursor?: TuiSidebarCursor;
}

export type TuiUiIntent =
    | { delta: number; type: "overlay.scroll" }
    | { type: "app.quit" }
    | { type: "app.requestQuit" }
    | { page: TuiPageId; type: "page.select" }
    | { type: "page.reload" }
    | { type: "history.loadOlder" }
    | { type: "control.restart" }
    | { index: number; type: "instance.selectIndex" }
    | {
          direction: "next" | "previous" | "up" | "down" | "left" | "right";
          type: "focus.move";
      }
    | { type: "focus.activate" }
    | { type: "ui.cancel" }
    | { type: "ui.help" }
    | { type: "ui.redraw" }
    | { type: "search.open" }
    | { type: "search.submit" }
    | { text: string; type: "search.append" }
    | { type: "search.backspace" }
    | { type: "search.delete" }
    | { direction: "left" | "right"; type: "search.cursorMove" }
    | { instance: string; toolName: string; type: "toolForm.open" }
    | { text: string; type: "toolForm.append" }
    | { type: "toolForm.backspace" }
    | { type: "toolForm.delete" }
    | { direction: "left" | "right"; type: "toolForm.cursorMove" }
    | { type: "toolForm.submit" }
    | { type: "toolForm.cancel" }
    | {
          kind: TuiEditorKind;
          key: string;
          schema?: InstanceCreateSchema;
          type: "editor.open";
      }
    | { type: "editor.close" }
    | { text: string; type: "editor.append" }
    | { type: "editor.backspace" }
    | { type: "editor.delete" }
    | { direction: "left" | "right"; type: "editor.cursorMove" }
    | { type: "editor.save" }
    | { type: "editor.saveAndRestart" }
    | { type: "editor.reload" }
    | { type: "editor.reloadConfirmed" }
    | { type: "editor.validate" }
    | { direction: "next" | "previous"; type: "wizard.step" }
    | { type: "editor.discard" }
    | { type: "confirm.accept" }
    | { type: "confirm.cancel" }
    | { type: "screen.pageUp" }
    | { type: "screen.pageDown" }
    | { delta: number; type: "screen.scroll" }
    | { type: "screen.home" }
    | { type: "screen.end" }
    | { type: "screen.toggle" }
    | {
          body: string;
          image?: ArtifactViewImageResult;
          imageGallery?: TuiTextDetailImageGallery;
          imageSessionId?: string;
          title: string;
          type: "textDetail.open";
      }
    | { type: "textDetail.close" }
    | { delta: number; type: "textDetail.scroll" }
    | { delta: number; type: "textDetail.stepImage" }
    | {
          delta: number;
          section: "context" | "instances";
          type: "sidebar.scroll";
      }
    | {
          body: string;
          cancelLabel?: string;
          confirmIntent: TuiUiIntent;
          confirmLabel?: string;
          title: string;
          type: "overlay.openConfirm";
      }
    | { type: "overlay.closeConfirm" }
    | { key: string; type: "ui.toggleExpanded" }
    | { focusScope: TuiFocusScope; type: "focus.scope.set" }
    | { id?: string; type: "mainFocus.set" }
    | { button: "cancel" | "confirm"; type: "confirm.focus" }
    | { page: TuiPageId; status: string; type: "screen.setStatus" }
    | { type: "screen.clearStatus" }
    | { type: "messages.hideFocused" }
    | { type: "messages.restoreFocused" }
    | { instance: string; type: "instance.start" }
    | { instance: string; type: "instance.restart" }
    | { enabled: boolean; instance: string; type: "instance.setEnabled" }
    | { instance: string; type: "instance.stop" }
    | { instance: string; type: "reverse.revokeToken" }
    | { instance: string; type: "instance.openTerminal" }
    | { type: "terminal.requestKill" }
    | { instance: string; type: "terminal.kill" }
    | { instance: string; type: "instance.delete" }
    | {
          actionId: string;
          itemId?: string;
          pageId: string;
          type: "extensionPage.action";
      }
    | {
          action: "disable" | "enable" | "install" | "purge" | "reload" | "remove";
          extensionId: string;
          type: "extension.manage";
      }
    | { ctxId: string; instance: string; type: "context.disable" }
    | { ctxId: string; instance: string; type: "context.renew" }
    | { ctxId: string; instance: string; type: "context.secrets" }
    | { shareId: string; type: "artifact.revokeShare" }
    | { transferId: string; type: "artifact.cancelTransfer" }
    | { approvalId: string; instance: string; type: "approval.open" }
    | { action: "approve" | "deny" | "input"; type: "approval.activateAction" }
    | { type: "approval.jumpPending" }
    | { type: "contextMessage.openCurrent" }
    | { type: "contextMessage.edit" }
    | { text: string; type: "contextMessage.append" }
    | { type: "contextMessage.backspace" }
    | { type: "contextMessage.delete" }
    | { direction: "left" | "right"; type: "contextMessage.cursorMove" }
    | { type: "contextMessage.submit" }
    | {
          approvalId: string;
          decision: "approve" | "deny";
          instance: string;
          type: "approval.decide";
      }
    | {
          approvalId: string;
          decision: "approve" | "deny";
          type: "oauthApproval.decide";
      }
    | {
          mode: "token" | "tui";
          token?: string;
          type: "oauthApproval.configure";
      }
    | { type: "approval.back" }
    | { approvalId: string; instance: string; type: "approval.confirmDeny" }
    | { type: "reverseInvites.open" }
    | { type: "reverseInvites.refresh" }
    | { delta: number; type: "reverseInvites.move" }
    | { type: "reverseInvites.openCreate" }
    | { type: "reverseInvites.requestRevoke" }
    | { inviteId: string; type: "reverseInvites.revoke" }
    | {
          direction: "next" | "previous";
          type: "reverseInvites.form.moveField";
      }
    | { delta: -1 | 1; type: "reverseInvites.form.stepValue" }
    | { text: string; type: "reverseInvites.form.append" }
    | { type: "reverseInvites.form.backspace" }
    | { type: "reverseInvites.form.submit" }
    | { type: "reverseInvites.form.cancel" }
    | { type: "reverseMigration.open" }
    | { type: "reverseMigration.refresh" }
    | { delta: number; type: "reverseMigration.scroll" }
    | { type: "reverseMigration.openStart" }
    | { type: "reverseMigration.requestCancel" }
    | {
          controllerUrl: string;
          spkiSha256?: string;
          type: "reverseMigration.start";
      }
    | { type: "reverseMigration.cancel" }
    | {
          direction: "next" | "previous";
          type: "reverseMigration.form.moveField";
      }
    | { text: string; type: "reverseMigration.form.append" }
    | { type: "reverseMigration.form.backspace" }
    | { type: "reverseMigration.form.delete" }
    | { direction: "left" | "right"; type: "reverseMigration.form.cursorMove" }
    | { type: "reverseMigration.form.submit" }
    | { type: "reverseMigration.form.cancel" };

export function createEmptyInteractionState(): TuiInteractionState {
    return {
        dirty: false,
        focusScope: "sidebarContext",
        overlays: [],
        redrawNonce: 0,
        screenStatusByPage: {},
        selectedDetailLineIds: {},
        sidebarCursor: undefined,
    };
}
