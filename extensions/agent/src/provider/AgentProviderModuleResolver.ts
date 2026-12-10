import { existsSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const AGENT_PROVIDER_MODULE_ROOT_ENV =
    "PORTABLE_DEVSHELL_AGENT_PROVIDER_MODULE_ROOT";
export const AGENT_PROVIDER_HOST_MODULE_ROOT_ENV =
    "PORTABLE_DEVSHELL_AGENT_HOST_MODULE_ROOT";

const root = process.env[AGENT_PROVIDER_MODULE_ROOT_ENV];
const hostRoot = process.env[AGENT_PROVIDER_HOST_MODULE_ROOT_ENV];
if (root !== undefined && root.length > 0) {
    registerAgentProviderModuleResolver(
        root,
        hostRoot === undefined || hostRoot.length === 0 ? undefined : hostRoot,
    );
}

export function resolveAgentHostModuleRoot(): string | undefined {
    const configured = process.env[AGENT_PROVIDER_HOST_MODULE_ROOT_ENV];
    if (configured !== undefined && configured.length > 0) {
        return configured;
    }
    const candidates: string[] = [];
    if (process.argv[1] !== undefined && process.argv[1].length > 0) {
        candidates.push(dirname(resolve(process.argv[1])));
    }
    try {
        const extensionUrl = import.meta.resolve("@portable-devshell/extension");
        if (extensionUrl.startsWith("file:")) {
            candidates.push(dirname(fileURLToPath(extensionUrl)));
        }
    } catch {
        // Ignore when the host extension package is not resolvable from this context.
    }
    for (const start of candidates) {
        let current = start;
        for (;;) {
            if (
                existsSync(join(current, "package.json")) &&
                existsSync(
                    join(current, "node_modules", "@portable-devshell", "shared"),
                )
            ) {
                return current;
            }
            const parent = dirname(current);
            if (parent === current) break;
            current = parent;
        }
    }
    return undefined;
}

export function registerAgentProviderModuleResolver(
    providerRoot: string,
    coreRoot?: string,
): void {
    const providerPackagePath = join(providerRoot, "package.json");
    const providerParentUrl = pathToFileURL(providerPackagePath).href;
    const requireFromProvider = createRequire(providerPackagePath);
    const corePackagePath =
        coreRoot === undefined ? undefined : join(coreRoot, "package.json");
    const hostParentUrl =
        corePackagePath === undefined
            ? undefined
            : pathToFileURL(corePackagePath).href;
    const requireFromHost =
        corePackagePath === undefined
            ? undefined
            : createRequire(corePackagePath);
    registerHooks({
        resolve(specifier, context, nextResolve) {
            try {
                return nextResolve(specifier, context);
            } catch (error) {
                if (!isBareSpecifier(specifier)) throw error;
                const internal = isDevshellInternal(specifier);
                const fallbackParentUrl = internal
                    ? hostParentUrl
                    : providerParentUrl;
                const fallbackRequire = internal
                    ? requireFromHost
                    : requireFromProvider;
                if (
                    fallbackParentUrl !== undefined &&
                    context.parentURL !== fallbackParentUrl
                ) {
                    try {
                        return nextResolve(specifier, {
                            ...context,
                            parentURL: fallbackParentUrl,
                        });
                    } catch {
                        // Fall through to CJS resolution when ESM resolution fails.
                    }
                }
                if (fallbackRequire === undefined) throw error;
                try {
                    return {
                        shortCircuit: true,
                        url: pathToFileURL(
                            fallbackRequire.resolve(specifier),
                        ).href,
                    };
                } catch {
                    throw error;
                }
            }
        },
    });
}

function isBareSpecifier(specifier: string): boolean {
    return (
        !specifier.startsWith(".") &&
        !specifier.startsWith("/") &&
        !specifier.startsWith("node:") &&
        !specifier.startsWith("file:")
    );
}

function isDevshellInternal(specifier: string): boolean {
    return specifier.startsWith("@portable-devshell/");
}
