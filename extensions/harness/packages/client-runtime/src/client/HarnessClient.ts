import {
    isAbortError,
    ZERO_ARG_RPC_METHODS,
    type AttachmentRef,
    type ExportTranscriptResult,
    type InteractMode,
    type JsonObject,
    type JsonValue,
    type RpcMethodName,
    type RpcNamespace,
    type SearchQueryResult,
    type Turn,
} from "@portable-devshell/harness-contracts";

export type { ExportTranscriptResult, SearchQueryResult };

import {
    ClientStore,
    type ClientStoreOptions,
    type DraftAttachment,
    type DraftQuote,
    type OptimisticMessage,
    type SessionWorkspaceUiPatch,
    type ToastNotice,
    type UiOverlay,
    type UiRoute,
    type UiSlice,
    type WorkspacePanelKind,
    type WorkspaceSheetState,
    type WorkspaceSheetTabItem,
} from "../state/ClientStore.js";
import { selectDraftCanSend, selectSessionSheet, selectThreadDraft } from "../state/ReadModel.js";
import {
    RpcTransport,
    resolveHttpUrl,
    type RpcRequestOptions,
    type RpcTransportOptions,
} from "../transport/RpcTransport.js";

export type FetchLike = (
    input: string,
    init?: {
        readonly method?: string;
        readonly headers?: Readonly<Record<string, string>>;
        readonly body?: FormData | Blob | string;
        readonly signal?: AbortSignal;
    },
) => Promise<{
    readonly ok: boolean;
    readonly status: number;
    readonly statusText: string;
    json(): Promise<unknown>;
    text(): Promise<string>;
}>;

export interface UploadFileInput {
    readonly name: string;
    readonly mimeType: string;
    readonly size?: number;
    readonly data: Blob | ArrayBuffer | Uint8Array | string;
}

export interface HarnessClientOptions extends Omit<RpcTransportOptions, "callbacks"> {
    readonly store?: ClientStore;
    readonly storeOptions?: ClientStoreOptions;
    readonly fetchImpl?: FetchLike;
}

export interface SendDraftOptions {
    readonly mode?: InteractMode;
    readonly idempotencyKey?: string;
}

function defaultFetchImpl(): FetchLike {
    const fn = globalThis.fetch;
    if (typeof fn !== "function")
        throw new Error("No global fetch implementation available; provide options.fetchImpl");
    return (input, init) => fn(input, init);
}

function toBlob(data: UploadFileInput["data"], mimeType: string): Blob {
    if (data instanceof Blob) return data;
    if (typeof data === "string" || data instanceof ArrayBuffer)
        return new Blob([data], { type: mimeType });
    const bytes = new Uint8Array(data.byteLength);
    bytes.set(data);
    return new Blob([bytes.buffer], { type: mimeType });
}

function toJsonObject(params: object | undefined): JsonObject | undefined {
    if (!params) return undefined;
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(params)) if (v !== undefined) out[k] = v as JsonValue;
    return out;
}

/** Unified 0-React-coupling Harness client shared by Web and TUI. All methods are bound arrows. */
export class HarnessClient {
    readonly store: ClientStore;
    readonly transport: RpcTransport;

    private readonly baseUrl: string;
    private readonly basePath: string | undefined;
    private readonly fetchImpl: FetchLike;
    private readonly uploadCtrls = new Map<
        string,
        { readonly threadId: string; readonly controller: AbortController }
    >();
    private localAttSeq = 0;
    private optimisticSeq = 0;
    private sheetTabSeq = 0;

    constructor(options: HarnessClientOptions) {
        const { store, storeOptions, fetchImpl, ...transportOptions } = options;
        this.baseUrl = options.baseUrl;
        this.basePath = options.basePath;
        this.fetchImpl = fetchImpl ?? defaultFetchImpl();
        this.store = store ?? new ClientStore(storeOptions);
        this.transport = new RpcTransport({
            ...transportOptions,
            callbacks: {
                onConnectionState: (state, error) => {
                    this.store.dispatch({
                        type: "server/connection_state",
                        state,
                        ...(error !== undefined ? { error } : {}),
                    });
                    if (state === "reconnecting" || state === "disconnected")
                        this.store.dispatch({ type: "server/reset_streaming" });
                },
                onBootstrap: (snapshot) =>
                    this.store.dispatch({ type: "server/bootstrap", snapshot }),
                onEvent: (event) => this.store.dispatch({ type: "server/event", event }),
                onTransient: (frame) => this.store.dispatch({ type: "server/transient", frame }),
            },
        });
    }

