import { spawnSync } from "node:child_process";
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

export const PACKAGED_OFFICIAL_EXTENSIONS = Object.freeze({
    browser: Object.freeze({
        assetName: "portable-devshell-browser.dsext",
        distDirectory: resolve(repoRoot, "extensions/browser/dist"),
        id: "browser",
        packageName: "@portable-devshell/browser-extension",
    }),
    computer: Object.freeze({
        assetName: "portable-devshell-computer.dsext",
        distDirectory: resolve(repoRoot, "extensions/computer/dist"),
        id: "computer",
        packageName: "@portable-devshell/computer-extension",
    }),
    web: Object.freeze({
        assetName: "portable-devshell-web.dsext",
        distDirectory: resolve(repoRoot, "extensions/web/dist"),
        id: "web",
        packageName: "@portable-devshell/web-extension",
    }),
});

function buildWorkspacePackage(packageName) {
    const pnpm = resolvePnpmCommand();
    const result = spawnSync(
        pnpm.command,
        [...pnpm.args, "--filter", packageName, "build"],
        {
            cwd: repoRoot,
            env: process.env,
            stdio: "inherit",
        },
    );
    if (result.error !== undefined || result.status !== 0) {
        throw new Error(
            `Building ${packageName} failed with exit code ${result.status ?? "unknown"}.`,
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
            entry.name.endsWith(".d.ts.map")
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
            throw new Error(
                `Packaged extension must not contain symbolic links: ${fullPath}`,
            );
        }
        if (metadata.isDirectory()) {
            await assertNoSymbolicLinks(fullPath);
        }
    }
}

async function writeSha256(filePath) {
    const digest = await sha256File(filePath);
    await writeFile(
        `${filePath}.sha256`,
        `${digest}  ${basename(filePath)}\n`,
        "utf8",
    );
}

export async function packageOfficialExtension(extensionId, options = {}) {
    const target = PACKAGED_OFFICIAL_EXTENSIONS[extensionId];
    if (target === undefined) {
        throw new Error(
            `Unsupported official extension: ${String(extensionId)}. Expected one of: ${Object.keys(PACKAGED_OFFICIAL_EXTENSIONS).join(", ")}.`,
        );
    }
    const outputDirectory = resolve(
        repoRoot,
        options.outputDirectory ?? "release-assets",
    );
    const skipBuild = options.skipBuild === true;
    const archiveModulePath = resolve(
        repoRoot,
        "packages/control/dist/artifact/Archive.js",
    );
    const policyModulePath = resolve(
        repoRoot,
        "packages/control/dist/extension/install/Policy.js",
    );
    if (!skipBuild) {
        buildWorkspacePackage(target.packageName);
    }
    if (!existsSync(archiveModulePath) || !existsSync(policyModulePath)) {
        buildWorkspacePackage("@portable-devshell/control");
    }

    const stagingRoot = await mkdtemp(
        join(tmpdir(), `portable-devshell-${target.id}-`),
    );
    const stagedDirectory = resolve(stagingRoot, target.id);
    const extensionAsset = resolve(outputDirectory, target.assetName);

    try {
        await mkdir(outputDirectory, { recursive: true });
        await cp(target.distDirectory, stagedDirectory, { recursive: true });
        await stripBuildMetadata(stagedDirectory);
        await assertNoSymbolicLinks(stagedDirectory);

        const manifestRaw = await readFile(
            join(stagedDirectory, "devshell-extension.json"),
            "utf8",
        );
        const parsedManifest = JSON.parse(manifestRaw);
        if (parsedManifest.id !== target.id) {
            throw new Error(
                `Extension manifest id mismatch: expected ${target.id}, received ${String(parsedManifest.id)}.`,
            );
        }

        const archiveModule = await import(pathToFileURL(archiveModulePath).href);
        const policyModule = await import(pathToFileURL(policyModulePath).href);
        await rm(extensionAsset, { force: true });
        const archiveManifest = await archiveModule.createArtifactDirectoryArchive(
            stagedDirectory,
            extensionAsset,
        );
        const archiveStat = await stat(extensionAsset);
        const limits = policyModule.DEFAULT_EXTENSION_INSTALL_LIMITS;
        if (archiveStat.size > limits.maxCompressedBytes) {
            throw new Error(
                `${target.assetName} exceeds maxCompressedBytes (${archiveStat.size} > ${limits.maxCompressedBytes}).`,
            );
        }
        if (archiveManifest.entryCount > limits.maxEntries) {
            throw new Error(
                `${target.assetName} exceeds maxEntries (${archiveManifest.entryCount} > ${limits.maxEntries}).`,
            );
        }
        if (archiveManifest.logicalBytes > limits.maxLogicalBytes) {
            throw new Error(
                `${target.assetName} exceeds maxLogicalBytes (${archiveManifest.logicalBytes} > ${limits.maxLogicalBytes}).`,
            );
        }
        await writeSha256(extensionAsset);
        return {
            checksumPath: `${extensionAsset}.sha256`,
            extensionAsset,
            id: target.id,
            manifest: archiveManifest,
        };
    } finally {
        await rm(stagingRoot, { force: true, recursive: true });
    }
}

export async function packageOfficialExtensions(options = {}) {
    const requested = options.extension ?? "all";
    const ids =
        requested === "all"
            ? Object.keys(PACKAGED_OFFICIAL_EXTENSIONS)
            : [requested];
    const results = [];
    for (const id of ids) {
        results.push(await packageOfficialExtension(id, options));
    }
    return results;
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

if (
    process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    const args = process.argv.slice(2);
    const results = await packageOfficialExtensions({
        extension: readOption(args, "--extension") ?? "all",
        outputDirectory: readOption(args, "--output-dir"),
        skipBuild: args.includes("--no-build"),
    });
    for (const result of results) {
        process.stdout.write(`${result.extensionAsset}\n${result.checksumPath}\n`);
    }
}
