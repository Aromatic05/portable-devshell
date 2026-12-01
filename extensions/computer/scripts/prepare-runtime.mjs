import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const outDir = resolve(process.argv[2] ?? "./dist/runtime");
const runtimeRoot = new URL("../runtime", import.meta.url).pathname;

execFileSync("cargo", ["build", "--release", "-p", "devshell-computer-helper"], {
    cwd: runtimeRoot,
    stdio: "inherit",
});

const binName = process.platform === "win32" ? "devshell-computer-helper.exe" : "devshell-computer-helper";
const builtBinary = join(runtimeRoot, "target", "release", binName);
const destBinDir = join(outDir, "bin");
await mkdir(destBinDir, { recursive: true });
await copyFile(builtBinary, join(destBinDir, binName));
if (process.platform !== "win32") {
    await chmod(join(destBinDir, binName), 0o755);
}
await writeFile(
    join(outDir, "runtime.json"),
    JSON.stringify({ executable: `bin/${binName}`, platform: process.platform, arch: process.arch }, null, 2) + "\n",
    "utf8",
);
console.log(`Prepared computer runtime at ${outDir}`);
