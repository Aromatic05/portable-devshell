import { copyFile, cp } from "node:fs/promises";

await copyFile(
    new URL("../devshell-extension.json", import.meta.url),
    new URL("../dist/devshell-extension.json", import.meta.url),
);
await cp(
    new URL("../skills/", import.meta.url),
    new URL("../dist/skills/", import.meta.url),
    { recursive: true },
);
