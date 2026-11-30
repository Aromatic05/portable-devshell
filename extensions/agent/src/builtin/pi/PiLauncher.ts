import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

import { AgentProviderRuntimePaths } from "../provider/AgentProviderRuntimePaths.js";
import { registerAgentProviderModuleResolver } from "../../provider/AgentProviderModuleResolver.js";
import {
    PI_PROVIDER_ID,
    PI_PROVIDER_VERSION,
    PI_SDK_ENTRYPOINT_ENV,
} from "../../provider/pi/runtime/Provider.js";
import {
    PI_BOOTSTRAP_VERSION,
    PiProviderInstaller,
    type PiProviderInstallation,
} from "../../provider/pi/install/ProviderInstaller.js";

interface PiProviderRegistryEntry {
    enabled?: unknown;
}

export interface InstalledPiRuntime {
    coreModuleRoot: string;
    devshellHome: string;
    extensionEntrypoint: string;
    installation: PiProviderInstallation;
    piEntrypoint: string;
}

export async function resolveInstalledPiRuntime(
    environment: NodeJS.ProcessEnv = process.env,
    homeDirectory = homedir(),
): Promise<InstalledPiRuntime> {
    const dataHome =
        environment.XDG_DATA_HOME ??
        (process.platform === "win32"
            ? (environment.LOCALAPPDATA ??
              resolve(homeDirectory, "AppData", "Local"))
            : resolve(homeDirectory, ".local", "share"));
    const installRoot =
        environment.PORTABLE_DEVSHELL_INSTALL_ROOT ??
        resolve(dataHome, "portable-devshell");
    const coreModuleRoot = resolve(installRoot, "current");
    await readFile(resolve(coreModuleRoot, "package.json"), "utf8").catch(
        (error) => {
            throw new Error(
                "The installed DevShell application root is unavailable.",
                { cause: error },
            );
        },
    );

    const devshellHome =
        environment.PORTABLE_DEVSHELL_HOME ??
        resolve(homeDirectory, ".devshell");
    const agentStateDirectory = resolve(
        devshellHome,
        "control",
        "extensions",
        "state",
        "agent",
    );
    const registry = await readAgentProviderRegistry(
        installRoot,
        agentStateDirectory,
    );
    const entry =
        registry !== undefined &&
        (registry.schemaVersion === 1 || registry.schemaVersion === 2)
            ? registry.providers?.[PI_PROVIDER_ID]
            : undefined;
    if (entry === undefined || entry.enabled !== true) {
        throw new Error(
            "The Pi Provider is not installed and enabled. Run devshell agent provider install pi or enable it first.",
        );
    }

    const runtime = new AgentProviderRuntimePaths({
        provider: PI_PROVIDER_ID,
        rootDirectory: agentStateDirectory,
        version: PI_PROVIDER_VERSION,
    });
    const installation = await new PiProviderInstaller({
        version: PI_BOOTSTRAP_VERSION,
    }).ensureInstalled(runtime);
    const piEntrypoint = await resolvePiCliEntrypoint(
        installation.packageRoot,
    );
    const source = fileURLToPath(import.meta.url);
    const extensionEntrypoint = resolve(
        dirname(source),
        source.endsWith(".ts")
            ? "../../provider/pi/adapt/index.ts"
            : "../../provider/pi/adapt/index.js",
    );
    await assertPlainFile(
        extensionEntrypoint,
        "Pi DevShell extension entrypoint",
    );
    return {
        coreModuleRoot,
        devshellHome,
        extensionEntrypoint,
        installation,
        piEntrypoint,
    };
}

