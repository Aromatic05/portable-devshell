import {
    DEFAULT_GLOBAL_SETTINGS,
    quotaKey,
    type AttachmentRef,
    type BootstrapSnapshot,
    type ChangeEventEnvelope,
    type DiffComment,
    type DriverInstanceConfig,
    type DriverQuotaSnapshot,
    type FavoriteModel,
    type GitDiffFile,
    type GitStatusSnapshot,
    type GlobalSettings,
    type Interaction,
    type JsonValue,
    type PendingSteerPreview,
    type PermissionDecision,
    type PermissionRule,
    type Project,
    type Session,
    type SessionInboxState,
    type SkillInfo,
    type StepItem,
    type Thread,
    type ThreadContextState,
    type ThreadTranscriptPage,
    type TransientFrame,
    type Turn,
    type WorkspaceFileEntry,
} from "@portable-devshell/harness-contracts";

export { DEFAULT_GLOBAL_SETTINGS, quotaKey };

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected";
export type TranscriptLoadMode = "replace" | "prepend";
export type DraftAttachmentStatus = "uploading" | "ready" | "error";
export type WorkspacePanelKind =
    "browser" | "terminal" | "files" | "diff" | "tasks" | "subagents" | "side-chat";
export type UiOverlay =
    "none" | "settings" | "palette" | "shortcuts" | "new_thread" | "inbox" | "session_details";

export interface ThreadItemsWindow {
    readonly items: readonly StepItem[];
    readonly hasMore: boolean;
    readonly oldestSeq?: number;
    readonly newestSeq?: number;
}

export interface StreamingItemBuffer {
    readonly itemId: string;
    readonly turnId: string;
    readonly itemKind: "assistant_message" | "reasoning" | "tool_result";
    readonly text: string;
    readonly segmentIndex?: number;
}

export interface ThreadStreamingState {
    readonly items: Readonly<Record<string, StreamingItemBuffer>>;
    readonly startupPhase?: { readonly turnId: string; readonly phase: string };
    readonly compacting: boolean;
    readonly pendingSteers?: readonly PendingSteerPreview[];
}

export interface ServerSlice {
    readonly revision: number;
    readonly channelRevision: number;
    readonly connectionState: ConnectionState;
    readonly lastError?: string;
    readonly projects: Readonly<Record<string, Project>>;
    readonly sessions: Readonly<Record<string, Session>>;
    readonly threads: Readonly<Record<string, Thread>>;
    readonly threadsBySession: Readonly<Record<string, readonly string[]>>;
    readonly inbox: Readonly<Record<string, SessionInboxState>>;
    readonly drivers: Readonly<Record<string, DriverInstanceConfig>>;
    readonly favoriteModels: readonly FavoriteModel[];
    readonly quotas: Readonly<Record<string, DriverQuotaSnapshot>>;
    readonly settings: GlobalSettings;
    readonly permissionRules: Readonly<Record<string, PermissionRule>>;
    readonly skills: readonly SkillInfo[];
    readonly pendingInteractions: Readonly<Record<string, Interaction>>;
    readonly itemsByThread: Readonly<Record<string, ThreadItemsWindow>>;
    readonly turnsByThread: Readonly<Record<string, readonly Turn[]>>;
    readonly streamingByThread: Readonly<Record<string, ThreadStreamingState>>;
    readonly streamingUsageByThread: Readonly<Record<string, ThreadContextState>>;
    readonly subscribedThreadIds: readonly string[];
    readonly threadLruOrder: readonly string[];
}

export interface UiRoute {
    readonly view: "chat" | "bots" | "fleet";
    readonly sessionId?: string;
    readonly threadId?: string;
}

export interface DraftAttachment {
    readonly localId: string;
    readonly name: string;
    readonly mimeType: string;
    readonly size: number;
    readonly uploadStatus: DraftAttachmentStatus;
    readonly attachment?: AttachmentRef;
    readonly error?: string;
}

export interface DraftQuote {
    readonly itemId: string;
    readonly text: string;
    readonly author?: "user" | "assistant";
    readonly source?: string;
}

export interface ThreadDraft {
    readonly text: string;
    readonly attachments: readonly DraftAttachment[];
    readonly quote?: DraftQuote;
    readonly editingTurnId?: string;
    readonly editingQueuedTurnId?: string;
    readonly sendError?: string;
}

export interface OptimisticMessage {
    readonly id: string;
    readonly threadId: string;
    readonly text: string;
    readonly createdAt: string;
}

export interface WorkspaceSheetState {
    readonly open: boolean;
    readonly activeTab: WorkspacePanelKind;
    readonly widthPx: number;
    readonly wide?: boolean;
    readonly selectedSubagentId?: string;
    readonly selectedSideChatId?: string;
}

export interface SessionDiffUiState {
    readonly status?: GitStatusSnapshot;
    readonly files: readonly GitDiffFile[];
    readonly comments: readonly DiffComment[];
    readonly commitMsg: string;
    readonly commentDraftByFile: Readonly<Record<string, string>>;
}

export interface SessionFilesUiState {
    readonly cwd: string;
    readonly filter: string;
    readonly entries: readonly WorkspaceFileEntry[];
    readonly openFile?: { readonly path: string; readonly content: string };
}

export interface SessionWorkspaceUiState {
    readonly diff?: SessionDiffUiState;
    readonly files?: SessionFilesUiState;
}

export interface SessionWorkspaceUiPatch {
    readonly diff?: Partial<SessionDiffUiState>;
    readonly files?: Partial<SessionFilesUiState>;
}

export interface ToastNotice {
    readonly id: number;
    readonly text: string;
    readonly tone: "info" | "success" | "error";
    readonly undoLabel?: string;
}

export interface UiSlice {
    readonly route: UiRoute;
    readonly draftsByThread: Readonly<Record<string, ThreadDraft>>;
    readonly optimisticByThread: Readonly<Record<string, readonly OptimisticMessage[]>>;
    readonly overlay: UiOverlay;
    readonly sheetBySession: Readonly<Record<string, WorkspaceSheetState>>;
    readonly workspaceBySession: Readonly<Record<string, SessionWorkspaceUiState>>;
    readonly workspaceLruOrder: readonly string[];
    readonly hiddenModels: readonly string[];
    readonly findQueryByPane: Readonly<Record<string, string>>;
    readonly sidebar: {
        readonly search: string;
        readonly filter: "all" | "running" | "pinned";
        readonly showSettled: boolean;
        readonly collapsedProjects: Readonly<Record<string, boolean>>;
    };
    readonly settingsIntent: { readonly tab?: string; readonly projectId?: string };
    readonly newThreadIntent: {
        readonly mode?: "project" | "session";
        readonly parallel?: boolean;
        readonly projectId?: string;
    };
    readonly requestedFileBySession: Readonly<Record<string, string | undefined>>;
    readonly botsTab: "bots" | "channels" | "profiles";
    readonly botsIntent?: {
        readonly kind: "session" | "channel";
        readonly id: string | null;
        readonly subTab?: string;
    };
    readonly toasts: readonly ToastNotice[];
}

export interface ClientState {
    readonly server: ServerSlice;
    readonly ui: UiSlice;
}

