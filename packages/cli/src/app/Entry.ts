#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CliMain } from "./Main.js";

export function isCliEntrypoint(
    moduleUrl: string,
    argvPath: string | undefined,
): boolean {
    if (argvPath === undefined) return false;
    try {
        return (
            realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argvPath)
        );
    } catch {
        return false;
    }
}

if (isCliEntrypoint(import.meta.url, process.argv[1])) {
    // A failed write also emits an error event, even with a write callback.
    // Install these before the first command write, not just during flush.
    const watchOutput = new AbortController();
    process.stdout.on("error", (error: NodeJS.ErrnoException) => {
        ignoreBrokenPipe(error);
        watchOutput.abort();
    });
    process.stderr.on("error", ignoreBrokenPipe);

    const exitCode = await new CliMain({
        watchOutputSignal: watchOutput.signal,
    }).run(process.argv.slice(2));
    // process.exit() terminates immediately and drops stdout/stderr data
    // Node has buffered but not yet flushed to a pipe, silently truncating
    // large output (observed at exactly 64KiB). Flush first, then exit.
    await flushStandardStreams();
    process.exit(exitCode);
}

function ignoreBrokenPipe(error: NodeJS.ErrnoException): void {
    if (error.code !== "EPIPE") throw error;
}

/**
 * Queues an empty sentinel write behind everything already written to the
 * stream. Writable callbacks run in FIFO order, so the sentinel callback
 * fires only after every earlier chunk has been flushed.
 */
export function flushWritableStream(stream: {
    write(chunk: string, callback?: (error?: Error | null) => void): unknown;
}): Promise<void> {
    return new Promise((resolve) => {
        try {
            stream.write("", () => resolve());
        } catch {
            resolve();
        }
    });
}

async function flushStandardStreams(): Promise<void> {
    await Promise.all([
        flushWritableStream(process.stdout),
        flushWritableStream(process.stderr),
    ]);
}
