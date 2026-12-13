import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { sha256File } from "./sha256-file.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const prepareScript = resolve(repoRoot, "extensions/web/scripts/prepare-runtime.mjs");

function defaultTarget() {
    const os =
        process.platform === "win32"
            ? "windows"
            : process.platform === "darwin"
              ? "darwin"
              : "linux";
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    return `${os}-${arch}`;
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

async function writeSha256(filePath) {
    const digest = await sha256File(filePath);
    await writeFile(`${filePath}.sha256`, `${digest}  ${basename(filePath)}\n`, "utf8");
}

function runChecked(command, args, cwd) {
    const result = spawnSync(command, args, {
        cwd,
        env: process.env,
        stdio: "inherit",
    });
    if (result.status !== 0) {
        throw new Error(
            `${command} ${args.join(" ")} failed with exit code ${result.status ?? "unknown"}.`,
        );
    }
}

export async function packageWebRuntime(options = {}) {
    const target = options.target ?? defaultTarget();
    const expectedLocalTarget = defaultTarget();
    if (target !== expectedLocalTarget) {
        throw new Error(
            `Web runtime target ${target} must be packaged on a matching host (${expectedLocalTarget}).`,
        );
    }
    const outputDirectory = resolve(repoRoot, options.outputDirectory ?? "release-assets");
    const stagingRoot = await mkdtemp(join(tmpdir(), "portable-devshell-web-runtime-"));
    const runtimeDir = join(stagingRoot, "runtime");
    const archivePath = resolve(
        outputDirectory,
        `portable-devshell-web-runtime-${target}.tar.gz`,
    );

    try {
        await mkdir(outputDirectory, { recursive: true });
        runChecked(process.execPath, [prepareScript, runtimeDir], repoRoot);
        await rm(archivePath, { force: true });
        runChecked("tar", ["-czf", archivePath, "-C", runtimeDir, "."], repoRoot);
        await writeSha256(archivePath);
        return { archivePath };
    } finally {
        await rm(stagingRoot, { force: true, recursive: true });
    }
}

if (
    process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    const args = process.argv.slice(2);
    const result = await packageWebRuntime({
        outputDirectory: readOption(args, "--output-dir"),
        target: readOption(args, "--target"),
    });
    process.stdout.write(`${result.archivePath}\n${result.archivePath}.sha256\n`);
}
