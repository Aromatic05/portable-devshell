import { copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { inlineExtensionShared } from "../../../scripts/inline-extension-shared.mjs";
import {
    browserCapabilityDescriptor,
    browserViewerCapabilityDescriptor,
} from "../dist/BrowserCapability.js";
import { playwrightCliVersion, playwrightCoreVersion, runtimeHelperFiles } from "./Runtime.mjs";

const source = JSON.parse(
    await readFile(new URL("../devshell-extension.json", import.meta.url), "utf8"),
);
const distManifest = {
    ...source,
    extensions: {
        ...source.extensions,
        "capability.objects": [browserCapabilityDescriptor, browserViewerCapabilityDescriptor],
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
    { file: "UrlGuard.js", target: "./SsrfCore.js" },
    { file: "Wire.js", target: "./WireCore.js" },
    { file: "Session.js", target: "./WorkerSessionCore.js" },
    { file: "Browser.js", target: "./WorkerRuntimeCore.js" },
]);

const runtimeDir = new URL("runtime/", distDir);
await mkdir(runtimeDir, { recursive: true });
for (const file of runtimeHelperFiles) {
    if (file === "UrlGuard.mjs") {
        await copyFile(new URL("UrlGuard.js", distDir), new URL(file, runtimeDir));
        continue;
    }
    if (file === "SsrfCore.js" || file === "WireCore.js") {
        await copyFile(new URL(file, distDir), new URL(file, runtimeDir));
        continue;
    }
    await copyFile(new URL(`../runtime/${file}`, import.meta.url), new URL(file, runtimeDir));
}
await writeFile(
    new URL("manifest.json", runtimeDir),
    `${JSON.stringify(
        {
            helperFiles: runtimeHelperFiles,
            playwrightCliVersion,
            playwrightCoreVersion,
        },
        null,
        2,
    )}\n`,
    "utf8",
);
