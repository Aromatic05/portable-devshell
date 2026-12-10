import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const extensionRoot = fileURLToPath(new URL("../", import.meta.url));
const sharedDistRoot = resolve(extensionRoot, "../../packages/shared/dist");
const builtinDistRoot = resolve(extensionRoot, "dist/builtin");
const targetProjectionRoot = resolve(
    builtinDistRoot,
    "provider/_shared",
);
const projectionModulePath = resolve(
    builtinDistRoot,
    "provider/AgentToolProjection.js",
);

const VENDORED_SHARED_ENTRYPOINTS = [
    "execution/toolcall/AgentTaskHandles.js",
    "execution/toolcall/AgentProjection.js",
    "execution/toolcall/Type.js",
];

const RELATIVE_IMPORT_PATTERN =
    /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']/gu;
const BARE_IMPORT_PATTERN =
    /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^."'/][^"']*)["']/gu;
const INTERNAL_DEVSHELL_IMPORT_PATTERN =
    /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](@portable-devshell\/[^"']+)["']/gu;

async function collectVendoredFiles(entrypoints) {
    const visited = new Set();
    const queue = [...entrypoints];
    while (queue.length > 0) {
        const relativePath = queue.shift();
        if (visited.has(relativePath)) continue;
        visited.add(relativePath);
        const sourcePath = resolve(sharedDistRoot, relativePath);
        const sourceText = await readFile(sourcePath, "utf8");
        const bareImports = [...sourceText.matchAll(BARE_IMPORT_PATTERN)].map(
            (match) => match[1],
        );
        if (bareImports.length > 0) {
            throw new Error(
                `Vendored shared projection module ${relativePath} must not have external imports: ${bareImports.join(", ")}`,
            );
        }
        for (const match of sourceText.matchAll(RELATIVE_IMPORT_PATTERN)) {
            const resolvedImport = resolve(dirname(sourcePath), match[1]);
            const nextRelative = relative(sharedDistRoot, resolvedImport);
            if (nextRelative.startsWith("..")) {
                throw new Error(
                    `Vendored shared projection module ${relativePath} imports outside shared dist: ${match[1]}`,
                );
            }
            if (!visited.has(nextRelative)) queue.push(nextRelative);
        }
    }
    return [...visited];
}

async function main() {
    const vendoredFiles = await collectVendoredFiles(
        VENDORED_SHARED_ENTRYPOINTS,
    );
    for (const relativePath of vendoredFiles) {
        const sourcePath = join(sharedDistRoot, relativePath);
        const destPath = join(targetProjectionRoot, relativePath);
        await mkdir(dirname(destPath), { recursive: true });
        await copyFile(sourcePath, destPath);
    }

    await writeFile(
        join(targetProjectionRoot, "index.js"),
        [
            'export * from "./execution/toolcall/AgentProjection.js";',
            'export * from "./execution/toolcall/AgentTaskHandles.js";',
            'export * from "./execution/toolcall/Type.js";',
            "",
        ].join("\n"),
        "utf8",
    );

    const projectionSource = await readFile(projectionModulePath, "utf8");
    const rewritten = projectionSource.replaceAll(
        '"@portable-devshell/shared"',
        '"./_shared/index.js"',
    );
    if (rewritten === projectionSource) {
        throw new Error(
            "Expected dist/builtin/provider/AgentToolProjection.js to import @portable-devshell/shared.",
        );
    }
    await writeFile(projectionModulePath, rewritten, "utf8");

    await assertNoInternalDevshellImports(builtinDistRoot);
    await assertNoInternalDevshellImportsFromEntrypoint(
        resolve(extensionRoot, "dist/index.js"),
    );
}

async function assertNoInternalDevshellImportsFromEntrypoint(entryFile) {
    const visited = new Set();
    const queue = [entryFile];
    while (queue.length > 0) {
        const current = queue.shift();
        if (visited.has(current)) continue;
        visited.add(current);
        const content = await readFile(current, "utf8");
        for (const match of content.matchAll(INTERNAL_DEVSHELL_IMPORT_PATTERN)) {
            const specifier = match[1];
            if (
                specifier !== "@portable-devshell/extension" &&
                !specifier.startsWith("@portable-devshell/extension/")
            ) {
                throw new Error(
                    `Extension runtime graph module ${current} must not import internal package ${specifier}.`,
                );
            }
        }
        for (const match of content.matchAll(RELATIVE_IMPORT_PATTERN)) {
            const nextFile = resolve(dirname(current), match[1]);
            if (nextFile.endsWith(".js") && !visited.has(nextFile)) {
                queue.push(nextFile);
            }
        }
    }
}

async function assertNoInternalDevshellImports(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = join(directory, entry.name);
        if (entry.isDirectory()) {
            await assertNoInternalDevshellImports(fullPath);
            continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
        const content = await readFile(fullPath, "utf8");
        for (const match of content.matchAll(INTERNAL_DEVSHELL_IMPORT_PATTERN)) {
            const specifier = match[1];
            if (
                specifier !== "@portable-devshell/extension" &&
                !specifier.startsWith("@portable-devshell/extension/")
            ) {
                throw new Error(
                    `Extension builtin output ${fullPath} must not import internal package ${specifier}.`,
                );
            }
        }
    }
}

await main();
