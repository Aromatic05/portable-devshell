import type {
    ChangeEventEnvelope,
    JsonValue,
    TransientFrame,
} from "@portable-devshell/harness-contracts";
import { STREAM_GAP_CODE } from "@portable-devshell/shared";

export type ChangeListener = (event: ChangeEventEnvelope) => void | Promise<void>;
export type TransientListener = (frame: TransientFrame) => void;

export interface ChangeBusOptions {
    readonly capacity?: number;
    readonly initialRevision?: number;
    readonly eventLogId?: string;
}

export type ReadSinceResult =
    | {
          readonly gap: false;
          readonly events: readonly ChangeEventEnvelope[];
          readonly latestRevision: number;
          readonly eventLogId?: string;
      }
    | {
          readonly gap: true;
          readonly code: typeof STREAM_GAP_CODE;
          readonly earliestRevision: number;
          readonly latestRevision: number;
          readonly eventLogId?: string;
      };

const noop = (): void => {};

export class ChangeBus {
    private readonly capacity: number;
    private readonly ring: (ChangeEventEnvelope | undefined)[];
    private ringHead = 0;
    private ringCount = 0;
    private readonly eventLogId?: string;
    private latestRevision: number;
    private readonly changeListeners = new Set<ChangeListener>();
    private readonly topicListeners = new Map<string, Set<ChangeListener>>();
    private readonly transientListeners = new Set<TransientListener>();

    constructor(options: ChangeBusOptions = {}) {
        this.capacity = Math.max(16, options.capacity ?? 4096);
        this.ring = new Array<ChangeEventEnvelope | undefined>(this.capacity);
        this.latestRevision = options.initialRevision ?? 0;
        this.eventLogId = options.eventLogId;
    }

    getRevision(): number {
        return this.latestRevision;
    }

    getEventLogId(): string | undefined {
        return this.eventLogId;
    }

    publishCommitted(
        revision: number,
        topic: string,
        kind: string,
        payload: JsonValue | object,
        ts = new Date().toISOString(),
    ): ChangeEventEnvelope {
        if (!Number.isInteger(revision) || revision <= this.latestRevision) {
            throw new Error(
                `Non-monotonic ChangeBus revision: ${revision} <= ${this.latestRevision}`,
            );
        }
        const envelope: ChangeEventEnvelope = {
            type: "event",
            revision,
            topic,
            kind,
            payload: payload as JsonValue,
            ts,
        };
        this.latestRevision = revision;
        if (this.ringCount < this.capacity) {
            this.ring[(this.ringHead + this.ringCount) % this.capacity] = envelope;
            this.ringCount += 1;
        } else {
            this.ring[this.ringHead] = envelope;
            this.ringHead = (this.ringHead + 1) % this.capacity;
        }
        this.dispatchAsync(envelope);
        return envelope;
    }

    emitTransient(frame: TransientFrame): void {
        for (const listener of this.transientListeners) {
            try {
                listener(frame);
            } catch {
                // Isolate transient subscriber errors from hot stream
            }
        }
    }

    subscribeChanges(listener: ChangeListener): () => void {
        this.changeListeners.add(listener);
        return () => {
            this.changeListeners.delete(listener);
        };
    }

    subscribeTopic(topic: string, listener: ChangeListener): () => void {
        let set = this.topicListeners.get(topic);
        if (!set) {
            set = new Set();
            this.topicListeners.set(topic, set);
        }
        set.add(listener);
        return () => {
            set?.delete(listener);
            if (set && set.size === 0) {
                this.topicListeners.delete(topic);
            }
        };
    }

    subscribeTransient(listener: TransientListener): () => void {
        this.transientListeners.add(listener);
        return () => {
            this.transientListeners.delete(listener);
        };
    }

    readSince(lastRevision: number, clientEventLogId?: string): ReadSinceResult {
        const logId = this.eventLogId ? { eventLogId: this.eventLogId } : {};
        const earliest =
            this.ringCount > 0 ? this.ring[this.ringHead]!.revision : this.latestRevision;
        const gap = (): ReadSinceResult => ({
            gap: true,
            code: STREAM_GAP_CODE,
            earliestRevision: earliest,
            latestRevision: this.latestRevision,
            ...logId,
        });
        if (
            (clientEventLogId && this.eventLogId && clientEventLogId !== this.eventLogId) ||
            lastRevision > this.latestRevision
        ) {
            return gap();
        }
        if (lastRevision === this.latestRevision) {
            return { gap: false, events: [], latestRevision: this.latestRevision, ...logId };
        }
        if (this.ringCount === 0 || lastRevision < earliest - 1) return gap();

        // O(1) direct index when revisions are contiguous, O(log N) binary search fallback otherwise.
        let start = lastRevision - earliest + 1;
        if (
            start < 0 ||
            start >= this.ringCount ||
            this.ringAt(start).revision !== lastRevision + 1
        ) {
            let lo = 0;
            let hi = this.ringCount;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (this.ringAt(mid).revision <= lastRevision) lo = mid + 1;
                else hi = mid;
            }
            start = lo;
        }
        const count = this.ringCount - start;
        const events = new Array<ChangeEventEnvelope>(count);
        for (let i = 0; i < count; i += 1) {
            events[i] = this.ringAt(start + i);
        }
        return {
            gap: false,
            events,
            latestRevision: this.latestRevision,
            ...logId,
        };
    }

    private ringAt(offset: number): ChangeEventEnvelope {
        return this.ring[(this.ringHead + offset) % this.capacity]!;
    }

    private dispatchAsync(envelope: ChangeEventEnvelope): void {
        const topicSet = this.topicListeners.get(envelope.topic);
        if (this.changeListeners.size === 0 && (!topicSet || topicSet.size === 0)) return;
        const groups: ChangeListener[][] = [];
        if (this.changeListeners.size > 0) groups.push(Array.from(this.changeListeners));
        if (topicSet && topicSet.size > 0) groups.push(Array.from(topicSet));
        queueMicrotask(() => {
            for (const listeners of groups) {
                for (const listener of listeners) {
                    try {
                        const r = listener(envelope);
                        if (r && typeof (r as Promise<unknown>).catch === "function") {
                            (r as Promise<unknown>).catch(noop);
                        }
                    } catch {
                        // Isolate subscriber errors
                    }
                }
            }
        });
    }
}
