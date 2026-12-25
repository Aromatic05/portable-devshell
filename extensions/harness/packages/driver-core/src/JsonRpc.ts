import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import { isRecord } from "./JsonUtils.js";

export type JsonRpcId = string | number;

export interface JsonRpcErrorPayload {
    code: number;
    message: string;
    data?: unknown;
}

export class JsonRpcError extends Error {
    readonly code: number;
    readonly data?: unknown;

    constructor(code: number, message: string, data?: unknown) {
        super(message);
        this.name = "JsonRpcError";
        this.code = code;
        this.data = data;
    }
}

export type JsonRpcNotificationHandler = (method: string, params: unknown) => void;
export type JsonRpcRequestHandler = (method: string, params: unknown) => Promise<unknown>;

interface PendingRequest {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
    return typeof value === "string" || typeof value === "number";
}

export const DEFAULT_JSON_RPC_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export class StdioJsonRpcClient {
    private readonly stdin: Writable;
    private readonly stdout: Readable;
    private readonly defaultTimeoutMs: number;
    private readonly maxBufferBytes: number;
    private readonly pending = new Map<JsonRpcId, PendingRequest>();
    private readonly inFlightServerRequests = new Set<Promise<void>>();
    private readonly decoder = new StringDecoder("utf8");
    private notificationHandler?: JsonRpcNotificationHandler;
    private requestHandler?: JsonRpcRequestHandler;
    private buffer = "";
    private nextId = 1;
    private closed = false;

    private readonly onStdoutData = (chunk: Buffer | string): void => {
        if (this.closed) return;
        this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
        if (this.buffer.length > this.maxBufferBytes && !this.buffer.includes("\n")) {
            this.buffer = "";
            this.close(
                new Error(
                    `JSON-RPC stdout buffer exceeded maximum size of ${this.maxBufferBytes} bytes`,
                ),
            );
            return;
        }
        this.drainLines();
        if (!this.closed && this.buffer.length > this.maxBufferBytes) {
            this.buffer = "";
            this.close(
                new Error(
                    `JSON-RPC stdout buffer exceeded maximum size of ${this.maxBufferBytes} bytes`,
                ),
            );
        }
    };

    private readonly onStdoutError = (error: Error): void => {
        this.close(error);
    };

    private readonly onStdinError = (): void => {
        // Handled through process exit / explicit close.
    };

    constructor(
        stdin: Writable,
        stdout: Readable,
        defaultTimeoutMs = 30_000,
        maxBufferBytes = DEFAULT_JSON_RPC_MAX_BUFFER_BYTES,
    ) {
        this.stdin = stdin;
        this.stdout = stdout;
        this.defaultTimeoutMs = defaultTimeoutMs;
        this.maxBufferBytes = maxBufferBytes;
        this.stdout.on("data", this.onStdoutData);
        this.stdout.on("error", this.onStdoutError);
        this.stdin.on("error", this.onStdinError);
    }

    setNotificationHandler(handler: JsonRpcNotificationHandler): void {
        this.notificationHandler = handler;
    }

    setRequestHandler(handler: JsonRpcRequestHandler): void {
        this.requestHandler = handler;
    }

    request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
        if (this.closed) {
            return Promise.reject(
                new Error(`JSON-RPC transport closed before calling "${method}"`),
            );
        }

        const id = this.nextId;
        this.nextId += 1;

        const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs;
        return new Promise<unknown>((resolve, reject) => {
            const entry: PendingRequest = { resolve, reject };
            if (effectiveTimeout > 0) {
                entry.timer = setTimeout(() => {
                    this.pending.delete(id);
                    reject(
                        new Error(
                            `JSON-RPC request "${method}" timed out after ${effectiveTimeout}ms`,
                        ),
                    );
                }, effectiveTimeout);
                entry.timer.unref?.();
            }

            this.pending.set(id, entry);

            const payload: Record<string, unknown> = {
                jsonrpc: "2.0",
                id,
                method,
            };
            if (params !== undefined) {
                payload.params = params;
            }

            try {
                this.writeJson(payload);
            } catch (error) {
                if (entry.timer) clearTimeout(entry.timer);
                this.pending.delete(id);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    notify(method: string, params?: unknown): void {
        if (this.closed) return;
        const payload: Record<string, unknown> = {
            jsonrpc: "2.0",
            method,
        };
        if (params !== undefined) {
            payload.params = params;
        }
        try {
            this.writeJson(payload);
        } catch {
            // Ignore write errors on closing stream.
        }
    }

    async drainServerRequests(): Promise<void> {
        if (this.inFlightServerRequests.size === 0) return;
        await Promise.allSettled([...this.inFlightServerRequests]);
    }

    close(reason?: Error): void {
        if (this.closed) return;
        this.closed = true;

        this.stdout.off("data", this.onStdoutData);
        this.stdout.off("error", this.onStdoutError);
        this.stdin.off("error", this.onStdinError);

        this.buffer += this.decoder.end();
        this.drainLines();
        if (this.buffer.trim()) {
            const remainder = this.buffer;
            this.buffer = "";
            this.handleLine(remainder);
        }

        const err = reason ?? new Error("JSON-RPC transport closed");
        for (const [id, entry] of this.pending.entries()) {
            if (entry.timer) clearTimeout(entry.timer);
            entry.reject(err);
            this.pending.delete(id);
        }
    }

    private drainLines(): void {
        let newlineIndex = this.buffer.indexOf("\n");
        while (newlineIndex !== -1) {
            const line = this.buffer.slice(0, newlineIndex);
            this.buffer = this.buffer.slice(newlineIndex + 1);
            this.handleLine(line);
            newlineIndex = this.buffer.indexOf("\n");
        }
    }

    private writeJson(payload: Record<string, unknown>): void {
        if (this.stdin.destroyed || !this.stdin.writable) {
            throw new Error("JSON-RPC stdin is not writable");
        }
        this.stdin.write(`${JSON.stringify(payload)}\n`);
    }

    private handleLine(line: string): void {
        const trimmed = line.trim();
        if (!trimmed) return;

        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            return;
        }

        if (!isRecord(parsed)) return;

        const hasMethod = typeof parsed.method === "string";
        const hasId = isJsonRpcId(parsed.id);

        if (hasMethod && hasId) {
            this.handleIncomingRequest(
                parsed.id as JsonRpcId,
                parsed.method as string,
                parsed.params,
            );
            return;
        }

        if (hasMethod && !hasId) {
            try {
                this.notificationHandler?.(parsed.method as string, parsed.params);
            } catch {
                // Never crash daemon on notification handler exceptions.
            }
            return;
        }

        if (!hasMethod && hasId) {
            const entry = this.pending.get(parsed.id as JsonRpcId);
            if (!entry) return;
            this.pending.delete(parsed.id as JsonRpcId);
            if (entry.timer) clearTimeout(entry.timer);

            if (isRecord(parsed.error)) {
                const code = typeof parsed.error.code === "number" ? parsed.error.code : -32000;
                const message =
                    typeof parsed.error.message === "string"
                        ? parsed.error.message
                        : "Unknown JSON-RPC error";
                entry.reject(new JsonRpcError(code, message, parsed.error.data));
            } else {
                entry.resolve(parsed.result);
            }
        }
    }

    private handleIncomingRequest(id: JsonRpcId, method: string, params: unknown): void {
        const task = (async () => {
            if (!this.requestHandler) {
                this.safeReplyError(id, -32601, `Method not found: ${method}`);
                return;
            }
            try {
                const result = await this.requestHandler(method, params);
                if (result === undefined) {
                    this.safeReplyError(id, -32601, `Method not found: ${method}`);
                    return;
                }
                if (!this.closed) {
                    this.writeJson({
                        jsonrpc: "2.0",
                        id,
                        result,
                    });
                }
            } catch (error) {
                const code = error instanceof JsonRpcError ? error.code : -32603;
                const message = error instanceof Error ? error.message : String(error);
                this.safeReplyError(id, code, message);
            }
        })();

        this.inFlightServerRequests.add(task);
        void task.finally(() => {
            this.inFlightServerRequests.delete(task);
        });
    }

    private safeReplyError(id: JsonRpcId, code: number, message: string): void {
        if (this.closed) return;
        try {
            this.writeJson({
                jsonrpc: "2.0",
                id,
                error: { code, message },
            });
        } catch {
            // Ignore write errors on closed transport.
        }
    }
}
