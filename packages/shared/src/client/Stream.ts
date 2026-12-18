// Domain-blind event stream primitives over the generic message transport. The
// reader turns a raw MessageStream into ordered seed/event/gap/closed messages
// and drains the initial server seed before yielding live events. Event
// decoding and gap recognition are supplied by the caller, so this knows only
// sequence/cursor semantics. Parsing is deferred to next().

import type { MessageStream } from "../transport/packet/Stream.js";
import { STREAM_QUEUE_MAX_MESSAGES } from "../transport/packet/Queue.js";
import type { InstanceName } from "../types/Instance.js";
import type { JsonValue } from "../types/Json.js";
import { Errors } from "../util/Errors.js";
import { Input } from "../util/Input.js";

export const STREAM_GAP_CODE = "stream.gap";

export function isStreamGapError(error: unknown): boolean {
    return Errors.code(error) === STREAM_GAP_CODE;
}

export interface StreamGap {
    /** Sequence the subscription asked to resume from. */
    fromSeq: number;
    /** Latest sequence the server has produced. */
    lastSeq: number;
    /** Oldest sequence still buffered; resume from here after a refresh. */
    nextSeq: number;
}

export interface EventStreamEnvelope {
    name: string;
    payload?: JsonValue;
    seq?: number;
}

/** Domain-blind instance event record used by storage and stream mechanics. */
export interface InstanceEventRecord<Type extends string = string> {
    at: string;
    data?: JsonValue;
    instanceName: InstanceName;
    seq: number;
    type: Type;
}

export interface InstanceEventStreamGap extends StreamGap {
    code: typeof STREAM_GAP_CODE;
    kind: "gap";
}

export interface InstanceEventStreamSlice {
    events: InstanceEventRecord[];
    kind: "events";
    lastSeq: number;
}

export interface InstanceEventSource {
    cursor(): number;
    subscribe(
        fromSeq?: number,
    ): InstanceEventStreamGap | InstanceEventStreamSlice;
}

export type StreamMessage<Event> =
    | { kind: "event"; event: Event }
    | { details?: JsonValue; gap: StreamGap; kind: "gap" }
    | { error?: Error; kind: "closed" };

export interface EventStreamPort<Event> {
    close(): void;
    next(): Promise<StreamMessage<Event>>;
}

export interface EventStreamOptions<Event> {
    /** Decodes one live event payload; throwing surfaces a stream error. */
    decodeEvent(payload: JsonValue | undefined): Event;
    /** Reads a gap descriptor from a gap payload; undefined to ignore it. */
    readGap(payload: JsonValue | undefined): StreamGap | undefined;
}

export class EventStreamReader<Event> implements EventStreamPort<Event> {
    readonly #stream: MessageStream;
    readonly #options: EventStreamOptions<Event>;
    readonly #queue: EventStreamEnvelope[] = [];
    readonly #offCancel: () => void;
    #error?: Error;
    #closed = false;

    constructor(stream: MessageStream, options: EventStreamOptions<Event>) {
        this.#stream = stream;
        this.#options = options;
        // Pull live envelopes directly from the bounded MessageStream queue.
        // Only an expanded seed is retained here: <= 8 MiB of original JSON
        // and 4096 events. Together with MessageStream this retains at most
        // 16 MiB of payload JSON and 8192 pending entries per reader.
        this.#offCancel = stream.onCancel((error) => {
            this.#error = streamError(error ?? { message: "Stream cancelled." });
            this.#queue.length = 0;
            this.#closed = true;
            this.#offCancel();
        });
    }

    async next(): Promise<StreamMessage<Event>> {
        while (!this.#closed) {
            let envelope = this.#queue.shift();
            if (envelope === undefined) {
                try {
                    const message = await this.#stream.readMessage();
                    if (this.#closed) break;
                    if (message.type !== "data") {
                        this.close();
                        break;
                    }
                    envelope = message.message as EventStreamEnvelope;
                } catch (error) {
                    this.#error = error instanceof Error ? error : new Error(String(error));
                    this.close();
                    break;
                }
            }
            if (envelope.name === "seed") {
                const payload = Input.asRecord(envelope.payload);
                const events = Array.isArray(payload?.events) ? payload.events : [];
                if (events.length > STREAM_QUEUE_MAX_MESSAGES) {
                    const error = {
                        code: "stream.queue_overflow",
                        message: "Event seed exceeds 4096 pending events.",
                        retryable: true,
                    };
                    this.#error = streamError(error);
                    this.#closed = true;
                    this.#offCancel();
                    // Do not wait for a cancellation packet blocked by send WINDOW.
                    void this.#stream.cancel(error).catch((cause: unknown) => console.warn(cause));
                    this.#stream.dispose();
                    break;
                }
                this.#queue.push(...events.map((event): EventStreamEnvelope => ({
                    name: "event", payload: event,
                })));
                continue;
            }
            if (envelope.name === "gap") {
                const gap = this.#options.readGap(envelope.payload);
                if (gap === undefined) continue;
                return {
                    ...(envelope.payload === undefined ? {} : { details: envelope.payload }),
                    gap,
                    kind: "gap",
                };
            }
            return {
                event: this.#options.decodeEvent(envelope.payload),
                kind: "event",
            };
        }
        return {
            ...(this.#error === undefined ? {} : { error: this.#error }),
            kind: "closed",
        };
    }

    close(): void {
        this.#closed = true;
        this.#queue.length = 0;
        this.#offCancel();
        void this.#stream.close().catch((error: unknown) => {
            this.#error = error instanceof Error ? error : new Error(String(error));
        });
        this.#stream.dispose();
    }
}

