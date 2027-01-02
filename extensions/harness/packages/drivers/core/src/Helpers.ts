import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { JsonValue, TokenUsage, TurnTiming } from "@portable-devshell/harness-contracts";

import { normalizeDriverError } from "./Errors.js";
import type {
    DriverEventSink,
    DriverInteractionRequest,
    DriverInteractionResolution,
    TurnDispatchInput,
    TurnOutcome,
} from "./HarnessHandle.js";
import {
    killProcessGroup,
    LineSplitter,
    type ManagedProcess,
    spawnProcessGroup,
    truncateOutputHeadTail,
} from "./ProcessGroup.js";

export function composeTurnPrompt(
    input: Pick<TurnDispatchInput, "prompt" | "systemInstructions" | "turnContext" | "handoff">,
    opts: {
        readonly staticSystemInstructions?: string;
        readonly includeStaticSystem?: boolean;
        readonly trailingNotes?: readonly string[];
    } = {},
): string {
    const parts: string[] = [];
    const staticSys = opts.staticSystemInstructions?.trim();
    const extraSys = input.systemInstructions?.trim();
    const turnCtx = input.turnContext?.trim();
    if (opts.includeStaticSystem && staticSys) parts.push(staticSys);
    if (extraSys && extraSys !== staticSys) parts.push(extraSys);
    if (turnCtx && turnCtx !== staticSys && turnCtx !== extraSys) parts.push(turnCtx);
    if (input.handoff?.summary) parts.push(`[Context Handoff]\n${input.handoff.summary}`);
    parts.push(input.prompt);
    if (opts.trailingNotes?.length) parts.push(opts.trailingNotes.join("\n"));
    return parts.filter(Boolean).join("\n\n");
}

export function isRecord(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function asString(v: unknown): string | undefined {
    return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function asNumber(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function asBoolean(v: unknown): boolean | undefined {
    return typeof v === "boolean" ? v : undefined;
}

export function pickString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
    for (const k of keys) {
        const s = asString(obj[k]);
        if (s !== undefined) return s;
    }
    return undefined;
}

export function pickNumber(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
    for (const k of keys) {
        const n = asNumber(obj[k]);
        if (n !== undefined) return n;
    }
    return undefined;
}

export function pickBoolean(obj: Record<string, unknown>, ...keys: string[]): boolean | undefined {
    for (const k of keys) {
        const b = asBoolean(obj[k]);
        if (b !== undefined) return b;
    }
    return undefined;
}

export function pickRecord(
    obj: Record<string, unknown>,
    ...keys: string[]
): Record<string, unknown> | undefined {
    for (const k of keys) {
        const r = obj[k];
        if (isRecord(r)) return r;
    }
    return undefined;
}

export function toJsonValue(v: unknown): JsonValue | undefined {
    if (v === undefined) return undefined;
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        return v;
    }
    try {
        return JSON.parse(JSON.stringify(v)) as JsonValue;
    } catch {
        return String(v);
    }
}

export class TurnTimingTracker {
    private readonly startedAt: number;
    private readonly startupMs: number;
    private firstTokenAt?: number;
    private lastDeltaAt?: number;
    private generationMs = 0;
    private toolBusySince?: number;
    private toolMs = 0;

    constructor(startupMs = 0, now = Date.now()) {
        this.startedAt = now;
        this.startupMs = Math.max(0, startupMs);
    }

    onDelta(now = Date.now()): void {
        if (this.firstTokenAt === undefined) this.firstTokenAt = now;
        if (this.lastDeltaAt !== undefined) {
            const gap = now - this.lastDeltaAt;
            if (gap > 0 && gap < 15_000) this.generationMs += gap;
        }
        this.lastDeltaAt = now;
    }

    onToolStart(now = Date.now()): void {
        if (this.toolBusySince === undefined) this.toolBusySince = now;
    }

    onToolEnd(now = Date.now()): void {
        if (this.toolBusySince !== undefined) {
            this.toolMs += Math.max(0, now - this.toolBusySince);
            this.toolBusySince = undefined;
        }
    }

    finish(now = Date.now()): TurnTiming {
        this.onToolEnd(now);
        const totalMs = Math.max(0, now - this.startedAt);
        const ttftMs =
            this.firstTokenAt !== undefined ? Math.max(0, this.firstTokenAt - this.startedAt) : 0;
        return {
            startupMs: this.startupMs,
            ttftMs,
            generationMs: this.generationMs,
            toolMs: this.toolMs,
            totalMs,
        };
    }
}

export async function raceInteraction(
    requestInteraction:
        ((req: DriverInteractionRequest) => Promise<DriverInteractionResolution>) | undefined,
    req: DriverInteractionRequest,
    signal: AbortSignal,
    timeoutMs = 120_000,
): Promise<DriverInteractionResolution | undefined> {
    if (!requestInteraction || signal.aborted) return undefined;
    return new Promise((resolve) => {
        let settled = false;
        const done = (value: DriverInteractionResolution | undefined) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            resolve(value);
        };
        const onAbort = () => done(undefined);
        const timer = setTimeout(() => done(undefined), timeoutMs);
        timer.unref?.();
        signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve()
            .then(() => requestInteraction(req))
            .then(
                (res) => done(res),
                () => done(undefined),
            );
    });
}