    readonly connect = (): void => this.transport.connect();
    readonly disconnect = (reason?: string): void => this.transport.disconnect(reason);
    readonly dispose = (): void => {
        for (const { controller } of this.uploadCtrls.values()) controller.abort();
        this.uploadCtrls.clear();
        this.transport.dispose();
    };

    readonly request = <T = JsonValue>(
        method: string,
        params?: object,
        opts?: RpcRequestOptions,
    ): Promise<T> => this.transport.request<T>(method, toJsonObject(params), opts);

    private ns<P extends string>(prefix: P): RpcNamespace<P, RpcRequestOptions> {
        const cache = new Map<string, (...args: never[]) => Promise<unknown>>();
        return new Proxy({} as RpcNamespace<P, RpcRequestOptions>, {
            get: (_target, prop) => {
                if (typeof prop !== "string") return undefined;
                let fn = cache.get(prop);
                if (!fn) {
                    const method = `${prefix}.${prop}` as RpcMethodName;
                    fn = ZERO_ARG_RPC_METHODS.has(method)
                        ? (o?: RpcRequestOptions) => this.request(method, undefined, o)
                        : (p?: object, o?: RpcRequestOptions) => this.request(method, p, o);
                    cache.set(prop, fn);
                }
                return fn;
            },
        });
    }

    // ─── UI & Draft helpers (R06, R07, R25) ──────────────────────────────────

