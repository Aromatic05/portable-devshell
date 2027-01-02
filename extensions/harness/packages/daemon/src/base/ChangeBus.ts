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

export class ChangeBus {
    private readonly capacity: number;
    private readonly buffer: ChangeEventEnvelope[] = [];
    private readonly eventLogId?: string;
    private latestRevision: number;
    private readonly changeListeners = new Set<ChangeListener>();
    private readonly topicListeners = new Map<string, Set<ChangeListener>>();
    private readonly transientListeners = new Set<TransientListener>();

    constructor(options: ChangeBusOptions = {}) {
        this.capacity = Math.max(16, options.capacity ?? 4096);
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
        this.buffer.push(envelope);
        if (this.buffer.length > this.capacity) {
            this.buffer.splice(0, this.buffer.length - this.capacity);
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
        const earliest = this.buffer[0]?.revision ?? this.latestRevision;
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
        if (this.buffer.length === 0 || lastRevision < earliest - 1) return gap();
        return {
            gap: false,
            events: this.buffer.filter((e) => e.revision > lastRevision),
            latestRevision: this.latestRevision,
            ...logId,
        };
    }

    private dispatchAsync(envelope: ChangeEventEnvelope): void {
        const all = Array.from(this.changeListeners);
        const scoped = Array.from(this.topicListeners.get(envelope.topic) ?? []);
        if (all.length === 0 && scoped.length === 0) return;
        queueMicrotask(() => {
            for (const listener of all) {
                Promise.resolve()
                    .then(() => listener(envelope))
                    .catch(() => {});
            }
            for (const listener of scoped) {
                Promise.resolve()
                    .then(() => listener(envelope))
                    .catch(() => {});
            }
        });
    }
}
