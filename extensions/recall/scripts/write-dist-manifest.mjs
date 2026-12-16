import { mkdir, readFile, writeFile } from "node:fs/promises";

import { recallCapabilityDescriptor } from "../dist/builtin/RecallCapability.js";

const sourceUrl = new URL(
    "../src/builtin/devshell-extension.json",
    import.meta.url,
);
const source = JSON.parse(await readFile(sourceUrl, "utf8"));
const distManifest = {
    ...source,
    entry: "index.js",
    extensions: {
        "capability.objects": [recallCapabilityDescriptor],
    },
};

const target = new URL(
    "../dist/builtin/devshell-extension.json",
    import.meta.url,
);
await mkdir(new URL("../dist/builtin/", import.meta.url), { recursive: true });
await writeFile(target, `${JSON.stringify(distManifest, null, 4)}\n`, "utf8");
