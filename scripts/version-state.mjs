import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const defaultRepoRoot = fileURLToPath(new URL("../", import.meta.url));
const versionPattern =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

export function parseVersion(value) {
    const match = versionPattern.exec(value);
    if (match === null) {
        throw new Error(`version must use x.y.z or x.y.z-prerelease without a prefix: ${value}`);
    }
    const numbers = match.slice(1, 4).map(Number);
    if (
        numbers.some((number) => !Number.isSafeInteger(number)) ||
        match[4]
            ?.split(".")
            .some((part) => /^\d+$/u.test(part) && part.length > 1 && part.startsWith("0"))
    ) {
        throw new Error(`version contains an invalid numeric identifier: ${value}`);
    }
    return numbers;
}

export function compareVersions(left, right) {
    const leftParts = parseVersion(left);
    const rightParts = parseVersion(right);
    for (let index = 0; index < leftParts.length; index += 1) {
        const difference = leftParts[index] - rightParts[index];
        if (difference !== 0) return Math.sign(difference);
    }
    const leftIdentifiers = versionPattern.exec(left)?.[4]?.split(".");
    const rightIdentifiers = versionPattern.exec(right)?.[4]?.split(".");
    if (leftIdentifiers === undefined) return rightIdentifiers === undefined ? 0 : 1;
    if (rightIdentifiers === undefined) return -1;
    for (
        let index = 0;
        index < Math.max(leftIdentifiers.length, rightIdentifiers.length);
        index += 1
    ) {
        const a = leftIdentifiers[index];
        const b = rightIdentifiers[index];
        if (a === undefined) return -1;
        if (b === undefined) return 1;
        const aNumeric = /^\d+$/u.test(a);
        const bNumeric = /^\d+$/u.test(b);
        if (aNumeric && bNumeric) {
            const difference = BigInt(a) - BigInt(b);
            if (difference !== 0n) return difference < 0n ? -1 : 1;
        } else if (aNumeric !== bNumeric) {
            return aNumeric ? -1 : 1;
        } else if (a !== b) {
            return a < b ? -1 : 1;
        }
    }
    return 0;
}

export function nextDevelopmentVersion(version, { patch = false } = {}) {
    const [major, minor, patchNumber] = parseVersion(version);
    const prerelease = versionPattern.exec(version)?.[4];
    if (prerelease !== undefined) {
        const parts = prerelease.split(".");
        const last = parts.at(-1);
        if (last !== undefined && /^\d+$/u.test(last)) {
            parts[parts.length - 1] = (BigInt(last) + 1n).toString();
        } else {
            parts.push("1");
        }
        return `${major}.${minor}.${patchNumber}-${parts.join(".")}`;
    }
    if (patch) {
        return `${major}.${minor}.${patchNumber + 1}`;
    }
    return `${major}.${minor + 1}.0`;
}

const workspaceCrates = [
    {
        manifestKey: "workerManifest",
        lockKey: "workerLock",
        manifestPath: "crates/devshell-worker/Cargo.toml",
        packageName: "devshell-worker",
    },
    {
        manifestKey: "workerCoreManifest",
        lockKey: "workerCoreLock",
        manifestPath: "crates/devshell-worker-core/Cargo.toml",
        packageName: "devshell-worker-core",
    },
    {
        manifestKey: "webrtcManifest",
        lockKey: "webrtcLock",
        manifestPath: "crates/devshell-webrtc/Cargo.toml",
        packageName: "devshell-webrtc",
    },
    {
        manifestKey: "transportManifest",
        lockKey: "transportLock",
        manifestPath: "crates/devshell-transport/Cargo.toml",
        packageName: "devshell-transport",
    },
    {
        manifestKey: "toolsManifest",
        lockKey: "toolsLock",
        manifestPath: "crates/devshell-tools/Cargo.toml",
        packageName: "devshell-tools",
    },
    {
        manifestKey: "androidContainerManifest",
        lockKey: "androidContainerLock",
        manifestPath: "crates/devshell-android-container/Cargo.toml",
        packageName: "devshell-android-container",
    },
];

export const versionManagedFiles = [
    "package.json",
    ...workspaceCrates.map((crate) => crate.manifestPath),
    "Cargo.lock",
    "extensions/computer/runtime/Cargo.lock",
    "scripts/install-local.test.mjs",
];