export type ClientAction =
    | {
          readonly type: "server/connection_state";
          readonly state: ConnectionState;
          readonly error?: string;
      }
    | { readonly type: "server/bootstrap"; readonly snapshot: BootstrapSnapshot }
    | { readonly type: "server/event"; readonly event: ChangeEventEnvelope }
    | { readonly type: "server/transient"; readonly frame: TransientFrame }
    | {
          readonly type: "server/transcript_page";
          readonly page: ThreadTranscriptPage;
          readonly mode?: TranscriptLoadMode;
      }
    | { readonly type: "server/reset_streaming"; readonly threadId?: string }
    | { readonly type: "server/subscribe_thread"; readonly threadId: string }
    | { readonly type: "server/unsubscribe_thread"; readonly threadId: string }
    | { readonly type: "ui/set_route"; readonly route: UiRoute }
    | { readonly type: "ui/set_draft_text"; readonly threadId: string; readonly text: string }
    | {
          readonly type: "ui/add_draft_attachment";
          readonly threadId: string;
          readonly attachment: DraftAttachment;
      }
    | {
          readonly type: "ui/update_draft_attachment";
          readonly threadId: string;
          readonly localId: string;
          readonly patch: Partial<Omit<DraftAttachment, "localId">>;
      }
    | {
          readonly type: "ui/remove_draft_attachment";
          readonly threadId: string;
          readonly localId: string;
      }
    | {
          readonly type: "ui/set_draft_quote";
          readonly threadId: string;
          readonly quote: DraftQuote | undefined;
      }
    | {
          readonly type: "ui/set_draft_editing";
          readonly threadId: string;
          readonly editingTurnId?: string;
          readonly editingQueuedTurnId?: string;
          readonly text?: string;
          readonly attachments?: readonly DraftAttachment[];
      }
    | {
          readonly type: "ui/set_draft_send_error";
          readonly threadId: string;
          readonly error: string | undefined;
      }
    | { readonly type: "ui/clear_draft"; readonly threadId: string }
    | { readonly type: "ui/add_optimistic"; readonly message: OptimisticMessage }
    | { readonly type: "ui/remove_optimistic"; readonly threadId: string; readonly id: string }
    | { readonly type: "ui/set_overlay"; readonly overlay: UiOverlay }
    | {
          readonly type: "ui/set_sheet";
          readonly sessionId: string;
          readonly patch: Partial<WorkspaceSheetState>;
      }
    | {
          readonly type: "ui/patch_workspace";
          readonly sessionId: string;
          readonly patch: SessionWorkspaceUiPatch;
      }
    | { readonly type: "ui/toggle_hidden_model"; readonly modelKey: string }
    | {
          readonly type: "ui/set_find_query";
          readonly query: string | undefined;
          readonly paneId?: string;
      }
    | { readonly type: "ui/patch_sidebar"; readonly patch: Partial<UiSlice["sidebar"]> }
    | { readonly type: "ui/toggle_project_collapsed"; readonly projectId: string }
    | { readonly type: "ui/set_settings_intent"; readonly intent: UiSlice["settingsIntent"] }
    | { readonly type: "ui/set_new_thread_intent"; readonly intent: UiSlice["newThreadIntent"] }
    | {
          readonly type: "ui/set_requested_file";
          readonly sessionId: string;
          readonly filePath?: string;
      }
    | { readonly type: "ui/set_bots_tab"; readonly tab: "bots" | "channels" | "profiles" }
    | { readonly type: "ui/set_bots_intent"; readonly intent?: UiSlice["botsIntent"] }
    | { readonly type: "ui/push_toast"; readonly toast: ToastNotice }
    | { readonly type: "ui/dismiss_toast"; readonly id: number };

export interface ClientStoreOptions {
    readonly maxCachedThreads?: number;
    readonly maxItemsPerThread?: number;
    readonly maxTurnsPerThread?: number;
    readonly maxCachedWorkspaces?: number;
    readonly defaultSheetWidthPx?: number;
}

export const EMPTY_THREAD_DRAFT: ThreadDraft = { text: "", attachments: [] };
export const EMPTY_SESSION_DIFF_UI: SessionDiffUiState = {
    files: [],
    comments: [],
    commitMsg: "",
    commentDraftByFile: {},
};
export const EMPTY_SESSION_FILES_UI: SessionFilesUiState = { cwd: "", filter: "", entries: [] };
const DEFAULT_SHEET_WIDTH_PX = 420;
export const createDefaultSheetState = (widthPx = DEFAULT_SHEET_WIDTH_PX): WorkspaceSheetState => ({
    open: false,
    activeTab: "files",
    widthPx,
});

const VALID_DECISIONS: ReadonlySet<PermissionDecision> = new Set(["allow", "deny", "ask"]);
const TERMINAL_TURNS: ReadonlySet<Turn["state"]> = new Set(["completed", "failed", "aborted"]);
const DEFAULT_MAX_TURNS_PER_THREAD = 500;
const DEFAULT_MAX_CACHED_WORKSPACES = 12;
const ITEM_IDS_CACHE = new WeakMap<readonly StepItem[], ReadonlySet<string>>();

function getWindowItemIds(items: readonly StepItem[]): ReadonlySet<string> {
    let ids = ITEM_IDS_CACHE.get(items);
    if (!ids) {
        ids = new Set(items.map((i) => i.id));
        ITEM_IDS_CACHE.set(items, ids);
    }
    return ids;
}

const createInitialClientState = (): ClientState => ({
    server: {
        revision: 0,
        channelRevision: 0,
        connectionState: "disconnected",
        projects: {},
        sessions: {},
        threads: {},
        threadsBySession: {},
        inbox: {},
        drivers: {},
        favoriteModels: [],
        quotas: {},
        settings: DEFAULT_GLOBAL_SETTINGS,
        permissionRules: {},
        skills: [],
        pendingInteractions: {},
        itemsByThread: {},
        turnsByThread: {},
        streamingByThread: {},
        streamingUsageByThread: {},
        subscribedThreadIds: [],
        threadLruOrder: [],
    },
    ui: {
        route: { view: "chat" },
        draftsByThread: {},
        optimisticByThread: {},
        overlay: "none",
        sheetBySession: {},
        workspaceBySession: {},
        workspaceLruOrder: [],
        hiddenModels: [],
        findQueryByPane: {},
        sidebar: {
            search: "",
            filter: "all",
            showSettled: false,
            collapsedProjects: {},
        },
        settingsIntent: {},
        newThreadIntent: {},
        requestedFileBySession: {},
        botsTab: "bots",
        toasts: [],
    },
});

const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
const isSessionObj = (v: unknown): v is Session =>
    isObj(v) && typeof v.id === "string" && typeof v.projectId === "string";
const isThreadObj = (v: unknown): v is Thread =>
    isObj(v) && typeof v.id === "string" && typeof v.sessionId === "string";
const isStepItemObj = (v: unknown): v is StepItem =>
    isObj(v) &&
    typeof v.id === "string" &&
    typeof v.threadId === "string" &&
    typeof v.kind === "string";
const patchServer = (s: ClientState, p: Partial<ServerSlice>): ClientState => ({
    ...s,
    server: { ...s.server, ...p },
});
const patchUi = (s: ClientState, p: Partial<UiSlice>): ClientState => ({
    ...s,
    ui: { ...s.ui, ...p },
});
const upsertById = <T extends { readonly id: string }>(rec: Readonly<Record<string, T>>, item: T) =>
    ({ ...rec, [item.id]: item }) as Readonly<Record<string, T>>;
const touchLru = (order: readonly string[], id: string) => [...order.filter((x) => x !== id), id];
const cmpItems = (a: StepItem, b: StepItem) => a.seq - b.seq || a.id.localeCompare(b.id);
const cmpTurns = (a: Turn, b: Turn) =>
    a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

function setOpt<T extends object, K extends keyof T>(obj: T, key: K, val: T[K] | undefined): T {
    const next = { ...obj };
    if (val === undefined) delete next[key];
    else next[key] = val;
    return next;
}

function indexById<T extends { readonly id: string }>(
    list: readonly T[],
): Readonly<Record<string, T>> {
    const out: Record<string, T> = {};
    for (const item of list) out[item.id] = item;
    return out;
}

function omitKey<T>(rec: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
    if (!(key in rec)) return rec;
    const next = { ...rec };
    delete next[key];
    return next;
}

function filterRecord<T>(
    rec: Readonly<Record<string, T>>,
    keep: (k: string, v: T) => boolean,
): Readonly<Record<string, T>> {
    let changed = false;
    const next: Record<string, T> = {};
    for (const [k, v] of Object.entries(rec)) {
        if (keep(k, v)) next[k] = v;
        else changed = true;
    }
    return changed ? next : rec;
}

const omitKeys = <T>(rec: Readonly<Record<string, T>>, keys: ReadonlySet<string>) =>
    keys.size === 0 ? rec : filterRecord(rec, (k) => !keys.has(k));

function mergeById<T extends { readonly id: string }>(
    existing: readonly T[],
    incoming: readonly T[],
    cmp: (a: T, b: T) => number,
): readonly T[] {
    const byId = new Map<string, T>();
    for (const item of existing) byId.set(item.id, item);
    for (const item of incoming) byId.set(item.id, item);
    return Array.from(byId.values()).sort(cmp);
}

function insertSortedItem(sorted: readonly StepItem[], item: StepItem): readonly StepItem[] {
    const len = sorted.length;
    if (len === 0 || cmpItems(sorted[len - 1]!, item) <= 0) {
        return [...sorted, item];
    }
    let lo = 0;
    let hi = len;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cmpItems(sorted[mid]!, item) <= 0) lo = mid + 1;
        else hi = mid;
    }
    const next = sorted.slice();
    next.splice(lo, 0, item);
    return next;
}