    readonly navigate = (route: UiRoute): void =>
        void this.store.dispatch({ type: "ui/set_route", route });
    readonly setOverlay = (overlay: UiOverlay): void =>
        void this.store.dispatch({ type: "ui/set_overlay", overlay });
    readonly setDraftText = (threadId: string, text: string): void =>
        void this.store.dispatch({ type: "ui/set_draft_text", threadId, text });
    readonly setDraftQuote = (threadId: string, quote: DraftQuote | undefined): void =>
        void this.store.dispatch({ type: "ui/set_draft_quote", threadId, quote });
    readonly setDraftEditing = (
        threadId: string,
        input: {
            readonly editingTurnId?: string;
            readonly editingQueuedTurnId?: string;
            readonly text?: string;
            readonly attachments?: readonly DraftAttachment[];
        },
    ): void => void this.store.dispatch({ type: "ui/set_draft_editing", threadId, ...input });
    readonly clearDraft = (threadId: string): void => {
        for (const [id, entry] of Array.from(this.uploadCtrls.entries())) {
            if (entry.threadId === threadId) {
                this.uploadCtrls.delete(id);
                entry.controller.abort();
            }
        }
        this.store.dispatch({ type: "ui/clear_draft", threadId });
    };
    readonly addOptimisticMessage = (threadId: string, text: string): OptimisticMessage => {
        const message: OptimisticMessage = {
            id: `opt_${++this.optimisticSeq}`,
            threadId,
            text,
            createdAt: new Date().toISOString(),
        };
        this.store.dispatch({ type: "ui/add_optimistic", message });
        return message;
    };
    readonly removeOptimisticMessage = (threadId: string, id: string): void =>
        void this.store.dispatch({ type: "ui/remove_optimistic", threadId, id });
    readonly setSheetState = (sessionId: string, patch: Partial<WorkspaceSheetState>): void =>
        void this.store.dispatch({ type: "ui/set_sheet", sessionId, patch });
    readonly openSheetPanel = (sessionId: string, kind: WorkspacePanelKind): void => {
        const sheet = selectSessionSheet(this.store.getState(), sessionId);
        const existing = sheet.tabs.find((t) => t.kind === kind);
        if (existing) {
            this.setSheetState(sessionId, {
                open: true,
                activeTabId: existing.id,
                activeTab: existing.kind,
            });
            return;
        }
        const active = sheet.activeTabId
            ? sheet.tabs.find((t) => t.id === sheet.activeTabId)
            : undefined;
        if (active?.kind === "launcher") {
            const tabs = sheet.tabs.map((t) => (t.id === active.id ? { ...t, kind } : t));
            this.setSheetState(sessionId, {
                open: true,
                tabs,
                activeTabId: active.id,
                activeTab: kind,
            });
            return;
        }
        const tab: WorkspaceSheetTabItem = { id: `tab_${++this.sheetTabSeq}_${kind}`, kind };
        this.setSheetState(sessionId, {
            open: true,
            tabs: [...sheet.tabs, tab],
            activeTabId: tab.id,
            activeTab: kind,
        });
    };
    readonly addLauncherTab = (sessionId: string): WorkspaceSheetTabItem => {
        const sheet = selectSessionSheet(this.store.getState(), sessionId);
        const tab: WorkspaceSheetTabItem = {
            id: `tab_${++this.sheetTabSeq}_launcher`,
            kind: "launcher",
        };
        this.setSheetState(sessionId, {
            open: true,
            tabs: [...sheet.tabs, tab],
            activeTabId: tab.id,
            activeTab: "launcher",
        });
        return tab;
    };
    readonly selectSheetTab = (sessionId: string, tabId: string): void => {
        const sheet = selectSessionSheet(this.store.getState(), sessionId);
        const tab = sheet.tabs.find((t) => t.id === tabId);
        if (tab) {
            this.setSheetState(sessionId, {
                open: true,
                activeTabId: tab.id,
                activeTab: tab.kind,
            });
        }
    };
    readonly closeSheetTab = (sessionId: string, tabId: string): void => {
        const sheet = selectSessionSheet(this.store.getState(), sessionId);
        const idx = sheet.tabs.findIndex((t) => t.id === tabId);
        if (idx === -1) return;
        const remaining = sheet.tabs.filter((t) => t.id !== tabId);
        if (remaining.length === 0) {
            this.setSheetState(sessionId, { open: false, tabs: [], activeTabId: undefined });
            return;
        }
        if (sheet.activeTabId === tabId) {
            const next = remaining[Math.min(idx, remaining.length - 1)]!;
            this.setSheetState(sessionId, {
                tabs: remaining,
                activeTabId: next.id,
                activeTab: next.kind,
            });
        } else {
            this.setSheetState(sessionId, { tabs: remaining });
        }
    };
    readonly toggleSheetWide = (sessionId: string): void => {
        const sheet = selectSessionSheet(this.store.getState(), sessionId);
        this.setSheetState(sessionId, { wide: !sheet.wide });
    };
    readonly patchWorkspaceState = (sessionId: string, patch: SessionWorkspaceUiPatch): void =>
        void this.store.dispatch({ type: "ui/patch_workspace", sessionId, patch });
    readonly setSideChatOpen = (sessionId: string, open: boolean): void =>
        void this.store.dispatch({ type: "ui/set_side_chat_open", sessionId, open });
    readonly toggleHiddenModel = (modelKey: string): void =>
        void this.store.dispatch({ type: "ui/toggle_hidden_model", modelKey });
    readonly setFindQuery = (query: string | undefined, paneId = "main"): void =>
        void this.store.dispatch({ type: "ui/set_find_query", query, paneId });
    readonly patchSidebarUi = (patch: Partial<UiSlice["sidebar"]>): void =>
        void this.store.dispatch({ type: "ui/patch_sidebar", patch });
    readonly toggleProjectCollapsed = (projectId: string): void =>
        void this.store.dispatch({ type: "ui/toggle_project_collapsed", projectId });
    readonly setSettingsIntent = (intent: UiSlice["settingsIntent"]): void =>
        void this.store.dispatch({ type: "ui/set_settings_intent", intent });
    readonly setNewThreadIntent = (intent: UiSlice["newThreadIntent"]): void =>
        void this.store.dispatch({ type: "ui/set_new_thread_intent", intent });
    readonly setRequestedFile = (sessionId: string, filePath?: string): void =>
        void this.store.dispatch({ type: "ui/set_requested_file", sessionId, filePath });
    readonly setBotsTab = (tab: "bots" | "channels"): void =>
        void this.store.dispatch({ type: "ui/set_bots_tab", tab });
    readonly pushToast = (toast: ToastNotice): void =>
        void this.store.dispatch({ type: "ui/push_toast", toast });
    readonly dismissToast = (id: number): void =>
        void this.store.dispatch({ type: "ui/dismiss_toast", id });
    readonly subscribeThread = (threadId: string): void =>
        void this.store.dispatch({ type: "server/subscribe_thread", threadId });
    readonly unsubscribeThread = (threadId: string): void =>
        void this.store.dispatch({ type: "server/unsubscribe_thread", threadId });

