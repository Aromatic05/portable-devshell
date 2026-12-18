import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { accessExtensionDirectory } from "@portable-devshell/access-extension";
import { artifactExtensionDirectory } from "@portable-devshell/artifact-extension";
import { instanceExtensionDirectory } from "@portable-devshell/instance-extension";
import { commentExtensionDirectory } from "@portable-devshell/comment-extension";
import { direnvExtensionDirectory } from "@portable-devshell/direnv-extension";
import { mcpExtensionDirectory } from "@portable-devshell/mcp-extension";
import { recallExtensionDirectory } from "@portable-devshell/recall-extension";
import { secretExtensionDirectory } from "@portable-devshell/secret-extension";
import { skillExtensionDirectory } from "@portable-devshell/skill-extension";
import { storageExtensionDirectory } from "@portable-devshell/storage-extension";

export interface CliBuiltinExtensionSource {
    readonly id: string;
    readonly path: string;
}

export function resolveCompiledBuiltinDir(id: string, dir: string): string {
    const parent = dirname(dir);
    const resolved =
        basename(dir) === "builtin" && basename(parent) === "src"
            ? join(dirname(parent), "dist", "builtin")
            : basename(dir) === "src"
              ? join(parent, "dist")
              : dir;
    const manifestPath = join(resolved, "devshell-extension.json");
    if (!existsSync(manifestPath)) {
        throw new Error(
            `Builtin extension "${id}" is not built; missing ${manifestPath}. Run "pnpm build" first.`,
        );
    }
    return resolved;
}

export function cliBuiltinExtensionSources(): readonly CliBuiltinExtensionSource[] {
    return Object.freeze(
        (
            [
                ["access", accessExtensionDirectory()],
                ["artifact", artifactExtensionDirectory()],
                ["instance", instanceExtensionDirectory()],
                ["comment", commentExtensionDirectory()],
                ["direnv", direnvExtensionDirectory()],
                ["recall", recallExtensionDirectory()],
                ["skill", skillExtensionDirectory()],
                ["secret", secretExtensionDirectory()],
                ["storage", storageExtensionDirectory()],
                ["mcp", mcpExtensionDirectory()],
            ] as const
        ).map(([id, dir]) => Object.freeze({ id, path: resolveCompiledBuiltinDir(id, dir) })),
    );
}