function upsertSingleItem(prev: readonly StepItem[], item: StepItem): readonly StepItem[] {
    if (prev.length === 0) return [item];
    let existingIdx = -1;
    for (let i = prev.length - 1; i >= 0; i -= 1) {
        if (prev[i]!.id === item.id) {
            existingIdx = i;
            break;
        }
    }
    if (existingIdx !== -1) {
        if (prev[existingIdx]!.seq === item.seq) {
            const next = prev.slice();
            next[existingIdx] = item;
            return next;
        }
        const without = prev.slice(0, existingIdx).concat(prev.slice(existingIdx + 1));
        return insertSortedItem(without, item);
    }
    return insertSortedItem(prev, item);
}

const boundTurns = (turns: readonly Turn[], maxTurns: number): readonly Turn[] =>
    turns.length > maxTurns ? turns.slice(-maxTurns) : turns;

function buildThreadsBySession(
    threads: Readonly<Record<string, Thread>>,
): Readonly<Record<string, readonly string[]>> {
    const out: Record<string, string[]> = {};
    for (const thread of Object.values(threads)) {
        (out[thread.sessionId] ??= []).push(thread.id);
    }
    return out;
}

function addThreadToSessionIndex(
    index: Readonly<Record<string, readonly string[]>>,
    prevThreads: Readonly<Record<string, Thread>>,
    thread: Thread,
): Readonly<Record<string, readonly string[]>> {
    const existing = prevThreads[thread.id];
    if (existing && existing.sessionId === thread.sessionId) return index;
    let next = index;
    if (existing && existing.sessionId !== thread.sessionId) {
        const prevList = next[existing.sessionId];
        if (prevList) {
            const filtered = prevList.filter((id) => id !== thread.id);
            next =
                filtered.length > 0
                    ? { ...next, [existing.sessionId]: filtered }
                    : omitKey(next, existing.sessionId);
        }
    }
    const list = next[thread.sessionId];
    if (list?.includes(thread.id)) return next;
    return { ...next, [thread.sessionId]: list ? [...list, thread.id] : [thread.id] };
}

function removeThreadsFromSessionIndex(
    index: Readonly<Record<string, readonly string[]>>,
    prevThreads: Readonly<Record<string, Thread>>,
    delThreads: ReadonlySet<string>,
    delSessions: ReadonlySet<string>,
): Readonly<Record<string, readonly string[]>> {
    if (delThreads.size === 0 && delSessions.size === 0) return index;
    let next = omitKeys(index, delSessions);
    const touchedSessions = new Set<string>();
    for (const tid of delThreads) {
        const sid = prevThreads[tid]?.sessionId;
        if (sid && !delSessions.has(sid) && sid in next) touchedSessions.add(sid);
    }
    for (const sid of touchedSessions) {
        const filtered = next[sid]!.filter((id) => !delThreads.has(id));
        next = filtered.length > 0 ? { ...next, [sid]: filtered } : omitKey(next, sid);
    }
    return next;
}

function boundWorkspaces(
    workspaces: Readonly<Record<string, SessionWorkspaceUiState>>,
    lruOrder: readonly string[],
    maxCached: number,
    activeSessionId?: string,
): {
    readonly workspaceBySession: Readonly<Record<string, SessionWorkspaceUiState>>;
    readonly workspaceLruOrder: readonly string[];
} {
    let rem = Object.keys(workspaces).length;
    if (rem <= maxCached) {
        return { workspaceBySession: workspaces, workspaceLruOrder: lruOrder };
    }
    const evicted = new Set<string>();
    for (const sid of lruOrder) {
        if (rem <= maxCached) break;
        if (sid !== activeSessionId && sid in workspaces) {
            evicted.add(sid);
            rem -= 1;
        }
    }
    return evicted.size === 0
        ? { workspaceBySession: workspaces, workspaceLruOrder: lruOrder }
        : {
              workspaceBySession: omitKeys(workspaces, evicted),
              workspaceLruOrder: lruOrder.filter((sid) => !evicted.has(sid)),
          };
}

function boundItemsWindow(
    items: readonly StepItem[],
    hasMore: boolean,
    maxItems: number,
    trimOldest: boolean,
): ThreadItemsWindow {
    const trimmed = trimOldest && items.length > maxItems;
    const bounded = trimmed ? items.slice(-maxItems) : items;
    return {
        items: bounded,
        hasMore: hasMore || trimmed,
        ...(bounded.length ? { oldestSeq: bounded[0]!.seq, newestSeq: bounded.at(-1)!.seq } : {}),
    };
}

const setThreadStreaming = (
    map: Readonly<Record<string, ThreadStreamingState>>,
    tid: string,
    next: ThreadStreamingState,
) =>
    Object.keys(next.items).length === 0 &&
    !next.startupPhase &&
    !next.compacting &&
    !next.pendingSteers?.length
        ? omitKey(map, tid)
        : { ...map, [tid]: next };

function evictUnsubscribed(server: ServerSlice, maxCached: number): ServerSlice {
    let rem = Object.keys(server.itemsByThread).length;
    if (rem <= maxCached) return server;
    const sub = new Set(server.subscribedThreadIds);
    const evicted = new Set<string>();
    for (const id of server.threadLruOrder) {
        if (rem <= maxCached) break;
        if (id in server.itemsByThread && !sub.has(id)) {
            evicted.add(id);
            rem -= 1;
        }
    }
    return evicted.size === 0
        ? server
        : {
              ...server,
              itemsByThread: omitKeys(server.itemsByThread, evicted),
              turnsByThread: omitKeys(server.turnsByThread, evicted),
              streamingByThread: omitKeys(server.streamingByThread, evicted),
              streamingUsageByThread: omitKeys(server.streamingUsageByThread, evicted),
              threadLruOrder: server.threadLruOrder.filter((id) => !evicted.has(id)),
          };
}

function pruneStreaming(
    map: Readonly<Record<string, ThreadStreamingState>>,
    tid: string,
    dropItem: (id: string, buf: StreamingItemBuffer) => boolean,
    dropStartup: (turnId: string) => boolean,
    clearPendingSteers = false,
) {
    const cur = map[tid];
    if (!cur) return map;
    const items = filterRecord(cur.items, (id, buf) => !dropItem(id, buf));
    const clearStartup = cur.startupPhase !== undefined && dropStartup(cur.startupPhase.turnId);
    const dropSteers = clearPendingSteers && Boolean(cur.pendingSteers?.length);
    if (items === cur.items && !clearStartup && !dropSteers) return map;
    return setThreadStreaming(map, tid, {
        items,
        ...(clearStartup || !cur.startupPhase ? {} : { startupPhase: cur.startupPhase }),
        compacting: cur.compacting,
        ...(dropSteers || !cur.pendingSteers?.length ? {} : { pendingSteers: cur.pendingSteers }),
    });
}

function upsertItem(
    server: ServerSlice,
    item: StepItem,
    maxCached: number,
    maxItems: number,
): ServerSlice {
    if (!(item.threadId in server.threads)) return server;
    const prev = server.itemsByThread[item.threadId];
    const nextWin = boundItemsWindow(
        upsertSingleItem(prev?.items ?? [], item),
        prev?.hasMore ?? false,
        maxItems,
        true,
    );
    const turnId = item.kind !== "user_message" ? item.turnId : undefined;
    return evictUnsubscribed(
        {
            ...server,
            itemsByThread: { ...server.itemsByThread, [item.threadId]: nextWin },
            streamingByThread: pruneStreaming(
                server.streamingByThread,
                item.threadId,
                (id) => id === item.id,
                (tid) => turnId !== undefined && tid === turnId,
            ),
            threadLruOrder: touchLru(server.threadLruOrder, item.threadId),
        },
        maxCached,
    );
}

function pruneUi(
    ui: UiSlice,
    keepThread: (id: string) => boolean,
    keepSession: (id: string) => boolean,
): UiSlice {
    const { route } = ui;
    const keepSess = route.sessionId !== undefined && keepSession(route.sessionId);
    const keepThr = keepSess && route.threadId !== undefined && keepThread(route.threadId);
    return {
        ...ui,
        route: {
            view: route.view,
            ...(keepSess ? { sessionId: route.sessionId } : {}),
            ...(keepThr ? { threadId: route.threadId } : {}),
        },
        draftsByThread: filterRecord(ui.draftsByThread, keepThread),
        optimisticByThread: filterRecord(ui.optimisticByThread, keepThread),
        sheetBySession: filterRecord(ui.sheetBySession, keepSession),
        workspaceBySession: filterRecord(ui.workspaceBySession, keepSession),
        workspaceLruOrder: ui.workspaceLruOrder.filter(keepSession),
        requestedFileBySession: filterRecord(ui.requestedFileBySession, keepSession),
    };
}

