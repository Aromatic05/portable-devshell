import { createHash } from "node:crypto";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";

const runtimeDirectoryName = "portable-devshell";
const windowsPipePrefix = "\\\\.\\pipe\\portable-devshell-control-";
const conservativeUnixSocketPathBytes = 100;

export class ControlPathHome {
    readonly controlHomeDir: string;
    readonly artifactsDir: string;
    readonly configFile: string;
    readonly contextsFile: string;
    readonly messagePreferencesFile: string;
    readonly lifecycleCleanupFile: string;
    readonly toolProvenanceFile: string;
    readonly mcpAppLeasesFile: string;
    readonly environmentsDir: string;
    readonly instancesDir: string;
    readonly oauthDir: string;
    readonly reverseDir: string;

    constructor(
        homeDirectory?: string,
        environment: NodeJS.ProcessEnv = process.env,
    ) {
        const configured = environment.PORTABLE_DEVSHELL_HOME;
        const devshellHome =
            homeDirectory === undefined &&
            configured !== undefined &&
            configured.length > 0
                ? configured
                : join(homeDirectory ?? homedir(), ".devshell");
        this.controlHomeDir = join(devshellHome, "control");
        this.artifactsDir = join(this.controlHomeDir, "artifacts");
        this.configFile = join(this.controlHomeDir, "config.toml");
        this.contextsFile = join(this.controlHomeDir, "contexts.json");
        this.messagePreferencesFile = join(
            this.controlHomeDir,
            "message-preferences.json",
        );
        this.lifecycleCleanupFile = join(
            this.controlHomeDir,
            "lifecycle-cleanup.json",
        );
        this.toolProvenanceFile = join(
            this.controlHomeDir,
            "tool-call-provenance.jsonl",
        );
        this.mcpAppLeasesFile = join(
            this.controlHomeDir,
            "workspace-app-leases.json",
        );
        this.environmentsDir = join(this.controlHomeDir, "environments");
        this.instancesDir = join(this.controlHomeDir, "instances");
        this.oauthDir = join(this.controlHomeDir, "oauth");
        this.reverseDir = join(this.controlHomeDir, "reverse");
    }

    instanceConfigFile(name: string): string {
        return join(this.instancesDir, `${name}.toml`);
    }

    reverseCredentialFile(name: string): string {
        return join(this.reverseDir, `${name}.json`);
    }

    environmentFile(key: string): string {
        return join(this.environmentsDir, `${key}.toml`);
    }
}

export function normalizeWorkspaceEnvKeyPath(workspace: string): string {
    const trimmed = workspace.trim();
    if (trimmed === "/") return "/";
    if (/^[A-Za-z]:[\\/]*$/u.test(trimmed)) {
        return `${trimmed[0]!.toUpperCase()}:\\`;
    }
    if (/^[A-Za-z]:[\\/]/u.test(trimmed)) {
        const normalized = trimmed.replaceAll("/", "\\").replace(/\\+$/u, "");
        return `${normalized[0]!.toUpperCase()}${normalized.slice(1)}`;
    }
    return trimmed.replace(/\/+$/u, "") || "/";
}

export function hashWorkspaceEnvKey(instance: string, workspace: string): string {
    return createHash("sha256")
        .update(`${instance}\0${normalizeWorkspaceEnvKeyPath(workspace)}`)
        .digest("hex");
}

export class ControlPathRuntime {
    readonly runtimeDir: string;
    readonly socketFile: string;

    constructor(
        xdgRuntimeDir: string | undefined = undefined,
        platform = process.platform,
        environment: NodeJS.ProcessEnv = process.env,
    ) {
        this.runtimeDir = resolveControlRuntimeDirectory(
            xdgRuntimeDir,
            platform,
            environment,
        );
        this.socketFile = resolveControlSocketPath(
            xdgRuntimeDir,
            platform,
            environment,
        );
    }
}

export interface ControlSocketFilePort {
    readonly path: string;
    readonly runtimeDir: string;
    ensureRuntimeDir(): Promise<void>;
    remove(): Promise<void>;
}

