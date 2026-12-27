import {
    DEFAULT_GLOBAL_SETTINGS,
    type ApprovalRecord,
    type BoardPostRecord,
    type BotAdapterDescriptor,
    type BotStatusEntry,
    type ChannelAdapterStatus,
    type DiffCommentRecord,
    type DiffFileRecord,
    type FavoriteModelRef,
    type GlobalSettings,
    type MemoryRecord,
    type PermissionRule,
    type ProjectRecord,
    type SessionChannelBinding,
    type SessionRecord,
    type ShellSnapshot,
    type SlashCommandDescriptor,
    type StepItem,
    type ThreadPlanStep,
    type ThreadRecord,
    type ThreadToolSurfaceStats,
    type TriggerRecord,
    type TurnRecord,
    type UserQuestionRecord,
} from "@portable-devshell/harness-contracts";

export type ConnectionState =
    "disconnected" | "connecting" | "connected" | "reconnecting" | "auth_failed";

export function compactObj<T extends Record<string, unknown>>(obj: T): Partial<T> {
    const out: Partial<T> = {};
    for (const k of Object.keys(obj) as Array<keyof T>) if (obj[k] !== undefined) out[k] = obj[k];
    return out;
}

export interface ThreadDetailState {
    seq: number;
    eventLogId: string;
    turns: TurnRecord[];
    queuedTurns: TurnRecord[];
    items: StepItem[];
    diff: DiffFileRecord[];
    diffComments: DiffCommentRecord[];
    permissionRules: PermissionRule[];
    availableCommands: SlashCommandDescriptor[];
    readonly pendingQuestions: readonly UserQuestionRecord[];
    readonly toolSurfaceStats?: ThreadToolSurfaceStats;
    readonly triggers: readonly TriggerRecord[];
    readonly channelBindings: readonly SessionChannelBinding[];
    readonly planSteps: readonly ThreadPlanStep[];
    readonly hasMoreItems?: boolean;
    readonly oldestItemSeq?: number;
    readonly preparedCompactionReady?: boolean;
    unsubscribed?: boolean;
}

export interface HarnessClientState {
    connectionState: ConnectionState;
    connectionError?: string;
    eventLogId?: string;
    shellSeq: number;
    shellHydrated: boolean;
    needsResync: boolean;
    projects: Record<string, ProjectRecord>;
    sessions: Record<string, SessionRecord>;
    threads: Record<string, ThreadRecord>;
    drivers: ShellSnapshot["drivers"];
    instances: ShellSnapshot["instances"];
    channels: ChannelAdapterStatus[];
    favoriteModels: FavoriteModelRef[];
    skills: SlashCommandDescriptor[];
    readonly globalSettings: GlobalSettings;
    readonly bots: readonly BotStatusEntry[];
    readonly botAdapters: readonly BotAdapterDescriptor[];
    readonly triggers: readonly TriggerRecord[];
    readonly channelBindings: readonly SessionChannelBinding[];
    controlConnected: boolean;
    pendingApprovals: Record<string, ApprovalRecord>;
    readonly pendingQuestions: readonly UserQuestionRecord[];
    memories: Record<string, MemoryRecord>;
    boardPosts: Record<string, BoardPostRecord[]>;
    activeThreadId?: string;
    threadDetails: Record<string, ThreadDetailState>;
}

export const MAX_TOOL_OUTPUT_CHARS = 512 * 1024;

export const createInitialHarnessClientState = (): HarnessClientState => ({
    connectionState: "disconnected",
    shellSeq: 0,
    shellHydrated: false,
    needsResync: false,
    projects: {},
    sessions: {},
    threads: {},
    drivers: [],
    instances: [],
    channels: [],
    favoriteModels: [],
    skills: [],
    globalSettings: DEFAULT_GLOBAL_SETTINGS,
    bots: [],
    botAdapters: [],
    triggers: [],
    channelBindings: [],
    controlConnected: false,
    pendingApprovals: {},
    pendingQuestions: [],
    memories: {},
    boardPosts: {},
    threadDetails: {},
});

export function indexBy<T>(items: readonly T[], keyOf: (item: T) => string): Record<string, T> {
    const record: Record<string, T> = {};
    for (const item of items) record[keyOf(item)] = item;
    return record;
}

export function filterRecord<T>(
    record: Record<string, T>,
    keep: (value: T, key: string) => boolean,
): { next: Record<string, T>; changed: boolean } {
    let changed = false;
    const next: Record<string, T> = {};
    for (const [key, value] of Object.entries(record)) {
        if (keep(value, key)) next[key] = value;
        else changed = true;
    }
    return { next: changed ? next : record, changed };
}

export function upsertById<T extends { id: string }>(list: readonly T[], item: T): T[] {
    const idx = list.findIndex((existing) => existing.id === item.id);
    if (idx === -1) return [...list, item];
    const next = [...list];
    next[idx] = item;
    return next;
}

export function mapIfChanged<T>(list: readonly T[], mapFn: (item: T) => T): T[] {
    let changed = false;
    const next = list.map((item) => {
        const mapped = mapFn(item);
        if (mapped !== item) changed = true;
        return mapped;
    });
    return changed ? next : (list as T[]);
}

export function setDetailUnsubscribed(
    detail: ThreadDetailState,
    unsubscribed: boolean,
): ThreadDetailState {
    if (unsubscribed)
        return detail.unsubscribed === true ? detail : { ...detail, unsubscribed: true };
    if (detail.unsubscribed !== true) return detail;
    const { unsubscribed: _removed, ...rest } = detail;
    return rest;
}

export function removePendingQuestion(
    questions: readonly UserQuestionRecord[],
    questionId: string,
): readonly UserQuestionRecord[] {
    const next = questions.filter((q) => q.id !== questionId);
    return next.length === questions.length ? questions : next;
}

export const upsertPendingQuestion = (
    questions: readonly UserQuestionRecord[],
    question: UserQuestionRecord,
): readonly UserQuestionRecord[] =>
    question.status === "pending"
        ? upsertById(questions, question)
        : removePendingQuestion(questions, question.id);

export const mergeScoped = <T extends { threadId: string }>(
    prev: readonly T[],
    incoming: readonly T[] | undefined,
    threadId: string,
): readonly T[] =>
    incoming ? [...prev.filter((x) => x.threadId !== threadId), ...incoming] : prev;

export function patchThread(
    state: HarnessClientState,
    threadId: string,
    patch: Partial<ThreadRecord>,
): HarnessClientState {
    const existing = state.threads[threadId];
    return existing
        ? { ...state, threads: { ...state.threads, [threadId]: { ...existing, ...patch } } }
        : state;
}
