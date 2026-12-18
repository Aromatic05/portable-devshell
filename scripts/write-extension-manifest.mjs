import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const [sourcePath, targetPath] = args;
if (!sourcePath || !targetPath) {
    throw new Error(
        "Usage: write-extension-manifest.mjs <source> <target> [--entry <entry>] [--copy <src> <dest>] [module:export ...]",
    );
}

let entry = "index.js";
const copies = [];
const descriptorSpecs = [];
for (let i = 2; i < args.length; i += 1) {
    if (args[i] === "--entry") {
        entry = args[++i];
        if (!entry) throw new Error("--entry requires a value.");
    } else if (args[i] === "--copy") {
        const src = args[++i];
        const dest = args[++i];
        if (!src || !dest) throw new Error("--copy requires <src> <dest>.");
        copies.push([src, dest]);
    } else {
        descriptorSpecs.push(args[i]);
    }
}

const source = JSON.parse(await readFile(resolve(sourcePath), "utf8"));
const descriptors = [];
for (const spec of descriptorSpecs) {
    const splitAt = spec.lastIndexOf(":");
    if (splitAt <= 0 || splitAt === spec.length - 1)
        throw new Error(`Invalid descriptor spec "${spec}"; expected <modulePath>:<exportName>.`);
    const modPath = spec.slice(0, splitAt);
    const exportName = spec.slice(splitAt + 1);
    const mod = await import(pathToFileURL(resolve(modPath)).href);
    if (mod[exportName] === undefined)
        throw new Error(`Missing export "${exportName}" in ${modPath}.`);
    descriptors.push(mod[exportName]);
}

const extensions =
    descriptors.length > 0
        ? { ...source.extensions, "capability.objects": descriptors }
        : source.extensions;
const manifest = { ...source, entry, ...(extensions === undefined ? {} : { extensions }) };

const resolvedTarget = resolve(targetPath);
await mkdir(dirname(resolvedTarget), { recursive: true });
await writeFile(resolvedTarget, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

for (const [src, dest] of copies) {
    await cp(resolve(src), resolve(dest), { recursive: true });
}
