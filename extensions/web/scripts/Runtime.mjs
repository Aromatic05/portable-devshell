import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const runtimeDependencies = Object.freeze({
    "@mozilla/readability": "0.6.0",
    linkedom: "0.18.15",
    "pdfjs-dist": "5.5.207",
    turndown: "7.2.5",
});

export const runtimeFiles = [
    "Cache.mjs",
    "Fetch.mjs",
    "Parse.mjs",
    "Repo.mjs",
    "Search.mjs",
    "Ssrf.mjs",
    "Staging.mjs",
    "Wire.mjs",
    "helper.mjs",
];

const SHARED_SSRF_SPECIFIER = "../../../packages/shared/dist/network/Ssrf.js";

export async function stageRuntime(root) {
    await copyFile(
        new URL("../../../packages/shared/dist/network/Ssrf.js", import.meta.url),
        join(root, "SsrfCore.mjs"),
    );
    for (const file of runtimeFiles) {
        const src = new URL(`../runtime/${file}`, import.meta.url);
        if (file === "Ssrf.mjs") {
            const text = await readFile(src, "utf8");
            const rewritten = text.replaceAll(`"${SHARED_SSRF_SPECIFIER}"`, '"./SsrfCore.mjs"');
            if (rewritten === text) {
                throw new Error(`Expected runtime/Ssrf.mjs to import ${SHARED_SSRF_SPECIFIER}.`);
            }
            await writeFile(join(root, file), rewritten, "utf8");
            continue;
        }
        await copyFile(src, join(root, file));
    }
}
