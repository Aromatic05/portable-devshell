import { copyFile, readdir, readFile, writeFile } from "node:fs/promises";

const sharedDist = new URL("../packages/shared/dist/", import.meta.url);

async function rewriteSpecifier(fileUrl, from, to) {
    const source = await readFile(fileUrl, "utf8");
    const rewritten = source.replaceAll(from, to);
    if (rewritten === source && !source.includes(to)) {
        throw new Error(`Expected ${fileUrl.pathname} to import ${from}.`);
    }
    if (rewritten !== source) {
        await writeFile(fileUrl, rewritten, "utf8");
    }
}

/**
 * Inlines canonical pure helpers from @portable-devshell/shared into an extension's dist/
 * so packaged .dsext bundles have zero runtime dependency on @portable-devshell/shared.
 */
export async function inlineExtensionShared(distDirUrl, rewrites) {
    await copyFile(new URL("extension/Wire.js", sharedDist), new URL("WireCore.js", distDirUrl));
    const sessionCoreUrl = new URL("WorkerSessionCore.js", distDirUrl);
    await copyFile(new URL("extension/WorkerSession.js", sharedDist), sessionCoreUrl);
    await rewriteSpecifier(sessionCoreUrl, '"./Wire.js"', '"./WireCore.js"');
    await copyFile(
        new URL("extension/WorkerRuntime.js", sharedDist),
        new URL("WorkerRuntimeCore.js", distDirUrl),
    );
    if (rewrites.some((entry) => entry.target === "./SsrfCore.js")) {
        await copyFile(new URL("network/Ssrf.js", sharedDist), new URL("SsrfCore.js", distDirUrl));
    }
    for (const { file, target } of rewrites) {
        await rewriteSpecifier(
            new URL(file, distDirUrl),
            '"@portable-devshell/shared"',
            `"${target}"`,
        );
    }
    for (const entry of await readdir(distDirUrl, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
        const text = await readFile(new URL(entry.name, distDirUrl), "utf8");
        if (
            text.includes('"@portable-devshell/shared"') ||
            text.includes("'@portable-devshell/shared'")
        ) {
            throw new Error(
                `Packaged extension file ${entry.name} still imports @portable-devshell/shared.`,
            );
        }
    }
}
