import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";

import { compactObj, isRecord } from "@portable-devshell/harness-driver-core";
import { WebSocket, type RawData } from "ws";

export const TERMINAL_SCROLLBACK_MAX_BYTES = 32 * 1024;
export const DEFAULT_TERMINAL_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;
const STRIPPED_ENV = new Set(["PORT", "ELECTRON_RUN_AS_NODE", "TMUX", "TMUX_PANE", "STY"]);
export function buildTerminalEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const next: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(baseEnv))
        if (v !== undefined && !STRIPPED_ENV.has(k) && !k.startsWith("ZELLIJ")) next[k] = v;
    next.TERM = next.TERM?.trim() || "xterm-256color";
    if (process.platform !== "win32" && !next.SHELL?.trim()) next.SHELL = "/bin/bash";
    return next;
}
const PYTHON_PTY_HELPER = [
    "import fcntl,os,pty,select,signal,struct,sys,termios,time",
    'shell=sys.argv[1] if len(sys.argv)>1 else "/bin/sh";cols=int(sys.argv[2]) if len(sys.argv)>2 else 100;rows=int(sys.argv[3]) if len(sys.argv)>3 else 30',
    'pid,mfd=pty.fork()\nif pid==0: os.environ["TERM"]=os.environ.get("TERM") or "xterm-256color"; os.execvp(shell,[shell,"-i"])',
    'def ws(r,c):\n try: fcntl.ioctl(mfd,termios.TIOCSWINSZ,struct.pack("HHHH",r,c,0,0))\n except OSError: pass',
    "ws(rows,cols);cfd=3\ntry: os.fstat(cfd)\nexcept OSError: cfd=None",
    "term=False\ndef ht(s,f):\n global term;term=True\n try: os.killpg(pid,signal.SIGTERM)\n except OSError: pass",
    'signal.signal(signal.SIGTERM,ht);signal.signal(signal.SIGHUP,ht);cbuf=b"";sin=True',
    "while not term:\n fds=[mfd]+([0] if sin else [])+([cfd] if cfd is not None else [])\n try: r,_,_=select.select(fds,[],[],0.25)\n except InterruptedError: continue\n except OSError: break",
    ' if mfd in r:\n  try: ch=os.read(mfd,4096)\n  except OSError: ch=b""\n  if not ch: break\n  os.write(1,ch)',
    ' if sin and 0 in r:\n  try: d=os.read(0,4096)\n  except OSError: d=b""\n  if not d: sin=False\n  else:\n   try: os.write(mfd,d)\n   except OSError: break',
    ' if cfd is not None and cfd in r:\n  try: cd=os.read(cfd,1024)\n  except OSError: cd=b""\n  if not cd: cfd=None\n  else:\n   cbuf+=cd\n   while b"\\n" in cbuf:\n    ln,cbuf=cbuf.split(b"\\n",1);p=ln.decode("utf-8","ignore").strip().split()\n    if len(p)==2:\n     try: ws(max(4,min(200,int(p[1]))),max(10,min(500,int(p[0]))));os.killpg(pid,signal.SIGWINCH)\n     except (ValueError,OSError): pass',
    " w,st=os.waitpid(pid,os.WNOHANG)\n if w==pid: sys.exit(os.WEXITSTATUS(st) if os.WIFEXITED(st) else 1)",
    "try: os.killpg(pid,signal.SIGTERM)\nexcept OSError: pass\ndl=time.monotonic()+0.25;st=0",
    "while time.monotonic()<dl:\n try:\n  w,st=os.waitpid(pid,os.WNOHANG)\n  if w==pid: break\n except ChildProcessError: st=0;break\n time.sleep(0.02)",
    "else:\n try: os.killpg(pid,signal.SIGKILL)\n except OSError: pass\n try: _,st=os.waitpid(pid,0)\n except ChildProcessError: st=0\nsys.exit(os.WEXITSTATUS(st) if os.WIFEXITED(st) else 0)",
].join("\n");
let cachedPy3: boolean | undefined;
function isPython3PtyAvailable(): boolean {
    if (process.platform === "win32") return false;
    if (cachedPy3 !== undefined) return cachedPy3;
    try {
        cachedPy3 =
            spawnSync("python3", ["-c", "import pty, fcntl, termios"], {
                stdio: "ignore",
                timeout: 2_000,
            }).status === 0;
    } catch {
        cachedPy3 = false;
    }
    return cachedPy3;
}
const rawToStr = (data: RawData): string =>
    typeof data === "string"
        ? data
        : Buffer.isBuffer(data)
          ? data.toString("utf8")
          : Array.isArray(data)
            ? Buffer.concat(data).toString("utf8")
            : Buffer.from(data).toString("utf8");
