import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const SYSTEMD_SCOPE_ENV = "DEVSHELL_SYSTEMD_SCOPE";

const DEFAULT_SLICE = "background.slice";
const DEFAULT_BUSCTL_TIMEOUT_MS = 2_000;
const DEFAULT_SETTLE_TIMEOUT_MS = 250;
const SETTLE_POLL_INTERVAL_MS = 5;
const DISABLED_VALUES = new Set(["0", "false", "no", "off"]);

export interface SystemdScopeIsolationOptions {
    description: string;
    env?: NodeJS.ProcessEnv;
    hasUserBus?: (env: NodeJS.ProcessEnv) => boolean;
    now?: () => number;
    optOutValue?: string;
    platform?: NodeJS.Platform;
    readCgroup?: (pid: number) => string | undefined;
    settleTimeoutMs?: number;
    sleepMs?: (ms: number) => void;
    slice?: string;
    spawnSync?: (
        command: string,
        args: readonly string[],
        options: {
            env?: NodeJS.ProcessEnv;
            stdio: "ignore";
            timeout: number;
        },
    ) => Pick<SpawnSyncReturns<Buffer>, "error" | "status">;
    systemdBooted?: () => boolean;
    timeoutMs?: number;
    unitPrefix: string;
    unitSuffix?: string;
}

export function isSystemdScopeDisabled(value: string | undefined): boolean {
    if (value === undefined) return false;
    return DISABLED_VALUES.has(value.trim().toLowerCase());
}

export function formatSystemdScopeUnitName(
    unitPrefix: string,
    pid: number,
    suffix: string,
): string {
    const sanitizedPrefix =
        unitPrefix
            .replace(/[^A-Za-z0-9._-]+/gu, "-")
            .replace(/^-+|-+$/gu, "")
            .slice(0, 120) || "portable-devshell";
    const sanitizedSuffix =
        suffix.replace(/[^A-Za-z0-9]+/gu, "").slice(0, 16) || "0";
    return `${sanitizedPrefix}-${pid}-${sanitizedSuffix}.scope`;
}

/**
 * Best-effort move of a detached daemon process into its own transient
 * systemd user `.scope` unit on Linux so stopping the caller's `.scope`
 * (e.g. a terminal or agent session scope) does not SIGTERM the daemon.
 */
export function isolateProcessInSystemdScope(
    pid: number,
    options: SystemdScopeIsolationOptions,
): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    const platform = options.platform ?? process.platform;
    if (platform !== "linux") return false;

    const env = options.env ?? process.env;
    const optOut = options.optOutValue ?? env[SYSTEMD_SCOPE_ENV];
    if (isSystemdScopeDisabled(optOut)) return false;

    const systemdBooted =
        options.systemdBooted ?? (() => existsSync("/run/systemd/system"));
    if (!systemdBooted()) return false;

    const hasUserBus = options.hasUserBus ?? defaultHasUserBus;
    if (!hasUserBus(env)) return false;

    const unitName = formatSystemdScopeUnitName(
        options.unitPrefix,
        pid,
        options.unitSuffix ?? randomBytes(4).toString("hex"),
    );
    const slice = options.slice ?? DEFAULT_SLICE;
    const timeoutMs = options.timeoutMs ?? DEFAULT_BUSCTL_TIMEOUT_MS;
    const runSync = options.spawnSync ?? spawnSync;

    let result: Pick<SpawnSyncReturns<Buffer>, "error" | "status">;
    try {
        result = runSync(
            "busctl",
            [
                "--user",
                "call",
                "org.freedesktop.systemd1",
                "/org/freedesktop/systemd1",
                "org.freedesktop.systemd1.Manager",
                "StartTransientUnit",
                "ssa(sv)a(sa(sv))",
                unitName,
                "fail",
                "4",
                "Description",
                "s",
                options.description,
                "PIDs",
                "au",
                "1",
                String(pid),
                "CollectMode",
                "s",
                "inactive-or-failed",
                "Slice",
                "s",
                slice,
                "0",
            ],
            {
                env,
                stdio: "ignore",
                timeout: timeoutMs,
            },
        );
    } catch {
        return false;
    }

    if (result.error !== undefined || result.status !== 0) {
        return false;
    }

    const readCgroup = options.readCgroup ?? defaultReadCgroup;
    const now = options.now ?? Date.now;
    const sleep = options.sleepMs ?? defaultSleepMs;
    const settleTimeoutMs =
        options.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
    const deadline = now() + settleTimeoutMs;
    while (true) {
        const cgroup = readCgroup(pid);
        if (cgroup === undefined) return false;
        if (cgroup.split(/[/\n]/u).includes(unitName)) return true;
        const remaining = deadline - now();
        if (remaining <= 0) return false;
        sleep(Math.min(SETTLE_POLL_INTERVAL_MS, remaining));
    }
}

function defaultHasUserBus(env: NodeJS.ProcessEnv): boolean {
    if (
        typeof env.DBUS_SESSION_BUS_ADDRESS === "string" &&
        env.DBUS_SESSION_BUS_ADDRESS.trim().length > 0
    ) {
        return true;
    }
    if (
        typeof env.XDG_RUNTIME_DIR === "string" &&
        env.XDG_RUNTIME_DIR.length > 0
    ) {
        return existsSync(join(env.XDG_RUNTIME_DIR, "bus"));
    }
    return false;
}

function defaultReadCgroup(pid: number): string | undefined {
    try {
        return readFileSync(`/proc/${pid}/cgroup`, "utf8");
    } catch {
        return undefined;
    }
}

// Shared modules are also imported by the Web bundle, where SharedArrayBuffer
// is unavailable on non-secure origins. Only the Node scope polling path needs it.
let sleepArray: Int32Array<SharedArrayBuffer> | undefined;

function defaultSleepMs(ms: number): void {
    if (ms <= 0) return;
    sleepArray ??= new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(sleepArray, 0, 0, ms);
}
