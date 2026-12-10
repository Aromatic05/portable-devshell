import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
    AGENT_PROVIDER_HOST_MODULE_ROOT_ENV,
    AGENT_PROVIDER_MODULE_ROOT_ENV,
} from "../../src/provider/AgentProviderModuleResolver.ts";

const execFileAsync = promisify(execFile);

test("AgentProviderModuleResolver resolves import-only ESM packages from providerRoot", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pds-provider-resolver-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const thinExtensionDir = join(root, "thin-extension");
    const providerRoot = join(root, "provider-root");
    const esmPkgDir = join(providerRoot, "node_modules", "@test-scope", "esm-only");
    const hostRoot = join(root, "host-root");
    const internalPkgDir = join(hostRoot, "node_modules", "@portable-devshell", "fake-internal");

    await mkdir(thinExtensionDir, { recursive: true });
    await mkdir(esmPkgDir, { recursive: true });
    await mkdir(internalPkgDir, { recursive: true });

    await writeFile(
        join(providerRoot, "package.json"),
        JSON.stringify({ name: "provider-root", private: true, type: "module" }),
    );
    await writeFile(
        join(esmPkgDir, "package.json"),
        JSON.stringify({
            exports: {
                ".": {
                    import: "./index.js",
                    types: "./index.d.ts",
                },
            },
            name: "@test-scope/esm-only",
            type: "module",
            version: "1.0.0",
        }),
    );
    await writeFile(
        join(esmPkgDir, "index.js"),
        'export const marker = "esm-only-ok";\n',
    );

    await writeFile(
        join(hostRoot, "package.json"),
        JSON.stringify({ name: "host-root", private: true, type: "module" }),
    );
    await writeFile(
        join(internalPkgDir, "package.json"),
        JSON.stringify({
            exports: {
                ".": {
                    import: "./index.js",
                },
            },
            name: "@portable-devshell/fake-internal",
            type: "module",
            version: "1.0.0",
        }),
    );
    await writeFile(
        join(internalPkgDir, "index.js"),
        'export const internalMarker = "host-esm-ok";\n',
    );

    const entryFile = join(thinExtensionDir, "entry.mjs");
    await writeFile(
        entryFile,
        [
            'import { marker } from "@test-scope/esm-only";',
            'import { internalMarker } from "@portable-devshell/fake-internal";',
            "console.log(JSON.stringify({ internalMarker, marker }));",
        ].join("\n"),
    );

    const resolverModule = fileURLToPath(
        new URL("../../src/provider/AgentProviderModuleResolver.ts", import.meta.url),
    );
    const { stdout } = await execFileAsync(
        process.execPath,
        ["--import", resolverModule, entryFile],
        {
            env: {
                ...process.env,
                [AGENT_PROVIDER_HOST_MODULE_ROOT_ENV]: hostRoot,
                [AGENT_PROVIDER_MODULE_ROOT_ENV]: providerRoot,
            },
        },
    );

    assert.deepEqual(JSON.parse(stdout.trim()), {
        internalMarker: "host-esm-ok",
        marker: "esm-only-ok",
    });
});
