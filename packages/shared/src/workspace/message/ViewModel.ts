import { Errors } from "../../util/Errors.js";
import { readHistoryPage } from "./HistoryRequest.js";
import { InstanceEventProjection, ObservableState } from "../../client/Snapshot.js";
import type { InstanceEventSubscriptionStatus } from "../../client/Stream.js";
import {
    type ContextMessageRecord,
    type MessageEntry,
    type MessageEvent,
    mergeContextMessage,
    mergeContextMessageList,
    mergeMessageEntry,
    mergeMessageEntryList,
} from "./Model.js";
import type { MessagePreferenceTransport, MessageTransport } from "./Transport.js";
import {
    createEmptyMessagePreferences,
    type MessagePreferencesPatch,
    type MessagePreferencesSnapshot,
} from "./Preference.js";

export interface MessageHistoryContextState {
    ctxId: string;
    entries: MessageEntry[];
    failure?: Error;
    historyBefore?: string;
    historyExhausted?: boolean;
    historyLoaded?: boolean;
    instance: string;
    loading: boolean;
}
interface MessageInstanceState {
    entries: MessageEntry[];
    lastSeq: number;
    messages: ContextMessageRecord[];
    status: InstanceEventSubscriptionStatus;
}
export interface MessageViewModelState {
    context?: MessageHistoryContextState;
    failures: Record<string, Error>;
    instances: Record<string, MessageInstanceState>;
}
interface MessageViewModelOptions {
    onEvent?(event: MessageEvent): void;
    transport: MessageTransport;
}
const PAGE = { limit: 400, maxBytes: 1024 * 1024 };

export class MessageViewModel {
    readonly #proj: InstanceEventProjection<
        MessageViewModelState,
        MessageInstanceState,
        MessageEvent
    >;
    readonly #transport: MessageTransport;
    #contextRefreshVersion = 0;
    #contextSelection = 0;

