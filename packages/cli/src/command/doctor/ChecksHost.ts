import { spawnSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, lstat, opendir, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import type { ControlDiskConfigInspection } from "@portable-devshell/control";
import { ControlPathHome, ControlPathRuntime, type DoctorCheck } from "@portable-devshell/shared";

const MIN_NODE_VERSION = [24, 12, 0] as const;
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const ORPHAN_WORKER_DIR_PATTERN = /^devshell-worker-[0-9a-f]{16}$/u;
const DEFAULT_ORPHAN_MIN_AGE_MS = 60_000;

export interface HostCheckOptions {
    appVersion: string;
    fix: boolean;
    homeDirectory?: string;
    includeConfig: boolean;
    includeHost: boolean;
    nodeVersion?: string;
    tmpDirectory?: string;
    workerBinaryOverride?: string;
    xdgRuntimeDir?: string;
}

export interface HostCheckResult {
    checks: DoctorCheck[];
    diskConfig?: ControlDiskConfigInspection;
    workerBinaryPath?: string;
}

export async function runHostAndConfigChecks(options: HostCheckOptions): Promise<HostCheckResult> {
    const checks: DoctorCheck[] = [];
    let workerBinaryPath: string | undefined;
    let diskConfig: ControlDiskConfigInspection | undefined;

    if (options.includeHost) {
        checks.push(checkNodeVersion(options.nodeVersion ?? process.versions.node));

        const worker = await checkWorkerBinary(
            options.homeDirectory,
            options.appVersion,
            options.workerBinaryOverride,
        );
        checks.push(worker.check);
        workerBinaryPath = worker.binaryPath;

        checks.push(checkRuntimeDir(options.xdgRuntimeDir, options.homeDirectory));

        checks.push(await checkOrphanWorkerTmpDirs(options.tmpDirectory ?? tmpdir(), options.fix));
    }

    if (options.includeConfig) {
        const { inspectControlConfigOnDisk } = await import("@portable-devshell/control");
        diskConfig = await inspectControlConfigOnDisk({
            ...(options.homeDirectory === undefined
                ? {}
                : { homeDirectory: options.homeDirectory }),
        });
        checks.push(buildDiskConfigCheck(diskConfig));
    }

    return {
        checks,
        ...(diskConfig === undefined ? {} : { diskConfig }),
        ...(workerBinaryPath === undefined ? {} : { workerBinaryPath }),
    };
}

export function checkNodeVersion(rawVersion: string): DoctorCheck {
    const parsed = parseSemverTuple(rawVersion);
    const meetsMinimum = parsed !== undefined && compareSemverTuple(parsed, MIN_NODE_VERSION) >= 0;
    if (meetsMinimum) {
        return {
            detail: {
                current: rawVersion,
                minimum: MIN_NODE_VERSION.join("."),
            },
            id: "host.node_version",
            section: "host",
            severity: "pass",
            summary: `Node.js ${rawVersion} meets minimum requirement (>= ${MIN_NODE_VERSION.join(".")})`,
        };
    }
    return {
        detail: {
            current: rawVersion,
            minimum: MIN_NODE_VERSION.join("."),
        },
        hint: `Upgrade Node.js to >= ${MIN_NODE_VERSION.join(".")} (required by the Extension Database SQLite enforcement API).`,
        id: "host.node_version",
        section: "host",
        severity: "fail",
        summary: `Node.js ${rawVersion} is below minimum required version ${MIN_NODE_VERSION.join(".")}`,
    };
}

export async function resolveWorkerBinaryPath(
    homeDirectory?: string,
    override?: string,
): Promise<string | undefined> {
    const candidates: string[] = [];
    const envBin = override ?? process.env.DEVSHELL_WORKER_BIN;
    if (envBin !== undefined && envBin.trim().length > 0) {
        candidates.push(envBin.trim());
    }
    const exeName = process.platform === "win32" ? "devshell-worker.exe" : "devshell-worker";
    const configuredDevshellHome =
        homeDirectory === undefined &&
        process.env.PORTABLE_DEVSHELL_HOME !== undefined &&
        process.env.PORTABLE_DEVSHELL_HOME.length > 0
            ? process.env.PORTABLE_DEVSHELL_HOME
            : join(homeDirectory ?? homedir(), ".devshell");
    candidates.push(join(configuredDevshellHome, "bin", exeName));

    const pathVar = process.env.PATH ?? "";
    for (const dir of pathVar.split(delimiter)) {
        if (dir.length > 0) candidates.push(join(dir, exeName));
    }

    for (const candidate of candidates) {
        if (await isExecutableFile(candidate)) return candidate;
    }
    return undefined;
}

async function checkWorkerBinary(
    homeDirectory: string | undefined,
    appVersion: string,
    override?: string,
): Promise<{ binaryPath?: string; check: DoctorCheck }> {
    const binaryPath = await resolveWorkerBinaryPath(homeDirectory, override);
    if (binaryPath === undefined) {
        return {
            check: {
                hint: "Install devshell-worker via the release installer or run `pnpm build:worker` when developing from source.",
                id: "host.worker_binary",
                section: "host",
                severity: "fail",
                summary: "devshell-worker binary was not found in ~/.devshell/bin or PATH",
            },
        };
    }

    const probe = spawnSync(binaryPath, ["--version"], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
    });
    if (probe.error !== undefined || probe.status !== 0) {
        return {
            binaryPath,
            check: {
                detail: { path: binaryPath },
                hint: `Verify permissions and binary architecture for ${binaryPath}.`,
                id: "host.worker_binary",
                section: "host",
                severity: "fail",
                summary: `devshell-worker at ${binaryPath} failed to execute (--version)`,
            },
        };
    }

    const output = probe.stdout.trim();
    const versionMatch = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u.exec(output);
    const workerVersion = versionMatch?.[1];
    if (workerVersion !== undefined && appVersion !== "0.0.0" && workerVersion !== appVersion) {
        return {
            binaryPath,
            check: {
                detail: {
                    appVersion,
                    path: binaryPath,
                    workerVersion,
                },
                hint: "Run `devshell update` or rebuild the worker binary (`pnpm build:worker`) to align versions.",
                id: "host.worker_binary",
                section: "host",
                severity: "warn",
                summary: `devshell-worker version ${workerVersion} differs from CLI version ${appVersion}`,
            },
        };
    }

    return {
        binaryPath,
        check: {
            detail: {
                path: binaryPath,
                ...(workerVersion === undefined ? {} : { workerVersion }),
            },
            id: "host.worker_binary",
            section: "host",
            severity: "pass",
            summary: `devshell-worker ready (${workerVersion ?? "unknown version"}) at ${binaryPath}`,
        },
    };
}