export async function readProjectVersions(root = defaultRepoRoot) {
    const packageJson = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
    const cargoLock = await readFile(resolve(root, "Cargo.lock"), "utf8");
    const versions = {
        app: requireVersion(packageJson.version, "package.json"),
    };
    for (const crate of workspaceCrates) {
        const manifest = await readFile(resolve(root, crate.manifestPath), "utf8");
        versions[crate.manifestKey] = readCargoPackageVersion(manifest, crate.manifestPath);
        versions[crate.lockKey] = readCargoLockVersion(cargoLock, crate.packageName);
    }
    const computerLockPath = resolve(root, "extensions/computer/runtime/Cargo.lock");
    if (existsSync(computerLockPath)) {
        const computerLock = await readFile(computerLockPath, "utf8");
        versions.computerRuntimeWebrtcLock = readCargoLockVersion(computerLock, "devshell-webrtc");
    }
    return versions;
}

export async function setProjectVersion(version, root = defaultRepoRoot) {
    parseVersion(version);
    const packagePath = resolve(root, "package.json");
    const cargoLockPath = resolve(root, "Cargo.lock");
    const installLocalTestPath = resolve(root, "scripts/install-local.test.mjs");
    const packageJson = JSON.parse(await readFile(packagePath, "utf8"));
    const cargoLock = await readFile(cargoLockPath, "utf8");
    const installLocalTest = await readFile(installLocalTestPath, "utf8");
    const crateManifests = await Promise.all(
        workspaceCrates.map(async (crate) => ({
            crate,
            content: await readFile(resolve(root, crate.manifestPath), "utf8"),
            path: resolve(root, crate.manifestPath),
        })),
    );

    packageJson.version = version;
    await writeFile(packagePath, `${JSON.stringify(packageJson, null, 4)}\n`, "utf8");
    let updatedCargoLock = cargoLock;
    for (const { crate, content, path } of crateManifests) {
        await writeFile(
            path,
            replaceCargoPackageVersion(content, version, crate.manifestPath),
            "utf8",
        );
        updatedCargoLock = replaceCargoLockVersion(updatedCargoLock, crate.packageName, version);
    }
    await writeFile(cargoLockPath, updatedCargoLock, "utf8");
    const computerLockPath = resolve(root, "extensions/computer/runtime/Cargo.lock");
    if (existsSync(computerLockPath)) {
        const computerLock = await readFile(computerLockPath, "utf8");
        await writeFile(
            computerLockPath,
            replaceCargoLockVersion(computerLock, "devshell-webrtc", version),
            "utf8",
        );
    }
    await writeFile(
        installLocalTestPath,
        replaceCurrentDevelopmentVersion(installLocalTest, version),
        "utf8",
    );
}

export async function checkDevelopmentVersion(root = defaultRepoRoot) {
    const current = await requireSynchronizedVersions(root);
    const linePrefix = readMaintenanceLinePrefix(root);
    const latestRelease = readLatestReleaseVersion(root, linePrefix);
    if (latestRelease !== undefined && compareVersions(current, latestRelease) <= 0) {
        throw new Error(
            `development version ${current} must be greater than latest release v${latestRelease}; bump immediately after publishing`,
        );
    }
    return { current, latestRelease };
}

export async function checkReleaseVersion(tag, root = defaultRepoRoot) {
    const current = await requireSynchronizedVersions(root);
    if (tag !== `v${current}`) {
        throw new Error(
            `release tag ${tag} does not match synchronized project version ${current}`,
        );
    }
    return current;
}

export async function advanceAfterRelease(tag, root = defaultRepoRoot, options = {}) {
    if (!tag.startsWith("v")) throw new Error(`release tag must start with v: ${tag}`);
    const released = tag.slice(1);
    parseVersion(released);
    const current = await requireSynchronizedVersions(root);
    const comparison = compareVersions(current, released);
    if (comparison < 0) {
        throw new Error(`default branch version ${current} is behind released version ${released}`);
    }
    if (comparison > 0) {
        return { changed: false, version: current };
    }
    const next = nextDevelopmentVersion(released, {
        patch: options.patch === true,
    });
    await setProjectVersion(next, root);
    return { changed: true, version: next };
}

async function requireSynchronizedVersions(root) {
    const versions = await readProjectVersions(root);
    const unique = new Set(Object.values(versions));
    if (unique.size !== 1) {
        const summary = Object.entries(versions)
            .map(([key, value]) => `${key}=${value}`)
            .join(", ");
        throw new Error(`project versions are inconsistent: ${summary}`);
    }
    return versions.app;
}

function readMaintenanceLinePrefix(root) {
    try {
        const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
            cwd: root,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        const match = /^(\d+\.\d+)\.x$/u.exec(branch);
        return match === null ? undefined : `${match[1]}.`;
    } catch {
        return undefined;
    }
}

