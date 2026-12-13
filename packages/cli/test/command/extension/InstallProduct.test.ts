import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
    executeExtensionCommand,
    parseExtensionCommand,
    resolveExtensionInstallSource,
} from "../../../src/command/extension/Command.js";

test("resolveExtensionInstallSource detects product root and sibling runtime directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-ext-product-"));
    try {
        const productDir = join(root, "web-product");
        const extDir = join(productDir, "extension");
        const rtDir = join(productDir, "runtime");
        await mkdir(extDir, { recursive: true });
        await mkdir(rtDir, { recursive: true });
        await writeFile(join(extDir, "devshell-extension.json"), "{}");
        await writeFile(join(rtDir, "runtime.json"), "{}");

        assert.deepEqual(await resolveExtensionInstallSource(productDir), {
            extensionSource: extDir,
            runtimeDirectory: rtDir,
        });
        assert.deepEqual(await resolveExtensionInstallSource(extDir), {
            extensionSource: extDir,
            runtimeDirectory: rtDir,
        });

        const standaloneDir = join(root, "standalone-ext");
        await mkdir(standaloneDir, { recursive: true });
        await writeFile(join(standaloneDir, "devshell-extension.json"), "{}");
        assert.deepEqual(await resolveExtensionInstallSource(standaloneDir), {
            extensionSource: standaloneDir,
        });
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("extension install auto-installs product runtime onto default instance unless --no-runtime is set", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-ext-install-"));
    try {
        const productDir = join(root, "web-product");
        const extDir = join(productDir, "extension");
        const rtDir = join(productDir, "runtime");
        await mkdir(extDir, { recursive: true });
        await mkdir(rtDir, { recursive: true });
        await writeFile(join(extDir, "devshell-extension.json"), "{}");
        await writeFile(join(rtDir, "runtime.json"), "{}");

        const installedSources: string[] = [];
        const cliCalls: Array<{ argv: readonly string[]; commandId: string }> = [];
        const written: unknown[] = [];
        const context = {
            clients: {
                cli: {
                    async command(commandId: string, argv: readonly string[]) {
                        cliCalls.push({ argv, commandId });
                        return { kind: "json" as const, value: { generation: "gen-1", transferredBytes: 123 } };
                    },
                },
                extension: {
                    async install(source: string) {
                        installedSources.push(source);
                        return { enabled: true, id: "web", state: "installed" };
                    },
                },
            },
            stderr: { isTTY: false, write() {} },
            stdout: { write() {} },
            writeJson(value: unknown) {
                written.push(value);
            },
        };

        const parsed = parseExtensionCommand(["install", productDir]);
        await executeExtensionCommand(parsed, context as never);

        assert.deepEqual(installedSources, [extDir]);
        assert.deepEqual(cliCalls, [
            { argv: ["runtime", "install", rtDir], commandId: "web" },
        ]);
        assert.equal((written[0] as { runtimeInstall?: { status: string } }).runtimeInstall?.status, "installed");

        // With --no-runtime, skip runtime install even for product directories.
        const parsedNoRuntime = parseExtensionCommand(["install", "--no-runtime", productDir]);
        await executeExtensionCommand(parsedNoRuntime, context as never);
        assert.equal(cliCalls.length, 1);
        assert.equal((written[1] as { runtimeInstall?: unknown }).runtimeInstall, undefined);
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});