export async function runCliCapture(
    command: string,
    args: readonly string[],
    opts: {
        readonly cwd?: string;
        readonly env?: Record<string, string | undefined>;
        readonly timeoutMs?: number;
        readonly signal?: AbortSignal;
        readonly stdinText?: string;
    } = {},
): Promise<{
    readonly ok: boolean;
    readonly code: number | null;
    readonly stdout: string;
    readonly stderr: string;
}> {
    if (opts.signal?.aborted) return { ok: false, code: null, stdout: "", stderr: "Aborted" };
    const child = spawnProcessGroup({ command, args, cwd: opts.cwd, env: opts.env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
        stdout += d;
    });
    child.stderr.on("data", (d: string) => {
        stderr += d;
    });
    if (opts.stdinText !== undefined) {
        child.stdin.write(opts.stdinText);
    }
    child.stdin.end();

    const timeoutMs = opts.timeoutMs ?? 30_000;
    return new Promise((resolve) => {
        let settled = false;
        const done = (ok: boolean, code: number | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", onAbort);
            resolve({ ok, code, stdout, stderr });
        };
        const onAbort = () => {
            void killProcessGroup(child);
            done(false, null);
        };
        const timer = setTimeout(() => {
            void killProcessGroup(child);
            done(false, null);
        }, timeoutMs);
        timer.unref?.();
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        child.once("error", () => done(false, null));
        child.once("close", (code) => done(code === 0, code));
    });
}

export function attachStderrTail(stream: NodeJS.ReadableStream, maxBytes = 8_192): () => string {
    let tail = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string | Buffer) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        tail = (tail + text).slice(-maxBytes);
    });
    return () => tail;
}

export function attachLineSplitter(
    stream: NodeJS.ReadableStream,
    onLine: (line: string) => void,
    maxLineLength?: number,
): LineSplitter {
    const splitter = new LineSplitter(onLine, maxLineLength);
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string | Buffer) => {
        splitter.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    stream.on("end", () => splitter.flush());
    return splitter;
}

export async function shutdownManagedProcess(
    child: ManagedProcess,
    graceMs?: number,
): Promise<void> {
    try {
        child.stdin.end();
    } catch {
        // ignore
    }
    await killProcessGroup(child, graceMs);
}

export function emitTruncatedToolResult(
    sink: DriverEventSink,
    input: {
        readonly callId: string;
        readonly toolName: string;
        readonly rawOutput?: string;
        readonly isError?: boolean;
        readonly maxChars?: number;
    },
): void {
    const trunc =
        input.rawOutput !== undefined
            ? truncateOutputHeadTail(input.rawOutput, input.maxChars ?? 16_000)
            : undefined;
    sink.onToolResult({
        callId: input.callId,
        toolName: input.toolName,
        ...(trunc ? { output: trunc.text } : {}),
        ...(trunc?.truncated ? { truncated: true } : {}),
        ...(trunc?.artifactPath ? { artifactPath: trunc.artifactPath } : {}),
        ...(input.isError ? { isError: true } : {}),
    });
}

export function appendStderrTail(message: string, stderrTail?: string, maxChars = 500): string {
    const trimmed = stderrTail?.trim();
    return trimmed ? `${message}: ${trimmed.slice(-maxChars)}` : message;
}

export function buildErrorTurnOutcome(
    err: unknown,
    ctx: {
        readonly aborted: boolean;
        readonly externalSessionId?: string;
        readonly usage?: TokenUsage;
        readonly timing?: TurnTimingTracker;
        readonly stderrTail?: string;
    },
): TurnOutcome {
    const norm = normalizeDriverError(err);
    const isAborted = ctx.aborted || norm.code === "driver.aborted";
    const errMsg =
        norm.code === "driver.process_exited"
            ? appendStderrTail(norm.message, ctx.stderrTail)
            : norm.message;
    return {
        status: isAborted ? "aborted" : "failed",
        externalSessionId: ctx.externalSessionId,
        ...(ctx.usage ? { usage: ctx.usage } : {}),
        ...(ctx.timing ? { timing: ctx.timing.finish() } : {}),
        ...(!isAborted ? { error: errMsg } : {}),
        ...(norm.usageLimitResetAt ? { usageLimitResetAt: norm.usageLimitResetAt } : {}),
    };
}

export function loadImageBase64(
    urlOrPath: string,
    fallbackMimeType = "image/png",
    maxBytes = 10 * 1024 * 1024,
): { readonly base64: string; readonly mimeType: string } | undefined {
    const raw = urlOrPath.trim();
    if (!raw) return undefined;
    const dataMatch = raw.match(/^data:([^;]+);base64,(.+)$/su);
    if (dataMatch) {
        return { mimeType: dataMatch[1]!, base64: dataMatch[2]! };
    }
    if (raw.startsWith("http://") || raw.startsWith("https://")) return undefined;
    const fsPath = raw.startsWith("file://") ? fileURLToPath(raw) : raw;
    try {
        const buf = readFileSync(fsPath);
        if (buf.byteLength > maxBytes) return undefined;
        return { mimeType: fallbackMimeType, base64: buf.toString("base64") };
    } catch {
        return undefined;
    }
}
