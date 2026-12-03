import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TARGET_SPECS = {
    "linux-x64": { arch: "x64", platform: "linux", windows: false },
    "linux-arm64": { arch: "arm64", platform: "linux", windows: false },
    "darwin-x64": {
        arch: "x64",
        platform: "darwin",
        rustTarget: "x86_64-apple-darwin",
        windows: false,
    },
    "darwin-arm64": {
        arch: "arm64",
        platform: "darwin",
        rustTarget: "aarch64-apple-darwin",
        windows: false,
    },
    "windows-x64": {
        arch: "x64",
        platform: "win32",
        rustTarget: "x86_64-pc-windows-msvc",
        windows: true,
    },
    "windows-arm64": {
        arch: "arm64",
        platform: "win32",
        rustTarget: "aarch64-pc-windows-msvc",
        windows: true,
    },
};

function parseArgs(argv) {
    let outDir;
    let target;
    let locked = false;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--target") {
            target = argv[++i];
        } else if (arg === "--locked") {
            locked = true;
        } else if (!arg.startsWith("-") && outDir === undefined) {
            outDir = arg;
        }
    }
    return {
        locked,
        outDir: resolve(outDir ?? "./dist/runtime"),
        target,
    };
}

const { locked, outDir, target } = parseArgs(process.argv.slice(2));
const runtimeRoot = fileURLToPath(new URL("../runtime", import.meta.url));
const spec = target ? TARGET_SPECS[target] : undefined;
if (target && !spec) {
    throw new Error(`Unsupported computer runtime target: ${target}`);
}

const isWindows = spec ? spec.windows : process.platform === "win32";
const platform = spec ? spec.platform : process.platform;
const arch = spec ? spec.arch : process.arch;
const rustTarget = spec?.rustTarget;

const cargoArgs = ["build", "--release", "-p", "devshell-computer-helper"];
if (locked) cargoArgs.push("--locked");
if (rustTarget) cargoArgs.push("--target", rustTarget);

execFileSync("cargo", cargoArgs, {
    cwd: runtimeRoot,
    stdio: "inherit",
});

const metadata = JSON.parse(
    execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
        cwd: runtimeRoot,
        encoding: "utf8",
    }),
);
const targetDir = metadata.target_directory || join(runtimeRoot, "target");
const binName = isWindows ? "devshell-computer-helper.exe" : "devshell-computer-helper";
const builtBinary = rustTarget
    ? join(targetDir, rustTarget, "release", binName)
    : join(targetDir, "release", binName);
const destBinDir = join(outDir, "bin");
await mkdir(destBinDir, { recursive: true });
await copyFile(builtBinary, join(destBinDir, binName));
if (!isWindows) {
    await chmod(join(destBinDir, binName), 0o755);
}
await writeFile(
    join(outDir, "runtime.json"),
    JSON.stringify({ executable: `bin/${binName}`, platform, arch }, null, 2) + "\n",
    "utf8",
);
console.log(`Prepared computer runtime (${platform}-${arch}) at ${outDir}`);
