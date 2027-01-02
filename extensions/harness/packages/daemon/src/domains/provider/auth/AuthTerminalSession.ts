import { spawn, type ChildProcess } from "node:child_process";
import {
    openTerminalAttachment,
    type TerminalAttachment,
    type TerminalSessionDescriptor,
    type TerminalTransport,
} from "@portable-devshell/shared";

const MAX_REPLAY_BYTES = 64 * 1024;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function shellQuote(arg: string): string {
    if (arg.length === 0) return "''";
    if (/^[A-Za-z0-9_./:@%+=,-]+$/u.test(arg)) return arg;
    return `'${arg.replace(/'/gu, "'\"'\"'")}'`;
}

export function buildWorkerAuthCommand(
    argv: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
): string {
    const merged: Record<string, string | undefined> = {
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        ...env,
    };
    const envArgs: string[] = [];
    for (const [key, value] of Object.entries(merged)) {
        if (!ENV_KEY_RE.test(key)) continue;
        if (value === undefined) {
            envArgs.push("-u", key);
        } else {
            envArgs.push(shellQuote(`${key}=${value}`));
        }
    }
    const cmdArgs = argv.map(shellQuote);
    return `exec env ${[...envArgs, ...cmdArgs].join(" ")}`;
}

/**
 * Minimal Python 3 PTY bridge that spawns an exact argv array inside a real PTY,
 * relays raw stdout/stderr over stdout, and accepts JSON-framed stdin messages
 * (`{"t":"i","d":"..."}` for input, `{"t":"r","c":120,"l":36}` for TIOCSWINSZ resize).
 */
const PYTHON_PTY_BRIDGE = `
import fcntl, json, os, pty, select, signal, struct, sys, termios, time

def _handle_term(signum, _frame):
    sys.exit(128 + signum)

signal.signal(signal.SIGTERM, _handle_term)
signal.signal(signal.SIGINT, _handle_term)

argv = json.loads(sys.argv[1])
master_fd, slave_fd = pty.openpty()
fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 36, 120, 0, 0))
pid = os.fork()
if pid == 0:
    os.setsid()
    fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    os.close(master_fd)
    os.execvp(argv[0], argv)
    os._exit(127)

os.close(slave_fd)
stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
buf = b""
exit_code = 0

try:
    while True:
        rlist, _, _ = select.select([master_fd, stdin_fd], [], [], 0.2)
        if master_fd in rlist:
            try:
                chunk = os.read(master_fd, 4096)
            except OSError:
                chunk = b""
            if not chunk:
                break
            os.write(stdout_fd, chunk)
        if stdin_fd in rlist:
            raw = os.read(stdin_fd, 4096)
            if not raw:
                break
            buf += raw
            while b"\\n" in buf:
                line, buf = buf.split(b"\\n", 1)
                if not line:
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                except Exception:
                    continue
                t = msg.get("t")
                if t == "i":
                    data = msg.get("d", "")
                    if isinstance(data, str) and data:
                        os.write(master_fd, data.encode("utf-8"))
                elif t == "r":
                    cols = max(20, min(400, int(msg.get("c", 120))))
                    rows = max(8, min(200, int(msg.get("l", 36))))
                    fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
                    try:
                        os.killpg(pid, signal.SIGWINCH)
                    except OSError:
                        pass
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            exit_code = os.waitstatus_to_exitcode(status)
            break
finally:
    try:
        os.close(master_fd)
    except OSError:
        pass
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        pass
    deadline = time.monotonic() + 1.5
    reaped = False
    while time.monotonic() < deadline:
        try:
            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                exit_code = os.waitstatus_to_exitcode(status)
                reaped = True
                break
        except ChildProcessError:
            reaped = True
            break
        time.sleep(0.05)
    if not reaped:
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            _, status = os.waitpid(pid, 0)
            exit_code = os.waitstatus_to_exitcode(status)
        except OSError:
            pass
sys.exit(exit_code)
`;

export interface AuthTerminalListener {
    readonly onData: (chunk: Buffer) => void;
    readonly onExit: (code: number | null) => void;
}

interface WorkerTerminalBackend {
    readonly transport: TerminalTransport;
    readonly attachment: TerminalAttachment;
    readonly session: TerminalSessionDescriptor;
    clientSeq: number;
    killed: boolean;
}

export class AuthTerminalSession {
    private readonly child?: ChildProcess;
    private readonly worker?: WorkerTerminalBackend;
    private readonly onProcessExit: (code: number | null, error?: string) => void;
    private readonly listeners = new Set<AuthTerminalListener>();
    private replayChunks: Buffer[] = [];
    private replayBytes = 0;
    private exited = false;
    private exitCode: number | null = null;

    static async openWithWorker(
        transport: TerminalTransport,
        argv: readonly string[],
        env: Readonly<Record<string, string | undefined>>,
        workspace: string,
        onProcessExit: (code: number | null, error?: string) => void,
    ): Promise<AuthTerminalSession> {
        const openInput = {
            cols: 120,
            command: buildWorkerAuthCommand(argv, env),
            name: "harness-auth",
            persistent: false,
            rows: 36,
            workspace,
        };
        const attachment = await openTerminalAttachment(transport, openInput);
        const first = await attachment.next();
        if (first.kind !== "seed") {
            attachment.close();
            throw new Error("Worker auth terminal closed before initial seed.");
        }
        const session = new AuthTerminalSession(argv, env, onProcessExit, {
            attachment,
            clientSeq: 0,
            killed: false,
            session: first.session,
            transport,
        });
        if (first.snapshot?.data) {
            session.pushChunk(Buffer.from(first.snapshot.data, "utf8"));
        }
        session.pumpWorker();
        return session;
    }

