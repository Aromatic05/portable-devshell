import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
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
await mkdir(new URL("../dist/", import.meta.url), { recursive: true });
await writeFile(
    new URL("../dist/devshell-extension.json", import.meta.url),
    `${JSON.stringify(distManifest, null, 2)}\n`,
    "utf8",
);
await cp(new URL("../skills/", import.meta.url), new URL("../dist/skills/", import.meta.url), {
    recursive: true,
});
