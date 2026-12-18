import { Errors } from "../../util/Errors.js";
import { readHistoryPage } from "./HistoryRequest.js";
import {
    InstanceEventProjection,
    ObservableState,
    } from "../../client/Snapshot.js";
import type { InstanceEventSubscriptionStatus } from "../../client/Stream.js";
import {
    type ContextMessageListInput,
    type ContextMessageRecord,
    type MessageEntry,
    type MessageEvent,
    isContextMessageEvent,
    isMessageHistoryEvent,
    mergeContextMessage,
    mergeContextMessageList,
    mergeMessageEntry,
    mergeMessageEntryList,
} from "./Model.js";
import type { MessagePreferenceTransport, MessageTransport } from "./Transport.js";
import { createEmptyMessagePreferences, type MessagePreferencesPatch, type MessagePreferencesSnapshot } from "./Preference.js";

interface MessageInstanceState {
    lastSeq: number;
    messages: ContextMessageRecord[];
    status: InstanceEventSubscriptionStatus;
}
export interface MessageViewModelState {
    failures: Record<string, Error>;
    instances: Record<string, MessageInstanceState>;
}
interface MessageViewModelOptions {
    onEvent?(event: MessageEvent): void;
    transport: MessageTransport;
}
const REFRESH_DELAY_MS = 100;
const MESSAGE_LIST_LIMIT = 400;
const MESSAGE_LIST_MAX_BYTES = 1024 * 1024;

export class MessageViewModel {
    readonly #instanceGenerations = new Map<string, number>();
    readonly #onEvent?: (event: MessageEvent) => void;
    readonly #proj: InstanceEventProjection<MessageViewModelState, MessageInstanceState, MessageEvent>;
    readonly #transport: MessageTransport;
    #loadVersion = 0;