export class ControlSocketFile implements ControlSocketFilePort {
    readonly runtimeDir: string;
    readonly path: string;
    readonly #platform: string;

    constructor(
        xdgRuntimeDir: string | undefined = undefined,
        platform = process.platform,
        environment: NodeJS.ProcessEnv = process.env,
    ) {
        const paths = new ControlPathRuntime(
            xdgRuntimeDir,
            platform,
            environment,
        );
        this.runtimeDir = paths.runtimeDir;
        this.path = paths.socketFile;
        this.#platform = platform;
    }

    async ensureRuntimeDir(): Promise<void> {
        await mkdir(this.runtimeDir, {
            ...(this.#platform === "win32" ? {} : { mode: 0o700 }),
            recursive: true,
        });
        if (this.#platform !== "win32") {
            await chmod(this.runtimeDir, 0o700);
        }
    }

    async remove(): Promise<void> {
        await removeControlIpcEndpoint(this.path);
    }
}

export function resolveControlRuntimeDirectory(
    xdgRuntimeDir: string | undefined = undefined,
    platform = process.platform,
    environment: NodeJS.ProcessEnv = process.env,
): string {
    if (platform === "win32") {
        const base =
            xdgRuntimeDir ??
            environment.LOCALAPPDATA ??
            environment.TEMP ??
            environment.TMP ??
            tmpdir();
        return win32.join(base, runtimeDirectoryName, "runtime");
    }
    const explicit = xdgRuntimeDir ?? environment.XDG_RUNTIME_DIR;
    const candidate =
        explicit !== undefined && explicit.length > 0
            ? posix.join(explicit, runtimeDirectoryName)
            : posix.join(
                  process.platform === "win32" ? "/tmp" : tmpdir(),
                  `${runtimeDirectoryName}-${resolveUnixUserIdentity(environment)}`,
              );
    if (
        Buffer.byteLength(posix.join(candidate, "control.sock"), "utf8") <=
        conservativeUnixSocketPathBytes
    ) {
        return candidate;
    }
    return shortUnixRuntimeDirectory(candidate, environment);
}

export function resolveControlSocketPath(
    xdgRuntimeDir: string | undefined = undefined,
    platform = process.platform,
    environment: NodeJS.ProcessEnv = process.env,
): string {
    return platform === "win32"
        ? `${windowsPipePrefix}${normalizeIdentity(environment.USERNAME ?? environment.USER ?? "user")}`
        : posix.join(
              resolveControlRuntimeDirectory(
                  xdgRuntimeDir,
                  platform,
                  environment,
              ),
              "control.sock",
          );
}

export function isWindowsNamedPipePath(path: string): boolean {
    return path.startsWith("\\\\.\\pipe\\");
}

export async function removeControlIpcEndpoint(
    path: string,
    unlinkFunction: (path: string) => Promise<unknown> = unlink,
): Promise<void> {
    if (!isWindowsNamedPipePath(path)) {
        try {
            await unlinkFunction(path);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            throw error;
        }
    }
}

function shortUnixRuntimeDirectory(
    candidate: string,
    environment: NodeJS.ProcessEnv,
): string {
    const identity = resolveUnixUserIdentity(environment);
    const digest = createHash("sha256")
        .update(`${identity}\0${candidate}`)
        .digest("hex")
        .slice(0, 16);
    const base =
        typeof environment.TMPDIR === "string" && environment.TMPDIR.length > 0
            ? environment.TMPDIR
            : "/tmp";
    return posix.join(
        base,
        `pds-control-${normalizeIdentity(identity).slice(0, 16)}-${digest}`,
    );
}

function resolveUnixUserIdentity(environment: NodeJS.ProcessEnv): string {
    return typeof process.getuid === "function"
        ? String(process.getuid())
        : normalizeIdentity(environment.USER ?? environment.USERNAME ?? "user");
}

function normalizeIdentity(value: string): string {
    const normalized = value.replaceAll(/[^A-Za-z0-9._-]/gu, "-");
    return normalized.length === 0 ? "user" : normalized;
}