function clearOptimisticEntry(
    ui: UiSlice,
    threadId: string,
    text: string,
    allowFallback = true,
): UiSlice {
    const cur = ui.optimisticByThread[threadId];
    if (!cur || cur.length === 0) return ui;
    const incoming = text.trim();
    const matchIdx = cur.findIndex((m) => {
        const candidate = m.text.trim();
        return candidate === incoming || (candidate.length > 0 && incoming.includes(candidate));
    });
    if (matchIdx === -1 && !allowFallback) return ui;
    const dropIdx = matchIdx !== -1 ? matchIdx : 0;
    const next = cur.filter((_, idx) => idx !== dropIdx);
    return {
        ...ui,
        optimisticByThread:
            next.length > 0
                ? { ...ui.optimisticByThread, [threadId]: next }
                : omitKey(ui.optimisticByThread, threadId),
    };
}

const clearOptimisticForUserItem = (ui: UiSlice, item: StepItem): UiSlice =>
    item.kind === "user_message" ? clearOptimisticEntry(ui, item.threadId, item.text) : ui;

function collectDescendants(
    threads: Readonly<Record<string, Thread>>,
    rootId: string,
): Set<string> {
    const ids = new Set<string>([rootId]);
    for (let grew = true; grew;) {
        grew = false;
        for (const t of Object.values(threads)) {
            if (!ids.has(t.id) && t.parentThreadId && ids.has(t.parentThreadId)) {
                ids.add(t.id);
                grew = true;
            }
        }
    }
    return ids;
}

function pruneEntities(
    state: ClientState,
    delThreads: ReadonlySet<string>,
    delSessions: ReadonlySet<string> = new Set(),
): ClientState {
    if (delThreads.size === 0 && delSessions.size === 0) return state;
    const s = state.server;
    return {
        server: {
            ...s,
            sessions: omitKeys(s.sessions, delSessions),
            threads: omitKeys(s.threads, delThreads),
            threadsBySession: removeThreadsFromSessionIndex(
                s.threadsBySession,
                s.threads,
                delThreads,
                delSessions,
            ),
            inbox: omitKeys(s.inbox, delSessions),
            pendingInteractions: filterRecord(
                s.pendingInteractions,
                (_id, i) => !delThreads.has(i.threadId),
            ),
            itemsByThread: omitKeys(s.itemsByThread, delThreads),
            turnsByThread: omitKeys(s.turnsByThread, delThreads),
            streamingByThread: omitKeys(s.streamingByThread, delThreads),
            streamingUsageByThread: omitKeys(s.streamingUsageByThread, delThreads),
            subscribedThreadIds: s.subscribedThreadIds.filter((id) => !delThreads.has(id)),
            threadLruOrder: s.threadLruOrder.filter((id) => !delThreads.has(id)),
        },
        ui: pruneUi(
            state.ui,
            (id) => !delThreads.has(id),
            (id) => !delSessions.has(id),
        ),
    };
}

function deleteSessionsCascade(state: ClientState, delSessions: ReadonlySet<string>): ClientState {
    if (delSessions.size === 0) return state;
    const delThreads = new Set<string>();
    for (const sid of delSessions) {
        const tids = state.server.threadsBySession[sid];
        if (tids) for (const tid of tids) delThreads.add(tid);
    }
    return pruneEntities(state, delThreads, delSessions);
}

function applyBootstrap(state: ClientState, snap: BootstrapSnapshot): ClientState {
    const sessions = indexById(snap.sessions);
    const threads = indexById(snap.threads);
    const drivers = indexById(snap.drivers);
    const inbox: Record<string, SessionInboxState> = {};
    for (const e of snap.inbox) if (e.sessionId in sessions) inbox[e.sessionId] = e;
    const quotas: Record<string, DriverQuotaSnapshot> = {};
    for (const q of snap.quotas) {
        if (q.driverInstanceId in drivers) quotas[quotaKey(q.driverInstanceId, q.accountKey)] = q;
    }
    const keepThread = (id: string) => id in threads;
    const subscribedThreadIds = state.server.subscribedThreadIds.filter(keepThread);
    const subSet = new Set(subscribedThreadIds);
    const keepCached = (id: string) => subSet.has(id);
    return {
        server: {
            revision: snap.revision,
            channelRevision: state.server.channelRevision + 1,
            connectionState: state.server.connectionState,
            projects: indexById(snap.projects),
            sessions,
            threads,
            threadsBySession: buildThreadsBySession(threads),
            inbox,
            drivers,
            favoriteModels: [...snap.favoriteModels],
            quotas,
            settings: { ...DEFAULT_GLOBAL_SETTINGS, ...snap.settings },
            permissionRules: indexById(snap.permissionRules),
            skills: [...snap.skills],
            pendingInteractions: indexById(
                snap.pendingInteractions.filter((i) => i.status === "pending"),
            ),
            itemsByThread: filterRecord(state.server.itemsByThread, keepCached),
            turnsByThread: filterRecord(state.server.turnsByThread, keepCached),
            streamingByThread: {},
            streamingUsageByThread: {},
            subscribedThreadIds,
            threadLruOrder: state.server.threadLruOrder.filter(keepCached),
        },
        ui: pruneUi(state.ui, keepThread, (id) => id in sessions),
    };
}

function readEntity<T>(payload: JsonValue, key: string): T | undefined {
    if (!isObj(payload)) return undefined;
    const nested = payload[key];
    if (isObj(nested)) return nested as T;
    return "id" in payload || "sessionId" in payload ? (payload as T) : undefined;
}

function readStr(payload: JsonValue, ...keys: readonly string[]): string | undefined {
    if (!isObj(payload)) return undefined;
    for (const k of keys) {
        const v = payload[k];
        if (typeof v === "string" && v.length > 0) return v;
    }
    return undefined;
}

const readStrArr = (payload: JsonValue, key: string): readonly string[] =>
    isObj(payload) && Array.isArray(payload[key])
        ? (payload[key] as readonly unknown[]).filter((v): v is string => typeof v === "string")
        : [];

const isValidRule = (v: unknown): v is PermissionRule =>
    isObj(v) &&
    typeof v.id === "string" &&
    v.id.length > 0 &&
    typeof v.toolPattern === "string" &&
    v.toolPattern.length > 0 &&
    typeof v.decision === "string" &&
    VALID_DECISIONS.has(v.decision as PermissionDecision);

function upsertThreadsIfSession(
    threads: Readonly<Record<string, Thread>>,
    threadsBySession: Readonly<Record<string, readonly string[]>>,
    sessions: Readonly<Record<string, Session>>,
    incoming: readonly unknown[],
): {
    readonly threads: Readonly<Record<string, Thread>>;
    readonly threadsBySession: Readonly<Record<string, readonly string[]>>;
} {
    let next = threads;
    let nextIndex = threadsBySession;
    for (const raw of incoming) {
        if (isThreadObj(raw) && raw.sessionId in sessions) {
            nextIndex = addThreadToSessionIndex(nextIndex, next, raw);
            if (next === threads) next = { ...threads };
            (next as Record<string, Thread>)[raw.id] = raw;
        }
    }
    return { threads: next, threadsBySession: nextIndex };
}

function applyEraHandoff(base: ClientState, payload: JsonValue, maxTurns: number): ClientState {
    if (
        !isObj(payload) ||
        !isSessionObj(payload.session) ||
        !isThreadObj(payload.oldThread) ||
        !isThreadObj(payload.newThread)
    ) {
        return base;
    }
    const session = payload.session;
    const oldThr = payload.oldThread;
    const newThr = payload.newThread;
    const sessions = upsertById(base.server.sessions, session);
    const upserted = upsertThreadsIfSession(
        base.server.threads,
        base.server.threadsBySession,
        sessions,
        [oldThr, newThr],
    );
    const threads: Record<string, Thread> = { ...upserted.threads };
    const threadsBySession = upserted.threadsBySession;
    for (const cid of readStrArr(payload, "reparentedThreadIds")) {
        if (threads[cid]) threads[cid] = { ...threads[cid]!, parentThreadId: newThr.id };
    }

    let turnsByThread = base.server.turnsByThread;
    const rebound = new Set(readStrArr(payload, "reboundTurnIds"));
    if (rebound.size > 0) {
        const oldTurns = turnsByThread[oldThr.id] ?? [];
        const moved = oldTurns
            .filter((t) => rebound.has(t.id))
            .map((t) => ({ ...t, threadId: newThr.id }));
        if (moved.length > 0) {
            turnsByThread = {
                ...turnsByThread,
                [oldThr.id]: oldTurns.filter((t) => !rebound.has(t.id)),
                [newThr.id]: boundTurns(
                    mergeById(turnsByThread[newThr.id] ?? [], moved, cmpTurns),
                    maxTurns,
                ),
            };
        }
    }

    const sub = base.server.subscribedThreadIds;
    let ui =
        base.ui.route.threadId === oldThr.id
            ? { ...base.ui, route: { ...base.ui.route, threadId: newThr.id } }
            : base.ui;
    const oldOpt = ui.optimisticByThread[oldThr.id];
    if (oldOpt && oldOpt.length > 0) {
        const migrated = oldOpt.map((m) => ({ ...m, threadId: newThr.id }));
        const existingNew = ui.optimisticByThread[newThr.id] ?? [];
        ui = {
            ...ui,
            optimisticByThread: {
                ...omitKey(ui.optimisticByThread, oldThr.id),
                [newThr.id]: [...existingNew, ...migrated],
            },
        };
    }
    return {
        server: {
            ...base.server,
            sessions,
            threads,
            threadsBySession,
            turnsByThread,
            streamingByThread: omitKey(base.server.streamingByThread, oldThr.id),
            streamingUsageByThread: omitKey(
                omitKey(base.server.streamingUsageByThread, oldThr.id),
                newThr.id,
            ),
            subscribedThreadIds:
                sub.includes(oldThr.id) && !sub.includes(newThr.id) ? [...sub, newThr.id] : sub,
        },
        ui,
    };
}