function killGroup(child: ChildProcess, sig: NodeJS.Signals): void {
    const pid = child.pid;
    if (!pid || pid <= 0) return;
    if (process.platform !== "win32") {
        try {
            process.kill(-pid, sig);
            return;
        } catch {
            /* fallback */
        }
    }
    try {
        child.kill(sig);
    } catch {
        /* ignore */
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
    hasSession = (threadId: string): boolean => {
        const s = this.#sessions.get(threadId);
        return s !== undefined && !s.exited;
    };
    getThreadPids(threadId: string): number[] {
        const s = this.#sessions.get(threadId);
        const rootPid = s && !s.exited ? s.child.pid : undefined;
        if (!rootPid || rootPid <= 0) return [];
        const pids = new Set<number>([rootPid]);
        if (process.platform === "win32") return [...pids];
        try {
            const out =
                spawnSync("ps", ["-eo", "pid=,ppid=,pgid="], { encoding: "utf8", timeout: 1_500 })
                    .stdout ?? "";
            const rows = [...out.matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)/gmu)].map(
                (m) => [Number(m[1]), Number(m[2]), Number(m[3])] as const,
            );
            for (let grew = true; grew;) {
                grew = false;
                for (const [pid, ppid, pgid] of rows)
                    if (!pids.has(pid) && (pids.has(ppid) || pgid === rootPid)) {
                        pids.add(pid);
                        grew = true;
                    }
            }
        } catch {
            /* ignore */
        }
        return [...pids];
    }
    attachClient(threadId: string, projectId: string, cwd: string, socket: WebSocket): void {
        let session = this.#sessions.get(threadId);
        if (!session || session.exited || session.cwd !== cwd) {
            if (session && !session.exited) this.closeThread(threadId);
            this.#sessions.set(threadId, (session = this.#spawnSession(threadId, projectId, cwd)));
        }
        const active = session;
        if (active.idleTimer) {
            clearTimeout(active.idleTimer);
            active.idleTimer = undefined;
        }
        active.clients.add(socket);
        this.#send(socket, {
            type: "ready",
            threadId,
            cwd: active.cwd,
            cols: active.cols,
            rows: active.rows,
            pty: active.usePty,
        });
        if (active.scrollback.byteLength > 0)
            this.#send(socket, { type: "output", data: active.scrollback.toString("utf8") });
        socket.on("message", (raw: RawData) => this.#onMessage(active, raw));
        const detach = (): void => {
            active.clients.delete(socket);
            if (!active.clients.size && !active.exited && this.#idleTimeoutMs > 0) {
                if (active.idleTimer) clearTimeout(active.idleTimer);
                active.idleTimer = setTimeout(() => {
                    active.idleTimer = undefined;
                    if (!active.clients.size && this.#sessions.get(threadId) === active)
                        this.closeThread(threadId);
                }, this.#idleTimeoutMs);
                active.idleTimer.unref();
            }
        };
        socket.on("close", detach);
        socket.on("error", detach);
    }
    closeThread(threadId: string): void {
        const s = this.#sessions.get(threadId);
        if (s) {
            this.#sessions.delete(threadId);
            this.#terminate(s);
        }
    }
    closeProject(projectId: string): void {
        for (const [id, s] of [...this.#sessions.entries()])
            if (s.projectId === projectId) this.closeThread(id);
    }
    closeAll(): void {
        const all = [...this.#sessions.values()];
        this.#sessions.clear();
        for (const s of all) this.#terminate(s);
    }
    #spawnSession(threadId: string, projectId: string, cwd: string): ManagedTerminalSession {
        const env = buildTerminalEnv(process.env);
        const shell =
            process.platform === "win32" ? env.COMSPEC || "cmd.exe" : env.SHELL || "/bin/bash";
        const usePty = isPython3PtyAvailable();
        const child = usePty
            ? spawn(
                  "python3",
                  [
                      "-u",
                      "-c",
                      PYTHON_PTY_HELPER,
                      shell,
                      String(DEFAULT_COLS),
                      String(DEFAULT_ROWS),
                  ],
                  { cwd, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"], env },
              )
            : spawn(shell, process.platform === "win32" ? [] : ["-i"], {
                  cwd,
                  detached: process.platform !== "win32",
                  stdio: ["pipe", "pipe", "pipe"],
                  env,
              });
        const fd3 = usePty ? child.stdio[3] : undefined;
        const resizePipe =
            fd3 && "write" in fd3 && typeof fd3.write === "function"
                ? (fd3 as Writable)
                : undefined;
        const session: ManagedTerminalSession = {
            threadId,
            projectId,
            cwd,
            usePty,
            child,
            clients: new Set(),
            scrollback: Buffer.alloc(0),
            cols: DEFAULT_COLS,
            rows: DEFAULT_ROWS,
            exited: false,
            exitCode: null,
            ...compactObj({ resizePipe }),
        };
        const onChunk = (chunk: Buffer): void => {
            const combined = session.scrollback.byteLength
                ? Buffer.concat([session.scrollback, chunk])
                : chunk;
            if (combined.byteLength <= this.#maxScrollbackBytes) session.scrollback = combined;
            else {
                let start = combined.byteLength - this.#maxScrollbackBytes;
                while (start < combined.byteLength && (combined[start]! & 0xc0) === 0x80)
                    start += 1;
                session.scrollback = combined.subarray(start);
            }
            const data = chunk.toString("utf8");
            for (const c of session.clients) this.#send(c, { type: "output", data });
        };
        child.stdout?.on("data", onChunk);
        child.stderr?.on("data", onChunk);
        const finish = (code: number | null, errMsg?: string): void => {
            session.exited = true;
            session.exitCode = code;
            if (session.idleTimer) {
                clearTimeout(session.idleTimer);
                session.idleTimer = undefined;
            }
            if (this.#sessions.get(threadId) === session) this.#sessions.delete(threadId);
            for (const c of session.clients) {
                if (errMsg)
                    this.#send(c, { type: "output", data: `\r\n[terminal error: ${errMsg}]\r\n` });
                this.#send(c, { type: "exit", code });
            }
        };
        child.on("exit", (code) => finish(code));
        child.on("error", (err) => finish(1, err.message));
        return session;
    }
    #onMessage(session: ManagedTerminalSession, raw: RawData): void {
        if (session.exited) return;
        let parsed: unknown;
        try {
            parsed = JSON.parse(rawToStr(raw));
        } catch {
            return;
        }
        if (!isRecord(parsed) || typeof parsed.type !== "string") return;
        if (parsed.type === "input") {
            if (typeof parsed.data === "string" && session.child.stdin?.writable)
                session.child.stdin.write(parsed.data);
        } else if (parsed.type === "signal") {
            const sig = typeof parsed.signal === "string" ? parsed.signal.toUpperCase() : "";
            if (sig === "SIGINT") {
                if (session.usePty && session.child.stdin?.writable)
                    session.child.stdin.write("\x03");
                else killGroup(session.child, "SIGINT");
            } else if (sig === "SIGTERM") killGroup(session.child, "SIGTERM");
            else if (sig === "EOF" && session.child.stdin?.writable) {
                if (session.usePty) session.child.stdin.write("\x04");
                else session.child.stdin.end();
            }
        } else if (
            parsed.type === "resize" &&
            typeof parsed.cols === "number" &&
            Number.isInteger(parsed.cols) &&
            typeof parsed.rows === "number" &&
            Number.isInteger(parsed.rows)
        ) {
            session.cols = Math.max(10, Math.min(500, parsed.cols));
            session.rows = Math.max(4, Math.min(200, parsed.rows));
            if (session.resizePipe?.writable)
                session.resizePipe.write(`${session.cols} ${session.rows}\n`);
        }
    }
    #terminate(session: ManagedTerminalSession): void {
        if (session.idleTimer) {
            clearTimeout(session.idleTimer);
            session.idleTimer = undefined;
        }
        if (!session.exited) {
            session.exited = true;
            try {
                session.resizePipe?.end();
            } catch {
                /* ignore */
            }
            try {
                session.child.stdin?.end();
            } catch {
                /* ignore */
            }
            killGroup(session.child, "SIGTERM");
            setTimeout(() => {
                if (session.child.exitCode === null && session.child.signalCode === null)
                    killGroup(session.child, "SIGKILL");
            }, 300).unref();
        }
        for (const c of session.clients) {
            try {
                c.close(1001, "Terminal session closed");
            } catch {
                /* ignore */
            }
        }
        session.clients.clear();
    }
    #send(socket: WebSocket, payload: Record<string, unknown>): void {
        if (socket.readyState === WebSocket.OPEN) {
            try {
                socket.send(JSON.stringify(payload));
            } catch {
                /* ignore */
            }
        }
    }
}
