import type { InstanceEventInput, InstanceEventPort } from "../../Api.js";
import {
    STREAM_GAP_CODE,
    type InstanceEventRecord,
    type InstanceEventSource,
    type InstanceEventStreamGap,
    type InstanceEventStreamSlice,
    type InstanceName,
    type InstanceSnapshot,
    type JsonValue,
} from "@portable-devshell/shared";

export class InstanceEventBuffer implements InstanceEventPort, InstanceEventSource {
    readonly #instanceName: InstanceName;
    readonly #capacity: number;
    #appendTail: Promise<void> = Promise.resolve();
    #events: InstanceEventRecord[] = [];
    #lastSeq = 0;

    constructor(instanceName: InstanceName, capacity: number) {
        this.#instanceName = instanceName;
        this.#capacity = capacity;
    }

    get lastSeq(): number {
        return this.#lastSeq;
    }

    cursor(): number {
        return this.#lastSeq;
    }

    async append(event: InstanceEventInput): Promise<InstanceEventRecord> {
        const operation = this.#appendTail.then(async () => {
            const storedEvent: InstanceEventRecord = {
                at: event.at,
                data: event.data,
                instanceName: this.#instanceName,
                seq: this.#lastSeq + 1,
                type: event.type,
            };
            this.#lastSeq = storedEvent.seq;
            this.#events.push(storedEvent);
            if (this.#events.length > this.#capacity) this.#events.shift();
            return storedEvent;
        });
        this.#appendTail = operation.then(
            () => undefined,
            () => undefined,
        );
        return await operation;
    }

    subscribe(fromSeq = 1): InstanceEventStreamGap | InstanceEventStreamSlice {
        return this.readFrom(fromSeq);
    }

    readFrom(fromSeq = 1): InstanceEventStreamGap | InstanceEventStreamSlice {
        const nextSeq = this.#events[0]?.seq ?? this.#lastSeq + 1;
        if (fromSeq < nextSeq || fromSeq > this.#lastSeq + 1) {
            return {
                code: STREAM_GAP_CODE,
                fromSeq,
                kind: "gap",
                lastSeq: this.#lastSeq,
                nextSeq,
            };
        }
        return {
            events: this.#events.filter((event) => event.seq >= fromSeq),
            kind: "events",
            lastSeq: this.#lastSeq,
        };
    }
}

export function toEventData(
    record: Record<string, JsonValue | undefined>,
): Record<string, JsonValue> {
    return Object.fromEntries(
        Object.entries(record).filter(([, value]) => value !== undefined),
    ) as Record<string, JsonValue>;
}

function snapshotEventBase(next: InstanceSnapshot): Record<string, JsonValue | undefined> {
    return {
        connectionState: next.connectionState,
        daemonState: next.daemonState,
        lastErrorCode: next.lastErrorCode,
        lastErrorMessage: next.lastErrorMessage,
        pid: next.pid,
        ready: next.ready,
        status: next.status,
    };
}

export function createStatusChangedEventData(
    previous: InstanceSnapshot,
    next: InstanceSnapshot,
): Record<string, JsonValue> {
    return toEventData({
        ...snapshotEventBase(next),
        previousDaemonState: previous.daemonState,
        previousStatus: previous.status,
    });
}

export function createConnectionChangedEventData(
    previous: InstanceSnapshot,
    next: InstanceSnapshot,
): Record<string, JsonValue> {
    return toEventData({
        ...snapshotEventBase(next),
        previousConnectionState: previous.connectionState,
    });
}

export function createReadyChangedEventData(
    previous: InstanceSnapshot,
    next: InstanceSnapshot,
): Record<string, JsonValue> {
    return toEventData({
        ...snapshotEventBase(next),
        previousReady: previous.ready,
    });
}
