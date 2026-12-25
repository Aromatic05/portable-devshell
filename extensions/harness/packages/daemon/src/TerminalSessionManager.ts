import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";

import { WebSocket, type RawData } from "ws";

export const TERMINAL_SCROLLBACK_MAX_BYTES = 32 * 1024;
export const DEFAULT_TERMINAL_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;

const STRIPPED_TERMINAL_ENV_KEYS: ReadonlySet<string> = new Set([
    "PORT",
    "ELECTRON_RUN_AS_NODE",
    "TMUX",
    "TMUX_PANE",
    "STY",
]);

export function buildTerminalEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const next: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(baseEnv)) {
        if (value === undefined) continue;
        if (STRIPPED_TERMINAL_ENV_KEYS.has(key)) continue;
        if (key.startsWith("ZELLIJ")) continue;
        next[key] = value;
    }
    next.TERM = next.TERM && next.TERM.trim().length > 0 ? next.TERM : "xterm-256color";
    if (process.platform !== "win32" && (!next.SHELL || next.SHELL.trim().length === 0)) {
        next.SHELL = "/bin/bash";
    }
    return next;
}

const PYTHON_PTY_HELPER = `
import fcntl, os, pty, select, signal, struct, sys, termios, time

shell = sys.argv[1] if len(sys.argv) > 1 else "/bin/sh"
cols = int(sys.argv[2]) if len(sys.argv) > 2 else 100
rows = int(sys.argv[3]) if len(sys.argv) > 3 else 30

pid, master_fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = os.environ.get("TERM") or "xterm-256color"
    os.execvp(shell, [shell, "-i"])

def set_winsize(r, c):
    try:
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except OSError:
        pass

set_winsize(rows, cols)

ctrl_fd = 3
try:
    os.fstat(ctrl_fd)
except OSError:
    ctrl_fd = None

terminating = False

def terminate_child_group():
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        pass
    deadline = time.monotonic() + 0.25
    while time.monotonic() < deadline:
        try:
            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                return status
        except ChildProcessError:
            return 0
        time.sleep(0.02)
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        _, status = os.waitpid(pid, 0)
        return status
    except ChildProcessError:
        return 0

def handle_term(signum, frame):
    global terminating
    terminating = True
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        pass

signal.signal(signal.SIGTERM, handle_term)
signal.signal(signal.SIGHUP, handle_term)

ctrl_buf = b""
stdin_open = True

while not terminating:
    fds = [master_fd]
    if stdin_open:
        fds.append(0)
    if ctrl_fd is not None:
        fds.append(ctrl_fd)
    try:
        readable, _, _ = select.select(fds, [], [], 0.25)
    except InterruptedError:
        continue
    except OSError:
        break

    if master_fd in readable:
        try:
            chunk = os.read(master_fd, 4096)
        except OSError:
            chunk = b""
        if not chunk:
            break
        os.write(1, chunk)

    if stdin_open and 0 in readable:
        try:
            data = os.read(0, 4096)
        except OSError:
            data = b""
        if not data:
            stdin_open = False
        else:
            try:
                os.write(master_fd, data)
            except OSError:
                break

    if ctrl_fd is not None and ctrl_fd in readable:
        try:
            cdata = os.read(ctrl_fd, 1024)
        except OSError:
            cdata = b""
        if not cdata:
            ctrl_fd = None
        else:
            ctrl_buf += cdata
            while b"\\n" in ctrl_buf:
                line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                parts = line.decode("utf-8", "ignore").strip().split()
                if len(parts) == 2:
                    try:
                        c = max(10, min(500, int(parts[0])))
                        r = max(4, min(200, int(parts[1])))
                        set_winsize(r, c)
                        os.killpg(pid, signal.SIGWINCH)
                    except (ValueError, OSError):
                        pass

    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1
        sys.exit(code)

status = terminate_child_group()
code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 0
sys.exit(code)
`;

let cachedPython3Available: boolean | undefined;