function applyChangeEvent(
    state: ClientState,
    event: ChangeEventEnvelope,
    maxCached: number,
    maxItems: number,
    maxTurns: number,
): ClientState {
    if (event.revision <= state.server.revision) return state;
    const base = patchServer(state, {
        revision: event.revision,
        ...(event.topic === "channel" ? { channelRevision: state.server.channelRevision + 1 } : {}),
    });
    const s = base.server;
    const p = event.payload;
    const obj = isObj(p) ? p : undefined;

    switch (event.kind) {
        case "project.created":
        case "project.updated": {
            const proj = readEntity<Project>(p, "project");
            return proj ? patchServer(base, { projects: upsertById(s.projects, proj) }) : base;
        }
        case "project.deleted": {
            const pid = readStr(p, "projectId", "id");
            if (!pid) return base;
            const sids = new Set(
                Object.values(s.sessions)
                    .filter((x) => x.projectId === pid)
                    .map((x) => x.id),
            );
            const cascaded = deleteSessionsCascade(base, sids);
            return patchServer(cascaded, { projects: omitKey(cascaded.server.projects, pid) });
        }
        case "session.created":
        case "session.updated":
        case "session.settled":
        case "session.archived": {
            const session = readEntity<Session>(p, "session");
            if (!session) return base;
            const sessions = upsertById(s.sessions, session);
            const extras = [
                ...(obj && isObj(obj.thread) ? [obj.thread] : []),
                ...(obj && Array.isArray(obj.threads) ? obj.threads : []),
            ];
            const upserted = extras.length
                ? upsertThreadsIfSession(s.threads, s.threadsBySession, sessions, extras)
                : { threads: s.threads, threadsBySession: s.threadsBySession };
            return patchServer(base, {
                sessions,
                threads: upserted.threads,
                threadsBySession: upserted.threadsBySession,
            });
        }
        case "session.era_handoff":
            return applyEraHandoff(base, p, maxTurns);
        case "session.deleted": {
            const sid = readStr(p, "sessionId", "id");
            return sid ? deleteSessionsCascade(base, new Set([sid])) : base;
        }
        case "thread.created":
        case "thread.updated":
        case "thread.handoff":
        case "thread.era_rotated":
        case "thread.projected_synced": {
            const sessions =
                obj && isSessionObj(obj.session) ? upsertById(s.sessions, obj.session) : s.sessions;
            const single = readEntity<Thread>(p, "thread");
            const incoming =
                obj && Array.isArray(obj.threads) ? obj.threads : single ? [single] : [];
            let streamingByThread = s.streamingByThread;
            let streamingUsageByThread = s.streamingUsageByThread;
            for (const raw of incoming) {
                if (isThreadObj(raw)) {
                    if (raw.id in streamingUsageByThread) {
                        const prevCtx = s.threads[raw.id]?.context;
                        const nextCtx = raw.context;
                        const ctxChanged =
                            nextCtx?.inputTokens !== prevCtx?.inputTokens ||
                            nextCtx?.window !== prevCtx?.window ||
                            nextCtx?.cachedTokens !== prevCtx?.cachedTokens ||
                            nextCtx?.cacheExpiresAt !== prevCtx?.cacheExpiresAt;
                        if (raw.status !== "running" || ctxChanged) {
                            streamingUsageByThread = omitKey(streamingUsageByThread, raw.id);
                        }
                    }
                    if (
                        raw.status !== "running" &&
                        streamingByThread[raw.id]?.pendingSteers?.length
                    ) {
                        streamingByThread = pruneStreaming(
                            streamingByThread,
                            raw.id,
                            () => false,
                            () => false,
                            true,
                        );
                    }
                }
            }
            const upserted = upsertThreadsIfSession(
                s.threads,
                s.threadsBySession,
                sessions,
                incoming,
            );
            return patchServer(base, {
                sessions,
                threads: upserted.threads,
                threadsBySession: upserted.threadsBySession,
                streamingByThread,
                streamingUsageByThread,
            });
        }
        case "thread.cleared": {
            const thread = readEntity<Thread>(p, "thread");
            const tid = thread?.id ?? readStr(p, "threadId", "id");
            if (!tid) return base;
            const validThread = thread && thread.sessionId in s.sessions ? thread : undefined;
            return {
                server: {
                    ...s,
                    threads: validThread ? upsertById(s.threads, validThread) : s.threads,
                    threadsBySession: validThread
                        ? addThreadToSessionIndex(s.threadsBySession, s.threads, validThread)
                        : s.threadsBySession,
                    pendingInteractions: filterRecord(
                        s.pendingInteractions,
                        (_id, i) => i.threadId !== tid,
                    ),
                    itemsByThread: {
                        ...s.itemsByThread,
                        [tid]: { items: [], hasMore: false },
                    },
                    turnsByThread: { ...s.turnsByThread, [tid]: [] },
                    streamingByThread: omitKey(s.streamingByThread, tid),
                    streamingUsageByThread: omitKey(s.streamingUsageByThread, tid),
                },
                ui: {
                    ...base.ui,
                    optimisticByThread: omitKey(base.ui.optimisticByThread, tid),
                },
            };
        }
        case "thread.rolled_back": {
            const thread = readEntity<Thread>(p, "thread");
            const tid = thread?.id ?? readStr(p, "threadId", "id");
            if (!tid) return base;
            const cutoff = obj && typeof obj.cutoffSeq === "number" ? obj.cutoffSeq : undefined;
            const deletedTurnIds = new Set(readStrArr(p, "deletedTurnIds"));
            const win = s.itemsByThread[tid];
            const prevTurns = s.turnsByThread[tid];
            const validThread = thread && thread.sessionId in s.sessions ? thread : undefined;
            return {
                server: {
                    ...s,
                    threads: validThread ? upsertById(s.threads, validThread) : s.threads,
                    threadsBySession: validThread
                        ? addThreadToSessionIndex(s.threadsBySession, s.threads, validThread)
                        : s.threadsBySession,
                    pendingInteractions: filterRecord(
                        s.pendingInteractions,
                        (_id, i) => i.threadId !== tid,
                    ),
                    ...(win && cutoff !== undefined
                        ? {
                              itemsByThread: {
                                  ...s.itemsByThread,
                                  [tid]: boundItemsWindow(
                                      win.items.filter((i) => i.seq <= cutoff),
                                      win.hasMore,
                                      maxItems,
                                      true,
                                  ),
                              },
                          }
                        : {}),
                    ...(prevTurns && deletedTurnIds.size > 0
                        ? {
                              turnsByThread: {
                                  ...s.turnsByThread,
                                  [tid]: prevTurns.filter((t) => !deletedTurnIds.has(t.id)),
                              },
                          }
                        : {}),
                    streamingByThread: omitKey(s.streamingByThread, tid),
                    streamingUsageByThread: omitKey(s.streamingUsageByThread, tid),
                },
                ui: {
                    ...base.ui,
                    optimisticByThread: omitKey(base.ui.optimisticByThread, tid),
                },
            };
        }
        case "thread.deleted": {
            const tid = readStr(p, "threadId", "id");
            return tid ? pruneEntities(base, collectDescendants(s.threads, tid)) : base;
        }
        case "turn.created":
        case "turn.updated":
        case "turn.queued":
        case "turn.started":
        case "turn.completed":
        case "turn.failed":
        case "turn.aborted": {
            let server = s;
            const thr = obj && isThreadObj(obj.thread) ? obj.thread : undefined;
            if (thr && thr.sessionId in server.sessions) {
                server = {
                    ...server,
                    threadsBySession: addThreadToSessionIndex(
                        server.threadsBySession,
                        server.threads,
                        thr,
                    ),
                    threads: upsertById(server.threads, thr),
                    streamingUsageByThread: omitKey(server.streamingUsageByThread, thr.id),
                };
            }
            const turn = readEntity<Turn>(p, "turn");
            if (turn && turn.threadId in server.threads) {
                const isTerminal = TERMINAL_TURNS.has(turn.state);
                server = {
                    ...server,
                    turnsByThread: {
                        ...server.turnsByThread,
                        [turn.threadId]: boundTurns(
                            mergeById(server.turnsByThread[turn.threadId] ?? [], [turn], cmpTurns),
                            maxTurns,
                        ),
                    },
                    streamingByThread: isTerminal
                        ? pruneStreaming(
                              server.streamingByThread,
                              turn.threadId,
                              (_id, b) => b.turnId === turn.id,
                              (tid) => tid === turn.id,
                              true,
                          )
                        : server.streamingByThread,
                    ...(isTerminal
                        ? {
                              streamingUsageByThread: omitKey(
                                  server.streamingUsageByThread,
                                  turn.threadId,
                              ),
                          }
                        : {}),
                };
            }
            let ui = base.ui;
            if (obj && isStepItemObj(obj.item)) {
                const embedded = obj.item;
                server = upsertItem(server, embedded, maxCached, maxItems);
                ui = clearOptimisticForUserItem(ui, embedded);
            } else if (
                turn &&
                (event.kind === "turn.queued" ||
                    event.kind === "turn.failed" ||
                    event.kind === "turn.aborted")
            ) {
                ui = clearOptimisticEntry(ui, turn.threadId, turn.prompt);
            }
            return { server, ui };
        }
        case "turn.cancelled":
        case "turn.deleted": {
            const turn = readEntity<Turn>(p, "turn");
            const tid = turn?.threadId ?? readStr(p, "threadId");
            const turnId = turn?.id ?? readStr(p, "turnId", "id");
            if (!tid || !turnId) return base;
            const prev = s.turnsByThread[tid];
            const ui = turn ? clearOptimisticEntry(base.ui, tid, turn.prompt, false) : base.ui;
            return {
                server: {
                    ...s,
                    ...(prev
                        ? {
                              turnsByThread: {
                                  ...s.turnsByThread,
                                  [tid]: prev.filter((t) => t.id !== turnId),
                              },
                          }
                        : {}),
                    streamingByThread: pruneStreaming(
                        s.streamingByThread,
                        tid,
                        (_id, b) => b.turnId === turnId,
                        (id) => id === turnId,
                        true,
                    ),
                },
                ui,
            };
        }
        case "item.created":
        case "item.updated": {
            const item = readEntity<StepItem>(p, "item");
            if (!item) return base;
            return {
                server: upsertItem(s, item, maxCached, maxItems),
                ui: clearOptimisticForUserItem(base.ui, item),
            };
        }
        case "item.deleted": {
            const tid = readStr(p, "threadId");
            const itemId = readStr(p, "itemId", "id");
            const win = tid ? s.itemsByThread[tid] : undefined;
            if (!tid || !itemId || !win) return base;
            return patchServer(base, {
                itemsByThread: {
                    ...s.itemsByThread,
                    [tid]: boundItemsWindow(
                        win.items.filter((i) => i.id !== itemId),
                        win.hasMore,
                        maxItems,
                        true,
                    ),
                },
                streamingByThread: pruneStreaming(
                    s.streamingByThread,
                    tid,
                    (id) => id === itemId,
                    () => false,
                ),
            });
        }
        case "interaction.created":
        case "interaction.updated": {
            const i = readEntity<Interaction>(p, "interaction");
            if (!i) return base;
            if (i.status !== "pending")
                return patchServer(base, {
                    pendingInteractions: omitKey(s.pendingInteractions, i.id),
                });
            return i.threadId in s.threads
                ? patchServer(base, { pendingInteractions: upsertById(s.pendingInteractions, i) })
                : base;
        }
        case "interaction.resolved":
        case "interaction.cancelled":
        case "interaction.deleted": {
            const id =
                readEntity<{ readonly id: string }>(p, "interaction")?.id ??
                readStr(p, "interactionId", "id");
            return id
                ? patchServer(base, { pendingInteractions: omitKey(s.pendingInteractions, id) })
                : base;
        }
        case "inbox.updated": {
            const e = readEntity<SessionInboxState>(p, "inbox");
            return e && e.sessionId in s.sessions
                ? patchServer(base, { inbox: { ...s.inbox, [e.sessionId]: e } })
                : base;
        }
        case "inbox.deleted": {
            const sid = readStr(p, "sessionId", "id");
            return sid ? patchServer(base, { inbox: omitKey(s.inbox, sid) }) : base;
        }
        case "driver.created":
        case "driver.updated":
        case "driver.models_refreshed": {
            const drv = readEntity<DriverInstanceConfig>(p, "driver");
            if (!drv) return base;
            const pruned = new Set(readStrArr(p, "prunedFavorites"));
            const validIds = new Set(drv.models.map((m) => m.id));
            const favoriteModels =
                pruned.size > 0
                    ? s.favoriteModels.filter(
                          (f) => !(f.driverInstanceId === drv.id && pruned.has(f.modelId)),
                      )
                    : event.kind === "driver.models_refreshed"
                      ? s.favoriteModels.filter(
                            (f) => f.driverInstanceId !== drv.id || validIds.has(f.modelId),
                        )
                      : s.favoriteModels;
            return patchServer(base, { drivers: upsertById(s.drivers, drv), favoriteModels });
        }
        case "driver.deleted": {
            const id = readStr(p, "driverInstanceId", "id");
            return id
                ? patchServer(base, {
                      drivers: omitKey(s.drivers, id),
                      favoriteModels: s.favoriteModels.filter((f) => f.driverInstanceId !== id),
                      quotas: filterRecord(s.quotas, (_k, q) => q.driverInstanceId !== id),
                  })
                : base;
        }
        case "favorite_model.added": {
            const did = readStr(p, "driverInstanceId");
            const mid = readStr(p, "modelId");
            if (
                !did ||
                !mid ||
                s.favoriteModels.some((f) => f.driverInstanceId === did && f.modelId === mid)
            )
                return base;
            return patchServer(base, {
                favoriteModels: [
                    ...s.favoriteModels,
                    {
                        driverInstanceId: did,
                        modelId: mid,
                        createdAt: readStr(p, "createdAt") ?? event.ts,
                    },
                ],
            });
        }
        case "favorite_model.removed": {
            const did = readStr(p, "driverInstanceId");
            const mid = readStr(p, "modelId");
            return did && mid
                ? patchServer(base, {
                      favoriteModels: s.favoriteModels.filter(
                          (f) => !(f.driverInstanceId === did && f.modelId === mid),
                      ),
                  })
                : base;
        }
        case "quota.updated": {
            const q = readEntity<DriverQuotaSnapshot>(p, "quota");
            return q && q.driverInstanceId in s.drivers
                ? patchServer(base, {
                      quotas: { ...s.quotas, [quotaKey(q.driverInstanceId, q.accountKey)]: q },
                  })
                : base;
        }
        case "quota.cleared": {
            const did = readStr(p, "driverInstanceId", "id");
            const ak = readStr(p, "accountKey");
            return did
                ? patchServer(base, {
                      quotas: filterRecord(
                          s.quotas,
                          (_k, q) =>
                              !(
                                  q.driverInstanceId === did &&
                                  (ak === undefined || q.accountKey === ak)
                              ),
                      ),
                  })
                : base;
        }
        case "settings.updated": {
            const cfg = obj ? (isObj(obj.settings) ? obj.settings : obj) : undefined;
            return cfg
                ? patchServer(base, {
                      settings: { ...DEFAULT_GLOBAL_SETTINGS, ...(cfg as Partial<GlobalSettings>) },
                  })
                : base;
        }
        case "permission_rule.created":
        case "permission_rule.updated": {
            const rule = obj ? (isObj(obj.rule) ? obj.rule : obj) : undefined;
            return isValidRule(rule)
                ? patchServer(base, { permissionRules: upsertById(s.permissionRules, rule) })
                : base;
        }
        case "permission_rule.deleted": {
            const id = readStr(p, "ruleId", "id");
            return id
                ? patchServer(base, { permissionRules: omitKey(s.permissionRules, id) })
                : base;
        }
        case "skills.updated":
        case "skills.refreshed": {
            const skills =
                obj && Array.isArray(obj.skills) ? obj.skills : Array.isArray(p) ? p : undefined;
            return skills
                ? patchServer(base, { skills: [...(skills as readonly SkillInfo[])] })
                : base;
        }
        default:
            return base;
    }
}