export async function launchInstalledPi(
    argv: readonly string[] = process.argv.slice(2),
    environment: NodeJS.ProcessEnv = process.env,
    homeDirectory = homedir(),
): Promise<void> {
    const launchWorkspace = process.cwd();
    const runtime = await resolveInstalledPiRuntime(
        environment,
        homeDirectory,
    );
    environment.PORTABLE_DEVSHELL_PI_WORKSPACE = launchWorkspace;
    environment.PI_MANAGED_INSTALL_ROOT =
        runtime.installation.managedInstallRoot;
    environment[PI_SDK_ENTRYPOINT_ENV] = runtime.installation.entrypoint;

    registerAgentProviderModuleResolver(
        runtime.installation.moduleRoot,
        runtime.coreModuleRoot,
    );

    const forwarded = [...argv];
    if (
        environment.DEVSHELL_PI_BUILTIN_TOOLS !== "1" &&
        !forwarded.includes("--no-builtin-tools") &&
        !forwarded.includes("-nbt")
    ) {
        forwarded.unshift("--no-builtin-tools");
    }
    forwarded.unshift("--extension", runtime.extensionEntrypoint);
    process.argv = [
        process.argv[0] ?? process.execPath,
        runtime.piEntrypoint,
        ...forwarded,
    ];
    await import(pathToFileURL(runtime.piEntrypoint).href);
}

async function resolvePiCliEntrypoint(packageRoot: string): Promise<string> {
    const manifest = JSON.parse(
        await readFile(resolve(packageRoot, "package.json"), "utf8"),
    ) as {
        bin?: string | Record<string, unknown>;
    };
    const candidate =
        typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
    if (typeof candidate !== "string" || candidate.length === 0) {
        throw new Error(
            "Managed Pi runtime does not expose a pi CLI entrypoint.",
        );
    }
    const entrypoint = resolveContainedFile(
        packageRoot,
        candidate,
        "Pi CLI entrypoint",
    );
    await assertPlainFile(entrypoint, "Pi CLI entrypoint");
    return entrypoint;
}

function resolveContainedFile(
    root: string,
    candidate: string,
    label: string,
): string {
    if (isAbsolute(candidate)) {
        throw new Error(label + " must be relative to its package root.");
    }
    const absolute = resolve(root, candidate);
    const child = relative(root, absolute);
    if (
        child === "" ||
        child === ".." ||
        child.startsWith(
            ".." + (process.platform === "win32" ? "\\" : "/"),
        ) ||
        isAbsolute(child)
    ) {
        throw new Error(label + " escapes its package root.");
    }
    return absolute;
}

async function assertPlainFile(path: string, label: string): Promise<void> {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
        throw new Error(label + " must be a plain file.");
    }
}

interface PiProviderRegistrySnapshot {
    providers?: Record<string, PiProviderRegistryEntry>;
    schemaVersion?: unknown;
}

async function readAgentProviderRegistry(
    installRoot: string,
    agentStateDirectory: string,
): Promise<PiProviderRegistrySnapshot | undefined> {
    const databasePath = resolve(
        installRoot,
        "extension-data",
        "agent",
        "providers.sqlite3",
    );
    const fromDatabase = await readRegistryFromSqlite(databasePath);
    if (fromDatabase !== undefined) return fromDatabase;
    const legacyPath = resolve(agentStateDirectory, "providers.json");
    try {
        return JSON.parse(
            await readFile(legacyPath, "utf8"),
        ) as PiProviderRegistrySnapshot;
    } catch (error) {
        if (isMissingFile(error)) return undefined;
        throw error;
    }
}

async function readRegistryFromSqlite(
    databasePath: string,
): Promise<PiProviderRegistrySnapshot | undefined> {
    try {
        await assertPlainFile(databasePath, "Agent provider registry database");
    } catch (error) {
        if (isMissingFile(error)) return undefined;
        throw error;
    }
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
        const row = db
            .prepare("SELECT snapshot FROM provider_registry WHERE id = 1")
            .get() as { snapshot?: unknown } | undefined;
        if (typeof row?.snapshot !== "string") return undefined;
        return JSON.parse(row.snapshot) as PiProviderRegistrySnapshot;
    } finally {
        db.close();
    }
}

function isMissingFile(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === "ENOENT"
    );
}
