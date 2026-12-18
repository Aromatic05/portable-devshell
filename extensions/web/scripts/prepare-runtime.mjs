import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runtimeDependencies, stageRuntime } from "./Runtime.mjs";

const run = promisify(execFile);
const destination = process.argv[2];
if (!destination) throw new Error("Usage: pnpm prepare-runtime <empty output directory>");

const root = resolve(destination);
const executable = process.platform === "win32" ? "bin/node.exe" : "bin/node";
await mkdir(root, { recursive: false });
await mkdir(join(root, "bin"));
await copyFile(process.execPath, join(root, executable));
await chmod(join(root, executable), 0o755);
await writeFile(
    join(root, "package.json"),
    `${JSON.stringify({ private: true, type: "module" }, null, 4)}\n`,
);

const packages = Object.entries(runtimeDependencies).map(([name, version]) => `${name}@${version}`);
const npmArgs = [
    "install",
    "--omit=dev",
    "--ignore-scripts",
    "--no-bin-links",
    "--no-audit",
    "--no-fund",
    "--save-exact",
    ...packages,
];
if (process.platform === "win32") {
    await run(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "npm", ...npmArgs], {
        cwd: root,
        timeout: 180_000,
    });
} else {
    await run("npm", npmArgs, { cwd: root, timeout: 180_000 });
}
await stageRuntime(root);
await writeFile(
    join(root, "runtime.json"),
    `${JSON.stringify(
        {
            executable,
            platform: process.platform,
            architecture: process.arch,
            dependencies: runtimeDependencies,
        },
        null,
        4,
    )}\n`,
);
console.log(root);