export async function checkStaleControlSocket(
    xdgRuntimeDir: string | undefined,
    fix: boolean,
): Promise<DoctorCheck | undefined> {
    if (process.platform === "win32") return undefined;
    const socketPath = new ControlPathRuntime(xdgRuntimeDir).socketFile;
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (!(await isOwnedSocketFile(socketPath, currentUid))) return undefined;
    if ((await probeUnixSocket(socketPath)) !== "stale") return undefined;

    if (fix) {
        try {
            if (
                (await isOwnedSocketFile(socketPath, currentUid)) &&
                (await probeUnixSocket(socketPath)) === "stale"
            ) {
                await rm(socketPath, { force: true });
                return {
                    detail: { removed: true, socketPath },
                    fixable: true,
                    fixed: true,
                    id: "control.stale_socket",
                    section: "control",
                    severity: "pass",
                    summary: `Removed stale Control socket: ${socketPath}`,
                };
            }
            return undefined;
        } catch {
            // Fall through to report remaining stale socket.
        }
    }

    return {
        detail: { socketPath },
        fixable: true,
        hint: "Run `devshell doctor --fix` or `devshell start` to clear the stale Control socket.",
        id: "control.stale_socket",
        section: "control",
        severity: "warn",
        summary: `Stale Control socket present while daemon is offline: ${socketPath}`,
    };
}