export function readStreamGap(error: unknown): StreamGap | undefined {
    if (typeof error !== "object" || error === null) return undefined;
    const candidate = error as { code?: unknown; details?: unknown };
    if (candidate.code !== STREAM_GAP_CODE) return undefined;
    return readStreamGapPayload(candidate.details as JsonValue | undefined);
}

export function readStreamGapPayload(
    payload: JsonValue | undefined,
): StreamGap | undefined {
    const value = Input.asRecord(payload);
    const fromSeq = readNumber(value, "requestedFromSeq");
    const lastSeq = readNumber(value, "latestSeq");
    const nextSeq = readNumber(value, "oldestAvailableSeq");
    if (fromSeq === undefined || lastSeq === undefined || nextSeq === undefined)
        return undefined;
    return { fromSeq, lastSeq, nextSeq };
}

function streamError(error: {
    code?: string;
    details?: unknown;
    message: string;
    retryable?: boolean;
}): Error {
    return Object.assign(new Error(error.message), {
        ...(error.code === undefined ? {} : { code: error.code }),
        ...(error.details === undefined ? {} : { details: error.details }),
        ...(error.retryable === undefined
            ? {}
            : { retryable: error.retryable }),
    });
}

function readNumber(
    value: Record<string, JsonValue> | undefined,
    key: string,
): number | undefined {
    return typeof value?.[key] === "number" ? value[key] : undefined;
}
// Domain-blind connect/retry/backoff engine for a cursor-resumable event
// stream. It owns opening, cursor advancement, gap-recovery scheduling, and
// reconnection. The owning ViewModel supplies domain recovery policy through
// onGap (return the cursor to resume from after it has refreshed its
// authoritative snapshot) and projects its own status.

export type SubscriptionStatus =
    "connecting" | "live" | "reconnecting" | "stopped";

export interface EventSubscriptionOptions<Event> {
    onEvent(event: Event): void;
    /**
     * Recover from a gap and return the sequence to resume from. Return
     * undefined to let the subscription retry with backoff.
     */
    onGap(gap: StreamGap): Promise<number | undefined> | number | undefined;
    onStatusChange?(status: SubscriptionStatus): void;
    open(fromSeq: number): Promise<EventStreamPort<Event>>;
    /** Reads the sequence carried by an event, used to advance the cursor. */
    eventSeq(event: Event): number;
    /** Recognizes a gap error thrown by open; undefined means retry. */
    readGapError(error: unknown): StreamGap | undefined;
    retryBaseMs?: number;
    retryMaxMs?: number;
}

export class EventSubscription<Event> {
    readonly #options: EventSubscriptionOptions<Event>;
    readonly #retryBaseMs: number;
    readonly #retryMaxMs: number;
    #active = false;
    #attempt = 0;
    #cursor: number;
    #retryTimer?: ReturnType<typeof setTimeout>;
    #runGeneration = 0;
    #status: SubscriptionStatus = "stopped";
    #stream?: EventStreamPort<Event>;

    constructor(fromSeq: number, options: EventSubscriptionOptions<Event>) {
        this.#cursor = Math.max(1, fromSeq);
        this.#options = options;
        this.#retryBaseMs = options.retryBaseMs ?? 500;
        this.#retryMaxMs = options.retryMaxMs ?? 15_000;
    }

    get cursor(): number {
        return this.#cursor;
    }

    get status(): SubscriptionStatus {
        return this.#status;
    }