    private patchAtt(
        threadId: string,
        localId: string,
        patch: Partial<Omit<DraftAttachment, "localId">>,
    ) {
        this.store.dispatch({ type: "ui/update_draft_attachment", threadId, localId, patch });
        return selectThreadDraft(this.store.getState(), threadId).attachments.find(
            (a) => a.localId === localId,
        );
    }

    private async postAttachmentForm(
        blob: Blob,
        filename: string,
        signal?: AbortSignal,
    ): Promise<AttachmentRef> {
        const formData = new FormData();
        formData.append("file", blob, filename);
        const url = resolveHttpUrl(this.baseUrl, "/api/attachments", this.basePath);
        const res = await this.fetchImpl(url, {
            method: "POST",
            body: formData,
            ...(signal ? { signal } : {}),
        });
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(text.trim() || `Upload failed (${res.status} ${res.statusText})`);
        }
        const parsed = (await res.json()) as AttachmentRef | { readonly attachment: AttachmentRef };
        return typeof parsed === "object" && parsed !== null && "attachment" in parsed
            ? parsed.attachment
            : parsed;
    }

    /** Uploads an attachment via `POST /api/attachments` WITHOUT mutating `draftsByThread` (fixes R20 question leak). */
    readonly uploadStandaloneAttachment = async (
        file: File | Blob,
        name?: string,
        signal?: AbortSignal,
    ): Promise<AttachmentRef> => {
        const filename =
            name ??
            ("name" in file && typeof file.name === "string" && file.name
                ? file.name
                : "attachment");
        return this.postAttachmentForm(file, filename, signal);
    };

    /** Uploads an attachment via `POST /api/attachments` with per-attachment AbortController (R07). */
    readonly uploadAttachment = async (
        threadId: string,
        file: UploadFileInput,
    ): Promise<DraftAttachment | undefined> => {
        const localId = `att_${++this.localAttSeq}`;
        const blob = toBlob(file.data, file.mimeType);
        this.store.dispatch({
            type: "ui/add_draft_attachment",
            threadId,
            attachment: {
                localId,
                name: file.name,
                mimeType: file.mimeType,
                size: file.size ?? blob.size,
                uploadStatus: "uploading",
            },
        });
        const controller = new AbortController();
        this.uploadCtrls.set(localId, { threadId, controller });
        try {
            const attachment = await this.postAttachmentForm(blob, file.name, controller.signal);
            if (controller.signal.aborted) return undefined;
            return this.patchAtt(threadId, localId, { uploadStatus: "ready", attachment });
        } catch (err) {
            if (controller.signal.aborted || isAbortError(err)) return undefined;
            return this.patchAtt(threadId, localId, {
                uploadStatus: "error",
                error: err instanceof Error ? err.message : String(err),
            });
        } finally {
            if (this.uploadCtrls.get(localId)?.controller === controller)
                this.uploadCtrls.delete(localId);
        }
    };

    readonly removeDraftAttachment = (threadId: string, localId: string): void => {
        const tracked = this.uploadCtrls.get(localId);
        if (tracked) {
            this.uploadCtrls.delete(localId);
            tracked.controller.abort();
        }
        this.store.dispatch({ type: "ui/remove_draft_attachment", threadId, localId });
    };

    /** Unified sender for Main, SideChat, and Subagents (`owned` & `projected`). Preserves draft on error (R06/R07/R17). */
    readonly sendDraft = async (
        threadId: string,
        options: SendDraftOptions = {},
    ): Promise<Turn | undefined> => {
        const state = this.store.getState();
        const draft = selectThreadDraft(state, threadId);
        if (!selectDraftCanSend(draft))
            throw new Error("Draft cannot be sent while attachments are uploading or empty");

        const thread = state.server.threads[threadId];
        const attachments = draft.attachments
            .filter(
                (a): a is DraftAttachment & { readonly attachment: AttachmentRef } =>
                    a.uploadStatus === "ready" && Boolean(a.attachment),
            )
            .map((a) => a.attachment);
        const prompt = draft.quote
            ? `> ${draft.quote.text.replace(/\n/gu, "\n> ")}\n\n${draft.text}`
            : draft.text;
        const base = { threadId, prompt, ...(attachments.length > 0 ? { attachments } : {}) };
        const idem = options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {};

        try {
            if (thread?.backing.kind === "projected") {
                if (!thread.backing.capabilities.canInteract) {
                    throw new Error(
                        "This projected subagent does not support interactive messages",
                    );
                }
                await this.threads.interactSubagent({
                    threadId,
                    message: prompt,
                    ...(options.mode ? { mode: options.mode } : {}),
                });
                this.clearDraft(threadId);
                void this.loadThreadTranscript(threadId).catch(() => {});
                return undefined;
            }
            const turn = draft.editingTurnId
                ? await this.threads.editAndResend({ ...base, turnId: draft.editingTurnId })
                : draft.editingQueuedTurnId
                  ? await this.threads.updateQueuedTurn({
                        ...base,
                        turnId: draft.editingQueuedTurnId,
                    })
                  : options.mode === "steer"
                    ? await this.threads.steer({ ...base, ...idem })
                    : await this.threads.send({
                          ...base,
                          ...(options.mode ? { mode: options.mode } : {}),
                          ...idem,
                      });
            this.clearDraft(threadId);
            return turn;
        } catch (err) {
            this.store.dispatch({
                type: "ui/set_draft_send_error",
                threadId,
                error: err instanceof Error ? err.message : String(err),
            });
            throw err;
        }
    };

    readonly loadThreadTranscript = async (
        threadId: string,
        opts: { readonly beforeSeq?: number; readonly limit?: number } = {},
    ) => {
        const page = await this.threads.transcript({ threadId, ...opts });
        this.store.dispatch({
            type: "server/transcript_page",
            page,
            mode: opts.beforeSeq !== undefined ? "prepend" : "replace",
        });
        return page;
    };

    // ─── Typed RPC Domain Helpers ────────────────────────────────────────────

    readonly sync = this.ns("sync");
    readonly projects = this.ns("projects");
    readonly sessions = this.ns("sessions");
    readonly threads = this.ns("threads");
    readonly providers = this.ns("providers");
    readonly workspace = this.ns("workspace");
    readonly memory = this.ns("memory");
    readonly board = this.ns("board");
    readonly review = this.ns("review");
    private readonly inboxNs = this.ns("inbox");
    readonly inbox = {
        update: this.inboxNs.update,
        pin: (p: { readonly sessionId: string; readonly pinned: boolean }, o?: RpcRequestOptions) =>
            this.inboxNs.update(p, o),
        markUnread: (
            p: { readonly sessionId: string; readonly unread: boolean },
            o?: RpcRequestOptions,
        ) => this.inboxNs.update(p, o),
        snooze: (
            p: { readonly sessionId: string; readonly snoozedUntil: string | null },
            o?: RpcRequestOptions,
        ) => this.inboxNs.update(p, o),
    };
    readonly skills = this.ns("skills");
    readonly settings = this.ns("settings");
    readonly permissions = this.ns("permissions");
    readonly prompts = this.ns("prompts");
    readonly automation = this.ns("automation");
    readonly channels = this.ns("channels");
    readonly search = this.ns("search");
    readonly export = this.ns("export");
}
