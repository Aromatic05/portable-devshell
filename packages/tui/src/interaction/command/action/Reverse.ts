import {
    errorMessage,
    type ReverseInviteCreateInput,
    type ReverseInviteCreateResult,
    type ReverseInviteRecord,
    type ReverseMigrationDirective,
} from "@portable-devshell/shared";

import type { TuiUiIntent } from "../../../state/Interaction.js";
import {
    findTuiOverlayByKind,
    reverseInviteStatus,
    topTuiOverlay,
    TUI_REVERSE_INVITE_TTL_PRESETS,
    type TuiReverseInviteFormField,
    type TuiReverseInvitesOverlay,
    type TuiReverseMigrationFormField,
    type TuiReverseMigrationOverlay,
} from "../../../state/Overlay.js";
import type { TuiAppStore } from "../../../state/store/App.js";
import { wrapTerminalText } from "../../../terminal/Public.js";
import type { TuiFocusManager } from "../../focus/Manager.js";
import type { TuiCommandDispatcherFocus } from "../navigation/Focus.js";

const INVITE_FORM_FIELDS: readonly TuiReverseInviteFormField[] = [
    "label",
    "maxUses",
    "ttlSeconds",
];

const MIGRATION_FORM_FIELDS: readonly TuiReverseMigrationFormField[] = [
    "controllerUrl",
    "spkiSha256",
];

const DEFAULT_INVITE_MAX_USES = "1";
const DEFAULT_INVITE_TTL_SECONDS = "86400";

export interface TuiCommandDispatcherReverseOptions {
    dispatch(intent: TuiUiIntent): Promise<boolean>;
    focus?: Pick<TuiCommandDispatcherFocus, "mainContentColumns" | "mainViewportRows">;
    focusManager: TuiFocusManager;
    onCancelReverseMigration?(): Promise<{ cancelled: boolean }>;
    onCreateReverseInvite?(
        input?: ReverseInviteCreateInput,
    ): Promise<ReverseInviteCreateResult>;
    onGetReverseMigrationStatus?(): Promise<{
        migration: ReverseMigrationDirective | null;
    }>;
    onListReverseInvites?(): Promise<{ invites: ReverseInviteRecord[] }>;
    onRevokeReverseInvite?(
        inviteId: string,
    ): Promise<{ inviteId: string; revoked: true }>;
    onStartReverseMigration?(input: {
        controllerUrl: string;
        spkiSha256?: string;
    }): Promise<ReverseMigrationDirective>;
    store: TuiAppStore;
}

export class TuiCommandDispatcherReverse {
    readonly #options: TuiCommandDispatcherReverseOptions;
    #inviteRevision = 0;
    #migrationRevision = 0;

    constructor(options: TuiCommandDispatcherReverseOptions) {
        this.#options = options;
    }