    start(): void {
        if (this.#active) return;
        this.#active = true;
        void this.#run(++this.#runGeneration);
    }

    wake(fromSeq?: number): void {
        if (!this.#active || this.#retryTimer === undefined) return;
        clearTimeout(this.#retryTimer);
        this.#retryTimer = undefined;
        this.#attempt = 0;
        if (fromSeq !== undefined) this.#cursor = Math.max(1, fromSeq);
        void this.#run(this.#runGeneration);
    }

    stop(): void {
        if (!this.#active) return;
        this.#active = false;
        this.#runGeneration += 1;
        if (this.#retryTimer !== undefined) {
            clearTimeout(this.#retryTimer);
            this.#retryTimer = undefined;
        }
        const stream = this.#stream;
        this.#stream = undefined;
        stream?.close();
        this.#setStatus("stopped");
    }

    async #run(generation: number): Promise<void> {
        while (this.#current(generation)) {
            this.#setStatus(
                this.#attempt === 0 ? "connecting" : "reconnecting",
            );
            let stream: EventStreamPort<Event>;
            try {
                stream = await this.#options.open(this.#cursor);
            } catch (error) {
                const gap = this.#options.readGapError(error);
                if (gap !== undefined && this.#current(generation)) {
                    const recovered = await this.#recover(gap, generation);
                    if (recovered !== undefined) {
                        this.#cursor = recovered;
                        continue;
                    }
                }
                if (!this.#current(generation)) return;
                this.#scheduleRetry(generation);
                return;
            }
            if (!this.#current(generation)) {
                stream.close();
                return;
            }
            this.#stream = stream;
            this.#attempt = 0;
            this.#setStatus("live");
            const outcome = await this.#consume(stream, generation);
            if (this.#stream === stream) this.#stream = undefined;
            stream.close();
            if (!this.#current(generation)) return;
            if (outcome === "reopen") continue;
            this.#scheduleRetry(generation);
            return;
        }
    }

    async #consume(
        stream: EventStreamPort<Event>,
        generation: number,
    ): Promise<"reopen" | "retry"> {
        try {
            while (this.#current(generation)) {
                const message = await stream.next();
                if (!this.#current(generation)) return "retry";
                if (message.kind === "event") {
                    this.#cursor = Math.max(
                        this.#cursor,
                        this.#options.eventSeq(message.event) + 1,
                    );
                    this.#options.onEvent(message.event);
                    continue;
                }
                if (message.kind === "gap") {
                    const recovered = await this.#recover(message.gap, generation);
                    if (!this.#current(generation) || recovered === undefined)
                        return "retry";
                    this.#cursor = recovered;
                    return "reopen";
                }
                return "retry";
            }
            return "retry";
        } catch {
            return "retry";
        }
    }

    async #recover(gap: StreamGap, generation: number): Promise<number | undefined> {
        if (!this.#current(generation)) return undefined;
        this.#setStatus("reconnecting");
        try {
            const cursor = await this.#options.onGap(gap);
            return this.#current(generation) ? cursor : undefined;
        } catch {
            return undefined;
        }
    }

    #scheduleRetry(generation: number): void {
        if (!this.#current(generation) || this.#retryTimer !== undefined) return;
        const delay = Math.min(
            this.#retryBaseMs * 2 ** this.#attempt,
            this.#retryMaxMs,
        );
        this.#attempt += 1;
        this.#retryTimer = setTimeout(() => {
            this.#retryTimer = undefined;
            if (this.#current(generation)) void this.#run(generation);
        }, delay);
    }

    #current(generation: number): boolean {
        return this.#active && generation === this.#runGeneration;
    }

    #setStatus(status: SubscriptionStatus): void {
        if (this.#status === status) return;
        this.#status = status;
        this.#options.onStatusChange?.(status);
    }
}

export type InstanceEventStreamPort<
    Event extends InstanceEventRecord = InstanceEventRecord,
> = EventStreamPort<Event>;

export class InstanceEventStream<
    Event extends InstanceEventRecord = InstanceEventRecord,
> extends EventStreamReader<Event> {
    constructor(instance: InstanceName, stream: MessageStream) {
        super(stream, {
            decodeEvent: (payload) => {
                const event = readInstanceEventRecord(payload);
                if (event.instanceName !== instance)
                    throw new Error("Subscription contains another instance.");
                return event as Event;
            },
            readGap: readStreamGapPayload,
        });
    }
}

export type InstanceEventSubscriptionStatus = SubscriptionStatus;

export interface InstanceEventSubscriptionOptions<
    Event extends InstanceEventRecord = InstanceEventRecord,
> {
    onEvent(event: Event): void;
    onGap(gap: StreamGap): Promise<number | undefined> | number | undefined;
    onStatusChange?(status: InstanceEventSubscriptionStatus): void;
    open(fromSeq: number): Promise<InstanceEventStreamPort<Event>>;
    retryBaseMs?: number;
    retryMaxMs?: number;
}

export class InstanceEventSubscription<
    Event extends InstanceEventRecord = InstanceEventRecord,
> extends EventSubscription<Event> {
    constructor(
        fromSeq: number,
        options: InstanceEventSubscriptionOptions<Event>,
    ) {
        super(fromSeq, {
            ...options,
            eventSeq: (event) => event.seq,
            readGapError: readStreamGap,
        });
    }
}

function readInstanceEventRecord(
    value: JsonValue | undefined,
): InstanceEventRecord {
    const event = Input.asRecord(value);
    if (
        event === undefined ||
        typeof event.at !== "string" ||
        typeof event.instanceName !== "string" ||
        typeof event.seq !== "number" ||
        typeof event.type !== "string"
    )
        throw new Error("Invalid instance event.");
    return {
        at: event.at,
        ...(event.data === undefined ? {} : { data: event.data }),
        instanceName: event.instanceName as InstanceName,
        seq: event.seq,
        type: event.type,
    };
}