    constructor(options: MessageViewModelOptions) {
        this.#transport = options.transport;
        this.#onEvent = options.onEvent;
        this.#proj = new InstanceEventProjection(
            () => ({ failures: {}, instances: {} }),
            () => ({ lastSeq: 0, messages: [], status: "stopped" }),
        );
    }

    get state(): Readonly<MessageViewModelState> { return this.#proj.state; }
    subscribe(listener: () => void): () => void { return this.#proj.subscribe(listener); }

    async load(instances: readonly string[] = []): Promise<void> {
        const epoch = this.#proj.epoch;
        const version = ++this.#loadVersion;
        const names = new Set(instances);
        for (const instance of [...this.#proj.wanted]) if (!names.has(instance)) this.release(instance);
        for (const instance of names) this.#proj.wanted.add(instance);
        await Promise.all(instances.map((instance) => this.refreshInstance(instance)));
        if (!this.#proj.current(epoch) || version !== this.#loadVersion) return;
        for (const instance of instances) {
            const state = this.#proj.draft.instances[instance];
            if (state !== undefined && this.#proj.wanted.has(instance)) this.#ensureSubscription(instance, state.lastSeq + 1);
        }
        for (const orphan of this.#proj.orphanInstances(names)) this.release(orphan);
    }

    async refreshInstance(instance: string, signal?: AbortSignal): Promise<number | undefined> {
        const key = `message:${instance}`;
        const epoch = this.#proj.epoch;
        const version = this.#proj.nextVersion(key);
        try {
            const result = await this.#transport.listContextMessages(instance, { limit: MESSAGE_LIST_LIMIT, maxBytes: MESSAGE_LIST_MAX_BYTES }, signal);
            if (signal?.aborted || !this.#proj.valid(key, version, epoch)) return undefined;
            this.#proj.updateInstance(instance, (state) => ({
                ...state,
                lastSeq: Math.max(state.lastSeq, result.lastSeq),
                messages: mergeContextMessageList(state.messages, result.messages),
            }));
            this.#proj.clearFailure(key);
            this.#proj.emit();
            if (this.#proj.wanted.has(instance)) this.#ensureSubscription(instance, result.lastSeq + 1);
            return result.lastSeq;
        } catch (error) {
            if (signal?.aborted || !this.#proj.valid(key, version, epoch)) return undefined;
            this.#proj.setFailure(key, error);
            this.#proj.emit();
            return undefined;
        }
    }

    async loadMessages(instance: string, options: ContextMessageListInput = {}): Promise<void> {
        const key = `message:${instance}`;
        const epoch = this.#proj.epoch;
        const version = this.#proj.nextVersion(key);
        try {
            const result = await this.#transport.listContextMessages(instance, options);
            if (!this.#proj.valid(key, version, epoch)) return;
            this.#proj.updateInstance(instance, (state) => {
                let messages = state.messages;
                for (const message of result.messages) messages = mergeContextMessage(messages, message);
                return { ...state, lastSeq: Math.max(state.lastSeq, result.lastSeq), messages };
            });
            this.#proj.clearFailure(key);
            this.#proj.emit();
        } catch (error) {
            if (!this.#proj.valid(key, version, epoch)) return;
            this.#proj.setFailure(key, error);
            this.#proj.emit();
        }
    }

    async queue(instance: string, ctxId: string, text: string, signal?: AbortSignal): Promise<ContextMessageRecord> {
        const epoch = this.#proj.epoch;
        const generation = this.#instanceGenerations.get(instance) ?? 0;
        const queued = await this.#transport.queueContextMessage(instance, { ctxId, text }, signal);
        if (this.#proj.current(epoch) && generation === (this.#instanceGenerations.get(instance) ?? 0)) {
            this.mergeMessage(instance, queued);
        }
        return queued;
    }

    mergeMessage(instance: string, message: ContextMessageRecord): void {
        this.#proj.updateInstance(instance, (state) => ({ ...state, messages: mergeContextMessage(state.messages, message) }));
        this.#proj.clearFailure(`message:${instance}`);
        this.#proj.emit();
    }

    ensureInstance(instance: string, fromSeq?: number): void {
        this.#proj.wanted.add(instance);
        const state = this.#proj.draft.instances[instance];
        if (state !== undefined) this.#ensureSubscription(instance, fromSeq ?? state.lastSeq + 1);
    }

    release(instance: string): void {
        this.#instanceGenerations.set(instance, (this.#instanceGenerations.get(instance) ?? 0) + 1);
        this.#proj.deleteVersion(`message:${instance}`);
        this.#proj.stop(instance);
        this.#proj.deleteInstance(instance);
        this.#proj.clearFailure(`message:${instance}`);
        this.#proj.emit();
    }

    reset(): void {
        this.#instanceGenerations.clear();
        this.#loadVersion += 1;
        this.#proj.reset(false);
    }

    close(): void {
        this.#instanceGenerations.clear();
        this.#loadVersion += 1;
        this.#proj.reset(true);
    }

    #ensureSubscription(instance: string, fromSeq: number): void {
        this.#proj.ensureSubscription(instance, fromSeq, {
            onEvent: (event) => {
                if (!isContextMessageEvent(event)) return;
                this.#proj.updateInstance(event.instanceName, (state) => ({ ...state, lastSeq: Math.max(state.lastSeq, event.seq) }));
                this.#proj.scheduleRefresh(event.instanceName, this.#proj.epoch, REFRESH_DELAY_MS, () => this.refreshInstance(event.instanceName));
                this.#onEvent?.(event);
                this.#proj.emit();
            },
            onGap: async () => {
                const lastSeq = await this.refreshInstance(instance);
                return lastSeq === undefined ? undefined : lastSeq + 1;
            },
            open: (cursor) => this.#transport.subscribe(instance, cursor),
        });
    }
}

interface MessageHistoryInstanceState {
    entries: MessageEntry[];
    lastSeq: number;
    status: InstanceEventSubscriptionStatus;
}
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
export interface MessageHistoryViewModelState {
    context?: MessageHistoryContextState;
    failures: Record<string, Error>;
    instances: Record<string, MessageHistoryInstanceState>;
}
interface MessageHistoryViewModelOptions {
    transport: MessageTransport;
    onEvent?(event: MessageEvent): void;
}
const MESSAGE_HISTORY_REFRESH_DELAY_MS = 100;
const MESSAGE_HISTORY_LIST_LIMIT = 400;
const MESSAGE_HISTORY_LIST_MAX_BYTES = 1024 * 1024;

export class MessageHistoryViewModel {
    readonly #onEvent?: (event: MessageEvent) => void;
    readonly #proj: InstanceEventProjection<MessageHistoryViewModelState, MessageHistoryInstanceState, MessageEvent>;
    readonly #transport: MessageTransport;
    #contextRefreshVersion = 0;
    #contextSelection = 0;
    #loadVersion = 0;

    constructor(options: MessageHistoryViewModelOptions) {
        this.#transport = options.transport;
        this.#onEvent = options.onEvent;
        this.#proj = new InstanceEventProjection(
            () => ({ failures: {}, instances: {} }),
            () => ({ entries: [], lastSeq: 0, status: "stopped" }),
        );
    }

    get state(): Readonly<MessageHistoryViewModelState> { return this.#proj.state; }
    subscribe(listener: () => void): () => void { return this.#proj.subscribe(listener); }

    async load(instances: readonly string[] = []): Promise<void> {
        const epoch = this.#proj.epoch;
        const version = ++this.#loadVersion;
        const names = new Set(instances);
        for (const instance of [...this.#proj.wanted]) if (!names.has(instance)) this.release(instance);
        for (const instance of names) this.#proj.wanted.add(instance);
        await Promise.all(instances.map((instance) => this.refreshInstance(instance)));
        if (!this.#proj.current(epoch) || version !== this.#loadVersion) return;
        for (const instance of instances) {
            const state = this.#proj.draft.instances[instance];
            if (state !== undefined && this.#proj.wanted.has(instance)) this.#ensureSubscription(instance, state.lastSeq + 1);
        }
        for (const orphan of this.#proj.orphanInstances(names)) this.release(orphan);
    }

    async refreshInstance(instance: string, signal?: AbortSignal): Promise<number | undefined> {
        const key = `message-history:${instance}`;
        const epoch = this.#proj.epoch;
        const version = this.#proj.nextVersion(key);
        try {
            const result = await this.#transport.listMessageEntries(instance, { limit: MESSAGE_HISTORY_LIST_LIMIT, maxBytes: MESSAGE_HISTORY_LIST_MAX_BYTES }, signal);
            if (signal?.aborted || !this.#proj.valid(key, version, epoch)) return undefined;
            this.#proj.updateInstance(instance, (state) => ({
                ...state,
                entries: mergeMessageEntryList(state.entries, result.entries),
                lastSeq: Math.max(state.lastSeq, result.lastSeq),
            }));
            this.#proj.clearFailure(key);
            this.#proj.emit();
            if (this.#proj.wanted.has(instance)) this.#ensureSubscription(instance, result.lastSeq + 1);
            const context = this.#proj.draft.context;
            if (context?.instance === instance) void this.#refreshContext(instance, context.ctxId);
            return result.lastSeq;
        } catch (error) {
            if (signal?.aborted || !this.#proj.valid(key, version, epoch)) return undefined;
            this.#proj.setFailure(key, error);
            this.#proj.emit();
            return undefined;
        }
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
        if (this.#proj.draft.context?.instance !== instance || this.#proj.draft.context.ctxId !== ctxId) return;
        this.#contextSelection++;
        this.#proj.draft.context = undefined;
        this.#proj.emit();
    }

    async loadOlderContext(instance: string, ctxId: string, signal?: AbortSignal): Promise<number> {
        const initial = this.#proj.draft.context;
        if (initial?.instance !== instance || initial.ctxId !== ctxId ||
            initial.historyBefore === undefined || initial.historyExhausted) return 0;
        const before = initial.historyBefore;
        const epoch = this.#proj.epoch;
        const selection = this.#contextSelection;
        const result = await readHistoryPage((pageSignal) => this.#transport.listMessageEntries(instance, {
            ctxId, before, limit: MESSAGE_HISTORY_LIST_LIMIT, maxBytes: MESSAGE_HISTORY_LIST_MAX_BYTES,
        }, pageSignal), signal);
        const current = this.#proj.draft.context;
        if (!this.#proj.current(epoch) || selection !== this.#contextSelection ||
            current?.instance !== instance || current.ctxId !== ctxId ||
            current.historyBefore !== before) return 0;
        let entries = current.entries;
        for (const entry of result.entries) entries = mergeMessageEntry(entries, entry);
        this.#proj.draft.context = {
            ...current, entries, failure: undefined,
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
        const epoch = this.#proj.epoch;
        const selection = this.#contextSelection;
        const version = ++this.#contextRefreshVersion;
        this.#proj.draft.context = { ...context, loading: true };
        this.#proj.emit();
        try {
            const result = await readHistoryPage((pageSignal) => this.#transport.listMessageEntries(instance, {
                ctxId, limit: MESSAGE_HISTORY_LIST_LIMIT, maxBytes: MESSAGE_HISTORY_LIST_MAX_BYTES,
            }, pageSignal), signal);
            const cursors = new Set<string>();
            const known = new Set(context.historyLoaded ? context.entries.map((entry) => entry.id) : []);
            let page = result.entries;
            while (known.size > 0 && page.length > 0 && !page.some((entry) => known.has(entry.id))) {
                if (!this.#proj.current(epoch) || selection !== this.#contextSelection || version !== this.#contextRefreshVersion) return;
                const before = page[0]!.id;
                if (cursors.has(before)) throw new Error("History could not advance. Retry the operation.");
                cursors.add(before);
                const older = await readHistoryPage((pageSignal) => this.#transport.listMessageEntries(instance, {
                    ctxId, before: page[0]!.id, limit: MESSAGE_HISTORY_LIST_LIMIT, maxBytes: MESSAGE_HISTORY_LIST_MAX_BYTES,
                }, pageSignal), signal);
                page = older.entries;
                result.entries.unshift(...page);
            }
            const current = this.#proj.draft.context;
            if (!this.#proj.current(epoch) || selection !== this.#contextSelection ||
                version !== this.#contextRefreshVersion ||
                current?.instance !== instance || current.ctxId !== ctxId) return;
            let entries = current.historyLoaded ? current.entries : [];
            for (const entry of result.entries) entries = mergeMessageEntry(entries, entry);
            this.#proj.draft.context = {
                ...current, entries, failure: undefined,
                historyBefore: current.historyLoaded ? current.historyBefore : result.entries[0]?.id,
                historyExhausted: current.historyLoaded ? current.historyExhausted : result.entries.length === 0,
                loading: false,
            };
            this.#proj.emit();
        } catch (error) {
            const current = this.#proj.draft.context;
            if (!this.#proj.current(epoch) || selection !== this.#contextSelection ||
                version !== this.#contextRefreshVersion ||
                current?.instance !== instance || current.ctxId !== ctxId) return;
            this.#proj.draft.context = {
                ...current, loading: false,
                failure: signal?.aborted ? current.failure : Errors.toError(error),
            };
            this.#proj.emit();
        }
    }

    ensureInstance(instance: string, fromSeq?: number): void {
        this.#proj.wanted.add(instance);
        const state = this.#proj.draft.instances[instance];
        if (state !== undefined) this.#ensureSubscription(instance, fromSeq ?? state.lastSeq + 1);
    }

    release(instance: string): void {
        this.#proj.deleteVersion(`message-history:${instance}`);
        this.#proj.stop(instance);
        if (this.#proj.draft.context?.instance === instance) {
            this.#contextSelection += 1;
            this.#proj.draft.context = undefined;
        }
        this.#proj.deleteInstance(instance);
        this.#proj.clearFailure(`message-history:${instance}`);
        this.#proj.emit();
    }

    reset(): void {
        this.#loadVersion += 1;
        this.#proj.reset(false);
    }

    close(): void {
        this.#loadVersion += 1;
        this.#proj.reset(true);
    }

    #ensureSubscription(instance: string, fromSeq: number): void {
        this.#proj.ensureSubscription(instance, fromSeq, {
            onEvent: (event) => {
                if (!isMessageHistoryEvent(event)) return;
                this.#proj.updateInstance(event.instanceName, (state) => ({ ...state, lastSeq: Math.max(state.lastSeq, event.seq) }));
                this.#proj.scheduleRefresh(event.instanceName, this.#proj.epoch, MESSAGE_HISTORY_REFRESH_DELAY_MS, () => this.refreshInstance(event.instanceName));
                this.#onEvent?.(event);
                this.#proj.emit();
            },
            onGap: async () => {
                const lastSeq = await this.refreshInstance(instance);
                return lastSeq === undefined ? undefined : lastSeq + 1;
            },
            open: (cursor) => this.#transport.subscribe(instance, cursor),
        });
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

    constructor(transport: MessagePreferenceTransport) { this.#transport = transport; }

    get state(): Readonly<MessagePreferenceViewModelState> { return this.#store.state; }
    subscribe(listener: () => void): () => void { return this.#store.subscribe(listener); }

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

    async update(patch: MessagePreferencesPatch, signal?: AbortSignal): Promise<MessagePreferencesSnapshot> {
        const generation = ++this.#generation;
        const preferences = await this.#transport.updateMessagePreferences(patch, signal);
        if (generation === this.#generation) this.#store.patch({ failure: undefined, loading: false, preferences });
        return preferences;
    }

    close(): void {
        this.#generation += 1;
        this.#store.reset();
    }
}