    async dispatch(intent: TuiUiIntent): Promise<boolean | undefined> {
        switch (intent.type) {
            case "reverseInvites.open":
                return await this.#openInvites();
            case "reverseInvites.refresh":
                return await this.#refreshInvites(true);
            case "reverseInvites.move":
                return this.#moveInviteSelection(intent.delta);
            case "reverseInvites.openCreate":
                return this.#openCreateInviteForm();
            case "reverseInvites.requestRevoke":
                return await this.#requestRevokeInvite();
            case "reverseInvites.revoke":
                return await this.#revokeInvite(intent.inviteId);
            case "reverseInvites.form.moveField":
                return this.#moveInviteFormField(intent.direction);
            case "reverseInvites.form.stepValue":
                return this.#stepInviteFormValue(intent.delta);
            case "reverseInvites.form.append":
                return this.#appendInviteForm(intent.text);
            case "reverseInvites.form.backspace":
                return this.#backspaceInviteForm();
            case "reverseInvites.form.submit":
                return await this.#submitInviteForm();
            case "reverseInvites.form.cancel":
                return this.cancelInviteForm();
            case "reverseMigration.open":
                return await this.#openMigration();
            case "reverseMigration.refresh":
                return await this.#refreshMigration(true);
            case "reverseMigration.scroll":
                return this.#scrollMigration(intent.delta);
            case "reverseMigration.openStart":
                return this.#openStartMigrationForm();
            case "reverseMigration.requestCancel":
                return await this.#requestCancelMigration();
            case "reverseMigration.start":
                return await this.#startMigration(
                    intent.controllerUrl,
                    intent.spkiSha256,
                );
            case "reverseMigration.cancel":
                return await this.#cancelMigration();
            case "reverseMigration.form.moveField":
                return this.#moveMigrationFormField(intent.direction);
            case "reverseMigration.form.append":
                return this.#appendMigrationForm(intent.text);
            case "reverseMigration.form.backspace":
                return this.#backspaceMigrationForm();
            case "reverseMigration.form.cursorMove":
                return this.#moveMigrationFormCursor(intent.direction);
            case "reverseMigration.form.submit":
                return await this.#submitMigrationForm();
            case "reverseMigration.form.cancel":
                return this.cancelMigrationForm();
            default:
                return undefined;
        }
    }

    cancelInviteForm(): boolean {
        const overlay = this.#topInvitesOverlay();
        if (overlay?.form === undefined) return false;
        if (overlay.form.submitting === true) return true;
        this.#options.store.replaceTopOverlay({
            ...overlay,
            form: undefined,
        });
        this.#options.store.setFocusScope("reverseInvites");
        return true;
    }

    cancelMigrationForm(): boolean {
        const overlay = this.#topMigrationOverlay();
        if (overlay?.form === undefined) return false;
        this.#options.store.replaceTopOverlay({
            ...overlay,
            form: undefined,
        });
        this.#options.store.setFocusScope("reverseMigration");
        return true;
    }

    async #openInvites(): Promise<boolean> {
        const state = this.#options.store.getState();
        if (state.ui.selectedPage !== "instances") return false;
        if (
            findTuiOverlayByKind(
                state.interaction.overlays,
                "reverse-invites",
            ) !== undefined
        ) {
            return true;
        }
        this.#options.focusManager.pushRestore("reverseInvites");
        this.#options.store.pushOverlay({
            invites: [],
            kind: "reverse-invites",
            loading: true,
            selectedIndex: 0,
        });
        await this.#refreshInvites(false);
        return true;
    }

    async #refreshInvites(explicit: boolean): Promise<boolean> {
        const existing = findTuiOverlayByKind(
            this.#options.store.getState().interaction.overlays,
            "reverse-invites",
        );
        if (existing === undefined) return false;
        const revision = ++this.#inviteRevision;
        this.#options.store.updateOverlayByKind("reverse-invites", (current) => ({
            ...current,
            error: undefined,
            loading: true,
            ...(explicit ? { status: undefined } : {}),
        }));
        try {
            if (this.#options.onListReverseInvites === undefined) {
                throw new Error("Reverse invite management is unavailable.");
            }
            const result = await this.#options.onListReverseInvites();
            if (revision !== this.#inviteRevision) return true;
            this.#options.store.updateOverlayByKind(
                "reverse-invites",
                (current) => ({
                    ...current,
                    error: undefined,
                    invites: result.invites,
                    loading: false,
                    selectedIndex: clampIndex(
                        current.selectedIndex,
                        result.invites.length,
                    ),
                    ...(explicit ? { status: "Invites refreshed." } : {}),
                }),
            );
            return true;
        } catch (error) {
            if (revision !== this.#inviteRevision) return true;
            this.#options.store.updateOverlayByKind(
                "reverse-invites",
                (current) => ({
                    ...current,
                    error: errorMessage(error),
                    loading: false,
                }),
            );
            return true;
        }
    }

    #moveInviteSelection(delta: number): boolean {
        const overlay = this.#topInvitesOverlay();
        if (overlay === undefined || overlay.form !== undefined) return false;
        if (overlay.invites.length === 0) return true;
        const nextIndex = clampIndex(
            overlay.selectedIndex + delta,
            overlay.invites.length,
        );
        if (nextIndex === overlay.selectedIndex) return true;
        this.#options.store.replaceTopOverlay({
            ...overlay,
            selectedIndex: nextIndex,
        });
        return true;
    }

    #openCreateInviteForm(): boolean {
        const overlay = this.#topInvitesOverlay();
        if (overlay === undefined || overlay.form !== undefined) return false;
        this.#options.store.replaceTopOverlay({
            ...overlay,
            error: undefined,
            form: {
                focusedField: "label",
                label: "",
                maxUses: DEFAULT_INVITE_MAX_USES,
                ttlSeconds: DEFAULT_INVITE_TTL_SECONDS,
            },
            status: undefined,
        });
        this.#options.store.setFocusScope("reverseInvitesForm");
        return true;
    }

    #moveInviteFormField(direction: "next" | "previous"): boolean {
        const overlay = this.#topInvitesOverlay();
        const form = overlay?.form;
        if (overlay === undefined || form === undefined) return false;
        if (form.submitting === true) return true;
        const current = INVITE_FORM_FIELDS.indexOf(form.focusedField);
        const offset = direction === "next" ? 1 : -1;
        const nextIndex =
            (current + offset + INVITE_FORM_FIELDS.length) %
            INVITE_FORM_FIELDS.length;
        this.#options.store.replaceTopOverlay({
            ...overlay,
            form: {
                ...form,
                focusedField: INVITE_FORM_FIELDS[nextIndex]!,
            },
        });
        return true;
    }

    #stepInviteFormValue(delta: -1 | 1): boolean {
        const overlay = this.#topInvitesOverlay();
        const form = overlay?.form;
        if (overlay === undefined || form === undefined) return false;
        if (form.submitting === true) return true;
        if (form.focusedField === "ttlSeconds") {
            const parsed = Number.parseInt(form.ttlSeconds.trim(), 10);
            const exactIndex = TUI_REVERSE_INVITE_TTL_PRESETS.findIndex(
                (preset) => preset.seconds === parsed,
            );
            const nextIndex =
                exactIndex >= 0
                    ? (exactIndex + delta + TUI_REVERSE_INVITE_TTL_PRESETS.length) %
                      TUI_REVERSE_INVITE_TTL_PRESETS.length
                    : delta > 0
                      ? 1
                      : 0;
            this.#options.store.replaceTopOverlay({
                ...overlay,
                form: {
                    ...form,
                    error: undefined,
                    ttlSeconds: String(
                        TUI_REVERSE_INVITE_TTL_PRESETS[nextIndex]!.seconds,
                    ),
                },
            });
            return true;
        }
        if (form.focusedField === "maxUses") {
            const parsed = Number.parseInt(form.maxUses.trim(), 10);
            const base = Number.isFinite(parsed) ? parsed : 1;
            const next = Math.max(1, Math.min(100, base + delta));
            this.#options.store.replaceTopOverlay({
                ...overlay,
                form: {
                    ...form,
                    error: undefined,
                    maxUses: String(next),
                },
            });
            return true;
        }
        return false;
    }

    #appendInviteForm(text: string): boolean {
        const overlay = this.#topInvitesOverlay();
        const form = overlay?.form;
        if (overlay === undefined || form === undefined) return false;
        if (form.submitting === true) return true;
        if (form.focusedField === "ttlSeconds" && text === " ") {
            return this.#stepInviteFormValue(1);
        }
        const cleaned = text.replace(/[\r\n]+/gu, "");
        if (cleaned.length === 0) return true;
        const field = form.focusedField;
        this.#options.store.replaceTopOverlay({
            ...overlay,
            form: {
                ...form,
                error: undefined,
                [field]: `${form[field]}${cleaned}`,
            },
        });
        return true;
    }

    #backspaceInviteForm(): boolean {
        const overlay = this.#topInvitesOverlay();
        const form = overlay?.form;
        if (overlay === undefined || form === undefined) return false;
        if (form.submitting === true) return true;
        const field = form.focusedField;
        const current = form[field];
        if (current.length === 0) return true;
        this.#options.store.replaceTopOverlay({
            ...overlay,
            form: {
                ...form,
                error: undefined,
                [field]: current.slice(0, -1),
            },
        });
        return true;
    }

    async #submitInviteForm(): Promise<boolean> {
        const overlay = this.#topInvitesOverlay();
        const form = overlay?.form;
        if (overlay === undefined || form === undefined) return false;
        if (form.submitting === true) return true;

        const maxUsesRaw = form.maxUses.trim();
        const maxUses = /^\d+$/u.test(maxUsesRaw)
            ? Number.parseInt(maxUsesRaw, 10)
            : Number.NaN;
        if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100) {
            this.#options.store.replaceTopOverlay({
                ...overlay,
                form: {
                    ...form,
                    error: "Max uses must be an integer between 1 and 100.",
                },
            });
            return false;
        }

        const ttlRaw = form.ttlSeconds.trim();
        const ttlSeconds = /^\d+$/u.test(ttlRaw)
            ? Number.parseInt(ttlRaw, 10)
            : Number.NaN;
        if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
            this.#options.store.replaceTopOverlay({
                ...overlay,
                form: {
                    ...form,
                    error: "TTL seconds must be a positive integer.",
                },
            });
            return false;
        }

        const label = form.label.trim();
        this.#options.store.replaceTopOverlay({
            ...overlay,
            form: {
                ...form,
                error: undefined,
                submitting: true,
            },
        });

        try {
            if (this.#options.onCreateReverseInvite === undefined) {
                throw new Error("Reverse invite creation is unavailable.");
            }
            const created = await this.#options.onCreateReverseInvite({
                ...(label.length > 0 ? { label } : {}),
                maxUses,
                ttlSeconds,
            });

            let invites = [
                created.invite,
                ...overlay.invites.filter(
                    (item) => item.inviteId !== created.invite.inviteId,
                ),
            ];
            let refreshError: string | undefined;
            if (this.#options.onListReverseInvites !== undefined) {
                const revision = ++this.#inviteRevision;
                try {
                    const refreshed = await this.#options.onListReverseInvites();
                    if (revision === this.#inviteRevision) {
                        invites = refreshed.invites;
                    }
                } catch (error) {
                    refreshError = errorMessage(error);
                }
            }

            const current = findTuiOverlayByKind(
                this.#options.store.getState().interaction.overlays,
                "reverse-invites",
            );
            if (current === undefined) return true;

            this.#options.store.updateOverlayByKind(
                "reverse-invites",
                (existing) => ({
                    ...existing,
                    error: refreshError,
                    form: undefined,
                    invites,
                    loading: false,
                    selectedIndex: 0,
                    status: `Invite ${created.invite.inviteId} created.`,
                }),
            );
            this.#options.store.setFocusScope("reverseInvites");
            await this.#options.dispatch({
                body: formatCreatedReverseInviteBody(created),
                title: `Reverse Invite Created · ${created.invite.inviteId}`,
                type: "textDetail.open",
            });
            return true;
        } catch (error) {
            this.#options.store.updateOverlayByKind(
                "reverse-invites",
                (existing) =>
                    existing.form === undefined
                        ? existing
                        : {
                              ...existing,
                              form: {
                                  ...existing.form,
                                  error: errorMessage(error),
                                  submitting: false,
                              },
                          },
            );
            return false;
        }
    }

    async #requestRevokeInvite(): Promise<boolean> {
        const overlay = this.#topInvitesOverlay();
        if (overlay === undefined || overlay.form !== undefined) return false;
        const selected = overlay.invites[overlay.selectedIndex];
        if (selected === undefined) return false;
        const status = reverseInviteStatus(selected);
        if (status !== "active") {
            this.#options.store.replaceTopOverlay({
                ...overlay,
                status:
                    status === "revoked"
                        ? `Invite ${selected.inviteId} is already revoked.`
                        : `Only active invites can be revoked (${selected.inviteId} is ${status}).`,
            });
            return false;
        }
        return await this.#options.dispatch({
            body: `Revoke invite ${selected.inviteId}${selected.label === undefined ? "" : ` (${selected.label})`}? New devices will no longer be able to enroll with this invite.`,
            cancelLabel: "Cancel",
            confirmIntent: {
                inviteId: selected.inviteId,
                type: "reverseInvites.revoke",
            },
            confirmLabel: "Revoke",
            title: `Revoke Reverse Invite · ${selected.inviteId}`,
            type: "overlay.openConfirm",
        });
    }

    async #revokeInvite(inviteId: string): Promise<boolean> {
        if (this.#options.onRevokeReverseInvite === undefined) {
            throw new Error("Reverse invite revocation is unavailable.");
        }
        await this.#options.onRevokeReverseInvite(inviteId);
        let refreshedInvites: readonly ReverseInviteRecord[] | undefined;
        let refreshError: string | undefined;
        if (this.#options.onListReverseInvites !== undefined) {
            const revision = ++this.#inviteRevision;
            try {
                const listed = await this.#options.onListReverseInvites();
                if (revision === this.#inviteRevision) {
                    refreshedInvites = listed.invites;
                }
            } catch (error) {
                refreshError = errorMessage(error);
            }
        }
        this.#options.store.updateOverlayByKind("reverse-invites", (current) => {
            const nextInvites =
                refreshedInvites ??
                current.invites.map((item) =>
                    item.inviteId === inviteId
                        ? { ...item, revoked: true }
                        : item,
                );
            return {
                ...current,
                error: refreshError,
                invites: nextInvites,
                loading: false,
                selectedIndex: clampIndex(
                    current.selectedIndex,
                    nextInvites.length,
                ),
                status: `Invite ${inviteId} revoked.`,
            };
        });
        return true;
    }

    async #openMigration(): Promise<boolean> {
        const state = this.#options.store.getState();
        if (state.ui.selectedPage !== "instances") return false;
        if (
            findTuiOverlayByKind(
                state.interaction.overlays,
                "reverse-migration",
            ) !== undefined
        ) {
            return true;
        }
        this.#options.focusManager.pushRestore("reverseMigration");
        this.#options.store.pushOverlay({
            kind: "reverse-migration",
            loading: true,
            migration: undefined,
            scrollOffset: 0,
        });
        await this.#refreshMigration(false);
        return true;
    }

    async #refreshMigration(explicit: boolean): Promise<boolean> {
        const existing = findTuiOverlayByKind(
            this.#options.store.getState().interaction.overlays,
            "reverse-migration",
        );
        if (existing === undefined) return false;
        const revision = ++this.#migrationRevision;
        this.#options.store.updateOverlayByKind(
            "reverse-migration",
            (current) => ({
                ...current,
                error: undefined,
                loading: true,
                ...(explicit ? { status: undefined } : {}),
            }),
        );
        try {
            if (this.#options.onGetReverseMigrationStatus === undefined) {
                throw new Error(
                    "Reverse address migration management is unavailable.",
                );
            }
            const result = await this.#options.onGetReverseMigrationStatus();
            if (revision !== this.#migrationRevision) return true;
            this.#options.store.updateOverlayByKind(
                "reverse-migration",
                (current) => ({
                    ...current,
                    error: undefined,
                    loading: false,
                    migration: result.migration,
                    ...(explicit
                        ? { status: "Migration status refreshed." }
                        : {}),
                }),
            );
            return true;
        } catch (error) {
            if (revision !== this.#migrationRevision) return true;
            this.#options.store.updateOverlayByKind(
                "reverse-migration",
                (current) => ({
                    ...current,
                    error: errorMessage(error),
                    loading: false,
                }),
            );
            return true;
        }
    }

    #scrollMigration(delta: number): boolean {
        const overlay = this.#topMigrationOverlay();
        if (overlay === undefined || overlay.form !== undefined) return false;
        const maxOffset = migrationContentMaxOffset(
            overlay,
            this.#options.focus?.mainContentColumns() ?? 84,
            this.#options.focus?.mainViewportRows() ?? 20,
        );
        const nextOffset = Math.max(
            0,
            Math.min(maxOffset, overlay.scrollOffset + delta),
        );
        if (nextOffset === overlay.scrollOffset) return true;
        this.#options.store.replaceTopOverlay({
            ...overlay,
            scrollOffset: nextOffset,
        });
        return true;
    }

    #openStartMigrationForm(): boolean {
        const overlay = this.#topMigrationOverlay();
        if (overlay === undefined || overlay.form !== undefined) return false;
        if (overlay.loading && overlay.migration === undefined) {
            this.#options.store.replaceTopOverlay({
                ...overlay,
                status: "Waiting for migration status to finish loading...",
            });
            return false;
        }
        if (overlay.migration !== null && overlay.migration !== undefined) {
            this.#options.store.replaceTopOverlay({
                ...overlay,
                status: "Cancel the active migration before starting a new one.",
            });
            return false;
        }
        this.#options.store.replaceTopOverlay({
            ...overlay,
            error: undefined,
            form: {
                controllerUrl: "",
                focusedField: "controllerUrl",
                spkiSha256: "",
            },
            status: undefined,
        });
        this.#options.store.setFocusScope("reverseMigrationForm");
        return true;
    }

    #moveMigrationFormField(direction: "next" | "previous"): boolean {
        const overlay = this.#topMigrationOverlay();
        const form = overlay?.form;
        if (overlay === undefined || form === undefined) return false;
        const current = MIGRATION_FORM_FIELDS.indexOf(form.focusedField);
        const offset = direction === "next" ? 1 : -1;
        const nextIndex =
            (current + offset + MIGRATION_FORM_FIELDS.length) %
            MIGRATION_FORM_FIELDS.length;
        const nextField = MIGRATION_FORM_FIELDS[nextIndex]!;
        this.#options.store.replaceTopOverlay({
            ...overlay,
            form: {
                ...form,
                cursor: form[nextField].length,
                focusedField: nextField,
            },
        });
        return true;
    }

    #appendMigrationForm(text: string): boolean {
        const overlay = this.#topMigrationOverlay();
        const form = overlay?.form;
        if (overlay === undefined || form === undefined) return false;
        const cleaned = text.replace(/[\r\n]+/gu, "");
        if (cleaned.length === 0) return true;
        const field = form.focusedField;
        const current = form[field];
        const cursor = Math.max(
            0,
            Math.min(form.cursor ?? current.length, current.length),
        );
        this.#options.store.replaceTopOverlay({
            ...overlay,
            form: {
                ...form,
                cursor: cursor + cleaned.length,
                error: undefined,
                [field]: `${current.slice(0, cursor)}${cleaned}${current.slice(cursor)}`,
            },
        });
        return true;
    }

    #backspaceMigrationForm(): boolean {
        const overlay = this.#topMigrationOverlay();
        const form = overlay?.form;
        if (overlay === undefined || form === undefined) return false;
        const field = form.focusedField;
        const current = form[field];
        const cursor = Math.max(
            0,
            Math.min(form.cursor ?? current.length, current.length),
        );
        if (cursor === 0) return true;
        this.#options.store.replaceTopOverlay({
            ...overlay,
            form: {
                ...form,
                cursor: cursor - 1,
                error: undefined,
                [field]: `${current.slice(0, cursor - 1)}${current.slice(cursor)}`,
            },
        });
        return true;
    }

    #moveMigrationFormCursor(direction: "left" | "right"): boolean {
        const overlay = this.#topMigrationOverlay();
        const form = overlay?.form;
        if (overlay === undefined || form === undefined) return false;
        const current = form[form.focusedField];
        const cursor = Math.max(
            0,
            Math.min(form.cursor ?? current.length, current.length),
        );
        const nextCursor =
            direction === "left"
                ? Math.max(0, cursor - 1)
                : Math.min(current.length, cursor + 1);
        this.#options.store.replaceTopOverlay({
            ...overlay,
            form: {
                ...form,
                cursor: nextCursor,
            },
        });
        return true;
    }

    async #submitMigrationForm(): Promise<boolean> {
        const overlay = this.#topMigrationOverlay();
        const form = overlay?.form;
        if (overlay === undefined || form === undefined) return false;
        const controllerUrl = form.controllerUrl.trim();
        if (controllerUrl.length === 0) {
            this.#options.store.replaceTopOverlay({
                ...overlay,
                form: {
                    ...form,
                    error: "Control URL is required.",
                },
            });
            return false;
        }
        const spkiSha256 = form.spkiSha256.trim();
        return await this.#options.dispatch({
            body: [
                `Send the new Control address ${controllerUrl}${spkiSha256.length > 0 ? ` (SPKI SHA-256: ${spkiSha256})` : ""} to registered Reverse workers?`,
                "Keep the old Control address reachable until devices confirm the new address.",
            ].join("\n"),
            cancelLabel: "Cancel",
            confirmIntent: {
                controllerUrl,
                ...(spkiSha256.length > 0 ? { spkiSha256 } : {}),
                type: "reverseMigration.start",
            },
            confirmLabel: "Start Migration",
            title: "Confirm Address Migration",
            type: "overlay.openConfirm",
        });
    }

    async #startMigration(
        controllerUrl: string,
        spkiSha256?: string,
    ): Promise<boolean> {
        if (this.#options.onStartReverseMigration === undefined) {
            throw new Error("Reverse address migration start is unavailable.");
        }
        const directive = await this.#options.onStartReverseMigration({
            controllerUrl,
            ...(spkiSha256 === undefined ? {} : { spkiSha256 }),
        });
        this.#migrationRevision += 1;
        this.#options.store.updateOverlayByKind(
            "reverse-migration",
            (current) => ({
                ...current,
                error: undefined,
                form: undefined,
                loading: false,
                migration: directive,
                scrollOffset: 0,
                status: `Migration ${directive.migrationId} started.`,
            }),
        );
        this.#options.store.setFocusScope("reverseMigration");
        return true;
    }

    async #requestCancelMigration(): Promise<boolean> {
        const overlay = this.#topMigrationOverlay();
        if (overlay === undefined || overlay.form !== undefined) return false;
        const migration = overlay.migration;
        if (migration === null || migration === undefined) {
            this.#options.store.replaceTopOverlay({
                ...overlay,
                status: "No active migration to cancel.",
            });
            return false;
        }
        return await this.#options.dispatch({
            body: [
                `Cancel active migration ${migration.migrationId} to ${migration.controllerUrl}?`,
                "This stops future migration attempts; devices that already persisted the new address will keep it.",
            ].join("\n"),
            cancelLabel: "Cancel",
            confirmIntent: { type: "reverseMigration.cancel" },
            confirmLabel: "Cancel Migration",
            title: "Confirm Migration Cancellation",
            type: "overlay.openConfirm",
        });
    }

    async #cancelMigration(): Promise<boolean> {
        if (this.#options.onCancelReverseMigration === undefined) {
            throw new Error(
                "Reverse address migration cancellation is unavailable.",
            );
        }
        await this.#options.onCancelReverseMigration();
        this.#migrationRevision += 1;
        this.#options.store.updateOverlayByKind(
            "reverse-migration",
            (current) => ({
                ...current,
                error: undefined,
                loading: false,
                migration: null,
                scrollOffset: 0,
                status: "Migration cancelled.",
            }),
        );
        return true;
    }

    #topInvitesOverlay(): TuiReverseInvitesOverlay | undefined {
        const overlay = topTuiOverlay(
            this.#options.store.getState().interaction.overlays,
        );
        return overlay?.kind === "reverse-invites" ? overlay : undefined;
    }

    #topMigrationOverlay(): TuiReverseMigrationOverlay | undefined {
        const overlay = topTuiOverlay(
            this.#options.store.getState().interaction.overlays,
        );
        return overlay?.kind === "reverse-migration" ? overlay : undefined;
    }
}

