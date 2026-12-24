import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
    cp,
    lstat,
    mkdir,
    mkdtemp,
    open,
    readFile,
    readdir,
    realpath,
    rm,
    stat,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import { resolvePnpmCommand } from "./PnpmCommand.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
export const PI_WEB_BASE_PATH = "/web/extensions/agent";
export const PI_WEB_ARCHIVE_FILENAME = "pi-web-standalone.tar.gz";
const TAR_BLOCK_SIZE = 512;
const MAX_OCTAL_TAR_SIZE = 0o77777777777;
const defaultPiWebDirectory = resolve(repoRoot, "extensions/agent/web");
const NATIVE_BINARY_EXTENSION_PATTERN = /\.(?:node|dll|exe|dylib|so)(?:\.\d+)*$/iu;

/**
 * Build the platform-neutral Agent Extension archive used for local development
 * and Extension distribution. The release matrix packages it on Linux x64.
 */
export async function packageAgentArtifacts(options = {}) {
    const outputDirectory = resolve(repoRoot, options.outputDirectory ?? "release-assets");
    const skipPiWebBuild = options.skipPiWebBuild === true;
    const piWebDirectory = resolve(repoRoot, options.piWebDirectory ?? defaultPiWebDirectory);
    const stagingRoot = await mkdtemp(join(tmpdir(), "portable-devshell-agent-"));
    const extensionDirectory = resolve(stagingRoot, "agent-extension");
    const extensionAsset = resolve(outputDirectory, "portable-devshell-agent.dsext");

    try {
        await mkdir(outputDirectory, { recursive: true });
        buildWorkspacePackage("@portable-devshell/agent-extension");
        buildWorkspacePackage("@portable-devshell/control");
        deployWorkspacePackage("@portable-devshell/agent-extension", extensionDirectory);
        await sanitizeDeployTree(extensionDirectory);
        await shapeThinAgentExtensionTree(extensionDirectory);
        if (!skipPiWebBuild) {
            await buildPiWebStandalone(piWebDirectory);
            await stagePiWebStandalone(extensionDirectory, piWebDirectory);
        }
        await Promise.all([
            assertNoSymbolicLinks(extensionDirectory),
            assertThinAgentExtensionTree(extensionDirectory, {
                requirePiWeb: !skipPiWebBuild,
            }),
        ]);

        await rm(extensionAsset, { force: true });
        const archiveModule = await import(
            pathToFileURL(resolve(repoRoot, "packages/control/dist/artifact/Archive.js")).href
        );
        const policyModule = await import(
            pathToFileURL(resolve(repoRoot, "packages/control/dist/extension/install/Policy.js"))
                .href
        );
        const manifest = await archiveModule.createArtifactDirectoryArchive(
            extensionDirectory,
            extensionAsset,
        );
        await assertArchiveWithinPolicyLimits(
            extensionDirectory,
            extensionAsset,
            manifest,
            policyModule.resolveExtensionInstallLimits(),
        );
        await writeSha256(extensionAsset);
        return { extensionAsset, manifest };
    } finally {
        await rm(stagingRoot, { force: true, recursive: true });
    }
}

export async function buildPiWebStandalone(webDirectory = defaultPiWebDirectory) {
    if (!existsSync(join(webDirectory, "package.json"))) {
        throw new Error(`Vendored Pi Web package.json not found at ${webDirectory}.`);
    }
    if (!existsSync(join(webDirectory, "node_modules"))) {
        runNpm(["ci", "--no-audit", "--no-fund"], webDirectory);
    } else {
        await assertNoCircularSymlinks(join(webDirectory, "node_modules"));
    }
    await rm(join(webDirectory, ".next", "standalone"), {
        force: true,
        recursive: true,
    });
    runNpm(["run", "build"], webDirectory, {
        NEXT_TELEMETRY_DISABLED: "1",
        PI_WEB_BASE_PATH,
    });
    const standaloneServer = join(webDirectory, ".next", "standalone", "server.js");
    if (!existsSync(standaloneServer)) {
        throw new Error(`Vendored Pi Web build did not produce ${standaloneServer}.`);
    }
}

