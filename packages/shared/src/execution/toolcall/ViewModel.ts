import { Errors } from "../../util/Errors.js";
import { readHistoryPage } from "../../workspace/message/HistoryRequest.js";
import type { JsonValue } from "../../types/Json.js";
import { InstanceEventProjection } from "../../client/Snapshot.js";
import type { InstanceEventSubscriptionStatus } from "../../client/Stream.js";
import {
    isToolCallEvent,
    type ToolEvent,
    type ToolCallQuery,
    type ToolCallRecord,
} from "./Model.js";
import type { ToolCallOptions, ToolTransport } from "./Transport.js";

const TOOL_CALL_LIST_LIMIT = 200;
const TOOL_CALL_LIST_MAX_BYTES = 512 * 1024;
const TOOL_CALL_DETAIL_MAX_BYTES = 8 * 1024 * 1024;

interface ToolCallInstanceState {
    calls: ToolCallRecord[];
    failure?: Error;
    historyBefore?: string;
    historyExhausted?: boolean;
    historyLoaded?: boolean;
    lastSeq: number;
    status: InstanceEventSubscriptionStatus;
}

export interface ToolCallContextHistoryState {
    calls: ToolCallRecord[];
    ctxId: string;
    failure?: Error;
    historyBefore?: string;
    historyExhausted?: boolean;
    historyLoaded?: boolean;
    instance: string;
    loading: boolean;
}

export interface ToolCallViewModelState {
    context?: ToolCallContextHistoryState;
    instances: Record<string, ToolCallInstanceState>;
}

interface ToolCallViewModelOptions {
    cursor(instance: string, signal?: AbortSignal): Promise<number>;
    onEvent?(event: ToolEvent): void;
    refreshDelayMs?: number;
    retryBaseMs?: number;
    retryMaxMs?: number;
    transport(instance: string): ToolTransport;
}

export class ToolCallViewModel {
    readonly #contextHistoryLoads = new Map<string, Promise<number>>();
    readonly #historyLoads = new Map<string, Promise<number>>();
    readonly #proj: InstanceEventProjection<
        ToolCallViewModelState,
        ToolCallInstanceState,
        ToolEvent
    >;
    readonly #queries = new Map<string, ToolCallQuery | undefined>();
    readonly #transport: (instance: string) => ToolTransport;
    #contextAbort?: AbortController;
    #contextSelection = 0;
    #contextRefreshVersion = 0;

