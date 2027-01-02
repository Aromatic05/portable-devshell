import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";

import type { DevShellPool } from "@portable-devshell/harness-bridge-devshell";
import type { ListeningPortEntry } from "@portable-devshell/harness-contracts";

import { mergeTargetEnv, toExecTarget } from "./Files.js";
import type { WorkspaceTarget } from "./Types.js";

const execFileAsync = promisify(execFile);
const PORT_CACHE_TTL_MS = 3_000;
const PORT_CACHE_MAX_ENTRIES = 128;
const PORT_SCAN_TIMEOUT_MS = 3_000;

export interface ListPortsOptions {
    /** Strictly scope listening ports to these root PIDs and their descendant tree. `[]` returns `[]` immediately. */
    readonly pids?: readonly number[];
}

interface CachedPorts {
    readonly expiresAt: number;
    readonly entries: readonly ListeningPortEntry[];
}

function expandFromPs(rootPids: readonly number[], psStdout: string): Set<number> {
    const roots = new Set(rootPids.filter((p) => Number.isInteger(p) && p > 0));
    const allowed = new Set(roots);
    const edges = [...psStdout.matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)/gmu)].map(
        (m) => [Number(m[1]), Number(m[2]), Number(m[3])] as const,
    );
    for (let grew = true; grew;) {
        grew = false;
        for (const [pid, ppid, pgid] of edges) {
            if (!allowed.has(pid) && (allowed.has(ppid) || roots.has(pgid))) {
                allowed.add(pid);
                grew = true;
            }
        }
    }
    return allowed;
}

export async function expandDescendantPids(rootPids: readonly number[]): Promise<Set<number>> {
    const valid = rootPids.filter((p) => Number.isInteger(p) && p > 0);
    if (valid.length === 0 || process.platform === "win32") return new Set(valid);
    try {
        const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,pgid="], {
            timeout: 1_500,
            maxBuffer: 512 * 1024,
        });
        return expandFromPs(valid, stdout);
    } catch {
        return new Set(valid);
    }
}

export function parseSsListeningPorts(stdout: string): ListeningPortEntry[] {
    const byPort = new Map<number, ListeningPortEntry>();
    for (const rawLine of stdout.split(/\r?\n/u)) {
        const line = rawLine.trim();
        if (!line || !line.startsWith("LISTEN")) continue;
        const cols = line.split(/\s+/u);
        const addrToken = cols[3] ?? "";
        const addrMatch = /^(.+):(\d+)$/u.exec(addrToken);
        if (!addrMatch) continue;
        const port = Number.parseInt(addrMatch[2]!, 10);
        if (!Number.isInteger(port) || port <= 0 || port > 65_535) continue;
        const address = addrMatch[1]!.replace(/^\[|\]$/gu, "");
        const pidMatch = /pid=(\d+)/u.exec(line);
        const pid = pidMatch ? Number.parseInt(pidMatch[1]!, 10) : undefined;
        const procMatch = /\(\("([^"]+)"/u.exec(line);
        const processName = procMatch?.[1];
        recordPort(byPort, port, address, pid, processName);
    }
    return [...byPort.values()].sort((a, b) => a.port - b.port);
}

export function parseLsofListeningPorts(stdout: string): ListeningPortEntry[] {
    const byPort = new Map<number, ListeningPortEntry>();
    for (const rawLine of stdout.split(/\r?\n/u).slice(1)) {
        const cols = rawLine.trim().split(/\s+/u);
        if (cols.length < 9) continue;
        const processName = cols[0];
        const pid = Number.parseInt(cols[1]!, 10);
        const nameToken = cols[8]!;
        const addrMatch = /^(.+):(\d+)$/u.exec(nameToken);
        if (!addrMatch) continue;
        const port = Number.parseInt(addrMatch[2]!, 10);
        if (!Number.isInteger(port) || port <= 0 || port > 65_535) continue;
        const address = addrMatch[1]!.replace(/^\[|\]$/gu, "");
        recordPort(byPort, port, address, Number.isInteger(pid) ? pid : undefined, processName);
    }
    return [...byPort.values()].sort((a, b) => a.port - b.port);
}

function recordPort(
    byPort: Map<number, ListeningPortEntry>,
    port: number,
    address: string | undefined,
    pid: number | undefined,
    processName: string | undefined,
): void {
    const validPid = pid !== undefined && Number.isInteger(pid) && pid > 0 ? pid : undefined;
    const existing = byPort.get(port);
    if (existing && (existing.pid !== undefined || validPid === undefined)) return;
    byPort.set(port, {
        port,
        ...(address ? { address } : {}),
        ...(validPid !== undefined ? { pid: validPid } : {}),
        ...(processName ? { process: processName } : {}),
        url: `http://127.0.0.1:${port}`,
    });
}