export async function stagePiWebStandalone(
    extensionDirectory,
    webDirectory = defaultPiWebDirectory,
) {
    const sourcePackageJson = join(webDirectory, "package.json");
    const sourceStandaloneDir = join(webDirectory, ".next", "standalone");
    if (!existsSync(sourcePackageJson)) {
        throw new Error(`Vendored Pi Web package.json not found at ${sourcePackageJson}.`);
    }
    if (!existsSync(join(sourceStandaloneDir, "server.js"))) {
        throw new Error(`Vendored Pi Web standalone output not found at ${sourceStandaloneDir}.`);
    }

    const tempStagingRoot = await mkdtemp(join(tmpdir(), "portable-devshell-piweb-"));
    const stagedStandaloneDir = join(tempStagingRoot, "standalone");

    try {
        await assertNoCircularSymlinks(sourceStandaloneDir);
        await cp(sourceStandaloneDir, stagedStandaloneDir, {
            dereference: true,
            recursive: true,
        });
        await pruneStandaloneRuntimeTree(stagedStandaloneDir);
        await assertNoSymbolicLinks(stagedStandaloneDir);
        await assertNoNativeBinaries(stagedStandaloneDir);
        await assertRequiredPath(stagedStandaloneDir, "server.js", "file");
        await assertRequiredPath(stagedStandaloneDir, ".next/static", "directory");
        await assertRequiredPath(
            stagedStandaloneDir,
            "node_modules/quickjs-wasi/quickjs.wasm",
            "file",
        );

        const targetWebDir = join(extensionDirectory, "web");
        await rm(targetWebDir, { force: true, recursive: true });
        await mkdir(targetWebDir, { recursive: true });
        await cp(sourcePackageJson, join(targetWebDir, "package.json"), {
            dereference: true,
        });
        await createDeterministicTarGz(
            stagedStandaloneDir,
            join(targetWebDir, PI_WEB_ARCHIVE_FILENAME),
        );
    } finally {
        await rm(tempStagingRoot, { force: true, recursive: true });
    }
}

/**
 * Create a deterministic POSIX ustar (+ PAX extended header for long/non-ASCII paths)
 * .tar.gz archive from a directory tree using only Node built-ins.
 */
export async function createDeterministicTarGz(sourceDir, outputFile) {
    const entries = [];
    await walkDeterministic(sourceDir, "", entries);

    const chunks = [];
    for (const entry of entries) {
        const tarPath = entry.type === "directory" ? `${entry.relativePath}/` : entry.relativePath;
        const content = entry.type === "file" ? await readFile(entry.fullPath) : undefined;
        const size = content === undefined ? 0 : content.length;
        const mode = entry.mode !== 0 ? entry.mode : entry.type === "directory" ? 0o755 : 0o644;

        const paxRecords = [];
        const needsPaxPath =
            Buffer.byteLength(tarPath, "utf8") > 100 || /[^\x20-\x7e]/u.test(tarPath);
        if (needsPaxPath) {
            paxRecords.push(formatPaxRecord("path", tarPath));
        }
        if (size > MAX_OCTAL_TAR_SIZE) {
            paxRecords.push(formatPaxRecord("size", String(size)));
        }

        if (paxRecords.length > 0) {
            const paxPayload = Buffer.concat(paxRecords);
            const paxName = `PaxHeader/${toAsciiFallback(basename(entry.relativePath), 88)}`;
            chunks.push(
                buildUstarHeader({
                    mode: 0o644,
                    name: paxName,
                    size: paxPayload.length,
                    typeflag: "x",
                }),
            );
            chunks.push(paxPayload);
            const paxPad = paddingBytes(paxPayload.length);
            if (paxPad > 0) chunks.push(Buffer.alloc(paxPad));
        }

        const headerName = needsPaxPath ? toAsciiFallback(tarPath, 100) : tarPath;
        chunks.push(
            buildUstarHeader({
                mode,
                name: headerName,
                size: size > MAX_OCTAL_TAR_SIZE ? 0 : size,
                typeflag: entry.type === "directory" ? "5" : "0",
            }),
        );

        if (content !== undefined && content.length > 0) {
            chunks.push(content);
            const pad = paddingBytes(content.length);
            if (pad > 0) chunks.push(Buffer.alloc(pad));
        }
    }

    // Standard POSIX tar end-of-archive marker: two 512-byte zero blocks.
    chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2));

    const tarBuffer = Buffer.concat(chunks);
    const compressed = gzipSync(tarBuffer, { level: 9 });
    // Normalize gzip header mtime (0) and OS (255 = unknown) for deterministic bytes across platforms.
    compressed.writeUInt32LE(0, 4);
    compressed[9] = 0xff;
    await writeFile(outputFile, compressed);
}

