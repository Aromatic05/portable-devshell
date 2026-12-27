import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginOption } from "vite";

const localNodeModules = resolve(import.meta.dirname, "node_modules");
const fallbackWebNodeModules = resolve(
    import.meta.dirname,
    "../../../../packages/web/node_modules",
);

function resolveInstalledPackage(pkgPath: string): string {
    const localCandidate = resolve(localNodeModules, pkgPath);
    if (existsSync(localCandidate)) {
        return localCandidate;
    }
    return resolve(fallbackWebNodeModules, pkgPath);
}

async function loadReactPlugin(): Promise<PluginOption> {
    const pluginEntry = resolveInstalledPackage("@vitejs/plugin-react/dist/index.js");
    const mod = (await import(pathToFileURL(pluginEntry).href)) as {
        default: () => PluginOption;
    };
    return mod.default();
}

const hasLocalReact = existsSync(resolve(localNodeModules, "react"));

const fallbackAliases: Record<string, string> = hasLocalReact
    ? {}
    : {
          "react/jsx-dev-runtime": resolve(fallbackWebNodeModules, "react/jsx-dev-runtime.js"),
          "react/jsx-runtime": resolve(fallbackWebNodeModules, "react/jsx-runtime.js"),
          "react-dom/client": resolve(fallbackWebNodeModules, "react-dom/client.js"),
          "react-dom": resolve(fallbackWebNodeModules, "react-dom"),
          react: resolve(fallbackWebNodeModules, "react"),
          "@fontsource/jetbrains-mono": resolve(
              fallbackWebNodeModules,
              "@fontsource/jetbrains-mono",
          ),
          "@testing-library/react": resolve(fallbackWebNodeModules, "@testing-library/react"),
          "@testing-library/jest-dom/vitest": resolve(
              fallbackWebNodeModules,
              "@testing-library/jest-dom/vitest.js",
          ),
          "@testing-library/jest-dom": resolve(fallbackWebNodeModules, "@testing-library/jest-dom"),
      };

export default async function createConfig() {
    const reactPlugin = await loadReactPlugin();
    return {
        base: "./",
        build: {
            outDir: "dist",
            emptyOutDir: true,
            assetsInlineLimit: 0,
            rolldownOptions: {
                output: {
                    codeSplitting: {
                        groups: [
                            {
                                name: "vendor-react",
                                test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
                                priority: 20,
                            },
                            {
                                name: "vendor-schema",
                                test: /node_modules[\\/](?:zod|protobufjs|long|@protobufjs)[\\/]/,
                                priority: 15,
                            },
                            {
                                name: "vendor-markdown",
                                test: /node_modules[\\/](?:marked|marked-cjk-friendly|highlight\.js|diff)[\\/]/,
                                priority: 14,
                            },
                        ],
                    },
                },
            },
        },
        plugins: [reactPlugin],
        resolve: {
            alias: {
                "@portable-devshell/harness-contracts": resolve(
                    import.meta.dirname,
                    "../contracts/src/index.ts",
                ),
                "@portable-devshell/harness-client-runtime": resolve(
                    import.meta.dirname,
                    "../client-runtime/src/index.ts",
                ),
                "@portable-devshell/shared": resolve(
                    import.meta.dirname,
                    "../../../../packages/shared/src/index.ts",
                ),
                ...fallbackAliases,
            },
        },
        test: {
            environment: "jsdom",
            setupFiles: ["./test/setup.ts"],
        },
    };
}
