import type { Channel } from "../endpoint/channel/Channel.js";
import {
    decodeWireEnvelope,
    encodeWireEnvelope,
    ENVELOPE_MAX_SIZE,
    EnvelopeSizeError,
    type Envelope,
} from "./Wire.js";

export { ENVELOPE_MAX_SIZE, type Envelope } from "./Wire.js";

// Keep enough space for ordinary Frame chunks without retaining the high-water
// allocation of a large Envelope for the lifetime of a connection.
const MAX_RETAINED_BUFFER_SIZE = 128 * 1024;
const IDLE_RETAINED_BUFFER_SIZE = 4 * 1024;
const LARGE_BUFFER_REUSE_MS = 250;

export class EnvelopeCodec {
    readonly #channel: Channel;
    readonly #listeners = new Set<(envelope: Envelope) => void>();
    readonly #closeListeners = new Set<(error?: Error) => void>();
    #buffer = new Uint8Array(1024);
    #end = 0;
    #start = 0;
    #releaseTimer?: ReturnType<typeof setTimeout>;

    constructor(channel: Channel) {
        this.#channel = channel;
        channel.onData((data) => {
            try {
                this.#accept(data);
            } catch (error) {
                if (error instanceof EnvelopeSizeError)
                    console.warn("Transport Envelope rejected on receive", {
                        sizeBytes: error.sizeBytes,
                        maxBytes: ENVELOPE_MAX_SIZE,
                    });
                this.close(asError(error));
            }
        });
        channel.onClose((error) => {
            if (this.#releaseTimer !== undefined) {
                clearTimeout(this.#releaseTimer);
                this.#releaseTimer = undefined;
            }
            this.#buffer = new Uint8Array(0);
            this.#start = 0;
            this.#end = 0;
            for (const listener of this.#closeListeners) listener(error);
        });
    }

    async send(envelope: Envelope): Promise<void> {
        try {
            await this.#channel.write(encodeWireEnvelope(envelope));
        } catch (error) {
            if (error instanceof EnvelopeSizeError)
                console.warn("Transport Envelope rejected on send", {
                    sourceHost: envelope.source.host,
                    sourcePort: envelope.source.port,
                    destHost: envelope.dest.host,
                    destPort: envelope.dest.port,
                    protocol:
                        typeof envelope.packet === "object" &&
                        envelope.packet !== null &&
                        "protocol" in envelope.packet &&
                        typeof envelope.packet.protocol === "string"
                            ? envelope.packet.protocol
                            : "unknown",
                    sizeBytes: error.sizeBytes,
                    maxBytes: ENVELOPE_MAX_SIZE,
                });
            throw error;
        }
    }

    onEnvelope(listener: (envelope: Envelope) => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    onClose(listener: (error?: Error) => void): () => void {
        this.#closeListeners.add(listener);
        return () => this.#closeListeners.delete(listener);
    }

    close(error?: Error): void {
        this.#channel.close(error);
    }

    #accept(chunk: Uint8Array): void {
        if (this.#channel.closed || chunk.byteLength === 0) return;
        this.#append(chunk);
        while (this.#start < this.#end) {
            const decoded = decodeWireEnvelope(
                this.#buffer.subarray(this.#start, this.#end),
            );
            if (decoded === undefined) break;
            for (const listener of this.#listeners) listener(decoded.envelope);
            if (this.#channel.closed) return;
            this.#start += decoded.bytesRead;
        }
        if (this.#start === this.#end) {
            this.#start = 0;
            this.#end = 0;
        }
        this.#scheduleBufferRelease();
    }

    #scheduleBufferRelease(): void {
        if (
            this.#releaseTimer !== undefined ||
            this.#buffer.byteLength <= MAX_RETAINED_BUFFER_SIZE ||
            this.#end - this.#start > MAX_RETAINED_BUFFER_SIZE
        ) return;
        // Amortize large-buffer reuse during bursts rather than reallocating it
        // for every large Envelope. At most one release is pending per link.
        this.#releaseTimer = setTimeout(() => {
            this.#releaseTimer = undefined;
            if (
                this.#channel.closed ||
                this.#buffer.byteLength <= MAX_RETAINED_BUFFER_SIZE ||
                this.#end - this.#start > MAX_RETAINED_BUFFER_SIZE
            ) return;
            const unread = this.#buffer.subarray(this.#start, this.#end);
            let capacity = IDLE_RETAINED_BUFFER_SIZE;
            while (capacity < unread.byteLength) capacity *= 2;
            this.#buffer = new Uint8Array(capacity);
            this.#buffer.set(unread);
            this.#start = 0;
            this.#end = unread.byteLength;
        }, LARGE_BUFFER_REUSE_MS);
        this.#releaseTimer.unref?.();
    }

    #append(chunk: Uint8Array): void {
        const unread = this.#end - this.#start;
        const required = unread + chunk.byteLength;
        if (this.#buffer.byteLength < required) {
            let capacity = this.#buffer.byteLength;
            while (capacity < required) capacity *= 2;
            const next = new Uint8Array(capacity);
            if (unread > 0)
                next.set(this.#buffer.subarray(this.#start, this.#end), 0);
            this.#buffer = next;
            this.#start = 0;
            this.#end = unread;
        } else if (this.#end + chunk.byteLength > this.#buffer.byteLength) {
            this.#buffer.copyWithin(0, this.#start, this.#end);
            this.#start = 0;
            this.#end = unread;
        }
        this.#buffer.set(chunk, this.#end);
        this.#end += chunk.byteLength;
    }
}

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}
