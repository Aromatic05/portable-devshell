import { pathToFileURL } from "node:url";

import { packageExtensionRuntime, runRuntimePackagerCli } from "./package-runtime-common.mjs";

export async function packageComputerRuntime(options = {}) {
    return await packageExtensionRuntime({
        assetPrefix: "portable-devshell-computer-runtime",
        options,
        prepareArgs: (runtimeDir, target) => [runtimeDir, "--target", target, "--locked"],
        prepareScriptRelative: "extensions/computer/scripts/prepare-runtime.mjs",
        tempPrefix: "portable-devshell-computer-runtime-",
    });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await runRuntimePackagerCli(packageComputerRuntime);
}