    constructor(options: ToolCallViewModelOptions) {
        this.#transport = options.transport;
        this.#proj = new InstanceEventProjection(
            () => ({ instances: {} }),
            () => ({ calls: [], lastSeq: 0, status: "stopped" }),
            {
                ...options,
                accepts: (event) => isToolCallEvent(event.type),
                open: (instance, cursor) => this.#transport(instance).subscribe(cursor),
                read: async (instance, signal, needCursor) => {
                    try {
                        const cursor = needCursor
                            ? await options.cursor(instance, signal)
                            : undefined;
                        if (signal.aborted) return;
                        await this.#refreshInstance(instance, signal);
                        return cursor;
                    } catch (error) {
                        if (signal.aborted) return;
                        this.#proj.updateInstance(instance, (state) => ({
                            ...state,
                            failure: Errors.toError(error),
                        }));
                        this.#proj.emit();
                    }
                },
            },
        );
    }

    get state(): Readonly<ToolCallViewModelState> {
        return this.#proj.state;
    }
    subscribe(listener: () => void): () => void {
        return this.#proj.subscribe(listener);
    }

    async load(instance: string, query?: ToolCallQuery, signal?: AbortSignal): Promise<void> {
        signal?.throwIfAborted();
        if (
            this.#queries.has(instance) &&
            JSON.stringify(this.#queries.get(instance)) !== JSON.stringify(query)
        ) {
            this.#proj.updateInstance(instance, (state) => ({
                ...state,
                calls: [],
                historyBefore: undefined,
                historyExhausted: undefined,
                historyLoaded: false,
            }));
            this.#proj.emit();
        }
        this.#queries.set(instance, query);
        await this.#proj.load(instance, signal);
    }

    async refresh(instance: string, signal?: AbortSignal): Promise<void> {
        await this.#proj.refresh(instance, signal);
    }

    loadOlder(instance: string, signal?: AbortSignal): Promise<number> {
        return signal !== undefined
            ? this.#loadOlder(instance, signal)
            : dedupeLoad(this.#historyLoads, instance, () => this.#loadOlder(instance));
    }

    async loadContext(instance: string, ctxId: string): Promise<void> {
        const context = this.#proj.draft.context;
        if (context?.instance !== instance || context.ctxId !== ctxId) {
            if (context !== undefined)
                this.#contextHistoryLoads.delete(JSON.stringify([context.instance, context.ctxId]));
            this.#abortContext();
            this.#contextSelection += 1;
            this.#proj.draft.context = { calls: [], ctxId, instance, loading: true };
            this.#proj.emit();
        }
        await this.#refreshContext(instance, ctxId);
    }

    clearContext(instance: string, ctxId: string): void {
        if (
            this.#proj.draft.context?.instance !== instance ||
            this.#proj.draft.context.ctxId !== ctxId
        )
            return;
        this.#abortContext();
        this.#contextSelection += 1;
        this.#contextHistoryLoads.delete(JSON.stringify([instance, ctxId]));
        this.#proj.draft.context = undefined;
        this.#proj.emit();
    }

    loadOlderContext(instance: string, ctxId: string, signal?: AbortSignal): Promise<number> {
        return signal !== undefined
            ? this.#loadOlderContext(instance, ctxId, signal)
            : dedupeLoad(this.#contextHistoryLoads, JSON.stringify([instance, ctxId]), () =>
                  this.#loadOlderContext(instance, ctxId),
              );
    }

    async #loadOlderContext(
        instance: string,
        ctxId: string,
        signal?: AbortSignal,
    ): Promise<number> {
        const initial = this.#proj.draft.context;
        if (
            initial?.instance !== instance ||
            initial.ctxId !== ctxId ||
            initial.historyBefore === undefined ||
            initial.historyExhausted
        )
            return 0;
        const before = initial.historyBefore;
        const currentLifetime = this.#proj.lifetime(instance);
        const selection = this.#contextSelection;
        try {
            const calls = await readHistoryPage(
                (pageSignal) =>
                    this.#transport(instance).listCalls(listQuery({ ctxId, before }), pageSignal),
                signal,
            );
            const current = this.#proj.draft.context;
            if (
                !currentLifetime() ||
                selection !== this.#contextSelection ||
                current?.instance !== instance ||
                current.ctxId !== ctxId ||
                current.historyBefore !== before
            )
                return 0;
            this.#proj.draft.context = {
                ...current,
                calls: orderCalls(mergeCalls(current.calls, calls)),
                failure: undefined,
                historyBefore: calls[0]?.callId ?? before,
                historyExhausted: calls.length === 0,
                historyLoaded: true,
            };
            this.#proj.emit();
            return calls.length;
        } catch (error) {
            const current = this.#proj.draft.context;
            if (
                !signal?.aborted &&
                currentLifetime() &&
                selection === this.#contextSelection &&
                current?.instance === instance &&
                current.ctxId === ctxId &&
                current.historyBefore === before
            ) {
                this.#proj.draft.context = { ...current, failure: Errors.toError(error) };
                this.#proj.emit();
            }
            throw error;
        }
    }

    async #loadOlder(instance: string, signal?: AbortSignal): Promise<number> {
        const initial = this.#proj.draft.instances[instance];
        const before = initial?.historyBefore;
        if (before === undefined || initial?.historyExhausted) return 0;
        const currentLifetime = this.#proj.lifetime(instance);
        const query = this.#queries.get(instance);
        const calls = await readHistoryPage(
            (pageSignal) =>
                this.#transport(instance).listCalls(listQuery({ ...query, before }), pageSignal),
            signal,
        );
        if (
            !currentLifetime() ||
            this.#queries.get(instance) !== query ||
            this.#proj.draft.instances[instance]?.historyBefore !== before
        )
            return 0;
        this.#proj.updateInstance(instance, (state) => ({
            ...state,
            calls: orderCalls(mergeCalls(state.calls, calls)),
            historyBefore: calls[0]?.callId ?? before,
            historyExhausted: calls.length === 0,
            historyLoaded: true,
        }));
        this.#proj.emit();
        return calls.length;
    }

    async readDetail(
        instance: string,
        selector: string | readonly string[] | Pick<ToolCallRecord, "callId">,
    ): Promise<ToolCallRecord[]> {
        const callIds = detailCallIds(selector);
        if (callIds.length === 0) return [];
        return this.#transport(instance).listCalls({
            callIds,
            includeInput: true,
            includeOutput: true,
            limit: callIds.length,
            maxBytes: TOOL_CALL_DETAIL_MAX_BYTES,
        });
    }

    call(
        instance: string,
        toolName: string,
        input: JsonValue,
        workspace: string,
    ): Promise<JsonValue> {
        return this.#transport(instance).call(toolName, input, workspace);
    }

    callStreaming(
        instance: string,
        toolName: string,
        input: JsonValue,
        workspace: string,
        options?: ToolCallOptions,
    ): Promise<JsonValue> {
        return this.#transport(instance).callStreaming(toolName, input, workspace, options);
    }

    stop(instance?: string): void {
        this.#proj.stop(instance);
    }

    release(instance: string): void {
        this.stop(instance);
        this.#queries.delete(instance);
        this.#historyLoads.delete(instance);
        const hadContext = this.#proj.draft.context?.instance === instance;
        if (hadContext) {
            this.#abortContext();
            this.#contextSelection += 1;
            this.#contextHistoryLoads.delete(
                JSON.stringify([instance, this.#proj.draft.context!.ctxId]),
            );
            this.#proj.draft.context = undefined;
        }
        if (this.#proj.deleteInstance(instance) || hadContext) this.#proj.emit();
    }

    close(): void {
        this.#abortContext();
        this.#contextSelection++;
        this.#queries.clear();
        this.#historyLoads.clear();
        this.#contextHistoryLoads.clear();
        this.#proj.reset(true);
    }

    #abortContext(): void {
        this.#contextAbort?.abort();
        this.#contextAbort = undefined;
    }

    async #refreshInstance(instance: string, signal: AbortSignal): Promise<void> {
        const query = listQuery(this.#queries.get(instance));
        const state = this.#proj.draft.instances[instance];
        const calls = await this.#readRefresh(
            instance,
            query,
            state?.historyLoaded ? state.calls : [],
            state?.historyExhausted === true,
            signal,
        );
        if (signal.aborted) return;
        this.#proj.updateInstance(instance, (cur) => ({
            ...cur,
            calls: orderCalls(cur.historyLoaded ? mergeCalls(cur.calls, calls) : calls),
            failure: undefined,
            historyBefore: cur.historyLoaded ? cur.historyBefore : calls[0]?.callId,
            historyExhausted: cur.historyLoaded ? cur.historyExhausted : calls.length === 0,
        }));
        this.#proj.emit();
        const context = this.#proj.draft.context;
        if (context?.instance === instance) void this.#refreshContext(instance, context.ctxId);
    }

    async #refreshContext(instance: string, ctxId: string): Promise<void> {
        const context = this.#proj.draft.context;
        if (context?.instance !== instance || context.ctxId !== ctxId) return;
        this.#abortContext();
        const controller = (this.#contextAbort = new AbortController());
        const version = ++this.#contextRefreshVersion;
        const selection = this.#contextSelection;
        this.#proj.draft.context = { ...context, loading: true };
        this.#proj.emit();
        try {
            const calls = await this.#readRefresh(
                instance,
                listQuery({ ctxId }),
                context.historyLoaded ? context.calls : [],
                context.historyExhausted === true,
                controller.signal,
            );
            const current = this.#proj.draft.context;
            if (
                controller.signal.aborted ||
                selection !== this.#contextSelection ||
                version !== this.#contextRefreshVersion ||
                current?.instance !== instance ||
                current.ctxId !== ctxId
            )
                return;
            this.#proj.draft.context = {
                ...current,
                calls: orderCalls(current.historyLoaded ? mergeCalls(current.calls, calls) : calls),
                failure: undefined,
                historyBefore: current.historyLoaded ? current.historyBefore : calls[0]?.callId,
                historyExhausted: current.historyLoaded
                    ? current.historyExhausted
                    : calls.length === 0,
                loading: false,
            };
            this.#proj.emit();
        } catch (error) {
            const current = this.#proj.draft.context;
            if (
                controller.signal.aborted ||
                selection !== this.#contextSelection ||
                version !== this.#contextRefreshVersion ||
                current?.instance !== instance ||
                current.ctxId !== ctxId
            )
                return;
            this.#proj.draft.context = {
                ...current,
                failure: Errors.toError(error),
                loading: false,
            };
            this.#proj.emit();
        } finally {
            if (this.#contextAbort === controller) this.#contextAbort = undefined;
        }
    }

    async #readRefresh(
        instance: string,
        query: ToolCallQuery,
        existing: ToolCallRecord[],
        historyExhausted: boolean,
        signal?: AbortSignal,
    ): Promise<ToolCallRecord[]> {
        const known = new Set(existing.filter(isPersistedCall).map((call) => call.callId));
        const calls = await readHistoryPage(
            (pageSignal) => this.#transport(instance).listCalls(query, pageSignal),
            signal,
        );
        const cursors = new Set<string>();
        let page = calls;
        while (
            (known.size > 0 || (historyExhausted && existing.length > 0)) &&
            page.length > 0 &&
            !page.some((call) => isPersistedCall(call) && known.has(call.callId))
        ) {
            const before = page[0]!.callId;
            if (cursors.has(before))
                throw new Error("History could not advance. Retry the operation.");
            cursors.add(before);
            page = await readHistoryPage(
                (pageSignal) =>
                    this.#transport(instance).listCalls({ ...query, before }, pageSignal),
                signal,
            );
            calls.unshift(...page);
        }
        return calls;
    }
}

