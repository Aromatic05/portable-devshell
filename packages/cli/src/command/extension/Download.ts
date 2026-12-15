import { execFile } from "node:child_process";
import {
    chmod,
    copyFile,
    mkdir,
    mkdtemp,
    readFile,
    rm,
    writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface BrowserRuntimeManifest {
    readonly helperFiles: readonly string[];
    readonly playwrightCliVersion: string;
    readonly playwrightCoreVersion: string;
}

export function resolveInstalledExtensionCodeDirectory(
    extensionId: string,
    generation: string,
    options: {
        env?: NodeJS.ProcessEnv;
        homeDirectory?: string;
        platform?: NodeJS.Platform;
    } = {},
): string {
    const env = options.env ?? process.env;
    const home = options.homeDirectory ?? homedir();
    const platform = options.platform ?? process.platform;
    const dataHome =
        env.XDG_DATA_HOME ??
        (platform === "win32"
            ? (env.LOCALAPPDATA ?? join(home, "AppData", "Local"))
            : join(home, ".local", "share"));
    return join(
        dataHome,
        "portable-devshell",
        "extensions",
        extensionId,
        generation,
    );
}

export interface PrepareBrowserRuntimeOptions {
    readonly env?: NodeJS.ProcessEnv;
    readonly extensionCodeDirectory: string;
    readonly nodeExecutable?: string;
    readonly platform?: NodeJS.Platform;
    readonly runCommand?: (
        command: string,
        args: readonly string[],
        options: { cwd: string; env?: NodeJS.ProcessEnv; timeout: number },
    ) => Promise<void>;
}

async function defaultRunCommand(
    command: string,
    args: readonly string[],
    options: { cwd: string; env?: NodeJS.ProcessEnv; timeout: number },
): Promise<void> {
    await execFileAsync(command, [...args], {
        cwd: options.cwd,
        env: options.env ?? process.env,
        maxBuffer: 16 * 1024 * 1024,
        timeout: options.timeout,
        windowsHide: true,
    });
}

async function normalizePlaywrightScreencast(
    root: string,
    expectedCoreVersion: string,
): Promise<void> {
    const core = join(root, "node_modules", "playwright-core");
    const manifest = JSON.parse(
        await readFile(join(core, "package.json"), "utf8"),
    ) as { version?: string };
    if (manifest.version !== expectedCoreVersion) {
        throw new Error(
            `Playwright core version mismatch (${String(manifest.version)} !== ${expectedCoreVersion}); review screencast compatibility before preparing runtime.`,
        );
    }
    const coreBundlePath = join(core, "lib", "coreBundle.js");
    const content = await readFile(coreBundlePath, "utf8");
    const before =
        "viewportWidth: payload.metadata.deviceWidth,\n          viewportHeight: payload.metadata.deviceHeight";
    const after =
        "viewportWidth: Math.round(payload.metadata.deviceWidth),\n          viewportHeight: Math.round(payload.metadata.deviceHeight)";
    if (content.includes(after) && !content.includes(before)) return;
    if (content.split(before).length !== 2 || content.includes(after)) {
        throw new Error("Unexpected Playwright screencast implementation.");
    }
    await writeFile(coreBundlePath, content.replace(before, after), "utf8");
}

export async function prepareBrowserRuntimeStage(
    options: PrepareBrowserRuntimeOptions,
): Promise<{
    readonly cleanup: () => Promise<void>;
    readonly playwrightCliVersion: string;
    readonly runtimeDirectory: string;
}> {
    const manifestPath = join(
        options.extensionCodeDirectory,
        "runtime",
        "manifest.json",
    );
    let manifest: BrowserRuntimeManifest;
    try {
        manifest = JSON.parse(
            await readFile(manifestPath, "utf8"),
        ) as BrowserRuntimeManifest;
    } catch (error) {
        throw new Error(
            `Installed browser extension at ${options.extensionCodeDirectory} does not include runtime helper templates. Update the browser extension first.`,
            { cause: error },
        );
    }

    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    const nodeExec = options.nodeExecutable ?? process.execPath;
    const runCommand = options.runCommand ?? defaultRunCommand;

    const stagingRoot = await mkdtemp(
        join(tmpdir(), "devshell-browser-runtime-"),
    );
    const runtimeDir = join(stagingRoot, "runtime");
    const cleanup = async () => {
        await rm(stagingRoot, { force: true, recursive: true }).catch(
            () => undefined,
        );
    };

    try {
        const executable = platform === "win32" ? "bin/node.exe" : "bin/node";
        await mkdir(join(runtimeDir, "bin"), { recursive: true });
        await copyFile(nodeExec, join(runtimeDir, executable));
        await chmod(join(runtimeDir, executable), 0o755);
        await writeFile(
            join(runtimeDir, "package.json"),
            JSON.stringify({ private: true, type: "module" }),
            "utf8",
        );

        const npmArgs = [
            "install",
            "--omit=dev",
            "--ignore-scripts",
            "--no-bin-links",
            "--no-audit",
            "--no-fund",
            "--save-exact",
            `@playwright/cli@${manifest.playwrightCliVersion}`,
        ];
        try {
            if (platform === "win32") {
                await runCommand(
                    env.ComSpec ?? "cmd.exe",
                    ["/d", "/c", "npm", ...npmArgs],
                    { cwd: runtimeDir, env, timeout: 240_000 },
                );
            } else {
                await runCommand("npm", npmArgs, {
                    cwd: runtimeDir,
                    env,
                    timeout: 240_000,
                });
            }
        } catch (error) {
            if (
                typeof error === "object" &&
                error !== null &&
                "code" in error &&
                (error as NodeJS.ErrnoException).code === "ENOENT"
            ) {
                throw new Error(
                    "npm is required on PATH to prepare the Browser runtime on demand. Install Node.js/npm or import a pre-built runtime with `devshell browser runtime install <dir-or-tar.gz>`.",
                    { cause: error },
                );
            }
            throw error;
        }

        await runCommand(
            join(runtimeDir, executable),
            [
                join(runtimeDir, "node_modules", "playwright", "cli.js"),
                "install",
                "chromium",
                "--only-shell",
            ],
            {
                cwd: runtimeDir,
                env: {
                    ...env,
                    PLAYWRIGHT_BROWSERS_PATH: join(runtimeDir, "browsers"),
                },
                timeout: 300_000,
            },
        );

        await normalizePlaywrightScreencast(
            runtimeDir,
            manifest.playwrightCoreVersion,
        );
        for (const file of manifest.helperFiles) {
            await copyFile(
                join(options.extensionCodeDirectory, "runtime", file),
                join(runtimeDir, file),
            );
        }
        await copyFile(
            join(options.extensionCodeDirectory, "Wire.js"),
            join(runtimeDir, "Wire.js"),
        );
        await writeFile(
            join(runtimeDir, "runtime.json"),
            `${JSON.stringify(
                {
                    architecture: process.arch,
                    executable,
                    platform,
                    playwrightCli: manifest.playwrightCliVersion,
                },
                null,
                4,
            )}\n`,
            "utf8",
        );

        return {
            cleanup,
            playwrightCliVersion: manifest.playwrightCliVersion,
            runtimeDirectory: runtimeDir,
        };
    } catch (error) {
        await cleanup();
        throw error;
    }
}