function applyTransientFrame(state: ClientState, frame: TransientFrame): ClientState {
    if (!(frame.threadId in state.server.threads)) return state;
    const cur: ThreadStreamingState = state.server.streamingByThread[frame.threadId] ?? {
        items: {},
        compacting: false,
    };
    const put = (next: ThreadStreamingState) =>
        patchServer(state, {
            streamingByThread: setThreadStreaming(
                state.server.streamingByThread,
                frame.threadId,
                next,
            ),
        });

    switch (frame.kind) {
        case "item.delta": {
            const win = state.server.itemsByThread[frame.threadId];
            if (win && getWindowItemIds(win.items).has(frame.itemId)) return state;
            const prev = cur.items[frame.itemId];
            const seg = frame.segmentIndex ?? prev?.segmentIndex;
            const buf: StreamingItemBuffer = {
                itemId: frame.itemId,
                turnId: frame.turnId,
                itemKind: frame.itemKind,
                text: (prev?.text ?? "") + frame.delta,
                ...(seg !== undefined ? { segmentIndex: seg } : {}),
            };
            const next = { ...cur, items: { ...cur.items, [frame.itemId]: buf } };
            return put(
                cur.startupPhase?.turnId === frame.turnId
                    ? setOpt(next, "startupPhase", undefined)
                    : next,
            );
        }
        case "startup_phase":
            return put(
                setOpt(
                    cur,
                    "startupPhase",
                    frame.phase.trim() ? { turnId: frame.turnId, phase: frame.phase } : undefined,
                ),
            );
        case "compacting":
            return put({ ...cur, compacting: frame.active });
        case "steer.pending":
            return put(
                setOpt(
                    cur,
                    "pendingSteers",
                    frame.steers.length > 0 ? [...frame.steers] : undefined,
                ),
            );
        case "usage.updated": {
            const baseCtx =
                state.server.streamingUsageByThread[frame.threadId] ??
                state.server.threads[frame.threadId]?.context;
            const window = frame.usage.contextWindow ?? baseCtx?.window;
            const cachedTokens = frame.usage.cachedTokens ?? baseCtx?.cachedTokens;
            const cacheExpiresAt = frame.cacheExpiresAt ?? baseCtx?.cacheExpiresAt;
            const nextCtx: ThreadContextState = {
                inputTokens: frame.usage.inputTokens,
                ...(window !== undefined ? { window } : {}),
                ...(cachedTokens !== undefined ? { cachedTokens } : {}),
                ...(cacheExpiresAt !== undefined ? { cacheExpiresAt } : {}),
            };
            return patchServer(state, {
                streamingUsageByThread: {
                    ...state.server.streamingUsageByThread,
                    [frame.threadId]: nextCtx,
                },
            });
        }
    }
}

