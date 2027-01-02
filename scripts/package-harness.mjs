import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
    cp,
    lstat,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    stat,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolvePnpmCommand } from "./PnpmCommand.mjs";
import { sha256File } from "./sha256-file.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const harnessRoot = resolve(repoRoot, "extensions/harness");

const BUILD_SEQUENCE = [
    "@portable-devshell/shared",
    "@portable-devshell/extension",
    "@portable-devshell/harness-contracts",
    "@portable-devshell/harness-bot",
    "@portable-devshell/harness-driver-core",
    "@portable-devshell/harness-driver-native",
    "@portable-devshell/harness-driver-claude",
    "@portable-devshell/harness-driver-codex",
    "@portable-devshell/harness-driver-agy",
    "@portable-devshell/harness-driver-opencode",
    "@portable-devshell/harness-driver-pi",
    "@portable-devshell/harness-bridge-devshell",
    "@portable-devshell/harness-client-runtime",
    "@portable-devshell/harness-daemon",
    "@portable-devshell/harness-web",
    "@portable-devshell/harness-extension",
];

function buildWorkspacePackage(packageName) {
    const pnpm = resolvePnpmCommand();
    const result = spawnSync(pnpm.command, [...pnpm.args, "--filter", packageName, "build"], {
        cwd: repoRoot,
        env: process.env,
        stdio: "inherit",
    });
    if (result.error !== undefined || result.status !== 0) {
        throw new Error(
            `Building ${packageName} failed with exit code ${result.status ?? "unknown"}.`,
            { cause: result.error },
        );
    }
}

function bundleDaemonCli(entryFile, outfile) {
    const pnpm = resolvePnpmCommand();
    const banner =
        'import { createRequire as __harnessCreateRequire } from "node:module"; const require = __harnessCreateRequire(import.meta.url);';
    const result = spawnSync(
        pnpm.command,
        [
            ...pnpm.args,
            "--filter",
            "@portable-devshell/extension",
            "exec",
            "esbuild",
            entryFile,
            "--bundle",
            "--platform=node",
            "--target=node24",
            "--format=esm",
            "--external:node:*",
            "--external:bufferutil",
            "--external:utf-8-validate",
            `--banner:js=${banner}`,
            `--outfile=${outfile}`,
        ],
        {
            cwd: repoRoot,
            env: process.env,
            stdio: "inherit",
        },
    );
    if (result.error !== undefined || result.status !== 0) {
        throw new Error(
            `Bundling harness daemon CLI failed with exit code ${result.status ?? "unknown"}.`,
            { cause: result.error },
        );
    }
}

async function stripBuildMetadata(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = join(directory, entry.name);
        if (entry.isDirectory()) {
            await stripBuildMetadata(fullPath);
            continue;
        }
        if (
            entry.name === ".tsbuildinfo" ||
            entry.name.endsWith(".d.ts") ||
            entry.name.endsWith(".d.ts.map") ||
            entry.name.endsWith(".js.map")
        ) {
            await rm(fullPath, { force: true });
        }
    }
}

async function assertNoSymbolicLinks(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = join(directory, entry.name);
        const metadata = await lstat(fullPath);
        if (metadata.isSymbolicLink()) {
            throw new Error(`Packaged harness must not contain symbolic links: ${fullPath}`);
        }
        if (metadata.isDirectory()) {
            if (entry.name === "node_modules") {
                throw new Error(
                    `Packaged harness must not contain private node_modules: ${fullPath}`,
                );
            }
            await assertNoSymbolicLinks(fullPath);
        }
    }
}

function killProcessTree(child, signal) {
    if (child.pid === undefined) return;
    if (process.platform !== "win32") {
        try {
            process.kill(-child.pid, signal);
            return;
        } catch {
            // Fall back to direct child kill if the process group already exited.
        }
    }
    try {
        child.kill(signal);
    } catch {
        // Child already exited.
    }
}

