import type { ClientState } from "@portable-devshell/harness-client-runtime";
import type {
    DriverInstanceConfig,
    Interaction,
    Project,
    Session,
    Thread,
} from "@portable-devshell/harness-contracts";

export type FleetColumnId = "attention" | "working" | "done" | "idle";

export interface FleetCardEntry {
    readonly column: FleetColumnId;
    readonly session: Session;
    readonly project?: Project;
    readonly activeThread?: Thread;
    readonly driver?: DriverInstanceConfig;
    readonly branch?: string;
    readonly pendingInteractions: readonly Interaction[];
    readonly focusThreadId?: string;
    readonly subagentCount: number;
    readonly runningSubagentCount: number;
    readonly queuedTurnCount: number;
    readonly hasFailedThread: boolean;
    readonly hasUnackedError: boolean;
    readonly unread: boolean;
}

export type FleetTriageBuckets = Readonly<Record<FleetColumnId, readonly FleetCardEntry[]>>;

export interface ClassifyFleetOptions {
    readonly ackedReadSessionIds?: ReadonlySet<string>;
    readonly ackedErrorSessionIds?: ReadonlySet<string>;
    readonly query?: string;
}

export type FleetServerSlice = Pick<
    ClientState["server"],
    | "sessions"
    | "threads"
    | "pendingInteractions"
    | "inbox"
    | "projects"
    | "drivers"
    | "turnsByThread"
    | "itemsByThread"
>;

const pushMap = <V>(map: Map<string, V[]>, key: string, val: V) =>
    map.get(key)?.push(val) ?? map.set(key, [val]);

/** Maps alive sessions from `ClientStore` into `Attention | Working | Done | Idle`. */
export function classifyFleetSessions(
    server: FleetServerSlice,
    opts: ClassifyFleetOptions = {},
): FleetTriageBuckets {
    const q = opts.query?.trim().toLowerCase() ?? "";
    const threadsBySession = new Map<string, Thread[]>();
    const sessionByThread = new Map<string, string>();
    for (const thread of Object.values(server.threads)) {
        sessionByThread.set(thread.id, thread.sessionId);
        pushMap(threadsBySession, thread.sessionId, thread);
    }

    const pendingBySession = new Map<string, Interaction[]>();
    for (const inter of Object.values(server.pendingInteractions)) {
        if (inter.status !== "pending") continue;
        const sid = sessionByThread.get(inter.threadId);
        if (sid) pushMap(pendingBySession, sid, inter);
    }

    const buckets: Record<FleetColumnId, FleetCardEntry[]> = {
        attention: [],
        working: [],
        done: [],
        idle: [],
    };

    for (const session of Object.values(server.sessions)) {
        if (session.lifecycle !== "alive") continue;
        const sessionThreads = threadsBySession.get(session.id) ?? [];
        const activeThread =
            (session.activeThreadId ? server.threads[session.activeThreadId] : undefined) ??
            sessionThreads[0];
        const project = server.projects[session.projectId];
        const driver = activeThread ? server.drivers[activeThread.driverInstanceId] : undefined;
        const branch = activeThread?.workspaceOverride?.branch;
        if (q) {
            const hay =
                `${session.title} ${project?.name ?? ""} ${branch ?? ""} ${driver?.name ?? ""} ${activeThread?.model ?? ""}`.toLowerCase();
            if (!hay.includes(q)) continue;
        }

        const pendingInteractions = (pendingBySession.get(session.id) ?? []).sort((a, b) =>
            a.createdAt.localeCompare(b.createdAt),
        );
        let subagentCount = 0;
        let runningSubagentCount = 0;
        let queuedTurnCount = 0;
        let hasFailedThread = false;
        for (const th of sessionThreads) {
            if (th.role === "subagent" || th.parentThreadId !== undefined) {
                subagentCount += 1;
                if (th.status === "running" || th.status === "waiting") runningSubagentCount += 1;
            }
            if (th.status === "failed") hasFailedThread = true;
            for (const turn of server.turnsByThread[th.id] ?? []) {
                if (turn.state === "queued") queuedTurnCount += 1;
            }
        }

        const lastTurn = activeThread ? server.turnsByThread[activeThread.id]?.at(-1) : undefined;
        const lastItem = activeThread
            ? server.itemsByThread[activeThread.id]?.items.at(-1)
            : undefined;
        const hasUnackedError =
            (hasFailedThread || lastTurn?.state === "failed" || lastItem?.kind === "error") &&
            !opts.ackedErrorSessionIds?.has(session.id);
        const unread =
            server.inbox[session.id]?.unread === true && !opts.ackedReadSessionIds?.has(session.id);
        const isWorking =
            activeThread?.status === "running" ||
            activeThread?.status === "waiting" ||
            queuedTurnCount > 0 ||
            runningSubagentCount > 0;
        const column: FleetColumnId =
            pendingInteractions.length > 0 || hasUnackedError
                ? "attention"
                : isWorking
                  ? "working"
                  : unread
                    ? "done"
                    : "idle";
        const focusThreadId = pendingInteractions[0]?.threadId ?? activeThread?.id;

        buckets[column].push({
            column,
            session,
            ...(project ? { project } : {}),
            ...(activeThread ? { activeThread } : {}),
            ...(driver ? { driver } : {}),
            ...(branch ? { branch } : {}),
            pendingInteractions,
            ...(focusThreadId ? { focusThreadId } : {}),
            subagentCount,
            runningSubagentCount,
            queuedTurnCount,
            hasFailedThread,
            hasUnackedError,
            unread,
        });
    }

    const byUpdatedDesc = (a: FleetCardEntry, b: FleetCardEntry) =>
        b.session.updatedAt.localeCompare(a.session.updatedAt);
    buckets.attention.sort(
        (a, b) =>
            b.pendingInteractions.length - a.pendingInteractions.length || byUpdatedDesc(a, b),
    );
    buckets.working.sort(byUpdatedDesc);
    buckets.done.sort(byUpdatedDesc);
    buckets.idle.sort(byUpdatedDesc);
    return buckets;
}