function applyTranscriptPage(
    state: ClientState,
    page: ThreadTranscriptPage,
    mode: TranscriptLoadMode,
    maxCached: number,
    maxItems: number,
    maxTurns: number,
): ClientState {
    if (!(page.threadId in state.server.threads)) return state;
    const prevWin = state.server.itemsByThread[page.threadId];
    const nextWin = boundItemsWindow(
        mergeById(mode === "replace" ? [] : (prevWin?.items ?? []), page.items, cmpItems),
        page.hasMore,
        maxItems,
        mode !== "prepend",
    );
    const nextTurns = boundTurns(
        mergeById(
            mode === "replace" ? [] : (state.server.turnsByThread[page.threadId] ?? []),
            page.turns,
            cmpTurns,
        ),
        maxTurns,
    );
    const finalizedIds = new Set(nextWin.items.map((i) => i.id));
    const terminalTurns = new Set(
        nextTurns.filter((t) => TERMINAL_TURNS.has(t.state)).map((t) => t.id),
    );
    const nextUi =
        mode === "replace" && page.threadId in state.ui.optimisticByThread
            ? {
                  ...state.ui,
                  optimisticByThread: omitKey(state.ui.optimisticByThread, page.threadId),
              }
            : state.ui;
    return {
        server: evictUnsubscribed(
            {
                ...state.server,
                itemsByThread: { ...state.server.itemsByThread, [page.threadId]: nextWin },
                turnsByThread: { ...state.server.turnsByThread, [page.threadId]: nextTurns },
                streamingByThread: pruneStreaming(
                    state.server.streamingByThread,
                    page.threadId,
                    (id, buf) => finalizedIds.has(id) || terminalTurns.has(buf.turnId),
                    (tid) => terminalTurns.has(tid),
                ),
                threadLruOrder: touchLru(state.server.threadLruOrder, page.threadId),
            },
            maxCached,
        ),
        ui: nextUi,
    };
}

function updateDraft(
    state: ClientState,
    tid: string,
    fn: (d: ThreadDraft) => ThreadDraft | undefined,
): ClientState {
    const cur = state.ui.draftsByThread[tid] ?? EMPTY_THREAD_DRAFT;
    const next = fn(cur);
    if (next === cur) return state;
    const draftsByThread = next
        ? { ...state.ui.draftsByThread, [tid]: next }
        : omitKey(state.ui.draftsByThread, tid);
    return draftsByThread === state.ui.draftsByThread ? state : patchUi(state, { draftsByThread });
}

