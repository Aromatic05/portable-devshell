import { copyFile, cp, mkdir, writeFile } from "node:fs/promises";
import {
    playwrightCliVersion,
    playwrightCoreVersion,
    runtimeHelperFiles,
} from "./Runtime.mjs";

await copyFile(
    new URL("../devshell-extension.json", import.meta.url),
    new URL("../dist/devshell-extension.json", import.meta.url),
);
await cp(
    new URL("../skills/", import.meta.url),
    new URL("../dist/skills/", import.meta.url),
    { recursive: true },
);
const runtimeDir = new URL("../dist/runtime/", import.meta.url);
await mkdir(runtimeDir, { recursive: true });
for (const file of runtimeHelperFiles) {
    await copyFile(
        new URL(`../runtime/${file}`, import.meta.url),
        new URL(`../dist/runtime/${file}`, import.meta.url),
    );
}
await writeFile(
    new URL("../dist/runtime/manifest.json", import.meta.url),
    `${JSON.stringify(
        {
            helperFiles: runtimeHelperFiles,
            playwrightCliVersion,
            playwrightCoreVersion,
        },
        null,
        4,
    )}\n`,
    "utf8",
);