async function scanListeningPorts(
    pool: DevShellPool,
    target?: WorkspaceTarget,
): Promise<readonly ListeningPortEntry[]> {
    const instance = target?.instance?.trim() || "local";
    const isLocal = !target || pool.isLocalInstance(instance);

    try {
        if (isLocal) {
            if (process.platform === "linux") {
                const res = await pool.execCommand(
                    { instance: "local", workspace: target?.path ?? homedir() },
                    ["ss", "-tlnp"],
                    { timeoutMs: PORT_SCAN_TIMEOUT_MS },
                );
                return res.exitCode === 0 ? parseSsListeningPorts(res.stdout) : [];
            }
            if (process.platform === "darwin") {
                const res = await pool.execCommand(
                    { instance: "local", workspace: target?.path ?? homedir() },
                    ["lsof", "-nP", "-iTCP", "-sTCP:LISTEN"],
                    { timeoutMs: PORT_SCAN_TIMEOUT_MS },
                );
                return res.exitCode === 0 ? parseLsofListeningPorts(res.stdout) : [];
            }
            return [];
        }

        const remoteScript = [
            "if command -v ss >/dev/null 2>&1; then",
            '  printf "MODE:SS\\n"',
            "  ss -tlnp 2>/dev/null || true",
            "elif command -v lsof >/dev/null 2>&1; then",
            '  printf "MODE:LSOF\\n"',
            "  lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null || true",
            "fi",
        ].join("\n");
        const res = await pool.execCommand(toExecTarget(target), remoteScript, {
            cwd: target.path,
            env: mergeTargetEnv(target),
            timeoutMs: PORT_SCAN_TIMEOUT_MS,
        });
        if (res.exitCode !== 0) return [];
        if (res.stdout.startsWith("MODE:SS")) {
            return parseSsListeningPorts(res.stdout.slice(res.stdout.indexOf("\n") + 1));
        }
        if (res.stdout.startsWith("MODE:LSOF")) {
            return parseLsofListeningPorts(res.stdout.slice(res.stdout.indexOf("\n") + 1));
        }
        return [];
    } catch {
        return [];
    }
}

async function expandRemoteDescendantPids(
    pool: DevShellPool,
    target: WorkspaceTarget,
    rootPids: readonly number[],
): Promise<Set<number>> {
    try {
        const res = await pool.execCommand(
            toExecTarget(target),
            "ps -eo pid=,ppid=,pgid= 2>/dev/null || true",
            {
                cwd: target.path,
                env: mergeTargetEnv(target),
                timeoutMs: PORT_SCAN_TIMEOUT_MS,
            },
        );
        return res.exitCode === 0 ? expandFromPs(rootPids, res.stdout) : new Set(rootPids);
    } catch {
        return new Set(rootPids);
    }
}

export class PortDiscoveryCache {
    readonly #cache = new Map<string, CachedPorts>();
    readonly #inFlight = new Map<string, Promise<readonly ListeningPortEntry[]>>();

    async listPorts(
        pool: DevShellPool,
        target?: WorkspaceTarget,
        options?: ListPortsOptions,
    ): Promise<readonly ListeningPortEntry[]> {
        const rootPids = options?.pids?.filter((p) => Number.isInteger(p) && p > 0);
        if (options?.pids !== undefined && (!rootPids || rootPids.length === 0)) return [];

        const instance = target?.instance?.trim() || "local";
        const isLocal = !target || pool.isLocalInstance(instance);
        const key = isLocal ? "local" : instance;
        const now = Date.now();
        let entries: readonly ListeningPortEntry[];
        const cached = this.#cache.get(key);
        if (cached && cached.expiresAt > now) {
            this.#cache.delete(key);
            this.#cache.set(key, cached);
            entries = cached.entries;
        } else {
            if (cached) this.#cache.delete(key);
            const existing = this.#inFlight.get(key);
            if (existing) {
                entries = await existing;
            } else {
                const pending = scanListeningPorts(pool, target)
                    .then((scanned) => {
                        const nowSet = Date.now();
                        this.#cache.delete(key);
                        for (const [k, v] of this.#cache) {
                            if (v.expiresAt <= nowSet) this.#cache.delete(k);
                        }
                        while (this.#cache.size >= PORT_CACHE_MAX_ENTRIES) {
                            const oldest = this.#cache.keys().next().value;
                            if (oldest === undefined) break;
                            this.#cache.delete(oldest);
                        }
                        this.#cache.set(key, {
                            expiresAt: nowSet + PORT_CACHE_TTL_MS,
                            entries: scanned,
                        });
                        return scanned;
                    })
                    .catch(() => [] as readonly ListeningPortEntry[])
                    .finally(() => {
                        if (this.#inFlight.get(key) === pending) this.#inFlight.delete(key);
                    });

                this.#inFlight.set(key, pending);
                entries = await pending;
            }
        }

        if (!rootPids) return entries;
        if (entries.length === 0) return [];
        const allowed = isLocal
            ? await expandDescendantPids(rootPids)
            : await expandRemoteDescendantPids(pool, target!, rootPids);
        return entries.filter((entry) => entry.pid !== undefined && allowed.has(entry.pid));
    }
}
