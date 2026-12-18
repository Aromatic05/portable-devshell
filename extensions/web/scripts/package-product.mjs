import { cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { runtimeDependencies, stageRuntime } from "./Runtime.mjs";

const run = promisify(execFile);
const output = process.argv[2];
if (!output)
    throw new Error(
        "Usage: pnpm package-product <new product directory> [prepared runtime directory]",
    );

const destination = resolve(output);
try {
    await stat(destination);
    throw new Error("Product directory already exists.");
} catch (error) {
    if (error.code !== "ENOENT") throw error;
}

const staging = join(dirname(destination), `.web-product-${randomUUID()}`);
await mkdir(staging, { recursive: true });
try {
    await cp(new URL("../dist/", import.meta.url), join(staging, "extension"), { recursive: true });
    await cp(new URL("../README.md", import.meta.url), join(staging, "README.md"));
    const runtime = join(staging, "runtime");
    const prepared = process.argv[3];
    if (prepared) {
        const source = resolve(prepared);
        const manifest = JSON.parse(await readFile(join(source, "runtime.json"), "utf8"));
        if (!["bin/node", "bin/node.exe"].includes(manifest.executable)) {
            throw new Error("Prepared Web runtime has an invalid executable.");
        }
        await mkdir(runtime);
        for (const directory of ["bin", "node_modules"]) {
            await cp(join(source, directory), join(runtime, directory), { recursive: true });
        }
        await stageRuntime(runtime);
        await writeFile(
            join(runtime, "package.json"),
            JSON.stringify({ private: true, type: "module" }),
        );
        await writeFile(
            join(runtime, "runtime.json"),
            `${JSON.stringify({ ...manifest, dependencies: runtimeDependencies }, null, 4)}\n`,
        );
    } else {
        await run(
            process.execPath,
            [fileURLToPath(new URL("./prepare-runtime.mjs", import.meta.url)), runtime],
            {
                timeout: 300_000,
            },
        );
    }
    await rename(staging, destination);
    console.log(destination);
} finally {
    await rm(staging, { recursive: true, force: true });
}