export function formatCreatedReverseInviteBody(
    created: ReverseInviteCreateResult,
): string {
    return [
        `Invite ID: ${created.invite.inviteId}`,
        ...(created.invite.label === undefined
            ? []
            : [`Label: ${created.invite.label}`]),
        `Invite Code: ${created.inviteCode}`,
        `Controller URL: ${created.controllerUrl}`,
        `Uses: ${created.invite.usedCount}/${created.invite.maxUses}`,
        `Expires: ${created.invite.expiresAt}`,
        ...(created.shareUrl === undefined
            ? []
            : ["", "Share URL:", `  ${created.shareUrl}`]),
        "",
        "Linux:",
        `  ${created.commands.linux}`,
        "",
        "macOS:",
        `  ${created.commands.macos}`,
        "",
        "Windows:",
        `  ${created.commands.windows}`,
        "",
        "Press Esc or Enter to return to Reverse Invites.",
    ].join("\n");
}

function migrationContentMaxOffset(
    overlay: TuiReverseMigrationOverlay,
    contentColumns: number,
    viewportRows: number,
): number {
    const innerWidth = Math.max(1, contentColumns - 4);
    const reservedRows =
        4 +
        (overlay.error === undefined ? 0 : 1) +
        (overlay.status === undefined ? 0 : 1);
    const bodyRows = Math.max(1, viewportRows - reservedRows);
    const migration = overlay.migration;
    const bodyLines =
        migration === undefined
            ? ["Loading migration status..."]
            : migration === null
              ? [
                    "No active migration.",
                    "Press s to start moving registered Reverse workers to a new Control URL.",
                ]
              : [
                    `Migration ID: ${migration.migrationId}`,
                    `Controller URL: ${migration.controllerUrl}`,
                    ...(migration.spkiSha256 === undefined
                        ? []
                        : [`SPKI SHA-256: ${migration.spkiSha256}`]),
                    `Created: ${migration.createdAt}`,
                    `Completed (${migration.completedInstances.length}${migration.targetInstances === undefined ? "" : `/${migration.targetInstances.length}`}): ${migration.completedInstances.length === 0 ? "none" : migration.completedInstances.join(", ")}`,
                    `Pending (${migration.targetInstances === undefined ? "?" : migration.targetInstances.filter((name) => !migration.completedInstances.includes(name) && !(name in migration.failedInstances)).length}): ${migration.targetInstances === undefined ? "Unknown (legacy directive)" : migration.targetInstances.filter((name) => !migration.completedInstances.includes(name) && !(name in migration.failedInstances)).join(", ") || "none"}`,
                    `Failed (${Object.keys(migration.failedInstances).length}): ${Object.keys(migration.failedInstances).length === 0 ? "none" : ""}`,
                    ...Object.entries(migration.failedInstances).map(
                        ([instance, reason]) => `  - ${instance}: ${reason}`,
                    ),
                ];
    const wrapped = bodyLines.flatMap((line) =>
        wrapTerminalText(line, innerWidth),
    );
    return Math.max(0, wrapped.length - bodyRows);
}

function clampIndex(index: number, length: number): number {
    if (length <= 0) return 0;
    return Math.min(Math.max(0, index), length - 1);
}