function readLatestReleaseVersion(root, linePrefix) {
    let output;
    try {
        output = execFileSync("git", ["tag", "--list", "v[0-9]*"], {
            cwd: root,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        });
    } catch (error) {
        throw new Error(
            `unable to read release tags: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    const versions = output
        .split(/\r?\n/u)
        .filter((tag) => {
            if (!tag.startsWith("v")) return false;
            const version = tag.slice(1);
            if (linePrefix !== undefined && !version.startsWith(linePrefix)) {
                return false;
            }
            try {
                parseVersion(version);
                return true;
            } catch {
                return false;
            }
        })
        .map((tag) => tag.slice(1))
        .sort(compareVersions);
    return versions.at(-1);
}

function requireVersion(value, source) {
    if (typeof value !== "string") throw new Error(`${source} version is missing`);
    parseVersion(value);
    return value;
}

function readCargoPackageVersion(content, source) {
    const packageBlock = /\[package\][\s\S]*?(?=\n\[|$)/u.exec(content)?.[0];
    const version =
        packageBlock === undefined ? undefined : /^version = "([^"]+)"$/mu.exec(packageBlock)?.[1];
    if (version === undefined) throw new Error(`${source} package version is missing`);
    return requireVersion(version, source);
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function readCargoLockVersion(content, packageName = "devshell-worker") {
    const pattern = new RegExp(
        `\\[\\[package\\]\\]\\r?\\nname = "${escapeRegExp(packageName)}"\\r?\\nversion = "([^"]+)"`,
        "u",
    );
    const version = pattern.exec(content)?.[1];
    if (version === undefined) throw new Error(`Cargo.lock ${packageName} version is missing`);
    return requireVersion(version, `Cargo.lock (${packageName})`);
}

function replaceCargoPackageVersion(content, version, source = "Cargo.toml") {
    const packageBlockPattern = /\[package\][\s\S]*?(?=\n\[|$)/u;
    const packageBlock = packageBlockPattern.exec(content)?.[0];
    if (packageBlock === undefined || !/^version = "[^"]+"$/mu.test(packageBlock)) {
        throw new Error(`${source} package version is missing`);
    }
    return content.replace(
        packageBlockPattern,
        packageBlock.replace(/^version = "[^"]+"$/mu, `version = "${version}"`),
    );
}

function replaceCargoLockVersion(content, packageName, version) {
    const pattern = new RegExp(
        `(\\[\\[package\\]\\]\\r?\\nname = "${escapeRegExp(packageName)}"\\r?\\nversion = ")[^"]+("(?:\\r?\\n|$))`,
        "u",
    );
    if (!pattern.test(content)) throw new Error(`Cargo.lock ${packageName} version is missing`);
    return content.replace(pattern, `$1${version}$2`);
}

function replaceCurrentDevelopmentVersion(content, version) {
    const pattern =
        /(const CURRENT_DEVELOPMENT_VERSION = ")[^"]+("; \/\/ version-state:current-development)/u;
    if (!pattern.test(content))
        throw new Error(
            "scripts/install-local.test.mjs current development version marker is missing",
        );
    return content.replace(pattern, `$1${version}$2`);
}

async function main(args) {
    const { commandArgs, root } = readRootOption(args);
    const [command, value] = commandArgs;
    switch (command) {
        case "set":
            if (value === undefined)
                throw new Error("usage: version-state.mjs set <x.y.z[-prerelease]>");
            await setProjectVersion(value, root);
            process.stdout.write(`${value}\n`);
            return;
        case "check-development": {
            const result = await checkDevelopmentVersion(root);
            process.stdout.write(
                `development version ${result.current} is newer than ${result.latestRelease === undefined ? "no release" : `v${result.latestRelease}`}\n`,
            );
            return;
        }
        case "check-release":
            if (value === undefined)
                throw new Error("usage: version-state.mjs check-release <vX.Y.Z[-prerelease]>");
            process.stdout.write(`${await checkReleaseVersion(value, root)}\n`);
            return;
        case "advance-after-release": {
            if (value === undefined)
                throw new Error(
                    "usage: version-state.mjs advance-after-release <vX.Y.Z[-prerelease]>",
                );
            const patch = commandArgs.includes("--patch");
            const result = await advanceAfterRelease(value, root, { patch });
            process.stdout.write(
                `${result.changed ? "advanced" : "already advanced"} ${result.version}\n`,
            );
            return;
        }
        default:
            throw new Error(
                "usage: version-state.mjs <set|check-development|check-release|advance-after-release> [value] [--root path]",
            );
    }
}

function readRootOption(args) {
    const rootIndex = args.indexOf("--root");
    if (rootIndex === -1) return { commandArgs: args, root: defaultRepoRoot };
    const rootValue = args[rootIndex + 1];
    if (rootValue === undefined) throw new Error("--root requires a path");
    return {
        commandArgs: args.filter((_value, index) => index !== rootIndex && index !== rootIndex + 1),
        root: resolve(rootValue),
    };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(scriptPath)) {
    main(process.argv.slice(2)).catch((error) => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    });
}