async function isOwnedSocketFile(
    socketPath: string,
    currentUid: number | undefined,
): Promise<boolean> {
    try {
        const info = await lstat(socketPath);
        return info.isSocket() && (currentUid === undefined || info.uid === currentUid);
    } catch {
        return false;
    }
}

function probeUnixSocket(
    socketPath: string,
    timeoutMs = 500,
): Promise<"live" | "missing" | "other" | "stale"> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (outcome: "live" | "missing" | "other" | "stale") => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve(outcome);
        };
        const socket = createConnection(socketPath);
        socket.setTimeout(timeoutMs, () => finish("other"));
        socket.once("connect", () => finish("live"));
        socket.once("error", (error: NodeJS.ErrnoException) => {
            if (error.code === "ECONNREFUSED") finish("stale");
            else if (error.code === "ENOENT") finish("missing");
            else finish("other");
        });
    });
}

function checkRuntimeDir(
    xdgRuntimeDir: string | undefined,
    homeDirectory: string | undefined,
): DoctorCheck {
    const runtime = new ControlPathRuntime(xdgRuntimeDir);
    const socketPath = runtime.socketFile;
    if (process.platform === "win32") {
        return {
            detail: { socketPath },
            id: "host.runtime_dir",
            section: "host",
            severity: "pass",
            summary: `Control IPC pipe configured (${socketPath})`,
        };
    }

    const byteLength = Buffer.byteLength(socketPath, "utf8");
    const home = new ControlPathHome(homeDirectory);
    if (byteLength > MAX_UNIX_SOCKET_PATH_BYTES) {
        return {
            detail: {
                byteLength,
                controlHome: home.controlHomeDir,
                maxBytes: MAX_UNIX_SOCKET_PATH_BYTES,
                socketPath,
            },
            hint: "Set XDG_RUNTIME_DIR to a shorter directory path (e.g. /run/user/<uid>) so Unix sockets do not fall back to /tmp.",
            id: "host.runtime_dir",
            section: "host",
            severity: "warn",
            summary: `Control socket path is ${byteLength} bytes (exceeds ${MAX_UNIX_SOCKET_PATH_BYTES}-byte Unix socket limit)`,
        };
    }

    return {
        detail: {
            byteLength,
            controlHome: home.controlHomeDir,
            socketPath,
        },
        id: "host.runtime_dir",
        section: "host",
        severity: "pass",
        summary: `Runtime socket path valid (${byteLength} bytes): ${socketPath}`,
    };
}

