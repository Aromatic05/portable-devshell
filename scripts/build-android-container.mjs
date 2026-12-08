import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import {
    ensureAndroidNdkBuild,
    verifyElf16KbAlignment,
} from "./android-ndk.mjs";

const CARGO_COMMAND = readCommandSpec("PORTABLE_DEVSHELL_BUILD_CARGO", "cargo");

const TARGETS = {
    "android-arm64": {
        androidTriple: "aarch64-linux-android",
        arch: "arm64",
        assetName: "devshell-android-container-arm64",
        key: "android-arm64",
        rustTarget: "aarch64-linux-android",
    },
    "android-x64": {
        androidTriple: "x86_64-linux-android",
        arch: "x64",
        assetName: "devshell-android-container-x64",
        key: "android-x64",
        rustTarget: "x86_64-linux-android",
    },
};

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const explicitTarget =
    args[0] !== undefined && !args[0].startsWith("--") ? args[0] : undefined;
const optionArgs = explicitTarget === undefined ? args : args.slice(1);
const outputDirectory = readOption(optionArgs, "--output-dir");
const verifyElf = optionArgs.includes("--verify-elf");
assertNoUnknownOptions(optionArgs, ["--output-dir", "--verify-elf"]);

if (explicitTarget === undefined) {
    throw new Error(
        "android container target is required (android-arm64 or android-x64)",
    );
}
const target = TARGETS[explicitTarget];
if (target === undefined) {
    throw new Error(`unsupported android container target: ${explicitTarget}`);
}

const sourceBinary = resolve(
    repoRoot,
    "target",
    target.rustTarget,
    "release",
    "devshell-android-container",
);
const buildEnvironment = ensureAndroidNdkBuild(process.env, target);

run(
    CARGO_COMMAND,
    [
        "build",
        "--locked",
        "-p",
        "devshell-android-container",
        "--manifest-path",
        resolve(repoRoot, "Cargo.toml"),
        "--target",
        target.rustTarget,
        "--release",
    ],
    { env: buildEnvironment },
);

if (!existsSync(sourceBinary)) {
    throw new Error(`android container binary is missing at ${sourceBinary}`);
}

if (verifyElf) {
    const info = verifyElf16KbAlignment(sourceBinary, target.arch);
    process.stdout.write(
        `verified ${target.key} ELF64 (${info.loadCount} PT_LOAD, min p_align=${info.minAlign})\n`,
    );
}

if (outputDirectory !== undefined) {
    const outputPath = resolve(outputDirectory, target.assetName);
    const shaPath = `${outputPath}.sha256`;
    const bytes = readFileSync(sourceBinary);
    mkdirSync(dirname(outputPath), { recursive: true });
    copyFileSync(sourceBinary, outputPath);
    chmodSync(outputPath, 0o755);
    writeFileSync(
        shaPath,
        `${createHash("sha256").update(bytes).digest("hex")}\n`,
        "utf8",
    );
}

function run(command, commandArgs, options = {}) {
    const result = spawnSync(
        command.command,
        [...command.args, ...commandArgs],
        {
            cwd: repoRoot,
            env: options.env,
            stdio: "inherit",
        },
    );
    if (result.status !== 0) {
        process.exit(result.status ?? 1);
    }
}

function readCommandSpec(environmentName, fallback) {
    const configured = process.env[environmentName];
    if (configured === undefined || configured.length === 0) {
        return { args: [], command: fallback };
    }
    const parsed = JSON.parse(configured);
    if (
        !Array.isArray(parsed) ||
        parsed.length === 0 ||
        parsed.some((value) => typeof value !== "string" || value.length === 0)
    ) {
        throw new Error(
            `${environmentName} must be a non-empty JSON string array`,
        );
    }
    return { args: parsed.slice(1), command: parsed[0] };
}

function readOption(values, name) {
    const index = values.indexOf(name);
    if (index === -1) return undefined;
    const value = values[index + 1];
    if (value === undefined || value.startsWith("--")) {
        throw new Error(`${name} requires a value`);
    }
    return value;
}

function assertNoUnknownOptions(values, supportedOptions) {
    for (let index = 0; index < values.length; index += 1) {
        const value = values[index];
        if (!value.startsWith("--")) continue;
        if (!supportedOptions.includes(value)) {
            throw new Error(`unsupported option: ${value}`);
        }
        if (value === "--output-dir") {
            index += 1;
        }
    }
}
