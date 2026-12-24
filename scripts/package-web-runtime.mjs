import { pathToFileURL } from "node:url";

import { packageExtensionRuntime, runRuntimePackagerCli } from "./package-runtime-common.mjs";

export async function packageWebRuntime(options = {}) {
    return await packageExtensionRuntime({
        assetPrefix: "portable-devshell-web-runtime",
        options,
        prepareArgs: (runtimeDir) => [runtimeDir],
        prepareScriptRelative: "extensions/web/scripts/prepare-runtime.mjs",
        requireHostMatch: true,
        tempPrefix: "portable-devshell-web-runtime-",
    });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await runRuntimePackagerCli(packageWebRuntime);
}
