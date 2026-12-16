import { mkdir, readFile, writeFile } from "node:fs/promises";

import { artifactCapabilityDescriptor } from "../dist/builtin/ArtifactCapability.js";

const sourceUrl = new URL("../src/builtin/devshell-extension.json", import.meta.url);
const source = JSON.parse(await readFile(sourceUrl, "utf8"));
const compiledExtensions = {
    "capability.objects": [artifactCapabilityDescriptor],
};
const distManifest = {
    ...source,
    entry: "index.js",
    extensions: compiledExtensions,
};

const target = new URL(
    "../dist/builtin/devshell-extension.json",
    import.meta.url,
);
await mkdir(new URL("../dist/builtin/", import.meta.url), { recursive: true });
await writeFile(target, `${JSON.stringify(distManifest, null, 4)}\n`, "utf8");
