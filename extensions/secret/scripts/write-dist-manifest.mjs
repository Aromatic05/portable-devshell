import { cp, mkdir, readFile, writeFile } from "node:fs/promises";

import { secretCapabilityDescriptor } from "../dist/builtin/SecretCapability.js";

const sourceUrl = new URL(
    "../src/builtin/devshell-extension.json",
    import.meta.url,
);
const source = JSON.parse(await readFile(sourceUrl, "utf8"));
const compiledExtensions = {
    "capability.objects": [secretCapabilityDescriptor],
    "skill.entries": source.extensions["skill.entries"],
    "toolcall.rewrite": source.extensions["toolcall.rewrite"],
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
await cp(
    new URL("../src/builtin/skills", import.meta.url),
    new URL("../dist/builtin/skills", import.meta.url),
    { recursive: true },
);