    constructor({ transport, onEvent }: MessageViewModelOptions) {
        this.#transport = transport;
        this.#proj = new InstanceEventProjection(
            () => ({ failures: {}, instances: {} }),
            () => ({ entries: [], lastSeq: 0, messages: [], status: "stopped" }),
            {
                onEvent,
                open: (instance, cursor) => transport.subscribe(instance, cursor),
                read: (instance, signal) => this.#read(instance, signal),
            },
        );
    }

    get state(): Readonly<MessageViewModelState> {
        return this.#proj.state;
    }
    subscribe(listener: () => void): () => void {
        return this.#proj.subscribe(listener);
    }

    async load(instances: readonly string[]): Promise<void> {
        const names = new Set(instances);
        for (const orphan of this.#proj.orphanInstances(names)) this.release(orphan);
        await Promise.all([...names].map((instance) => this.refreshInstance(instance)));
    }

    refreshInstance(instance: string, signal?: AbortSignal): Promise<void> {
        return this.#proj.load(instance, signal);
    }

    async #read(instance: string, signal: AbortSignal): Promise<number | undefined> {
        const [comments, history] = await Promise.allSettled([
            this.#transport.listContextMessages(instance, PAGE, signal),
            this.#transport.listMessageEntries(instance, PAGE, signal),
        ]);
        if (signal.aborted) return;
        const key = `message:${instance}`;
        const historyKey = `message-history:${instance}`;
        if (comments.status === "rejected") this.#proj.setFailure(key, comments.reason);
        else this.#proj.clearFailure(key);
        if (history.status === "rejected") this.#proj.setFailure(historyKey, history.reason);
        else this.#proj.clearFailure(historyKey);
        if (comments.status === "fulfilled" || history.status === "fulfilled") {
            this.#proj.updateInstance(instance, (state) => ({
                ...state,
                messages:
                    comments.status === "fulfilled"
                        ? mergeContextMessageList(state.messages, comments.value.messages)
                        : state.messages,
                entries:
                    history.status === "fulfilled"
                        ? mergeMessageEntryList(state.entries, history.value.entries)
                        : state.entries,
                lastSeq: Math.max(
                    state.lastSeq,
                    comments.status === "fulfilled" ? comments.value.lastSeq : 0,
                    history.status === "fulfilled" ? history.value.lastSeq : 0,
                ),
            }));
        }
        this.#proj.emit();
        const context = this.#proj.draft.context;
        if (context?.instance === instance) void this.#refreshContext(instance, context.ctxId);
        // Both snapshots share a stream. Replay from the earlier cut so neither misses a change.
        if (comments.status === "fulfilled" && history.status === "fulfilled")
            return Math.min(comments.value.lastSeq, history.value.lastSeq);
    }

    async queue(
        instance: string,
        ctxId: string,
        text: string,
        signal?: AbortSignal,
    ): Promise<ContextMessageRecord> {
        const current = this.#proj.lifetime(instance);
        const queued = await this.#transport.queueContextMessage(instance, { ctxId, text }, signal);
        if (current()) this.mergeMessage(instance, queued);
        return queued;
    }

    mergeMessage(instance: string, message: ContextMessageRecord): void {
        this.#proj.updateInstance(instance, (state) => ({
            ...state,
            messages: mergeContextMessage(state.messages, message),
        }));
        this.#proj.emit();
    }

    async loadContext(instance: string, ctxId: string, signal?: AbortSignal): Promise<void> {
        const current = this.#proj.draft.context;
        if (current?.instance !== instance || current.ctxId !== ctxId) {
            this.#contextSelection++;
            this.#proj.draft.context = { ctxId, entries: [], instance, loading: true };
            this.#proj.emit();
        }
        await this.#refreshContext(instance, ctxId, signal);
    }

    clearContext(instance: string, ctxId: string): void {
        if (
            this.#proj.draft.context?.instance !== instance ||
            this.#proj.draft.context.ctxId !== ctxId
        )
            return;
        this.#contextSelection++;
        this.#proj.draft.context = undefined;
        this.#proj.emit();
    }

    async loadOlderContext(instance: string, ctxId: string, signal?: AbortSignal): Promise<number> {
        const initial = this.#proj.draft.context;
        if (
            initial?.instance !== instance ||
            initial.ctxId !== ctxId ||
            initial.historyBefore === undefined ||
            initial.historyExhausted
        )
            return 0;
        const before = initial.historyBefore;
        const selection = this.#contextSelection;
        const result = await readHistoryPage(
            (pageSignal) =>
                this.#transport.listMessageEntries(
                    instance,
                    {
                        ctxId,
                        before,
                        ...PAGE,
                    },
                    pageSignal,
                ),
            signal,
        );
        const current = this.#proj.draft.context;
        if (
            selection !== this.#contextSelection ||
            current?.instance !== instance ||
            current.ctxId !== ctxId ||
            current.historyBefore !== before
        )
            return 0;
        let entries = current.entries;
        for (const entry of result.entries) entries = mergeMessageEntry(entries, entry);
        this.#proj.draft.context = {
            ...current,
            entries,
            failure: undefined,
            historyBefore: result.entries[0]?.id ?? before,
            historyExhausted: result.entries.length === 0,
            historyLoaded: true,
        };
        this.#proj.emit();
        return result.entries.length;
    }

    async #refreshContext(instance: string, ctxId: string, signal?: AbortSignal): Promise<void> {
        const context = this.#proj.draft.context;
        if (context?.instance !== instance || context.ctxId !== ctxId) return;
        const selection = this.#contextSelection;
        const version = ++this.#contextRefreshVersion;
        this.#proj.draft.context = { ...context, loading: true };
        this.#proj.emit();
        try {
            const result = await readHistoryPage(
                (pageSignal) =>
                    this.#transport.listMessageEntries(
                        instance,
                        {
                            ctxId,
                            ...PAGE,
                        },
                        pageSignal,
                    ),
                signal,
            );
            const cursors = new Set<string>();
            const known = new Set(
                context.historyLoaded ? context.entries.map((entry) => entry.id) : [],
            );
            let page = result.entries;
            while (
                known.size > 0 &&
                page.length > 0 &&
                !page.some((entry) => known.has(entry.id))
            ) {
                if (selection !== this.#contextSelection || version !== this.#contextRefreshVersion)
                    return;
                const before = page[0]!.id;
                if (cursors.has(before))
                    throw new Error("History could not advance. Retry the operation.");
                cursors.add(before);
                const older = await readHistoryPage(
                    (pageSignal) =>
                        this.#transport.listMessageEntries(
                            instance,
                            {
                                ctxId,
                                before: page[0]!.id,
                                ...PAGE,
                            },
                            pageSignal,
                        ),
                    signal,
                );
                page = older.entries;
                result.entries.unshift(...page);
            }
            const current = this.#proj.draft.context;
            if (
                selection !== this.#contextSelection ||
                version !== this.#contextRefreshVersion ||
                current?.instance !== instance ||
                current.ctxId !== ctxId
            )
                return;
            let entries = current.historyLoaded ? current.entries : [];
            for (const entry of result.entries) entries = mergeMessageEntry(entries, entry);
            this.#proj.draft.context = {
                ...current,
                entries,
                failure: undefined,
                historyBefore: current.historyLoaded
                    ? current.historyBefore
                    : result.entries[0]?.id,
                historyExhausted: current.historyLoaded
                    ? current.historyExhausted
                    : result.entries.length === 0,
                loading: false,
            };
            this.#proj.emit();
        } catch (error) {
            const current = this.#proj.draft.context;
            if (
                selection !== this.#contextSelection ||
                version !== this.#contextRefreshVersion ||
                current?.instance !== instance ||
                current.ctxId !== ctxId
            )
                return;
            this.#proj.draft.context = {
                ...current,
                loading: false,
                failure: signal?.aborted ? current.failure : Errors.toError(error),
            };
            this.#proj.emit();
        }
    }

    release(instance: string): void {
        this.#proj.stop(instance);
        if (this.#proj.draft.context?.instance === instance) {
            this.#contextSelection++;
            this.#proj.draft.context = undefined;
        }
        this.#proj.deleteInstance(instance);
        this.#proj.clearFailure(`message:${instance}`);
        this.#proj.clearFailure(`message-history:${instance}`);
        this.#proj.emit();
    }

    reset(): void {
        this.#contextSelection++;
        this.#proj.reset();
    }

    close(): void {
        this.#contextSelection++;
        this.#proj.reset(true);
    }
}