function reduceClientState(
    state: ClientState,
    action: ClientAction,
    options: Required<ClientStoreOptions>,
): ClientState {
    const { server: s, ui: u } = state;
    switch (action.type) {
        case "server/connection_state":
            return s.connectionState === action.state && s.lastError === action.error
                ? state
                : {
                      ...state,
                      server: setOpt(
                          { ...s, connectionState: action.state },
                          "lastError",
                          action.error,
                      ),
                  };
        case "server/bootstrap":
            return applyBootstrap(state, action.snapshot);
        case "server/event":
            return applyChangeEvent(
                state,
                action.event,
                options.maxCachedThreads,
                options.maxItemsPerThread,
                options.maxTurnsPerThread,
            );
        case "server/transient":
            return applyTransientFrame(state, action.frame);
        case "server/transcript_page":
            return applyTranscriptPage(
                state,
                action.page,
                action.mode ?? "replace",
                options.maxCachedThreads,
                options.maxItemsPerThread,
                options.maxTurnsPerThread,
            );
        case "server/reset_streaming": {
            const next =
                action.threadId === undefined
                    ? Object.keys(s.streamingByThread).length === 0
                        ? s.streamingByThread
                        : {}
                    : omitKey(s.streamingByThread, action.threadId);
            const nextUsage =
                action.threadId === undefined
                    ? Object.keys(s.streamingUsageByThread).length === 0
                        ? s.streamingUsageByThread
                        : {}
                    : omitKey(s.streamingUsageByThread, action.threadId);
            return next === s.streamingByThread && nextUsage === s.streamingUsageByThread
                ? state
                : patchServer(state, {
                      streamingByThread: next,
                      streamingUsageByThread: nextUsage,
                  });
        }
        case "server/subscribe_thread":
            return s.subscribedThreadIds.includes(action.threadId)
                ? state
                : patchServer(state, {
                      subscribedThreadIds: [...s.subscribedThreadIds, action.threadId],
                      threadLruOrder: touchLru(s.threadLruOrder, action.threadId),
                  });
        case "server/unsubscribe_thread":
            return !s.subscribedThreadIds.includes(action.threadId)
                ? state
                : {
                      ...state,
                      server: evictUnsubscribed(
                          {
                              ...s,
                              subscribedThreadIds: s.subscribedThreadIds.filter(
                                  (id) => id !== action.threadId,
                              ),
                          },
                          options.maxCachedThreads,
                      ),
                  };
        case "ui/set_route": {
            if (
                u.route.view === action.route.view &&
                u.route.sessionId === action.route.sessionId &&
                u.route.threadId === action.route.threadId
            ) {
                return state;
            }
            const nextLru =
                action.route.sessionId && action.route.sessionId in u.workspaceBySession
                    ? touchLru(u.workspaceLruOrder, action.route.sessionId)
                    : u.workspaceLruOrder;
            return patchUi(state, { route: action.route, workspaceLruOrder: nextLru });
        }
        case "ui/set_draft_text":
            return updateDraft(state, action.threadId, (d) =>
                d.text === action.text && d.sendError === undefined
                    ? d
                    : setOpt({ ...d, text: action.text }, "sendError", undefined),
            );
        case "ui/add_draft_attachment":
            return updateDraft(state, action.threadId, (d) =>
                d.attachments.some((a) => a.localId === action.attachment.localId)
                    ? d
                    : setOpt(
                          { ...d, attachments: [...d.attachments, action.attachment] },
                          "sendError",
                          undefined,
                      ),
            );
        case "ui/update_draft_attachment":
            return updateDraft(state, action.threadId, (d) =>
                d.attachments.some((a) => a.localId === action.localId)
                    ? {
                          ...d,
                          attachments: d.attachments.map((a) =>
                              a.localId === action.localId ? { ...a, ...action.patch } : a,
                          ),
                      }
                    : d,
            );
        case "ui/remove_draft_attachment":
            return updateDraft(state, action.threadId, (d) => {
                const attachments = d.attachments.filter((a) => a.localId !== action.localId);
                return attachments.length === d.attachments.length ? d : { ...d, attachments };
            });
        case "ui/set_draft_quote":
            return updateDraft(state, action.threadId, (d) => setOpt(d, "quote", action.quote));
        case "ui/set_draft_editing":
            return updateDraft(state, action.threadId, (d) => {
                const { editingTurnId: _t, editingQueuedTurnId: _q, sendError: _e, ...rest } = d;
                return {
                    ...rest,
                    ...(action.text !== undefined ? { text: action.text } : {}),
                    ...(action.attachments !== undefined
                        ? { attachments: [...action.attachments] }
                        : {}),
                    ...(action.editingTurnId !== undefined
                        ? { editingTurnId: action.editingTurnId }
                        : {}),
                    ...(action.editingQueuedTurnId !== undefined
                        ? { editingQueuedTurnId: action.editingQueuedTurnId }
                        : {}),
                };
            });
        case "ui/set_draft_send_error":
            return updateDraft(state, action.threadId, (d) => setOpt(d, "sendError", action.error));
        case "ui/clear_draft":
            return updateDraft(state, action.threadId, () => undefined);
        case "ui/add_optimistic": {
            const tid = action.message.threadId;
            const cur = u.optimisticByThread[tid] ?? [];
            if (cur.some((m) => m.id === action.message.id)) return state;
            return patchUi(state, {
                optimisticByThread: { ...u.optimisticByThread, [tid]: [...cur, action.message] },
            });
        }
        case "ui/remove_optimistic": {
            const cur = u.optimisticByThread[action.threadId];
            if (!cur) return state;
            const next = cur.filter((m) => m.id !== action.id);
            if (next.length === cur.length) return state;
            return patchUi(state, {
                optimisticByThread:
                    next.length > 0
                        ? { ...u.optimisticByThread, [action.threadId]: next }
                        : omitKey(u.optimisticByThread, action.threadId),
            });
        }
        case "ui/set_overlay":
            return u.overlay === action.overlay
                ? state
                : patchUi(state, { overlay: action.overlay });
        case "ui/set_sheet": {
            const cur =
                u.sheetBySession[action.sessionId] ??
                createDefaultSheetState(options.defaultSheetWidthPx);
            const p = action.patch;
            let next: WorkspaceSheetState = {
                open: p.open ?? cur.open,
                activeTab: p.activeTab ?? cur.activeTab,
                widthPx: p.widthPx ?? cur.widthPx,
            };
            next = setOpt(next, "wide", "wide" in p ? p.wide : cur.wide);
            next = setOpt(
                next,
                "selectedSubagentId",
                "selectedSubagentId" in p ? p.selectedSubagentId : cur.selectedSubagentId,
            );
            next = setOpt(
                next,
                "selectedSideChatId",
                "selectedSideChatId" in p ? p.selectedSideChatId : cur.selectedSideChatId,
            );
            if (
                action.sessionId in u.sheetBySession &&
                cur.open === next.open &&
                cur.activeTab === next.activeTab &&
                cur.widthPx === next.widthPx &&
                cur.wide === next.wide &&
                cur.selectedSubagentId === next.selectedSubagentId &&
                cur.selectedSideChatId === next.selectedSideChatId
            ) {
                return state;
            }
            return patchUi(state, {
                sheetBySession: { ...u.sheetBySession, [action.sessionId]: next },
            });
        }
        case "ui/patch_workspace": {
            const cur = u.workspaceBySession[action.sessionId] ?? {};
            const next: SessionWorkspaceUiState = {
                ...cur,
                ...(action.patch.diff
                    ? { diff: { ...(cur.diff ?? EMPTY_SESSION_DIFF_UI), ...action.patch.diff } }
                    : {}),
                ...(action.patch.files
                    ? { files: { ...(cur.files ?? EMPTY_SESSION_FILES_UI), ...action.patch.files } }
                    : {}),
            };
            const bounded = boundWorkspaces(
                { ...u.workspaceBySession, [action.sessionId]: next },
                touchLru(u.workspaceLruOrder, action.sessionId),
                options.maxCachedWorkspaces,
                u.route.sessionId ?? action.sessionId,
            );
            return patchUi(state, bounded);
        }
        case "ui/toggle_hidden_model":
            return patchUi(state, {
                hiddenModels: u.hiddenModels.includes(action.modelKey)
                    ? u.hiddenModels.filter((m) => m !== action.modelKey)
                    : [...u.hiddenModels, action.modelKey],
            });
        case "ui/set_find_query": {
            const paneId = action.paneId ?? "main";
            const curVal = u.findQueryByPane[paneId];
            if (curVal === action.query) return state;
            const findQueryByPane =
                action.query === undefined
                    ? omitKey(u.findQueryByPane, paneId)
                    : { ...u.findQueryByPane, [paneId]: action.query };
            return { ...state, ui: { ...u, findQueryByPane } };
        }
        case "ui/patch_sidebar":
            return patchUi(state, { sidebar: { ...u.sidebar, ...action.patch } });
        case "ui/toggle_project_collapsed":
            return patchUi(state, {
                sidebar: {
                    ...u.sidebar,
                    collapsedProjects: {
                        ...u.sidebar.collapsedProjects,
                        [action.projectId]: !u.sidebar.collapsedProjects[action.projectId],
                    },
                },
            });
        case "ui/set_settings_intent":
            return patchUi(state, { settingsIntent: action.intent });
        case "ui/set_new_thread_intent":
            return patchUi(state, { newThreadIntent: action.intent });
        case "ui/set_requested_file": {
            const cur = u.requestedFileBySession[action.sessionId];
            if (cur === action.filePath) return state;
            const requestedFileBySession =
                action.filePath === undefined
                    ? omitKey(u.requestedFileBySession, action.sessionId)
                    : { ...u.requestedFileBySession, [action.sessionId]: action.filePath };
            return patchUi(state, { requestedFileBySession });
        }
        case "ui/set_bots_tab":
            return u.botsTab === action.tab ? state : patchUi(state, { botsTab: action.tab });
        case "ui/set_bots_intent":
            return patchUi(state, { botsIntent: action.intent });
        case "ui/push_toast":
            return patchUi(state, {
                toasts: [...u.toasts.filter((t) => t.id !== action.toast.id), action.toast],
            });
        case "ui/dismiss_toast": {
            const next = u.toasts.filter((t) => t.id !== action.id);
            return next.length === u.toasts.length ? state : patchUi(state, { toasts: next });
        }
    }
}

export type StoreListener = () => void;

export class ClientStore {
    private state: ClientState;
    private readonly options: Required<ClientStoreOptions>;
    private readonly listeners = new Set<StoreListener>();

    constructor(options: ClientStoreOptions = {}, initialState?: ClientState) {
        this.options = {
            maxCachedThreads: Math.max(1, options.maxCachedThreads ?? 24),
            maxItemsPerThread: Math.max(1, options.maxItemsPerThread ?? 500),
            maxTurnsPerThread: Math.max(
                1,
                options.maxTurnsPerThread ?? DEFAULT_MAX_TURNS_PER_THREAD,
            ),
            maxCachedWorkspaces: Math.max(
                1,
                options.maxCachedWorkspaces ?? DEFAULT_MAX_CACHED_WORKSPACES,
            ),
            defaultSheetWidthPx: Math.max(
                240,
                options.defaultSheetWidthPx ?? DEFAULT_SHEET_WIDTH_PX,
            ),
        };
        this.state = initialState ?? createInitialClientState();
    }

    readonly getState = (): ClientState => this.state;

    readonly subscribe = (listener: StoreListener): (() => void) => {
        this.listeners.add(listener);
        return () => void this.listeners.delete(listener);
    };

    readonly dispatch = (action: ClientAction): ClientState => {
        const next = reduceClientState(this.state, action, this.options);
        if (next === this.state) return this.state;
        this.state = next;
        for (const listener of Array.from(this.listeners)) listener();
        return this.state;
    };
}
