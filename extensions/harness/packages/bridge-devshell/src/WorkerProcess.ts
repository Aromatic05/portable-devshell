import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";

import type * as DS from "@portable-devshell/shared";

export interface WorkerSpawnOptions {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
    readonly signal?: AbortSignal;
}

/**
 * Adapts a Worker `process.exec` `MessageStream` into the `ManagedProcess`
 * surface expected by Harness CLI drivers (`stdin`, `stdout`, `stderr`,
 * `"exit"`/`"close"` events, and `dispose()`).
 */
export class WorkerManagedProcess extends EventEmitter {
    readonly stdin: Writable;
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;

    readonly #stream: DS.MessageStream;
    readonly #pumpDone: Promise<void>;
    #settled = false;
    #killedSignal: NodeJS.Signals | null = null;

    constructor(stream: DS.MessageStream) {
        super();
        this.#stream = stream;
        this.stdin = new Writable({
            write(chunk, encoding, callback) {
                const bytes =
                    typeof chunk === "string"
                        ? Buffer.from(chunk, encoding)
                        : chunk instanceof Uint8Array
                          ? chunk
                          : Buffer.from(chunk);
                stream
                    .write(bytes)
                    .then(() => callback())
                    .catch((err: unknown) =>
                        callback(err instanceof Error ? err : new Error(String(err))),
                    );
            },
            final(callback) {
                stream
                    .finish()
                    .then(() => callback())
                    .catch((err: unknown) =>
                        callback(err instanceof Error ? err : new Error(String(err))),
                    );
            },
        });
        this.#pumpDone = this.#pump();
    }

    kill(signal?: NodeJS.Signals | number): boolean {
        if (this.#settled) return false;
        const label: NodeJS.Signals = typeof signal === "string" ? signal : "SIGTERM";
        this.#killedSignal = label;
        void this.#stream.cancel({ message: `Process killed (${label}).` }).catch(() => undefined);
        return true;
    }

    async dispose(graceMs = 1500): Promise<void> {
        if (!this.#settled) {
            this.#killedSignal = "SIGTERM";
            void this.#stream.cancel({ message: "Process disposed." }).catch(() => undefined);
        }
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
            this.#pumpDone,
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, graceMs);
                timer.unref?.();
            }),
        ]);
        if (timer) clearTimeout(timer);
    }

    async #pump(): Promise<void> {
        try {
            while (true) {
                const next = await this.#stream.readMessage();
                if (next.type === "data") {
                    if (next.bytes !== undefined && next.bytes.byteLength > 0) {
                        this.stdout.write(Buffer.from(next.bytes));
                    }
                } else if (next.type === "fin" || next.type === "close") {
                    this.#finish(0, null);
                    return;
                }
            }
        } catch (error) {
            if (this.#killedSignal !== null) {
                this.#finish(null, this.#killedSignal);
                return;
            }
            const message = error instanceof Error ? error.message : String(error);
            if (message && !this.#settled) {
                this.stderr.write(`${message}\n`);
            }
            this.#finish(parseExitCode(message), null);
        }
    }

    #finish(code: number | null, signal: NodeJS.Signals | null): void {
        if (this.#settled) return;
        this.#settled = true;
        this.exitCode = code;
        this.signalCode = signal;
        this.stdin.destroy();
        this.stdout.end();
        this.stderr.end();
        this.emit("exit", code, signal);
        this.emit("close", code, signal);
    }
}

export function normalizeWorkerEnv(
    env: Record<string, string | undefined> | undefined,
): Record<string, string | null> | undefined {
    if (!env) return undefined;
    const out: Record<string, string | null> = {};
    let count = 0;
    for (const [key, value] of Object.entries(env)) {
        out[key] = value === undefined ? null : value;
        count += 1;
    }
    return count > 0 ? out : undefined;
}

function parseExitCode(message: string): number {
    const match = /exit status:\s*(\d+)|status\s+(\d+)/i.exec(message);
    if (match) {
        const parsed = Number.parseInt(match[1] ?? match[2] ?? "", 10);
        if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
    return 1;
}
