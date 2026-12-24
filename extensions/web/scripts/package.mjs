import { cp, readFile, writeFile } from "node:fs/promises";
import { inlineExtensionShared } from "../../../scripts/inline-extension-shared.mjs";
import { webCapabilityDescriptor } from "../dist/WebCapability.js";

const source = JSON.parse(
    await readFile(new URL("../devshell-extension.json", import.meta.url), "utf8"),
);
const distManifest = {
    ...source,
    extensions: {
        ...source.extensions,
        "capability.objects": [webCapabilityDescriptor],
    },
};
const distDir = new URL("../dist/", import.meta.url);
await writeFile(
    new URL("devshell-extension.json", distDir),
    `${JSON.stringify(distManifest, null, 2)}\n`,
    "utf8",
);
await cp(new URL("../skills/", import.meta.url), new URL("skills/", distDir), {
    recursive: true,
});
await inlineExtensionShared(distDir, [
    { file: "Wire.js", target: "./WireCore.js" },
    { file: "Session.js", target: "./WorkerSessionCore.js" },
    { file: "WebRuntime.js", target: "./WorkerRuntimeCore.js" },
]);