async function terminateChildProcess(child) {
    if (child.exitCode !== null || child.signalCode !== null) {
        return;
    }
    await new Promise((resolveExit) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(sigkillTimer);
            clearTimeout(giveUpTimer);
            child.off("exit", finish);
            resolveExit();
        };
        const sigkillTimer = setTimeout(() => {
            killProcessTree(child, "SIGKILL");
        }, 2_500);
        sigkillTimer.unref();
        const giveUpTimer = setTimeout(finish, 4_000);
        giveUpTimer.unref();
        child.once("exit", finish);
        killProcessTree(child, "SIGTERM");
    });
}

async function smokeTestBundledDaemon(stagedDaemonCli, stagedDaemonDist) {
    const smokeDataDir = await mkdtemp(join(tmpdir(), "portable-devshell-harness-smoke-"));
    const smokeEnv = { ...process.env };
    delete smokeEnv.DEVSHELL_HARNESS_HOST;
    delete smokeEnv.DEVSHELL_HARNESS_PORT;
    delete smokeEnv.DEVSHELL_HARNESS_DATA_DIR;
    delete smokeEnv.DEVSHELL_HARNESS_HOME;
    delete smokeEnv.DEVSHELL_HARNESS_WEB_DIST;
    delete smokeEnv.DEVSHELL_HARNESS_GATEWAY_TOKEN;

    const child = spawn(
        process.execPath,
        [
            stagedDaemonCli,
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--data-dir",
            smokeDataDir,
            "--no-open",
            "--json",
        ],
        {
            cwd: stagedDaemonDist,
            env: smokeEnv,
            detached: process.platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
        },
    );

    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
    });

    try {
        const ready = await new Promise((resolveReady, rejectReady) => {
            let lineBuffer = "";
            let settled = false;
            const settle = (fn, value) => {
                if (settled) return;
                settled = true;
                clearTimeout(readyTimer);
                child.stdout.off("data", onStdout);
                child.off("exit", onExit);
                child.off("error", onError);
                fn(value);
            };
            const onExit = (code, signal) => {
                settle(
                    rejectReady,
                    new Error(
                        `Staged harness daemon exited before ready (code=${code ?? "null"}, signal=${signal ?? "null"}).\nstdout:\n${stdout}\nstderr:\n${stderr}`,
                    ),
                );
            };
            const onError = (error) => {
                settle(
                    rejectReady,
                    new Error(`Failed to spawn staged harness daemon: ${error.message}`, {
                        cause: error,
                    }),
                );
            };
            const onStdout = (chunk) => {
                const text = chunk.toString("utf8");
                stdout += text;
                lineBuffer += text;
                const lines = lineBuffer.split(/\r?\n/u);
                lineBuffer = lines.pop() ?? "";
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
                    try {
                        const parsed = JSON.parse(trimmed);
                        if (
                            parsed.ready === true &&
                            typeof parsed.port === "number" &&
                            parsed.port > 0 &&
                            typeof parsed.url === "string"
                        ) {
                            settle(resolveReady, parsed);
                            return;
                        }
                    } catch {
                        // Ignore non-JSON log lines.
                    }
                }
            };
            const readyTimer = setTimeout(() => {
                killProcessTree(child, "SIGKILL");
                settle(
                    rejectReady,
                    new Error(
                        `Timed out after 8000ms waiting for staged harness daemon ready JSON.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
                    ),
                );
            }, 8_000);
            readyTimer.unref();

            child.stdout.on("data", onStdout);
            child.once("exit", onExit);
            child.once("error", onError);
        });

        const baseUrl = ready.url.replace(/\/+$/u, "");

        const healthResponse = await fetch(`${baseUrl}/api/health`, {
            signal: AbortSignal.timeout(4_000),
        });
        if (healthResponse.status !== 200) {
            throw new Error(
                `Staged harness daemon GET /api/health returned HTTP ${healthResponse.status}.`,
            );
        }
        const healthBody = await healthResponse.json();
        if (
            healthBody?.ok !== true ||
            typeof healthBody?.protocolVersion !== "string" ||
            healthBody.protocolVersion.length === 0 ||
            typeof healthBody?.revision !== "number"
        ) {
            throw new Error(
                `Staged harness daemon GET /api/health returned unexpected payload: ${JSON.stringify(healthBody)}`,
            );
        }

        const dbPath = join(smokeDataDir, "harness.db");
        if (!existsSync(dbPath)) {
            throw new Error(
                `Staged harness daemon did not initialize node:sqlite database at ${dbPath}.`,
            );
        }

        const indexResponse = await fetch(`${baseUrl}/`, {
            signal: AbortSignal.timeout(4_000),
        });
        if (indexResponse.status !== 200) {
            throw new Error(`Staged harness daemon GET / returned HTTP ${indexResponse.status}.`);
        }
        const contentType = indexResponse.headers.get("content-type") ?? "";
        const html = await indexResponse.text();
        if (
            !contentType.toLowerCase().includes("text/html") ||
            !/<title>[^<]+<\/title>/iu.test(html)
        ) {
            throw new Error(
                `Staged harness daemon GET / did not serve expected WebUI HTML (content-type="${contentType}").`,
            );
        }
    } finally {
        await terminateChildProcess(child);
        await rm(smokeDataDir, { force: true, recursive: true });
    }
}

export async function packageHarnessExtension(options = {}) {
    const outputDirectory = resolve(repoRoot, options.outputDirectory ?? "release-assets");
    const skipBuild = options.skipBuild === true;

    if (!skipBuild) {
        for (const pkgName of BUILD_SEQUENCE) {
            buildWorkspacePackage(pkgName);
        }
    }

    const archiveModulePath = resolve(repoRoot, "packages/control/dist/artifact/Archive.js");
    const policyModulePath = resolve(repoRoot, "packages/control/dist/extension/install/Policy.js");
    if (!existsSync(archiveModulePath) || !existsSync(policyModulePath)) {
        buildWorkspacePackage("@portable-devshell/control");
    }

    const stagingRoot = await mkdtemp(join(tmpdir(), "portable-devshell-harness-"));
    const stagedDirectory = resolve(stagingRoot, "harness");
    const extensionAsset = resolve(outputDirectory, "portable-devshell-harness.dsext");

    try {
        await mkdir(outputDirectory, { recursive: true });
        await mkdir(stagedDirectory, { recursive: true });

        // 1. Copy compiled extension shim dist/ and write top-level manifest pointing to dist/index.js
        const stagedDist = join(stagedDirectory, "dist");
        await cp(join(harnessRoot, "dist"), stagedDist, { recursive: true });
        const compiledManifestPath = join(stagedDist, "devshell-extension.json");
        const manifestJson = JSON.parse(await readFile(compiledManifestPath, "utf8"));
        manifestJson.entry = "dist/index.js";
        await writeFile(
            join(stagedDirectory, "devshell-extension.json"),
            `${JSON.stringify(manifestJson, null, 2)}\n`,
            "utf8",
        );
        await rm(compiledManifestPath, { force: true });
        await stripBuildMetadata(stagedDist);

        // 2. Write clean root package.json for ESM resolution
        await writeFile(
            join(stagedDirectory, "package.json"),
            `${JSON.stringify(
                {
                    name: "@portable-devshell/harness-extension",
                    version: manifestJson.version,
                    private: true,
                    type: "module",
                    main: "./dist/index.js",
                    dependencies: {},
                },
                null,
                4,
            )}\n`,
            "utf8",
        );

        // 3. Bundle daemon CLI into a single self-contained ESM file (zero node_modules!)
        const daemonEntrySrc = join(harnessRoot, "packages/daemon/dist/Cli.js");
        const stagedDaemonDist = join(stagedDirectory, "packages/daemon/dist");
        await mkdir(stagedDaemonDist, { recursive: true });
        const stagedDaemonCli = join(stagedDaemonDist, "Cli.js");
        bundleDaemonCli(daemonEntrySrc, stagedDaemonCli);
        const matrixCryptoWasmSrc = resolve(
            harnessRoot,
            "packages/bot/node_modules/@matrix-org/matrix-sdk-crypto-wasm/pkg/matrix_sdk_crypto_wasm_bg.wasm",
        );
        if (existsSync(matrixCryptoWasmSrc)) {
            await mkdir(join(stagedDaemonDist, "pkg"), { recursive: true });
            await cp(
                matrixCryptoWasmSrc,
                join(stagedDaemonDist, "pkg/matrix_sdk_crypto_wasm_bg.wasm"),
            );
        }

        // 4. Copy built WebUI static assets
        const stagedWebDistDir = join(stagedDirectory, "packages/web/dist");
        await mkdir(resolve(stagedWebDistDir, ".."), { recursive: true });
        await cp(join(harnessRoot, "packages/web/dist"), stagedWebDistDir, {
            recursive: true,
        });

        await assertNoSymbolicLinks(stagedDirectory);

        // 5. Smoke-check bundled daemon Cli.js boots cleanly from the isolated directory
        const smokeResult = spawnSync(process.execPath, [stagedDaemonCli, "--help"], {
            cwd: stagedDaemonDist,
            encoding: "utf8",
            timeout: 15_000,
        });
        if (smokeResult.status !== 0) {
            throw new Error(
                `Staged harness daemon CLI smoke check failed (exit ${smokeResult.status}): ${smokeResult.stderr || smokeResult.stdout}`,
            );
        }
        await smokeTestBundledDaemon(stagedDaemonCli, stagedDaemonDist);

        // 6. Archive into .dsext and validate against Control install policy limits
        const archiveModule = await import(pathToFileURL(archiveModulePath).href);
        const policyModule = await import(pathToFileURL(policyModulePath).href);
        await rm(extensionAsset, { force: true });
        const archiveManifest = await archiveModule.createArtifactDirectoryArchive(
            stagedDirectory,
            extensionAsset,
        );
        const archiveStat = await stat(extensionAsset);
        const limits = policyModule.resolveExtensionInstallLimits();
        if (archiveStat.size > limits.maxCompressedBytes) {
            throw new Error(
                `portable-devshell-harness.dsext exceeds maxCompressedBytes (${archiveStat.size} > ${limits.maxCompressedBytes}).`,
            );
        }
        if (archiveManifest.entryCount > limits.maxEntries) {
            throw new Error(
                `portable-devshell-harness.dsext exceeds maxEntries (${archiveManifest.entryCount} > ${limits.maxEntries}).`,
            );
        }
        if (archiveManifest.logicalBytes > limits.maxLogicalBytes) {
            throw new Error(
                `portable-devshell-harness.dsext exceeds maxLogicalBytes (${archiveManifest.logicalBytes} > ${limits.maxLogicalBytes}).`,
            );
        }

        const digest = await sha256File(extensionAsset);
        const checksumPath = `${extensionAsset}.sha256`;
        await writeFile(checksumPath, `${digest}  ${basename(extensionAsset)}\n`, "utf8");

        return {
            checksumPath,
            compressedBytes: archiveStat.size,
            extensionAsset,
            id: "harness",
            manifest: archiveManifest,
        };
    } finally {
        await rm(stagingRoot, { force: true, recursive: true });
    }
}

function readOption(args, name) {
    const index = args.indexOf(name);
    if (index === -1) return undefined;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
        throw new Error(`${name} requires a value`);
    }
    return value;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const args = process.argv.slice(2);
    const result = await packageHarnessExtension({
        outputDirectory: readOption(args, "--output-dir"),
        skipBuild: args.includes("--no-build"),
    });
    process.stdout.write(
        `${result.extensionAsset}\n${result.checksumPath}\n# entries=${result.manifest.entryCount} compressedBytes=${result.compressedBytes} logicalBytes=${result.manifest.logicalBytes}\n`,
    );
}