    constructor(
        argv: readonly string[],
        env: Readonly<Record<string, string | undefined>>,
        onProcessExit: (code: number | null, error?: string) => void,
        workerBackend?: WorkerTerminalBackend,
    ) {
        this.onProcessExit = onProcessExit;
        if (workerBackend !== undefined) {
            this.worker = workerBackend;
            return;
        }
        const mergedEnv: NodeJS.ProcessEnv = {
            ...process.env,
            TERM: "xterm-256color",
            COLORTERM: "truecolor",
        };
        for (const [k, v] of Object.entries(env)) {
            if (v === undefined) delete mergedEnv[k];
            else mergedEnv[k] = v;
        }
        this.child = spawn("python3", ["-u", "-c", PYTHON_PTY_BRIDGE, JSON.stringify(argv)], {
            stdio: ["pipe", "pipe", "pipe"],
            env: mergedEnv,
        });

        this.child.stdout?.on("data", (chunk: Buffer) => this.pushChunk(chunk));
        this.child.stderr?.on("data", (chunk: Buffer) => this.pushChunk(chunk));
        this.child.on("error", (err) => {
            this.finishExit(1, err.message);
        });
        this.child.on("close", (code) => {
            this.finishExit(code);
        });
    }

    private pushChunk(buf: Buffer): void {
        this.replayChunks.push(buf);
        this.replayBytes += buf.length;
        while (this.replayBytes > MAX_REPLAY_BYTES && this.replayChunks.length > 1) {
            const removed = this.replayChunks.shift()!;
            this.replayBytes -= removed.length;
        }
        for (const l of this.listeners) l.onData(buf);
    }

    private finishExit(code: number | null, error?: string): void {
        if (this.exited) return;
        this.exited = true;
        this.exitCode = code;
        for (const l of this.listeners) l.onExit(code);
        this.onProcessExit(code, error);
    }

    private pumpWorker(): void {
        const worker = this.worker;
        if (worker === undefined) return;
        void (async () => {
            try {
                while (!this.exited) {
                    const msg = await worker.attachment.next();
                    if (msg.kind === "output") {
                        this.pushChunk(Buffer.from(msg.frame.data, "utf8"));
                        void worker.attachment
                            .ack(
                                {
                                    generation: worker.session.generation,
                                    terminalId: worker.session.terminalId,
                                    version: worker.session.version,
                                },
                                msg.frame.seq,
                            )
                            .catch(() => {});
                    } else if (msg.kind === "exit") {
                        this.finishExit(msg.event.exitCode);
                        break;
                    } else if (msg.kind === "closed") {
                        this.finishExit(msg.error ? 1 : 0, msg.error?.message);
                        break;
                    }
                }
            } catch (error) {
                this.finishExit(1, error instanceof Error ? error.message : String(error));
            } finally {
                worker.attachment.close();
            }
        })();
    }

    attach(listener: AuthTerminalListener): () => void {
        if (this.replayChunks.length > 0) {
            listener.onData(Buffer.concat(this.replayChunks));
        }
        if (this.exited) {
            listener.onExit(this.exitCode);
            return () => {};
        }
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    write(data: string): void {
        if (this.worker !== undefined) {
            if (this.exited) return;
            void this.worker.attachment
                .sendInput(
                    data,
                    {
                        clientSeq: ++this.worker.clientSeq,
                        generation: this.worker.session.generation,
                        terminalId: this.worker.session.terminalId,
                        version: this.worker.session.version,
                    },
                    { noReply: true },
                )
                .catch(() => {});
            return;
        }
        if (!this.child) return;
        if (this.exited || !this.child.stdin || this.child.stdin.destroyed) return;
        this.child.stdin.write(`${JSON.stringify({ t: "i", d: data })}\n`);
    }

    resize(cols: number, rows: number): void {
        if (this.worker !== undefined) {
            if (this.exited) return;
            void this.worker.attachment
                .sendResize(
                    cols,
                    rows,
                    {
                        clientSeq: ++this.worker.clientSeq,
                        generation: this.worker.session.generation,
                        terminalId: this.worker.session.terminalId,
                        version: this.worker.session.version,
                    },
                    { noReply: true },
                )
                .catch(() => {});
            return;
        }
        if (!this.child) return;
        if (this.exited || !this.child.stdin || this.child.stdin.destroyed) return;
        this.child.stdin.write(`${JSON.stringify({ t: "r", c: cols, l: rows })}\n`);
    }

    kill(): void {
        if (this.worker !== undefined) {
            if (this.worker.killed) return;
            this.worker.killed = true;
            this.worker.attachment.close();
            void this.worker.transport
                .kill({
                    generation: this.worker.session.generation,
                    terminalId: this.worker.session.terminalId,
                    version: this.worker.session.version,
                })
                .catch(() => {});
            return;
        }
        if (!this.child) return;
        if (this.exited) return;
        try {
            this.child.stdin?.end();
        } catch {
            // ignore
        }
        try {
            this.child.kill("SIGTERM");
        } catch {
            // ignore
        }
        const killTimer = setTimeout(() => {
            if (this.exited) return;
            try {
                this.child?.kill("SIGKILL");
            } catch {
                // ignore
            }
        }, 2_000);
        killTimer.unref?.();
    }
}