function isPython3PtyAvailable(): boolean {
    if (process.platform === "win32") return false;
    if (cachedPython3Available !== undefined) return cachedPython3Available;
    try {
        const res = spawnSync("python3", ["-c", "import pty, fcntl, termios"], {
            stdio: "ignore",
            timeout: 2_000,
        });
        cachedPython3Available = res.status === 0;
    } catch {
        cachedPython3Available = false;
    }
    return cachedPython3Available;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawDataToString(data: RawData): string {
    if (typeof data === "string") return data;
    if (Buffer.isBuffer(data)) return data.toString("utf8");
    if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
    return Buffer.from(data).toString("utf8");
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (pid === undefined || pid <= 0) return;
    if (process.platform !== "win32") {
        try {
            process.kill(-pid, signal);
            return;
        } catch {
            // Fall back to direct child kill
        }
    }
    try {
        child.kill(signal);
    } catch {
        // Already exited
    }
}

interface ManagedTerminalSession {
    readonly threadId: string;
    readonly projectId: string;
    readonly cwd: string;
    readonly usePty: boolean;
    readonly child: ChildProcess;
    readonly resizePipe?: Writable;
    readonly clients: Set<WebSocket>;
    scrollback: Buffer;
    cols: number;
    rows: number;
    exited: boolean;
    exitCode: number | null;
    idleTimer?: ReturnType<typeof setTimeout>;
}

export interface TerminalClientMessage {
    readonly type: "input" | "signal" | "resize";
    readonly data?: string;
    readonly signal?: string;
    readonly cols?: number;
    readonly rows?: number;
}

export class TerminalSessionManager {
    readonly #sessions = new Map<string, ManagedTerminalSession>();
    readonly #maxScrollbackBytes: number;
    readonly #idleTimeoutMs: number;

    constructor(
        maxScrollbackBytes = TERMINAL_SCROLLBACK_MAX_BYTES,
        idleTimeoutMs = DEFAULT_TERMINAL_IDLE_TIMEOUT_MS,
    ) {
        this.#maxScrollbackBytes = maxScrollbackBytes;
        this.#idleTimeoutMs = idleTimeoutMs;
    }

    hasSession(threadId: string): boolean {
        const session = this.#sessions.get(threadId);
        return session !== undefined && !session.exited;
    }

    attachClient(threadId: string, projectId: string, cwd: string, socket: WebSocket): void {
        let session = this.#sessions.get(threadId);
        if (!session || session.exited || session.cwd !== cwd) {
            if (session && !session.exited) {
                this.closeThread(threadId);
            }
            session = this.#spawnSession(threadId, projectId, cwd);
            this.#sessions.set(threadId, session);
        }

        const activeSession = session;
        if (activeSession.idleTimer !== undefined) {
            clearTimeout(activeSession.idleTimer);
            activeSession.idleTimer = undefined;
        }
        activeSession.clients.add(socket);

        this.#sendJson(socket, {
            type: "ready",
            threadId,
            cwd: activeSession.cwd,
            cols: activeSession.cols,
            rows: activeSession.rows,
            pty: activeSession.usePty,
        });

        if (activeSession.scrollback.byteLength > 0) {
            this.#sendJson(socket, {
                type: "output",
                data: activeSession.scrollback.toString("utf8"),
            });
        }

        socket.on("message", (raw: RawData) => {
            this.#handleClientMessage(activeSession, raw);
        });

        const detach = (): void => {
            activeSession.clients.delete(socket);
            if (
                activeSession.clients.size === 0 &&
                !activeSession.exited &&
                this.#idleTimeoutMs > 0
            ) {
                if (activeSession.idleTimer !== undefined) {
                    clearTimeout(activeSession.idleTimer);
                }
                const timer = setTimeout(() => {
                    activeSession.idleTimer = undefined;
                    if (
                        activeSession.clients.size === 0 &&
                        this.#sessions.get(threadId) === activeSession
                    ) {
                        this.closeThread(threadId);
                    }
                }, this.#idleTimeoutMs);
                timer.unref();
                activeSession.idleTimer = timer;
            }
        };
        socket.on("close", detach);
        socket.on("error", detach);
    }

    closeThread(threadId: string): void {
        const session = this.#sessions.get(threadId);
        if (!session) return;
        this.#sessions.delete(threadId);
        this.#terminateSession(session);
    }

    closeProject(projectId: string): void {
        for (const [threadId, session] of [...this.#sessions.entries()]) {
            if (session.projectId === projectId) {
                this.#sessions.delete(threadId);
                this.#terminateSession(session);
            }
        }
    }

    closeAll(): void {
        const all = [...this.#sessions.values()];
        this.#sessions.clear();
        for (const session of all) {
            this.#terminateSession(session);
        }
    }

    #spawnSession(threadId: string, projectId: string, cwd: string): ManagedTerminalSession {
        const env = buildTerminalEnv(process.env);
        const shell =
            process.platform === "win32" ? env.COMSPEC || "cmd.exe" : env.SHELL || "/bin/bash";
        const usePty = isPython3PtyAvailable();

        let child: ChildProcess;
        let resizePipe: Writable | undefined;

        if (usePty) {
            child = spawn(
                "python3",
                ["-u", "-c", PYTHON_PTY_HELPER, shell, String(DEFAULT_COLS), String(DEFAULT_ROWS)],
                {
                    cwd,
                    detached: true,
                    stdio: ["pipe", "pipe", "pipe", "pipe"],
                    env,
                },
            );
            const fd3 = child.stdio[3];
            if (fd3 && "write" in fd3 && typeof fd3.write === "function") {
                resizePipe = fd3 as Writable;
            }
        } else {
            const args = process.platform === "win32" ? [] : ["-i"];
            child = spawn(shell, args, {
                cwd,
                detached: process.platform !== "win32",
                stdio: ["pipe", "pipe", "pipe"],
                env,
            });
        }

        const session: ManagedTerminalSession = {
            threadId,
            projectId,
            cwd,
            usePty,
            child,
            ...(resizePipe !== undefined ? { resizePipe } : {}),
            clients: new Set(),
            scrollback: Buffer.alloc(0),
            cols: DEFAULT_COLS,
            rows: DEFAULT_ROWS,
            exited: false,
            exitCode: null,
        };

        const onChunk = (chunk: Buffer): void => {
            this.#appendScrollback(session, chunk);
            const text = chunk.toString("utf8");
            for (const client of session.clients) {
                this.#sendJson(client, { type: "output", data: text });
            }
        };

        child.stdout?.on("data", onChunk);
        child.stderr?.on("data", onChunk);

        child.on("exit", (code) => {
            session.exited = true;
            session.exitCode = code;
            if (session.idleTimer !== undefined) {
                clearTimeout(session.idleTimer);
                session.idleTimer = undefined;
            }
            if (this.#sessions.get(threadId) === session) {
                this.#sessions.delete(threadId);
            }
            for (const client of session.clients) {
                this.#sendJson(client, { type: "exit", code });
            }
        });

        child.on("error", (error) => {
            session.exited = true;
            session.exitCode = 1;
            if (session.idleTimer !== undefined) {
                clearTimeout(session.idleTimer);
                session.idleTimer = undefined;
            }
            if (this.#sessions.get(threadId) === session) {
                this.#sessions.delete(threadId);
            }
            for (const client of session.clients) {
                this.#sendJson(client, {
                    type: "output",
                    data: `\r\n[terminal error: ${error.message}]\r\n`,
                });
                this.#sendJson(client, { type: "exit", code: 1 });
            }
        });

        return session;
    }

    #appendScrollback(session: ManagedTerminalSession, chunk: Buffer): void {
        const combined =
            session.scrollback.byteLength === 0
                ? chunk
                : Buffer.concat([session.scrollback, chunk]);
        if (combined.byteLength <= this.#maxScrollbackBytes) {
            session.scrollback = combined;
            return;
        }
        // Trim from front and align to UTF-8 lead byte so we never split a multi-byte character
        let start = combined.byteLength - this.#maxScrollbackBytes;
        while (start < combined.byteLength && (combined[start]! & 0xc0) === 0x80) {
            start += 1;
        }
        session.scrollback = combined.subarray(start);
    }

    #handleClientMessage(session: ManagedTerminalSession, raw: RawData): void {
        if (session.exited) return;
        let parsed: unknown;
        try {
            parsed = JSON.parse(rawDataToString(raw));
        } catch {
            return;
        }
        if (!isRecord(parsed) || typeof parsed.type !== "string") {
            return;
        }

        switch (parsed.type) {
            case "input": {
                if (typeof parsed.data === "string" && session.child.stdin?.writable) {
                    session.child.stdin.write(parsed.data);
                }
                return;
            }
            case "signal": {
                const sig = typeof parsed.signal === "string" ? parsed.signal.toUpperCase() : "";
                if (sig === "SIGINT") {
                    if (session.usePty && session.child.stdin?.writable) {
                        session.child.stdin.write("\x03");
                    } else {
                        killProcessGroup(session.child, "SIGINT");
                    }
                } else if (sig === "SIGTERM") {
                    killProcessGroup(session.child, "SIGTERM");
                } else if (sig === "EOF" && session.child.stdin?.writable) {
                    if (session.usePty) {
                        session.child.stdin.write("\x04");
                    } else {
                        session.child.stdin.end();
                    }
                }
                return;
            }
            case "resize": {
                const cols =
                    typeof parsed.cols === "number" && Number.isInteger(parsed.cols)
                        ? Math.max(10, Math.min(500, parsed.cols))
                        : undefined;
                const rows =
                    typeof parsed.rows === "number" && Number.isInteger(parsed.rows)
                        ? Math.max(4, Math.min(200, parsed.rows))
                        : undefined;
                if (cols !== undefined && rows !== undefined) {
                    session.cols = cols;
                    session.rows = rows;
                    if (session.resizePipe?.writable) {
                        session.resizePipe.write(`${cols} ${rows}\n`);
                    }
                }
                return;
            }
            default:
                return;
        }
    }

    #terminateSession(session: ManagedTerminalSession): void {
        if (session.idleTimer !== undefined) {
            clearTimeout(session.idleTimer);
            session.idleTimer = undefined;
        }
        if (!session.exited) {
            session.exited = true;
            try {
                session.resizePipe?.end();
            } catch {
                // ignore
            }
            try {
                session.child.stdin?.end();
            } catch {
                // ignore
            }
            killProcessGroup(session.child, "SIGTERM");
            const timer = setTimeout(() => {
                if (session.child.exitCode === null && session.child.signalCode === null) {
                    killProcessGroup(session.child, "SIGKILL");
                }
            }, 300);
            timer.unref();
        }

        for (const client of session.clients) {
            try {
                client.close(1001, "Terminal session closed");
            } catch {
                // ignore
            }
        }
        session.clients.clear();
    }

    #sendJson(socket: WebSocket, payload: Record<string, unknown>): void {
        if (socket.readyState !== WebSocket.OPEN) return;
        try {
            socket.send(JSON.stringify(payload));
        } catch {
            // ignore
        }
    }
}
