import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import type { DriverInstanceConfig } from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

export const rmDirQuiet = (dir?: string): Promise<void> =>
    dir ? rm(dir, { recursive: true, force: true }).catch(() => {}) : Promise.resolve();

export const writableStdin = (c: Core.ManagedChildProcess) =>
    c.stdin && !c.stdin.destroyed && c.stdin.writable && !c.stdin.writableEnded
        ? c.stdin
        : undefined;

export const hasClaudeManagedMcpConfig = (platform: NodeJS.Platform = process.platform) =>
    access(
        platform === "darwin"
            ? "/Library/Application Support/ClaudeCode/managed-mcp.json"
            : platform === "win32"
              ? "C:\\Program Files\\ClaudeCode\\managed-mcp.json"
              : "/etc/claude-code/managed-mcp.json",
    ).then(
        () => true,
        () => false,
    );

export function buildClaudeChildEnv(
    baseEnv: Readonly<Record<string, string | undefined>>,
    instance: DriverInstanceConfig,
    forProbe = false,
): Record<string, string> {
    const env = Core.buildChildEnv(baseEnv, instance.envKeys, instance.extraEnv);
    if (!forProbe) return env;
    delete env.FORCE_CODE_TERMINAL;
    return Object.assign(env, {
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
        CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
        CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
    });
}

export async function createTempMcpConfig(
    baseTempDir: string,
    mcpBridge: Core.DriverMcpInjection,
): Promise<{ dirPath: string; filePath: string }> {
    const headers = Core.buildMcpHeaders(mcpBridge, { defaultExposure: "deferred" });
    const dirPath = await mkdtemp(join(baseTempDir, "devshell-claude-mcp-"));
    const filePath = join(dirPath, "mcp-config.json");
    try {
        const cfg = {
            mcpServers: {
                [mcpBridge.serverName]: { type: "http", url: mcpBridge.endpointUrl, headers },
            },
        };
        await writeFile(filePath, JSON.stringify(cfg, null, 2), { encoding: "utf8", mode: 0o600 });
        return { dirPath, filePath };
    } catch (err) {
        await rmDirQuiet(dirPath);
        throw err;
    }
}

export class WarmClaudeProcessHandle extends Core.BaseWarmCliHandle {
    private readonly outDec = new StringDecoder("utf8");
    private outBuf = "";
    private exitInfo?: [number | null, NodeJS.Signals | null, Error?];
    private onLine?: (line: string) => void;
    private onExit?: (code: number | null, sig: NodeJS.Signals | null, err?: Error) => void;
    private mcpCleanup?: Promise<void>;
    private closePromise?: Promise<void>;

    constructor(
        child: Core.ManagedChildProcess,
        abortGraceMs: number,
        private readonly mcpDir?: string,
        public sessionId?: string,
        public activeModel?: string,
    ) {
        super(child, abortGraceMs);
        const finishExit = (code: number | null, sig: NodeJS.Signals | null, err?: Error) => {
            this.exited = true;
            this.exitInfo = [code, sig, err ?? this.exitInfo?.[2]];
            if (this.onExit) this.onExit(code, sig, this.exitInfo[2]);
            else if (this.mcpDir) void (this.mcpCleanup ??= rmDirQuiet(this.mcpDir));
        };
        child.stdout?.on("data", (c: Buffer | string) => {
            this.outBuf += typeof c === "string" ? c : this.outDec.write(c);
            this.drainOut(false);
        });
        child.stdout?.on("error", (err) => finishExit(null, null, err));
        child.stdin?.on("error", () => {});
        child.once("error", (err) => finishExit(null, null, err));
        child.once("close", (code, sig) => {
            this.flushStderr();
            this.drainOut(true);
            finishExit(code, sig);
        });
    }

    get hasExited(): boolean {
        return this.exited;
    }
    get lastStderr(): string {
        return this.stderrBuffer;
    }

