import {
    Errors,
    Input,
    type AuthExplainResult,
    type JsonValue,
    type MessageStream,
    type ObjectClient,
    type TreeObjectHeader,
    type VisibleObjectSummary,
} from "@portable-devshell/shared";
import {
    buildExplorerTree,
    filterExplorerTree,
    findExplorerNode,
    ROOT_EXPLORER_SPACE,
    type ExplorerFilter,
    type ExplorerSpaceOption,
    type ExplorerTreeNode,
} from "./Tree.js";

export interface ExplorerStreamEntry {
    readonly at: string;
    readonly data: JsonValue;
    readonly level: string;
    readonly seq: number;
    readonly type: string;
}

export interface ExplorerProjectionDiff {
    readonly common: readonly TreeObjectHeader[];
    readonly definitionRevision: number;
    readonly onlyLeft: readonly TreeObjectHeader[];
    readonly onlyRight: readonly TreeObjectHeader[];
    readonly policyEpoch: number;
    readonly revision: number;
}

export type ExplorerStreamStatus = "connecting" | "disconnected" | "error" | "idle" | "live";

export interface ExplorerState {
    readonly detail?: VisibleObjectSummary;
    readonly detailError?: string;
    readonly detailLoading: boolean;
    readonly error?: string;
    readonly filter: ExplorerFilter;
    readonly filteredRoot: ExplorerTreeNode;
    readonly headers: readonly TreeObjectHeader[];
    readonly loading: boolean;
    readonly pausedEvents?: readonly ExplorerStreamEntry[];
    readonly policyEpoch?: number;
    readonly query: string;
    readonly revision?: number;
    readonly root: ExplorerTreeNode;
    readonly selectedPath?: string;
    readonly space: ExplorerSpaceOption;
    readonly spaces: readonly ExplorerSpaceOption[];
    readonly stateError?: string;
    readonly stateSnapshot?: JsonValue;
    readonly streamConnected: boolean;
    readonly streamError?: string;
    readonly streamEvents: readonly ExplorerStreamEntry[];
    readonly streamGap: boolean;
    readonly streamHasMore: boolean;
    readonly streamLoadingMore: boolean;
    readonly streamOldestSeq?: number;
    readonly streamPath?: string;
    readonly streamStatus: ExplorerStreamStatus;
    readonly streamUuid?: string;
}

const EMPTY_STREAM = {
    pausedEvents: undefined,
    streamConnected: false,
    streamError: undefined,
    streamEvents: [],
    streamGap: false,
    streamHasMore: false,
    streamLoadingMore: false,
    streamOldestSeq: undefined,
    streamPath: undefined,
    streamStatus: "idle" as ExplorerStreamStatus,
    streamUuid: undefined,
} as const;
const MAX_STREAM_EVENTS = 300;
const REFRESH_DEBOUNCE_MS = 120;
const ROOT_RECONNECT_BASE_MS = 1_000;
const ROOT_RECONNECT_MAX_MS = 16_000;
const ROOT_RECONNECT_MAX_ATTEMPTS = 5;
const ROOT_STABLE_MS = 5_000;

