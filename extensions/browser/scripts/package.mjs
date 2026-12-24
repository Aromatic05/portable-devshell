import { copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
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
await writeFile(
    new URL("../dist/devshell-extension.json", import.meta.url),
    `${JSON.stringify(distManifest, null, 2)}\n`,
    "utf8",
);
await cp(new URL("../skills/", import.meta.url), new URL("../dist/skills/", import.meta.url), {
    recursive: true,
});
// Inline canonical SSRF core from @portable-devshell/shared so dist/ and staged runtime are self-contained.
await copyFile(
    new URL("../../../packages/shared/dist/network/Ssrf.js", import.meta.url),
    new URL("../dist/SsrfCore.js", import.meta.url),
);
const builtGuardUrl = new URL("../dist/UrlGuard.js", import.meta.url);
const builtGuardSource = await readFile(builtGuardUrl, "utf8");
const rewrittenGuard = builtGuardSource.replaceAll(
    '"@portable-devshell/shared"',
    '"./SsrfCore.js"',
);
if (rewrittenGuard === builtGuardSource && !builtGuardSource.includes('"./SsrfCore.js"')) {
    throw new Error("Expected dist/UrlGuard.js to import @portable-devshell/shared.");
}
await writeFile(builtGuardUrl, rewrittenGuard, "utf8");

const runtimeDir = new URL("../dist/runtime/", import.meta.url);
await mkdir(runtimeDir, { recursive: true });
for (const file of runtimeHelperFiles) {
    if (file === "UrlGuard.mjs") {
        await copyFile(
            new URL("../dist/UrlGuard.js", import.meta.url),
            new URL(`../dist/runtime/${file}`, import.meta.url),
        );
        continue;
    }
    if (file === "SsrfCore.js") {
        await copyFile(
            new URL("../dist/SsrfCore.js", import.meta.url),
            new URL(`../dist/runtime/${file}`, import.meta.url),
        );
        continue;
    }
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
        2,
    )}\n`,
    "utf8",
);