export async function checkOrphanWorkerTmpDirs(
    tmpRoot: string,
    fix: boolean,
    minAgeMs = DEFAULT_ORPHAN_MIN_AGE_MS,
): Promise<DoctorCheck> {
    const MAX_ORPHAN_BATCH = 500;
    const orphans: string[] = [];
    let totalOrphans = 0;
    const now = Date.now();
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    try {
        const root = await opendir(tmpRoot, { bufferSize: 128 });
        for await (const { name } of root) {
            if (!ORPHAN_WORKER_DIR_PATTERN.test(name)) continue;
            const fullPath = join(tmpRoot, name);
            try {
                const info = await lstat(fullPath);
                if (info.isSymbolicLink() || !info.isDirectory()) continue;
                if (currentUid !== undefined && info.uid !== currentUid) continue;
                if (minAgeMs > 0 && now - info.mtimeMs < minAgeMs) continue;
                if (!(await hasWorkerSocket(fullPath))) {
                    totalOrphans += 1;
                    if (orphans.length < MAX_ORPHAN_BATCH) {
                        orphans.push(fullPath);
                    }
                }
            } catch {
                // Ignore transient entries deleted concurrently.
            }
        }
    } catch {
        return {
            id: "host.orphan_tmp",
            section: "host",
            severity: "skip",
            summary: `Could not inspect temporary directory ${tmpRoot}`,
        };
    }

    if (totalOrphans === 0) {
        return {
            detail: { orphanCount: 0, tmpRoot },
            id: "host.orphan_tmp",
            section: "host",
            severity: "pass",
            summary: "No orphaned devshell-worker temporary directories found",
        };
    }

    if (fix) {
        let removed = 0;
        for (const dir of orphans) {
            try {
                // Re-verify immediately before removal to mitigate scan-to-delete TOCTOU.
                const info = await lstat(dir);
                if (info.isSymbolicLink() || !info.isDirectory()) continue;
                if (currentUid !== undefined && info.uid !== currentUid) continue;
                if (minAgeMs > 0 && Date.now() - info.mtimeMs < minAgeMs) continue;
                if (await hasWorkerSocket(dir)) continue;
                await rm(dir, { force: true, recursive: true });
                removed += 1;
            } catch {
                // Keep going if a directory cannot be removed.
            }
        }
        return {
            detail: { orphanCount: totalOrphans, removed, tmpRoot },
            fixable: true,
            fixed: removed > 0,
            id: "host.orphan_tmp",
            section: "host",
            severity: removed === totalOrphans ? "pass" : "warn",
            summary: `Removed ${removed}/${totalOrphans} orphaned devshell-worker temporary director${totalOrphans === 1 ? "y" : "ies"}`,
        };
    }

    return {
        detail: { orphanCount: totalOrphans, tmpRoot },
        fixable: true,
        hint: "Run `devshell doctor --fix` to safely remove orphaned directories without active sockets.",
        id: "host.orphan_tmp",
        section: "host",
        severity: "warn",
        summary: `Found ${totalOrphans} orphaned devshell-worker temporary director${totalOrphans === 1 ? "y" : "ies"} in ${tmpRoot}`,
    };
}

async function hasWorkerSocket(path: string): Promise<boolean> {
    const dir = await opendir(path);
    // The async iterator closes the handle even when we stop on the first socket name.
    for await (const { name } of dir) {
        if (name.endsWith(".sock")) return true;
    }
    return false;
}

function buildDiskConfigCheck(inspection: ControlDiskConfigInspection): DoctorCheck {
    if (!inspection.exists) {
        return {
            detail: {
                configFile: inspection.configFile,
                exists: false,
            },
            hint: "Run `devshell init` to initialize a default local DevShell configuration.",
            id: "config.disk_validation",
            section: "config",
            severity: "warn",
            summary: `No configuration file found at ${inspection.configFile}`,
        };
    }

    if (!inspection.valid) {
        return {
            detail: {
                configFile: inspection.configFile,
                ...(inspection.error?.code === undefined
                    ? {}
                    : { errorCode: inspection.error.code }),
            },
            hint: `Fix syntax or schema errors in ${inspection.configFile} or ${inspection.instancesDir}, then re-run \`devshell doctor --section config\`.`,
            id: "config.disk_validation",
            section: "config",
            severity: "fail",
            summary: `Configuration validation failed: ${inspection.error?.message ?? "unknown error"}`,
        };
    }

    const config = inspection.config;
    const networkMode = config?.network?.mode ?? "legacy";
    return {
        detail: {
            configFile: inspection.configFile,
            instanceCount: config?.instances.length ?? 0,
            mcpEnabled: config?.mcp.enabled ?? false,
            networkMode,
        },
        id: "config.disk_validation",
        section: "config",
        severity: "pass",
        summary: `Configuration valid (${config?.instances.length ?? 0} instance(s), network=${networkMode}, mcp=${config?.mcp.enabled ? "enabled" : "disabled"})`,
    };
}

async function isExecutableFile(filePath: string): Promise<boolean> {
    try {
        const info = await stat(filePath);
        if (!info.isFile()) return false;
        await access(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
        return true;
    } catch {
        return false;
    }
}

function parseSemverTuple(value: string): readonly [number, number, number] | undefined {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(value.trim());
    if (match === null) return undefined;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemverTuple(
    left: readonly [number, number, number],
    right: readonly [number, number, number],
): number {
    for (let index = 0; index < 3; index += 1) {
        if (left[index]! !== right[index]!) {
            return left[index]! - right[index]!;
        }
    }
    return 0;
}
