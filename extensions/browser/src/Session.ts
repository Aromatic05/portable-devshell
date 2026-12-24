import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";
import { WorkerWireSession } from "@portable-devshell/shared";

export interface BrowserRequestEvent {
    method: string;
    url: string;
    status: number;
}

export interface BrowserSessionOptions {
    requestTimeoutMs?: number;
    maxQueuedRequests?: number;
}

export interface BrowserRequestOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

const DEFAULT_MAX_QUEUED_REQUESTS = 256;
const MAX_RECORD = 8 * 1024 * 1024;

/** One profile's Worker process. Only the latest complete frame is retained. */
export class BrowserSession {
    readonly #wire: WorkerWireSession<ExtensionJsonValue>;
    readonly #requestQueue: BrowserRequestEvent[] = [];
    readonly #maxQueuedRequests: number;
    #requestDrain?: Promise<void>;

    constructor(
        process: ExtensionWorkerProcess,
        private readonly onRequest: (event: BrowserRequestEvent) => Promise<void>,
        private readonly onFailure: (error: unknown) => void,
        options: BrowserSessionOptions = {},
    ) {
        this.#maxQueuedRequests = options.maxQueuedRequests ?? DEFAULT_MAX_QUEUED_REQUESTS;
        if (!Number.isInteger(this.#maxQueuedRequests) || this.#maxQueuedRequests < 0) {
            throw new RangeError("Browser request queue capacity must be a non-negative integer.");
        }
        this.#wire = new WorkerWireSession<ExtensionJsonValue>(process, {
            cancelMode: "deferred-on-dispatch",
            cast: { startArgs: true, stopArgs: false },
            closeTimeoutMs: 8_000,
            exitMessage: "Browser Worker process exited.",
            label: "Browser",
            maxRecord: MAX_RECORD,
            onFailure,
            onMessage: (reply) => {
                if (
                    reply.event === "request" &&
                    typeof reply.method === "string" &&
                    typeof reply.url === "string" &&
                    typeof reply.status === "number"
                ) {
                    this.#enqueueRequest({
                        method: reply.method,
                        url: reply.url,
                        status: reply.status,
                    });
                    return true;
                }
                return false;
            },
            ...(options.requestTimeoutMs === undefined
                ? {}
                : { requestTimeoutMs: options.requestTimeoutMs }),
            timeoutUncertaintyNotice: " Worker outcome is unconfirmed; do not blindly retry.",
            validateTimeout: true,
            wireLabel: "Browser",
        });
    }

    get closed(): boolean {
        return this.#wire.closed;
    }

    request(
        op: string,
        args: ExtensionJsonValue = null,
        options?: BrowserRequestOptions,
    ): Promise<ExtensionJsonValue> {
        return this.#wire.request(op, args, options);
    }

    frames(signal: AbortSignal): AsyncGenerator<Uint8Array> {
        return this.#wire.frames(signal);
    }

    async close(): Promise<void> {
        await this.#wire.close();
        await this.#flushRequests();
    }

    #enqueueRequest(event: BrowserRequestEvent): void {
        if (this.#maxQueuedRequests === 0) return;
        while (this.#requestQueue.length >= this.#maxQueuedRequests) {
            this.#requestQueue.shift();
        }
        this.#requestQueue.push(event);
        if (this.#requestDrain === undefined) {
            this.#requestDrain = this.#drainRequests();
        }
    }

    async #drainRequests(): Promise<void> {
        try {
            while (this.#requestQueue.length > 0) {
                const event = this.#requestQueue.shift()!;
                try {
                    await this.onRequest(event);
                } catch (error) {
                    this.onFailure(error);
                }
            }
        } finally {
            this.#requestDrain = undefined;
            if (this.#requestQueue.length > 0) {
                this.#requestDrain = this.#drainRequests();
            }
        }
    }

    async #flushRequests(): Promise<void> {
        while (this.#requestDrain !== undefined) {
            await this.#requestDrain;
        }
    }
}