export class ExplorerViewModel {
    readonly #client: ObjectClient;
    readonly #listeners = new Set<() => void>();
    #state: ExplorerState;
    #streams: Record<"node" | "root", { epoch: number; stream?: MessageStream }> = {
        node: { epoch: 0 },
        root: { epoch: 0 },
    };
    #nodeStatuses?: ReadonlyMap<string, string>;
    #refreshTimer?: ReturnType<typeof setTimeout>;
    #rootReconnectTimer?: ReturnType<typeof setTimeout>;
    #rootReconnectAttempts = 0;
    #listEpoch = 0;
    #detailEpoch = 0;
    #streamHistoryCap = MAX_STREAM_EVENTS;
    #started = false;
    #closed = false;

    constructor(client: ObjectClient) {
        this.#client = client;
        const empty = buildExplorerTree([], ROOT_EXPLORER_SPACE.label);
        this.#state = {
            detailLoading: false,
            filter: "all",
            filteredRoot: empty,
            headers: [],
            loading: false,
            query: "",
            root: empty,
            space: ROOT_EXPLORER_SPACE,
            spaces: [ROOT_EXPLORER_SPACE],
            ...EMPTY_STREAM,
        };
    }

    get state(): ExplorerState {
        return this.#state;
    }

    subscribe(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    setSpaces(spaces: readonly ExplorerSpaceOption[]): void {
        const prev = this.#state.spaces;
        if (
            prev.length === spaces.length &&
            prev.every((s, i) => s.id === spaces[i]!.id && s.label === spaces[i]!.label)
        ) {
            return;
        }
        const active = spaces.find((s) => s.id === this.#state.space.id);
        this.#patch({ space: active ?? this.#state.space, spaces });
        if (!active && this.#started) void this.setSpace();
    }

    setNodeStatuses(statuses: ReadonlyMap<string, string>): void {
        const prev = this.#nodeStatuses;
        if (
            prev !== undefined &&
            prev.size === statuses.size &&
            Array.from(statuses.entries()).every(([k, v]) => prev.get(k) === v)
        ) {
            return;
        }
        this.#nodeStatuses = statuses;
        if (this.#state.filter !== "all" || this.#state.query.trim().length > 0) {
            this.#patch({
                filteredRoot: filterExplorerTree(
                    this.#state.root,
                    this.#state.query,
                    this.#state.filter,
                    this.#nodeStatuses,
                ),
            });
        }
    }

    setFilter(filter: ExplorerFilter): void {
        if (this.#state.filter === filter) return;
        this.#patch({
            filter,
            filteredRoot: filterExplorerTree(
                this.#state.root,
                this.#state.query,
                filter,
                this.#nodeStatuses,
            ),
        });
    }

    setQuery(query: string): void {
        if (this.#state.query === query) return;
        this.#patch({
            filteredRoot: filterExplorerTree(
                this.#state.root,
                query,
                this.#state.filter,
                this.#nodeStatuses,
            ),
            query,
        });
    }

    async syncRoute(as?: string, path?: string): Promise<void> {
        if (this.#closed) return;
        const next = this.#resolveSpace(as);
        const spaceChanged = this.#state.space.id !== next.id;
        if (!this.#started || spaceChanged) {
            this.#started = true;
            this.#stopStream("node");
            this.#detailEpoch++;
            const root = buildExplorerTree([], next.label);
            this.#patch({
                detail: undefined,
                detailError: undefined,
                detailLoading: false,
                filteredRoot: root,
                headers: [],
                policyEpoch: undefined,
                revision: undefined,
                root,
                selectedPath: path,
                space: next,
                stateError: undefined,
                stateSnapshot: undefined,
                ...EMPTY_STREAM,
            });
            void this.#startRootStream();
            await this.refresh();
            return;
        }
        await this.select(path);
    }

    async setSpace(as?: string): Promise<void> {
        const next = this.#resolveSpace(as);
        if (this.#started && this.#state.space.id === next.id) return;
        await this.syncRoute(as, undefined);
    }

    async start(): Promise<void> {
        if (this.#closed || this.#started) return;
        this.#started = true;
        void this.#startRootStream();
        await this.refresh();
    }

    async refresh(): Promise<void> {
        if (this.#closed) return;
        const epoch = ++this.#listEpoch;
        this.#patch({ error: undefined, loading: true });
        try {
            const res = await this.#client.list(this.#asOpt);
            if (this.#closed || epoch !== this.#listEpoch) return;
            const root = buildExplorerTree(res.objects, this.#state.space.label);
            const selectedNode = this.#state.selectedPath
                ? findExplorerNode(root, this.#state.selectedPath)
                : undefined;
            const selectedPath = selectedNode ? this.#state.selectedPath : undefined;
            this.#patch({
                filteredRoot: filterExplorerTree(
                    root,
                    this.#state.query,
                    this.#state.filter,
                    this.#nodeStatuses,
                ),
                headers: res.objects,
                loading: false,
                policyEpoch: res.policyEpoch,
                revision: res.revision,
                root,
                selectedPath,
            });
            if (selectedPath && selectedNode?.header) {
                void this.#loadDetail(selectedPath);
                if (
                    selectedNode.header.kind === "stream" &&
                    this.#state.streamPath !== selectedPath
                ) {
                    void this.openStream(selectedPath);
                }
            } else if (this.#state.detail) {
                this.#patch({ detail: undefined, stateSnapshot: undefined });
            }
        } catch (err) {
            if (!this.#closed && epoch === this.#listEpoch)
                this.#patch({ error: Errors.message(err), loading: false });
        }
    }

    async select(path?: string): Promise<void> {
        if (path === this.#state.selectedPath && (path === undefined || this.#state.detail)) return;
        this.#stopStream("node");
        this.#patch({
            detail: undefined,
            detailError: undefined,
            detailLoading: !!path,
            selectedPath: path,
            stateError: undefined,
            stateSnapshot: undefined,
            ...EMPTY_STREAM,
        });
        if (!path) return;
        const node = findExplorerNode(this.#state.root, path);
        if (!node?.header) return this.#patch({ detailLoading: false });
        const epoch = this.#streams.node.epoch;
        await this.#loadDetail(path);
        if (
            !this.#closed &&
            epoch === this.#streams.node.epoch &&
            this.#state.selectedPath === path &&
            node.header.kind === "stream"
        ) {
            void this.openStream(path);
        }
    }

    async openStream(path?: string): Promise<void> {
        if (path && this.#state.streamPath === path && this.#streams.node.stream) return;
        this.#stopStream("node");
        this.#streamHistoryCap = MAX_STREAM_EVENTS;
        this.#patch({
            ...EMPTY_STREAM,
            streamPath: path,
            streamStatus: path ? "connecting" : "idle",
        });
        if (path) void this.#startNodeStream(path);
    }

    reconnectStream(): void {
        const path = this.#state.streamPath;
        if (!path || this.#closed) return;
        this.#stopStream("node");
        this.#patch({ streamConnected: false, streamError: undefined, streamStatus: "connecting" });
        void this.#startNodeStream(path);
    }

    closeNodeStream(): void {
        if (!this.#streams.node.stream && this.#state.streamPath === undefined) return;
        this.#stopStream("node");
        this.#streamHistoryCap = MAX_STREAM_EVENTS;
        this.#patch({ ...EMPTY_STREAM });
    }

    async reconnect(): Promise<void> {
        if (this.#closed || !this.#started) return;
        const activeStreamPath = this.#state.streamPath;
        void this.#startRootStream();
        await this.refresh();
        if (
            !this.#closed &&
            activeStreamPath &&
            this.#state.streamPath === activeStreamPath &&
            !this.#streams.node.stream
        ) {
            void this.#startNodeStream(activeStreamPath);
        }
    }

    async loadOlderStreamEvents(): Promise<void> {
        const {
            streamPath: path,
            streamUuid: uuid,
            streamLoadingMore,
            streamHasMore,
        } = this.#state;
        const firstSeq = this.#state.streamEvents[0]?.seq;
        if (!path || !uuid || streamLoadingMore || !streamHasMore) return;
        if (firstSeq === undefined || firstSeq <= 1) return this.#patch({ streamHasMore: false });
        const epoch = this.#streams.node.epoch;
        this.#patch({ streamLoadingMore: true });
        try {
            const res = await this.#client.invoke(
                path,
                "read",
                { beforeSeq: firstSeq, limit: 50, uuid },
                this.#asOpt,
            );
            if (this.#closed || epoch !== this.#streams.node.epoch) return;
            const older = decodeStreamEntries("seed", res);
            const oldestSeq =
                Input.isRecord(res) && typeof res.oldestSeq === "number"
                    ? res.oldestSeq
                    : this.#state.streamOldestSeq;
            const seen = new Set(this.#state.streamEvents.map((e) => e.seq));
            const uniqueOlder = older.filter((e) => !seen.has(e.seq));
            const mergedEvents = [...uniqueOlder, ...this.#state.streamEvents];
            this.#streamHistoryCap = Math.max(this.#streamHistoryCap, mergedEvents.length);
            const paused = this.#state.pausedEvents;
            this.#patch({
                ...(paused
                    ? {
                          pausedEvents: [
                              ...older.filter((e) => !paused.some((p) => p.seq === e.seq)),
                              ...paused,
                          ],
                      }
                    : {}),
                streamEvents: mergedEvents,
                streamHasMore:
                    oldestSeq !== undefined &&
                    uniqueOlder.length > 0 &&
                    uniqueOlder[0]!.seq > oldestSeq,
                streamLoadingMore: false,
                streamOldestSeq: oldestSeq,
            });
        } catch {
            if (!this.#closed && epoch === this.#streams.node.epoch)
                this.#patch({ streamLoadingMore: false });
        }
    }

    async invoke(
        path: string,
        method: string,
        input?: JsonValue,
        workspace?: string,
    ): Promise<JsonValue> {
        const epoch = this.#detailEpoch;
        const result = await this.#client.invoke(path, method, input, {
            ...this.#asOpt,
            ...(workspace ? { workspace } : {}),
        });
        if (method !== "get" && this.#isDetailCurrent(epoch, path))
            void this.#refreshStateSnapshot(path, this.#state.detail);
        return result;
    }

    explain(path: string, method: string, as?: string): Promise<AuthExplainResult> {
        return this.#client.invoke<AuthExplainResult>("/control/auth", "explain", {
            ...(as ? { as } : {}),
            method,
            path,
        });
    }

    diffSpaces(left?: string, right?: string): Promise<ExplorerProjectionDiff> {
        return this.#client.invoke<ExplorerProjectionDiff>("/debug/projection", "diff", {
            ...(left ? { left } : {}),
            ...(right ? { right } : {}),
        });
    }

    toggleStreamPause(): void {
        this.#patch({
            pausedEvents: this.#state.pausedEvents ? undefined : this.#state.streamEvents,
        });
    }

    clearStream(): void {
        this.#streamHistoryCap = MAX_STREAM_EVENTS;
        this.#patch({
            pausedEvents: undefined,
            streamEvents: [],
            streamGap: false,
            streamHasMore: false,
        });
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        if (this.#refreshTimer) {
            clearTimeout(this.#refreshTimer);
            this.#refreshTimer = undefined;
        }
        this.#stopStream("root");
        this.#stopStream("node");
        this.#listeners.clear();
    }

    get #asOpt() {
        return this.#state.space.as ? { as: this.#state.space.as } : {};
    }

    #isDetailCurrent(epoch: number, path: string): boolean {
        return !this.#closed && epoch === this.#detailEpoch && this.#state.selectedPath === path;
    }

    #resolveSpace(as?: string): ExplorerSpaceOption {
        return (
            this.#state.spaces.find((s) => s.as === as) ??
            (as
                ? { as, id: as, kind: as.startsWith("ctx:") ? "context" : "instance", label: as }
                : ROOT_EXPLORER_SPACE)
        );
    }

    async #loadDetail(path: string): Promise<void> {
        const epoch = ++this.#detailEpoch;
        try {
            const detail = await this.#client.describe(path, this.#asOpt);
            if (!this.#isDetailCurrent(epoch, path)) return;
            this.#patch({ detail, detailError: undefined, detailLoading: false });
            await this.#refreshStateSnapshot(path, detail);
        } catch (err) {
            if (this.#isDetailCurrent(epoch, path))
                this.#patch({
                    detail: undefined,
                    detailError: Errors.message(err),
                    detailLoading: false,
                });
        }
    }

    async #refreshStateSnapshot(path: string, detail?: VisibleObjectSummary): Promise<void> {
        const node = findExplorerNode(this.#state.root, path);
        const epoch = this.#detailEpoch;
        const getMethod = detail?.methods.find((m) => m.name === "get" && m.allowed);
        const schema = Input.isRecord(getMethod?.inputSchema) ? getMethod.inputSchema : undefined;
        const required = Array.isArray(schema?.required) ? schema.required : [];
        const props = Input.isRecord(schema?.properties) ? Object.keys(schema.properties) : [];
        const expectsId =
            ["/extensions", "/instances", "/contexts"].includes(path) ||
            props.some((k) => /^(extensionId|instance|ctxId|id|name)$/u.test(k));
        if (
            !getMethod ||
            required.length > 0 ||
            expectsId ||
            node?.header?.kind === "stream" ||
            node?.header?.definitionId === "instance.logs"
        ) {
            return;
        }
        try {
            const snapshot = await this.#client.invoke(path, "get", {}, this.#asOpt);
            if (this.#isDetailCurrent(epoch, path))
                this.#patch({ stateError: undefined, stateSnapshot: snapshot });
        } catch (err) {
            if (this.#isDetailCurrent(epoch, path))
                this.#patch({ stateError: Errors.message(err), stateSnapshot: undefined });
        }
    }

    #stopStream(kind: "node" | "root"): void {
        if (kind === "root" && this.#rootReconnectTimer) {
            clearTimeout(this.#rootReconnectTimer);
            this.#rootReconnectTimer = undefined;
        }
        const slot = this.#streams[kind];
        slot.epoch++;
        const s = slot.stream;
        slot.stream = undefined;
        if (s) void s.close().catch(() => undefined);
    }

    async #startRootStream(isRetry = false): Promise<void> {
        this.#stopStream("root");
        if (!isRetry) this.#rootReconnectAttempts = 0;
        const slot = this.#streams.root;
        const epoch = ++slot.epoch;
        let stream: MessageStream | undefined;
        let connectedAt: number | undefined;
        try {
            stream = await this.#client.subscribe("/", this.#asOpt);
            if (this.#closed || epoch !== slot.epoch)
                return void stream.close().catch(() => undefined);
            slot.stream = stream;
            connectedAt = Date.now();
            if (isRetry) void this.refresh();
            while (!this.#closed && epoch === slot.epoch) {
                const chunk = await stream.readMessage();
                if (chunk.type === "close" || chunk.type === "fin") break;
                this.#rootReconnectAttempts = 0;
                if (!Input.isRecord(chunk.message) || chunk.message.name !== "event") continue;
                if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
                this.#refreshTimer = setTimeout(() => {
                    this.#refreshTimer = undefined;
                    void this.refresh();
                }, REFRESH_DEBOUNCE_MS);
            }
        } catch {
            // Root subscription is best-effort; bounded reconnect runs below.
        } finally {
            if (stream && slot.stream === stream) slot.stream = undefined;
            if (!this.#closed && epoch === slot.epoch) {
                if (connectedAt !== undefined && Date.now() - connectedAt >= ROOT_STABLE_MS) {
                    this.#rootReconnectAttempts = 0;
                }
                if (this.#rootReconnectAttempts < ROOT_RECONNECT_MAX_ATTEMPTS) {
                    const delay = Math.min(
                        ROOT_RECONNECT_BASE_MS * 2 ** this.#rootReconnectAttempts++,
                        ROOT_RECONNECT_MAX_MS,
                    );
                    this.#rootReconnectTimer = setTimeout(() => {
                        this.#rootReconnectTimer = undefined;
                        if (!this.#closed && epoch === slot.epoch) {
                            void this.#startRootStream(true);
                        }
                    }, delay);
                }
            }
        }
    }

    async #startNodeStream(path: string): Promise<void> {
        this.#stopStream("node");
        const slot = this.#streams.node;
        const epoch = ++slot.epoch;
        this.#patch({ streamConnected: false, streamError: undefined, streamStatus: "connecting" });
        let stream: MessageStream | undefined;
        try {
            stream = await this.#client.subscribe(path, { as: this.#state.space.as, limit: 50 });
            if (this.#closed || epoch !== slot.epoch)
                return void stream.close().catch(() => undefined);
            slot.stream = stream;
            this.#patch({ streamConnected: true, streamError: undefined, streamStatus: "live" });
            while (!this.#closed && epoch === slot.epoch) {
                const chunk = await stream.readMessage();
                if (epoch !== slot.epoch || chunk.type === "close" || chunk.type === "fin") break;
                if (!Input.isRecord(chunk.message) || typeof chunk.message.name !== "string")
                    continue;
                const { name, payload } = chunk.message;
                if (name === "gap") {
                    this.#patch({ streamGap: true });
                    continue;
                }
                const incoming = decodeStreamEntries(name, payload as JsonValue | undefined);
                if (
                    name === "seed" &&
                    Input.isRecord(payload) &&
                    typeof payload.uuid === "string"
                ) {
                    this.#patch({
                        streamOldestSeq:
                            typeof payload.oldestSeq === "number" ? payload.oldestSeq : undefined,
                        streamUuid: payload.uuid,
                    });
                }
                if (incoming.length === 0) continue;
                const seen = new Set(this.#state.streamEvents.map((e) => e.seq));
                const fresh = incoming.filter((e) => !seen.has(e.seq));
                if (fresh.length === 0) continue;
                const events = [...this.#state.streamEvents, ...fresh].slice(
                    -this.#streamHistoryCap,
                );
                const { streamOldestSeq } = this.#state;
                this.#patch({
                    streamEvents: events,
                    streamHasMore:
                        streamOldestSeq !== undefined && events[0]!.seq > streamOldestSeq,
                });
            }
            if (!this.#closed && epoch === slot.epoch)
                this.#patch({ streamConnected: false, streamStatus: "disconnected" });
        } catch (err) {
            if (!this.#closed && epoch === slot.epoch) {
                const msg = Errors.message(err);
                this.#patch({
                    streamConnected: false,
                    streamError: msg,
                    streamStatus: "error",
                });
            }
        } finally {
            if (stream && slot.stream === stream) slot.stream = undefined;
        }
    }

    #patch(partial: Partial<ExplorerState>): void {
        this.#state = { ...this.#state, ...partial };
        for (const listener of [...this.#listeners]) listener();
    }
}

function decodeStreamEntries(name: string, payload: JsonValue | undefined): ExplorerStreamEntry[] {
    const toEntry = (raw: unknown): ExplorerStreamEntry | undefined => {
        if (!Input.isRecord(raw) || typeof raw.seq !== "number" || typeof raw.type !== "string") {
            return undefined;
        }
        return {
            at: typeof raw.at === "string" ? raw.at : "",
            data: (raw.data as JsonValue | undefined) ?? null,
            level: typeof raw.level === "string" ? raw.level : "info",
            seq: raw.seq,
            type: raw.type,
        };
    };
    if (name === "event") {
        const single = toEntry(payload);
        return single ? [single] : [];
    }
    if (name === "seed" && Input.isRecord(payload) && Array.isArray(payload.events)) {
        return payload.events.map(toEntry).filter((e): e is ExplorerStreamEntry => e !== undefined);
    }
    return [];
}
