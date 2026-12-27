import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import type {
    DriverInstanceConfig,
    DriverKind,
    ThreadRecord,
    TokenUsage,
} from "@portable-devshell/harness-contracts";
import type {
    DriverApprovalRequest,
    DriverTurnContext,
    DriverTurnEvent,
    ManagedChildProcess,
} from "@portable-devshell/harness-driver-core";

export type Rec = Record<string, unknown>;
export const NOW = "2026-01-01T00:00:00.000Z";
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const j = <T = Rec>(s: string): T => JSON.parse(s) as T;

export const evOf = <T extends DriverTurnEvent["type"]>(
    events: readonly DriverTurnEvent[],
    type: T,
) => events.filter((e): e is Extract<DriverTurnEvent, { type: T }> => e.type === type);

export function stripCacheExp<T extends { promptCacheExpiresAt?: string }>(
    u: T | undefined,
): Omit<T, "promptCacheExpiresAt"> {
    const { promptCacheExpiresAt: exp, ...rest } = (u ?? {}) as T;
    assert.ok(exp && Number.isFinite(Date.parse(exp)), "Expected valid promptCacheExpiresAt");
    return rest;
}

export function assertCacheWindow(exp: string | undefined, beforeMs: number, ttlMs: number): void {
    assert.ok(exp, "Expected promptCacheExpiresAt");
    const delta = Date.parse(exp) - beforeMs;
    assert.ok(delta >= ttlMs - 5_000 && delta <= ttlMs + 10_000, `Unexpected TTL delta ${delta}`);
}

export interface FakeChildOptions {
    pid?: number;
    exitOnTerm?: boolean;
    exitOnAnyKill?: boolean;
    onLine?: (msg: Rec, proc: FakeChildProcess) => void;
    onKill?: (signal: NodeJS.Signals | number | undefined, proc: FakeChildProcess) => void;
}

export class FakeChildProcess extends EventEmitter implements ManagedChildProcess {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly pid: number;
    killed = false;
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    readonly signals: Array<NodeJS.Signals | number | undefined> = [];
    readonly stdinLines: string[] = [];
    private buf = "";

    constructor(private readonly opts: FakeChildOptions = {}) {
        super();
        this.pid = opts.pid ?? 4242;
        this.stdin.on("data", (chunk: Buffer | string) => {
            this.buf += chunk.toString();
            for (let i = this.buf.indexOf("\n"); i !== -1; i = this.buf.indexOf("\n")) {
                const line = this.buf.slice(0, i);
                this.buf = this.buf.slice(i + 1);
                this.stdinLines.push(line);
                if (line.trim()) opts.onLine?.(JSON.parse(line) as Rec, this);
            }
        });
    }

    kill(signal?: NodeJS.Signals | number): boolean {
        this.killed = true;
        this.signals.push(signal);
        this.opts.onKill?.(signal, this);
        if (
            this.opts.exitOnAnyKill ||
            (!this.opts.onKill &&
                (signal === "SIGKILL" || (this.opts.exitOnTerm && signal === "SIGTERM")))
        ) {
            this.finish(null, typeof signal === "string" ? signal : "SIGTERM");
        }
        return true;
    }

    raw(line: string): void {
        this.stdout.write(`${line}\n`);
    }
    send(payload: Rec): void {
        this.raw(JSON.stringify(payload));
    }
    reply(id: unknown, result: unknown): void {
        this.send({ jsonrpc: "2.0", id, result });
    }
    err(id: unknown, code: number, message: string): void {
        this.send({ jsonrpc: "2.0", id, error: { code, message } });
    }
    notify(method: string, params: unknown): void {
        this.send({ jsonrpc: "2.0", method, params });
    }
    req(id: string, method: string, params: unknown): void {
        this.send({ jsonrpc: "2.0", id, method, params });
    }
    ctrlOk(request_id: unknown, response: unknown): void {
        this.send({
            type: "control_response",
            response: { subtype: "success", request_id, response },
        });
    }
    ctrlErr(request_id: unknown, error: string): void {
        this.send({ type: "control_response", response: { subtype: "error", request_id, error } });
    }

    finish(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
        if (this.exitCode !== null && code !== null) return;
        this.exitCode = code;
        this.signalCode = signal;
        this.stdout.end();
        this.stderr.end();
        this.emit("exit", code, signal);
        this.emit("close", code, signal);
    }
}

export function mkTestThread(driverKind: DriverKind, ov: Partial<ThreadRecord> = {}): ThreadRecord {
    return {
        id: `thread-${driverKind}-1`,
        sid: `${driverKind.slice(0, 3)}001`,
        projectId: "proj-1",
        path: `/${driverKind.slice(0, 3)}001/main`,
        origin: "user",
        lifecycle: "alive",
        runState: "running",
        driverInstanceId: `${driverKind}-default`,
        driverKind,
        executionMode: "local-hybrid",
        target: { instance: "local", path: `/tmp/${driverKind}-workspace` },
        title: `${driverKind} thread`,
        pendingApprovalCount: 0,
        createdAt: NOW,
        updatedAt: NOW,
        ...ov,
    };
}

export function mkTestInst(
    driver: DriverKind,
    ov: Partial<DriverInstanceConfig> = {},
): DriverInstanceConfig {
    return {
        id: `${driver}-default`,
        name: `${driver} Default`,
        driver,
        enabled: true,
        ...ov,
    };
}

export function mkTurnCtx(
    defaultThread: ThreadRecord,
    defaults: Partial<DriverTurnContext> = {},
    ov: Partial<DriverTurnContext> = {},
) {
    const events: DriverTurnEvent[] = [];
    const approvals: DriverApprovalRequest[] = [];
    const controller = new AbortController();
    const context: DriverTurnContext = {
        thread: defaultThread,
        turnId: "turn-1",
        inputText: "Run task",
        mode: "followUp",
        history: [],
        signal: controller.signal,
        requestApproval: async (req) => (approvals.push(req), "approve"),
        emit: (e) => void events.push(e),
        ...defaults,
        ...ov,
    };
    return { context, events, approvals, controller };
}

export type TokenUsageNoExp = Omit<TokenUsage, "promptCacheExpiresAt">;
