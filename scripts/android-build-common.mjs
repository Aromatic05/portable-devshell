import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { verifyElf16KbAlignment } from "./android-ndk.mjs";

export const repoRoot = fileURLToPath(new URL("../", import.meta.url));

export function createAndroidTargets(assetPrefix) {
    return {
        "android-arm64": {
            androidTriple: "aarch64-linux-android",
            arch: "arm64",
            assetName: `${assetPrefix}-arm64`,
            key: "android-arm64",
            rustTarget: "aarch64-linux-android",
        },
        "android-x64": {
            androidTriple: "x86_64-linux-android",
            arch: "x64",
            assetName: `${assetPrefix}-x64`,
            key: "android-x64",
            rustTarget: "x86_64-linux-android",
        },
    };
}

export function parseAndroidBuildArgs(argv, targets, label) {
    const explicitTarget = argv[0] !== undefined && !argv[0].startsWith("--") ? argv[0] : undefined;
    const optionArgs = explicitTarget === undefined ? argv : argv.slice(1);
    const supportedOptions = ["--output-dir", "--verify-elf"];
    let outputDirectory;
    for (let index = 0; index < optionArgs.length; index += 1) {
        const value = optionArgs[index];
        if (!value.startsWith("--")) continue;
        if (!supportedOptions.includes(value)) {
            throw new Error(`unsupported option: ${value}`);
        }
        if (value === "--output-dir") {
            const next = optionArgs[++index];
            if (next === undefined || next.startsWith("--")) {
                throw new Error("--output-dir requires a value");
            }
            outputDirectory = next;
        }
    }
    if (explicitTarget === undefined) {
        throw new Error(`${label} target is required (android-arm64 or android-x64)`);
    }
    const target = targets[explicitTarget];
    if (target === undefined) {
        throw new Error(`unsupported ${label} target: ${explicitTarget}`);
    }
    return {
        outputDirectory,
        target,
        verifyElf: optionArgs.includes("--verify-elf"),
    };
}

export function runAndroidBuildCommand(command, commandArgs, options = {}) {
    const result = spawnSync(command, commandArgs, {
        cwd: repoRoot,
        ...(options.env === undefined ? {} : { env: options.env }),
        stdio: "inherit",
    });
    if (result.status !== 0) {
        process.exit(result.status ?? 1);
    }
}

export function finalizeAndroidBinary({ binaryPath, label, outputDirectory, target, verifyElf }) {
    if (verifyElf) {
        const info = verifyElf16KbAlignment(binaryPath, target.arch);
        const qualifier = label ? ` ${label}` : "";
        process.stdout.write(
            `verified ${target.key}${qualifier} ELF64 (${info.loadCount} PT_LOAD, min p_align=${info.minAlign})\n`,
        );
    }
    if (outputDirectory !== undefined) {
        const outputPath = resolve(outputDirectory, target.assetName);
        const bytes = readFileSync(binaryPath);
        mkdirSync(dirname(outputPath), { recursive: true });
        copyFileSync(binaryPath, outputPath);
        chmodSync(outputPath, 0o755);
        writeFileSync(
            `${outputPath}.sha256`,
            `${createHash("sha256").update(bytes).digest("hex")}\n`,
            "utf8",
        );
    }
}