async function dedupeLoad<T>(
    map: Map<string, Promise<T>>,
    key: string,
    run: () => Promise<T>,
): Promise<T> {
    const pending = map.get(key);
    if (pending !== undefined) return await pending;
    const request = run();
    map.set(key, request);
    try {
        return await request;
    } finally {
        if (map.get(key) === request) map.delete(key);
    }
}

const isPersistedCall = (call: ToolCallRecord): boolean =>
    call.status !== "running" && call.status !== "queued";
const listQuery = (query: ToolCallQuery | undefined): ToolCallQuery => ({
    ...query,
    includeInput: false,
    includeOutput: false,
    limit: query?.limit ?? TOOL_CALL_LIST_LIMIT,
    maxBytes: query?.maxBytes ?? TOOL_CALL_LIST_MAX_BYTES,
});
const orderCalls = (calls: readonly ToolCallRecord[]): ToolCallRecord[] =>
    [...calls].sort(
        (left, right) =>
            right.startedAt.localeCompare(left.startedAt) ||
            left.callId.localeCompare(right.callId),
    );
const mergeCalls = (
    previous: readonly ToolCallRecord[],
    current: readonly ToolCallRecord[],
): ToolCallRecord[] => {
    const merged = new Map(previous.map((call) => [call.callId, call]));
    for (const call of current) merged.set(call.callId, call);
    return [...merged.values()];
};
const detailCallIds = (
    selector: string | readonly string[] | Pick<ToolCallRecord, "callId">,
): string[] => {
    const values: readonly string[] =
        typeof selector === "string"
            ? [selector]
            : "callId" in selector
              ? [selector.callId]
              : selector;
    return [...new Set(values.filter((callId) => callId.length > 0))];
};
