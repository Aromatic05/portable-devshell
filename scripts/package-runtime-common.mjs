import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { sha256File } from "./sha256-file.mjs";

export const repoRoot = fileURLToPath(new URL("../", import.meta.url));

export function defaultRuntimeTarget() {
    const os =
        process.platform === "win32"
            ? "windows"
            : process.platform === "darwin"
              ? "darwin"
              : "linux";
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    return `${os}-${arch}`;
}

export function readCliOption(args, name) {
    const index = args.indexOf(name);
    if (index === -1) return undefined;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
        throw new Error(`${name} requires a value`);
    }
    return value;
}

function runChecked(command, args, cwd) {
    const result = spawnSync(command, args, { cwd, env: process.env, stdio: "inherit" });
    if (result.status !== 0) {
        throw new Error(
            `${command} ${args.join(" ")} failed with exit code ${result.status ?? "unknown"}.`,
        );
    }
}

export async function packageExtensionRuntime({
    assetPrefix,
    options = {},
    prepareArgs,
    prepareScriptRelative,
    requireHostMatch = false,
    tempPrefix,
}) {
    const expectedLocalTarget = defaultRuntimeTarget();
    const target = options.target ?? expectedLocalTarget;
    if (requireHostMatch && target !== expectedLocalTarget) {
        throw new Error(
            `Web runtime target ${target} must be packaged on a matching host (${expectedLocalTarget}).`,
        );
    }
    const outputDirectory = resolve(repoRoot, options.outputDirectory ?? "release-assets");
    const stagingRoot = await mkdtemp(join(tmpdir(), tempPrefix));
    const runtimeDir = join(stagingRoot, "runtime");
    const archivePath = resolve(outputDirectory, `${assetPrefix}-${target}.tar.gz`);
    const prepareScript = resolve(repoRoot, prepareScriptRelative);

    try {
        await mkdir(outputDirectory, { recursive: true });
        runChecked(process.execPath, [prepareScript, ...prepareArgs(runtimeDir, target)], repoRoot);
        await rm(archivePath, { force: true });
        runChecked("tar", ["-czf", archivePath, "-C", runtimeDir, "."], repoRoot);
        const digest = await sha256File(archivePath);
        await writeFile(`${archivePath}.sha256`, `${digest}  ${basename(archivePath)}\n`, "utf8");
        return { archivePath };
    } finally {
        await rm(stagingRoot, { force: true, recursive: true });
    }
}

export async function runRuntimePackagerCli(packager) {
    const args = process.argv.slice(2);
    const result = await packager({
        outputDirectory: readCliOption(args, "--output-dir"),
        target: readCliOption(args, "--target"),
    });
    process.stdout.write(`${result.archivePath}\n${result.archivePath}.sha256\n`);
}