    private drainOut(flush: boolean): void {
        if (flush) this.outBuf += this.outDec.end();
        for (let i = this.outBuf.indexOf("\n"); i !== -1; i = this.outBuf.indexOf("\n")) {
            const line = this.outBuf.slice(0, i);
            this.outBuf = this.outBuf.slice(i + 1);
            this.onLine?.(line);
            if (this.closed) return;
        }
        if (flush && this.outBuf.trim() && !this.closed) {
            this.onLine?.(this.outBuf);
            this.outBuf = "";
        }
    }

    attachTurn(
        onLine: (l: string) => void,
        onExit: (c: number | null, s: NodeJS.Signals | null, e?: Error) => void,
    ): void {
        this.resetStderr();
        this.onLine = onLine;
        this.onExit = onExit;
        if (this.outBuf) this.drainOut(false);
        if (this.exited) onExit(...(this.exitInfo ?? [null, null, undefined]));
    }

    detachTurn(): void {
        this.onLine = this.onExit = undefined;
    }

    override isAlive(): boolean {
        return super.isAlive() && Boolean(writableStdin(this.child));
    }

    close(): Promise<void> {
        if (this.closePromise) return this.closePromise;
        this.closed = true;
        this.detachTurn();
        return (this.closePromise = (async () => {
            this.terminateIfRunning();
            await (this.mcpDir ? (this.mcpCleanup ??= rmDirQuiet(this.mcpDir)) : undefined);
        })());
    }
}

export function runOneShotStream<T>(opts: {
    spawner: Core.ProcessSpawner;
    command: string;
    args: readonly string[];
    env: Record<string, string>;
    cwd?: string;
    stdin: string;
    timeoutMs: number;
    abortGraceMs: number;
    signal?: AbortSignal;
    label?: string;
    onFail: (reason: string, installed: boolean) => T;
    onLine: (line: string, child: Core.ManagedChildProcess, finish: (res: T) => void) => void;
}): Promise<T> {
    if (opts.signal?.aborted) return Promise.resolve(opts.onFail("Probe aborted", true));
    let child: Core.ManagedChildProcess;
    try {
        child = opts.spawner(opts.command, opts.args, {
            ...(opts.cwd ? { cwd: opts.cwd } : {}),
            env: opts.env,
            stdio: ["pipe", "pipe", "pipe"],
        });
    } catch (err) {
        return Promise.resolve(
            opts.onFail(
                Core.formatErrorMessage(err),
                (err as NodeJS.ErrnoException).code !== "ENOENT",
            ),
        );
    }
    if (!child.stdin || !child.stdout) {
        Core.terminateChildProcess(child, opts.abortGraceMs);
        return Promise.resolve(opts.onFail("Claude probe stdio streams are unavailable", true));
    }
    const handle = new WarmClaudeProcessHandle(child, opts.abortGraceMs);
    return new Promise<T>((resolve) => {
        let settled = false;
        const finish = (res: T) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", onAbort);
            void handle.close();
            resolve(res);
        };
        const onAbort = () => finish(opts.onFail("Probe aborted", true));
        const timer = setTimeout(
            () =>
                finish(
                    opts.onFail(
                        `Claude initialize probe timed out after ${opts.timeoutMs}ms`,
                        true,
                    ),
                ),
            opts.timeoutMs,
        );
        timer.unref?.();
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        if (opts.signal?.aborted) return onAbort();
        handle.attachTurn(
            (line) => opts.onLine(line, child, finish),
            (code, sig, err) =>
                finish(
                    err
                        ? opts.onFail(err.message, (err as NodeJS.ErrnoException).code !== "ENOENT")
                        : opts.onFail(
                              Core.formatChildExit(
                                  opts.label ?? "Claude probe",
                                  handle.lastStderr,
                                  code,
                                  sig,
                              ),
                              true,
                          ),
                ),
        );
        try {
            writableStdin(child)?.write(opts.stdin);
        } catch (err) {
            finish(opts.onFail(Core.formatErrorMessage(err), true));
        }
    });
}
