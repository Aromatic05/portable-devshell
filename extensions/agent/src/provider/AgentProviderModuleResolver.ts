import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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
