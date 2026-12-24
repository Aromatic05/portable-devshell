import { existsSync } from "node:fs";
import { resolve } from "node:path";

import {
    createAndroidTargets,
    finalizeAndroidBinary,
    parseAndroidBuildArgs,
    repoRoot,
    runAndroidBuildCommand,
} from "./android-build-common.mjs";
import { ensureAndroidNdkBuild } from "./android-ndk.mjs";

const CARGO_COMMAND = readCommandSpec("PORTABLE_DEVSHELL_BUILD_CARGO", "cargo");
const TARGETS = createAndroidTargets("devshell-android-container");
const { outputDirectory, target, verifyElf } = parseAndroidBuildArgs(
    process.argv.slice(2),
    TARGETS,
    "android container",
);

const sourceBinary = resolve(
    repoRoot,
    "target",
    target.rustTarget,
    "release",
    "devshell-android-container",
);
const buildEnvironment = ensureAndroidNdkBuild(process.env, target);

runAndroidBuildCommand(
    CARGO_COMMAND.command,
    [
        ...CARGO_COMMAND.args,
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

finalizeAndroidBinary({ binaryPath: sourceBinary, outputDirectory, target, verifyElf });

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
        throw new Error(`${environmentName} must be a non-empty JSON string array`);
    }
    return { args: parsed.slice(1), command: parsed[0] };
}
