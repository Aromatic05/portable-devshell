import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { inlineExtensionShared } from "../../../scripts/inline-extension-shared.mjs";
import {
    computerCapabilityDescriptor,
    computerViewerCapabilityDescriptor,
} from "../dist/ComputerCapability.js";

const source = JSON.parse(
    await readFile(new URL("../devshell-extension.json", import.meta.url), "utf8"),
);
const distManifest = {
    ...source,
    extensions: {
        ...source.extensions,
        "capability.objects": [computerCapabilityDescriptor, computerViewerCapabilityDescriptor],
    },
};
const distDir = new URL("../dist/", import.meta.url);
await mkdir(distDir, { recursive: true });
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
    { file: "Computer.js", target: "./WorkerRuntimeCore.js" },
]);
