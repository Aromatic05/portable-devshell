import { copyFile } from "node:fs/promises";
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

export async function stageRuntime(root) {
    for (const file of runtimeFiles) {
        await copyFile(new URL(`../runtime/${file}`, import.meta.url), join(root, file));
    }
}