async function walkDeterministic(directory, prefix, output) {
    const names = await readdir(directory);
    names.sort((left, right) =>
        Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")),
    );
    for (const name of names) {
        const fullPath = join(directory, name);
        const relativePath = prefix.length === 0 ? name : `${prefix}/${name}`;
        const metadata = await lstat(fullPath);
        if (metadata.isSymbolicLink()) {
            throw new Error(`Cannot pack symbolic link into tar archive: ${relativePath}`);
        }
        if (metadata.isDirectory()) {
            output.push({
                fullPath,
                mode: metadata.mode & 0o777,
                relativePath,
                type: "directory",
            });
            await walkDeterministic(fullPath, relativePath, output);
        } else if (metadata.isFile()) {
            output.push({
                fullPath,
                mode: metadata.mode & 0o777,
                relativePath,
                type: "file",
            });
        } else {
            throw new Error(
                `Cannot pack unsupported filesystem entry into tar archive: ${relativePath}`,
            );
        }
    }
}

function buildUstarHeader({ mode, name, size, typeflag }) {
    const header = Buffer.alloc(TAR_BLOCK_SIZE);
    header.write(name, 0, Math.min(100, Buffer.byteLength(name, "utf8")), "utf8");
    header.write(`${(mode & 0o7777).toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write(typeflag, 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");

    let checksum = 0;
    for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
        checksum += header[i];
    }
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    return header;
}

function formatPaxRecord(key, value) {
    const payload = ` ${key}=${value}\n`;
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    let totalLength = payloadBytes + String(payloadBytes).length;
    while (totalLength !== payloadBytes + String(totalLength).length) {
        totalLength = payloadBytes + String(totalLength).length;
    }
    return Buffer.from(`${totalLength}${payload}`, "utf8");
}

function toAsciiFallback(text, maxBytes) {
    const sanitized = text.replace(/[^\x20-\x7e]/gu, "_");
    return sanitized.length <= maxBytes ? sanitized : sanitized.slice(0, maxBytes);
}

function paddingBytes(length) {
    const remainder = length % TAR_BLOCK_SIZE;
    return remainder === 0 ? 0 : TAR_BLOCK_SIZE - remainder;
}

async function pruneStandaloneRuntimeTree(standaloneDir) {
    await removeNodeModulesDeploymentMetadata(standaloneDir);
    const nodeModulesDir = join(standaloneDir, "node_modules");
    if (!existsSync(nodeModulesDir)) return;

    // Vendored pi-web disables Next.js image optimization (`images.unoptimized: true`)
    // and runs precompiled standalone output, so optional platform-specific sharp and
    // SWC native binaries traced by Next.js are unused and break platform-neutrality.
    await rm(join(nodeModulesDir, "sharp"), { force: true, recursive: true });
    await rm(join(nodeModulesDir, "@img"), { force: true, recursive: true });

    const nextScopeDir = join(nodeModulesDir, "@next");
    if (existsSync(nextScopeDir)) {
        const entries = await readdir(nextScopeDir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.name.startsWith("swc-")) {
                await rm(join(nextScopeDir, entry.name), {
                    force: true,
                    recursive: true,
                });
            }
        }
        const remaining = await readdir(nextScopeDir);
        if (remaining.length === 0) {
            await rm(nextScopeDir, { force: true, recursive: true });
        }
    }
}

export async function sanitizeDeployTree(root) {
    await removeNodeModulesDeploymentMetadata(root);
    await rm(join(root, "pnpm-lock.yaml"), { force: true });
}

async function removeNodeModulesDeploymentMetadata(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    const insideNodeModules = basename(directory) === "node_modules";
    for (const entry of entries) {
        const path = join(directory, entry.name);
        if (
            insideNodeModules &&
            entry.isDirectory() &&
            (entry.name === ".bin" || entry.name === ".pnpm")
        ) {
            await rm(path, { force: true, recursive: true });
            continue;
        }
        if (
            insideNodeModules &&
            entry.isFile() &&
            (entry.name === ".modules.yaml" || entry.name === ".pnpm-workspace-state-v1.json")
        ) {
            await rm(path, { force: true });
            continue;
        }
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
            await removeNodeModulesDeploymentMetadata(path);
        }
    }
}

/**
 * Keep provider adapter code in the Extension, but never package top-level
 * dependency trees. Provider runtime dependencies are installed on the client,
 * while the self-contained Next.js standalone server is packed into
 * web/pi-web-standalone.tar.gz so the .dsext contains zero node_modules paths.
 */
export async function shapeThinAgentExtensionTree(root) {
    const compiledManifestPath = join(root, "dist", "devshell-extension.json");
    const compiledManifest = JSON.parse(await readFile(compiledManifestPath, "utf8"));
    const packagedManifest = {
        ...compiledManifest,
        entry: "dist/builtin/index.js",
    };
    await writeFile(
        join(root, "devshell-extension.json"),
        `${JSON.stringify(packagedManifest, null, 2)}\n`,
        "utf8",
    );
    await rm(compiledManifestPath, { force: true });
    await rm(join(root, "node_modules"), { force: true, recursive: true });
    await rewriteDeploymentPackage(root, {
        dependencies: {},
        entry: "./dist/index.js",
        name: "@portable-devshell/agent-extension",
        version: packagedManifest.version,
    });
}

export async function assertNoSymbolicLinks(root) {
    await walk(root, async (_path, relativePath, metadata) => {
        if (metadata.isSymbolicLink()) {
            throw new Error(`packaged Agent artifact contains symbolic link: ${relativePath}`);
        }
    });
}

export async function assertNoNativeBinaries(root) {
    await walk(root, async (fullPath, relativePath, metadata) => {
        if (!metadata.isFile()) return;
        const normalized = relativePath.replaceAll("\\", "/");
        if (NATIVE_BINARY_EXTENSION_PATTERN.test(basename(normalized))) {
            throw new Error(
                `packaged Agent artifact contains platform-specific native binary: ${normalized}`,
            );
        }
        const binaryKind = await detectNativeBinaryHeader(fullPath, metadata.size);
        if (binaryKind !== undefined) {
            throw new Error(
                `packaged Agent artifact contains platform-specific ${binaryKind} binary: ${normalized}`,
            );
        }
    });
}

async function detectNativeBinaryHeader(path, size) {
    if (size < 4) return undefined;
    const handle = await open(path, "r");
    try {
        const headerLength = Math.min(size, 64);
        const header = Buffer.alloc(headerLength);
        const { bytesRead } = await handle.read(header, 0, headerLength, 0);
        if (bytesRead < 4) return undefined;

        // ELF: 0x7f 'E' 'L' 'F'
        if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) {
            return "ELF";
        }

        // Mach-O (32/64-bit, both endiannesses) and Mach-O universal binaries
        const magic = header.readUInt32BE(0);
        if (
            magic === 0xfeedface ||
            magic === 0xcefaedfe ||
            magic === 0xfeedfacf ||
            magic === 0xcffaedfe ||
            magic === 0xcafebabe ||
            magic === 0xbebafeca
        ) {
            return "Mach-O";
        }

        // Windows PE/COFF: 'M' 'Z' with e_lfanew pointing to 'P' 'E' '\0' '\0'
        if (header[0] === 0x4d && header[1] === 0x5a && bytesRead >= 64) {
            const peOffset = header.readUInt32LE(0x3c);
            if (peOffset >= 64 && peOffset + 4 <= size) {
                const signature = Buffer.alloc(4);
                const sigRead = await handle.read(signature, 0, 4, peOffset);
                if (
                    sigRead.bytesRead === 4 &&
                    signature[0] === 0x50 &&
                    signature[1] === 0x45 &&
                    signature[2] === 0x00 &&
                    signature[3] === 0x00
                ) {
                    return "PE";
                }
            }
        }
        return undefined;
    } finally {
        await handle.close();
    }
}

export async function assertThinAgentExtensionTree(root, options = {}) {
    let hasWeb = false;
    await walk(root, async (_path, relativePath) => {
        const normalized = relativePath.replaceAll("\\", "/");
        if (normalized.split("/").includes("node_modules")) {
            throw new Error(
                `Agent Extension payload must not contain private node_modules: ${normalized}`,
            );
        }
        if (normalized === "bundled-providers" || normalized.startsWith("bundled-providers/")) {
            throw new Error(
                `Agent Extension payload must not contain bundled Provider artifacts: ${normalized}`,
            );
        }
        if (
            normalized === "src" ||
            normalized.startsWith("src/") ||
            normalized === "test" ||
            normalized.startsWith("test/") ||
            normalized === "tests" ||
            normalized.startsWith("tests/")
        ) {
            throw new Error(
                `Agent Extension payload must not contain source or test trees: ${normalized}`,
            );
        }
        if (normalized === "web" || normalized.startsWith("web/")) {
            hasWeb = true;
            const allowedWebPath =
                normalized === "web" ||
                normalized === "web/package.json" ||
                normalized === `web/${PI_WEB_ARCHIVE_FILENAME}`;
            if (!allowedWebPath) {
                throw new Error(
                    `Agent Extension payload contains unexpected web artifact: ${normalized}`,
                );
            }
        }
    });

    if (options.requirePiWeb === true && !hasWeb) {
        throw new Error(
            "Agent Extension payload is missing vendored Pi Web standalone bundle (web/).",
        );
    }

    if (hasWeb) {
        await assertRequiredPath(root, "web/package.json", "file");
        await assertRequiredPath(root, `web/${PI_WEB_ARCHIVE_FILENAME}`, "file");
    }

    await assertNoNativeBinaries(root);
}

async function assertRequiredPath(root, relativePath, expectedType) {
    const fullPath = join(root, ...relativePath.split("/"));
    let metadata;
    try {
        metadata = await lstat(fullPath);
    } catch {
        throw new Error(
            `Agent Extension payload is missing required ${expectedType}: ${relativePath}`,
        );
    }
    if (metadata.isSymbolicLink()) {
        throw new Error(`packaged Agent artifact contains symbolic link: ${relativePath}`);
    }
    if (expectedType === "file" && !metadata.isFile()) {
        throw new Error(`Agent Extension payload expected file at: ${relativePath}`);
    }
    if (expectedType === "directory" && !metadata.isDirectory()) {
        throw new Error(`Agent Extension payload expected directory at: ${relativePath}`);
    }
}

async function assertArchiveWithinPolicyLimits(extensionDirectory, archivePath, manifest, limits) {
    if (limits.maxFileBytes !== undefined) {
        await walk(extensionDirectory, async (_path, relativePath, metadata) => {
            if (metadata.isFile() && metadata.size > limits.maxFileBytes) {
                throw new Error(
                    `Agent Extension file ${relativePath} exceeds maxFileBytes (${metadata.size} > ${limits.maxFileBytes}).`,
                );
            }
        });
    }
    const compressedBytes = (await stat(archivePath)).size;
    if (compressedBytes > limits.maxCompressedBytes) {
        throw new Error(
            `Agent Extension archive exceeds maxCompressedBytes (${compressedBytes} > ${limits.maxCompressedBytes}).`,
        );
    }
    if (manifest.entryCount > limits.maxEntries) {
        throw new Error(
            `Agent Extension archive exceeds maxEntries (${manifest.entryCount} > ${limits.maxEntries}).`,
        );
    }
    if (manifest.logicalBytes > limits.maxLogicalBytes) {
        throw new Error(
            `Agent Extension archive exceeds maxLogicalBytes (${manifest.logicalBytes} > ${limits.maxLogicalBytes}).`,
        );
    }
}

async function rewriteDeploymentPackage(root, options) {
    const path = join(root, "package.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    manifest.name = options.name;
    manifest.version = options.version;
    manifest.main = options.entry;
    manifest.types = options.entry.replace(/\.js$/u, ".d.ts");
    manifest.exports = {
        ".": {
            types: manifest.types,
            default: manifest.main,
        },
    };
    manifest.dependencies = options.dependencies;
    delete manifest.devDependencies;
    delete manifest.files;
    delete manifest.publishConfig;
    delete manifest.scripts;
    await writeFile(path, `${JSON.stringify(manifest, null, 4)}\n`, "utf8");
}

export async function assertNoCircularSymlinks(root) {
    const rootReal = await realpath(root);
    const visit = async (directory, prefix, ancestors) => {
        const names = await readdir(directory);
        names.sort();
        for (const name of names) {
            const fullPath = join(directory, name);
            const relativePath = prefix.length === 0 ? name : `${prefix}/${name}`;
            const metadata = await lstat(fullPath);
            if (metadata.isSymbolicLink()) {
                let targetReal;
                try {
                    targetReal = await realpath(fullPath);
                } catch (error) {
                    if (error?.code === "ELOOP") {
                        throw new Error(
                            `Circular symbolic link detected while staging Pi Web standalone runtime: ${relativePath}. Remove stale symlinks or reinstall extensions/agent/web/node_modules.`,
                        );
                    }
                    continue;
                }
                const targetMeta = await stat(targetReal);
                if (!targetMeta.isDirectory()) continue;
                if (ancestors.has(targetReal)) {
                    throw new Error(
                        `Circular symbolic link detected while staging Pi Web standalone runtime: ${relativePath} -> ${targetReal}. Remove stale symlinks or reinstall extensions/agent/web/node_modules.`,
                    );
                }
                ancestors.add(targetReal);
                try {
                    await visit(targetReal, relativePath, ancestors);
                } finally {
                    ancestors.delete(targetReal);
                }
            } else if (metadata.isDirectory()) {
                const dirReal = await realpath(fullPath);
                if (ancestors.has(dirReal)) {
                    throw new Error(
                        `Circular directory link detected while staging Pi Web standalone runtime: ${relativePath} -> ${dirReal}.`,
                    );
                }
                ancestors.add(dirReal);
                try {
                    await visit(fullPath, relativePath, ancestors);
                } finally {
                    ancestors.delete(dirReal);
                }
            }
        }
    };
    await visit(root, "", new Set([rootReal]));
}

async function walk(root, visit) {
    const descend = async (directory, prefix) => {
        const names = await readdir(directory);
        names.sort();
        for (const name of names) {
            const path = join(directory, name);
            const relativePath = prefix.length === 0 ? name : `${prefix}/${name}`;
            const metadata = await lstat(path);
            await visit(path, relativePath, metadata);
            if (metadata.isDirectory() && !metadata.isSymbolicLink()) {
                await descend(path, relativePath);
            }
        }
    };
    await descend(root, "");
}

function buildWorkspacePackage(name) {
    runPnpm(["-r", "--workspace-concurrency=1", "--filter", `${name}...`, "build"]);
}

function deployWorkspacePackage(name, targetDirectory) {
    runPnpm([
        "--config.node-linker=hoisted",
        "--filter",
        name,
        "--prod",
        "deploy",
        "--legacy",
        targetDirectory,
    ]);
}

function runPnpm(args) {
    const command = resolvePnpmCommand();
    const result = spawnSync(command.command, [...command.args, ...args], {
        cwd: repoRoot,
        env: process.env,
        stdio: "inherit",
    });
    if (result.status !== 0) {
        throw new Error(
            `pnpm ${args.join(" ")} failed with exit code ${result.status ?? "unknown"}.`,
        );
    }
}

function runNpm(args, cwd, extraEnv = {}) {
    const cleanEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value === undefined) continue;
        if (
            key.startsWith("npm_config_") ||
            key.startsWith("npm_package_") ||
            key.startsWith("npm_lifecycle_") ||
            key === "npm_execpath" ||
            key === "npm_command" ||
            key === "npm_node_execpath" ||
            key === "INIT_CWD"
        ) {
            continue;
        }
        cleanEnv[key] = value;
    }
    const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
    const result = spawnSync(npmCommand, args, {
        cwd,
        env: { ...cleanEnv, ...extraEnv },
        shell: process.platform === "win32",
        stdio: "inherit",
    });
    if (result.error) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(
            `npm ${args.join(" ")} in ${cwd} failed with exit code ${result.status ?? "unknown"}.`,
        );
    }
}

async function writeSha256(path) {
    const content = await readFile(path);
    const digest = createHash("sha256").update(content).digest("hex");
    await writeFile(`${path}.sha256`, `${digest}  ${path.split(/[\\/]/u).at(-1)}\n`, "utf8");
}

function readOption(args, name) {
    const index = args.indexOf(name);
    if (index === -1) return undefined;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
    return value;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const args = process.argv.slice(2);
    const result = await packageAgentArtifacts({
        outputDirectory: readOption(args, "--output-dir"),
    });
    process.stdout.write(`${result.extensionAsset}\n${result.extensionAsset}.sha256\n`);
}