export interface MessagePreferenceViewModelState {
    failure?: Error;
    loading: boolean;
    preferences: MessagePreferencesSnapshot;
}

export class MessagePreferenceViewModel {
    readonly #store = new ObservableState<MessagePreferenceViewModelState>(() => ({
        loading: false,
        preferences: createEmptyMessagePreferences(),
    }));
    readonly #transport: MessagePreferenceTransport;
    #generation = 0;

    constructor(transport: MessagePreferenceTransport) {
        this.#transport = transport;
    }

    get state(): Readonly<MessagePreferenceViewModelState> {
        return this.#store.state;
    }
    subscribe(listener: () => void): () => void {
        return this.#store.subscribe(listener);
    }

    async refresh(): Promise<MessagePreferencesSnapshot | undefined> {
        const generation = ++this.#generation;
        this.#store.patch({ loading: true });
        try {
            const preferences = await this.#transport.getMessagePreferences();
            if (generation !== this.#generation) return undefined;
            this.#store.patch({ failure: undefined, loading: false, preferences });
            return preferences;
        } catch (error) {
            if (generation !== this.#generation) return undefined;
            this.#store.patch({ failure: Errors.toError(error), loading: false });
            return undefined;
        }
    }

    async update(
        patch: MessagePreferencesPatch,
        signal?: AbortSignal,
    ): Promise<MessagePreferencesSnapshot> {
        const generation = ++this.#generation;
        const preferences = await this.#transport.updateMessagePreferences(patch, signal);
        if (generation === this.#generation)
            this.#store.patch({ failure: undefined, loading: false, preferences });
        return preferences;
    }

    close(): void {
        this.#generation += 1;
        this.#store.reset();
    }
}
