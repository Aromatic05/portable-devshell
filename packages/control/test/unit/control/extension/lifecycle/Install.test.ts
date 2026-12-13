import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
import {
    access,
    mkdir,
    readFile,
    readdir,
    rm,
    stat,
    utimes,
    writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
} from "@portable-devshell/extension";
import { controlErrorCodes, type InstanceRuntimeTransport } from "@portable-devshell/shared";
import { direnvExtensionDirectory } from "../../../../../../../extensions/direnv/src/index.ts";

import { createControlExtensionPointRegistry } from "../../../../../src/extension/registration/Points.ts";
import { resolveExecutionDrivers } from "../../../../../src/extension/api/point/execution/index.ts";
import { createArtifactDirectoryArchive } from "../../../../../src/artifact/Archive.ts";
import { ExtensionHost } from "../../../../../src/extension/host/index.ts";
import { CliExtensionCommandService } from "../../../../../src/extension/api/point/cli/command/Service.ts";
import { installOfficialExtensionInControl } from "../../../../../src/extension/manager/CatalogInstall.ts";
import { InstanceRegistry } from "../../../../../src/instance/Registry.ts";
import { ExtensionControlService } from "../../../../../src/extension/manager/index.ts";
import { ExtensionInstallService } from "../../../../../src/extension/install/index.ts";
import { ExtensionLoader } from "../../../../../src/extension/discovery/Loader.ts";
import { ExtensionPathLayout } from "../../../../../src/extension/state/Layout.ts";
import { ExtensionRegistryStore } from "../../../../../src/extension/state/Store.ts";
import { createTestTempDirectory } from "../../../../../../../test/TestTempDirectory.ts";

function unusedInstanceRuntime(): InstanceRuntimeTransport {
    const unused = (): never => {
        throw new Error("Instance runtime is not configured for this fixture.");
    };
    return {
        acquireReference: async () => unused(),
        appendEvent: async () => unused(),
        readEvents: async () => unused(),
        releaseReference: async () => unused(),
        subscribeEvents: async () => unused(),
    };
}

interface Harness {
    cleanup(): Promise<void>;
    host: ExtensionHost;
    paths: ExtensionPathLayout;
    root: string;
    service: ExtensionInstallService;
    source(
        name: string,
        options?: {
            activation?: "eager" | "lazy";
            body?: string;
            commandId?: string;
            hostDependencies?: Readonly<Record<string, string>>;
            id?: string;
            version?: string;
        },
    ): Promise<string>;
}

async function harness(t: test.TestContext, limits = {}): Promise<Harness> {
    const root = await createTestTempDirectory("extension-install");
    const paths = new ExtensionPathLayout({
        dataHome: join(root, "data"),
        homeDirectory: join(root, "home"),
        runtimeRoot: join(root, "runtime"),
    });
    const host = new ExtensionHost({
        loader: new ExtensionLoader({
            readToolCalls: async () => [],
            instances: { list: () => [] } as never,
            instanceRuntime: unusedInstanceRuntime,
            paths,
            points: createControlExtensionPointRegistry(),
        }),
        registry: new ExtensionRegistryStore(paths.registryFile),
    });
    await host.start();
    const cleanup = async () => {
        await host.stop().catch(() => undefined);
        await rm(root, { force: true, recursive: true });
    };
    t.after(cleanup);
    return {
        cleanup,
        host,
        paths,
        root,
        service: new ExtensionInstallService({ host, limits, paths }),
        async source(name, options = {}) {
            const source = join(root, name);
            const id = options.id ?? "example";
            const commandId = options.commandId ?? id;
            await mkdir(source, { recursive: true });
            await writeFile(
                join(source, "devshell-extension.json"),
                `${JSON.stringify({
                    activation: options.activation ?? "lazy",
                    apiVersion: EXTENSION_API_VERSION,
                    capabilities: [],
                    entry: "extension.mjs",
                    extensions: {
                        "cli.native-commands": [
                            { id: commandId, title: commandId },
                        ],
                    },
                    ...(options.hostDependencies === undefined
                        ? {}
                        : { hostDependencies: options.hostDependencies }),
                    id,
                    name: options.id === "skill" ? "Skill" : "Example",
                    schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
                    version: options.version ?? "1.0.0",
                })}\n`,
                "utf8",
            );
            await writeFile(
                join(source, "extension.mjs"),
                options.body ??
                    [
                        "export function activate(context) {",
                        `  context.register({ id: 'cli.native-commands' }, ${JSON.stringify(commandId)}, async () => ({ kind: 'json', value: { version: '1.0.0' } }));`,
                        "}",
                        "",
                    ].join("\n"),
                "utf8",
            );
            return source;
        },
    };
}

async function invokeCliRegistration(
    host: ExtensionHost,
    id: string,
    requestId: string,
): Promise<unknown> {
    const { lease, registration } = await host.acquireRegistration(
        "cli.native-commands",
        id,
    );
    try {
        assert.equal(typeof registration.binding, "function");
        return await Reflect.apply(
            registration.binding as (...args: unknown[]) => unknown,
            undefined,
            [
                [],
                {
                    localOwner: false,
                    requestId,
                    signal: new AbortController().signal,
                },
            ],
        );
    } finally {
        lease.release();
    }
}

test("bundled Direnv installs through the real Control builtin lifecycle", async (t) => {
    const h = await harness(t);
    const source = direnvExtensionDirectory();
    await assert.rejects(h.service.install(source), /reserved for a builtin Extension/u);
    const installed = await h.service.installBuiltin("direnv", source);
    assert.equal(installed.id, "direnv");
    assert.equal(installed.enabled, true);
    assert.ok(installed.selectedGeneration);
    const { lease, registration } = await h.host.acquireRegistration(
        "execution.environment",
        "direnv",
    );
    try {
        assert.deepEqual(registration.binding, {
            name: "direnv",
            version: 1,
            executable: "direnv",
            args: ["export", "json"],
        });
    } finally {
        lease.release();
    }
    const compiled = await resolveExecutionDrivers(h.host);
    assert.deepEqual(compiled.environment, [{
        order: 1,
        name: "direnv",
        content: {},
        phase: "process",
        driver: {
            name: "direnv",
            version: 1,
            executable: "direnv",
            args: ["export", "json"],
        },
    }]);
    await h.host.disable("direnv");
    assert.deepEqual(await resolveExecutionDrivers(h.host), {});
});

test("Extension install materializes, validates, and selects an immutable generation without keeping it active", async (t) => {
    const h = await harness(t);
    const source = await h.source("source-v1");

    const installed = await h.service.install(source);

    assert.equal(installed.id, "example");
    assert.equal(installed.state, "installed");
    assert.equal(installed.activeGeneration, undefined);
    assert.match(
        installed.selectedGeneration ?? "",
        /^v1\.0\.0-[0-9a-f]{64}$/u,
    );
    assert.equal(
        installed.lastKnownGoodGeneration,
        installed.selectedGeneration,
    );
    const generation = installed.selectedGeneration!;
    assert.deepEqual(await invokeCliRegistration(h.host, "example", "ping-1"), {
        kind: "json",
        value: { version: "1.0.0" },
    });
    assert.equal((await h.host.list())[0]?.activeGeneration, generation);
    const generationDirectory = h.paths.generationDirectory(
        "example",
        generation,
    );
    assert.equal(
        (await stat(join(generationDirectory, "extension.mjs"))).isFile(),
        true,
    );
    assert.equal(
        (await readdir(h.paths.codeRoot)).some((name) =>
            name.startsWith(".staging-"),
        ),
        false,
    );
});

test("Extension install publishes an eager generation as an active steady-state runtime", async (t) => {
    const h = await harness(t);
    const source = await h.source("source-eager", { activation: "eager" });

    const installed = await h.service.install(source);

    assert.equal(installed.state, "active");
    assert.equal(installed.activeGeneration, installed.selectedGeneration);
    assert.deepEqual(await invokeCliRegistration(h.host, "example", "eager"), {
        kind: "json",
        value: { version: "1.0.0" },
    });
    assert.equal(
        (await h.host.list())[0]?.activeGeneration,
        installed.selectedGeneration,
    );
    assert.equal(
        (
            await stat(
                h.paths.generationDirectory(
                    "example",
                    installed.selectedGeneration!,
                ),
            )
        ).isDirectory(),
        true,
    );
});

test("builtin Extension identity cannot be replaced by ordinary install", async (t) => {
    const h = await harness(t);
    const source = await h.source("builtin-skill", { id: "skill" });

    await assert.rejects(
        h.service.install(source),
        /reserved for a builtin Extension/u,
    );
    await assert.rejects(
        h.service.install(await h.source("builtin-secret", { id: "secret" })),
        /reserved for a builtin Extension/u,
    );
    await assert.rejects(
        h.service.install(await h.source("builtin-storage", { id: "storage" })),
        /reserved for a builtin Extension/u,
    );
    const commentSource = await h.source("builtin-comment", { id: "comment" });
    await assert.rejects(
        h.service.install(commentSource),
        /reserved for a builtin Extension/u,
    );
    const installedComment = await h.service.installBuiltin(
        "comment",
        commentSource,
    );
    assert.equal(installedComment.id, "comment");
    const control = new ExtensionControlService({
        host: h.host,
        installer: h.service,
    });
    await assert.rejects(
        control.disable("comment"),
        (error: unknown) =>
            (error as { code?: string }).code ===
            controlErrorCodes.extensionAccessDenied,
    );
    await assert.rejects(
        control.remove("comment", false),
        (error: unknown) =>
            (error as { code?: string }).code ===
            controlErrorCodes.extensionAccessDenied,
    );

    const installed = await h.service.installBuiltin("skill", source);

    assert.equal(installed.id, "skill");
    assert.equal(installed.state, "installed");
    assert.equal(installed.activeGeneration, undefined);
    await assert.rejects(
        control.remove("skill", false),
        (error: unknown) =>
            (error as { code?: string }).code ===
            controlErrorCodes.extensionAccessDenied,
    );
    await assert.rejects(
        h.service.installBuiltin(
            "skill",
            await h.source("wrong-builtin", { id: "example" }),
        ),
        /declares id example, expected skill/u,
    );
    await assert.rejects(
        h.service.installBuiltin("unknown", source),
        /is not a registered builtin/u,
    );
});

test("Extension identity is independent from the CLI command namespace", async (t) => {
    const h = await harness(t);
    const installed = await h.service.install(
        await h.source("status-extension", {
            commandId: "custom-command",
            id: "status",
        }),
    );

    assert.equal(installed.id, "status");
    assert.deepEqual(
        await invokeCliRegistration(
            h.host,
            "custom-command",
            "status-extension",
        ),
        { kind: "json", value: { version: "1.0.0" } },
    );
});

test("cli.native-commands may overlay a built-in CLI command id", async (t) => {
    const h = await harness(t);
    const installed = await h.service.install(
        await h.source("status-overlay", {
            commandId: "status",
            id: "ordinary-extension",
        }),
    );

    assert.equal(installed.id, "ordinary-extension");
    assert.deepEqual(
        await invokeCliRegistration(h.host, "status", "status-overlay"),
        { kind: "json", value: { version: "1.0.0" } },
    );
});

test("reinstalling the selected builtin generation preserves lazy startup until first invocation", async (t) => {
    const h = await harness(t);
    const source = await h.source("builtin-skill-lazy", { id: "skill" });
    const first = await h.service.installBuiltin("skill", source);
    assert.equal(first.state, "installed");
    assert.equal(first.activeGeneration, undefined);
    await h.host.stop();

    const host = new ExtensionHost({
        loader: new ExtensionLoader({
            readToolCalls: async () => [],
            instances: { list: () => [] } as never,
            instanceRuntime: unusedInstanceRuntime,
            paths: h.paths,
            points: createControlExtensionPointRegistry(),
        }),
        registry: new ExtensionRegistryStore(h.paths.registryFile),
    });
    await host.start();
    t.after(async () => await host.stop().catch(() => undefined));
    assert.equal((await host.list())[0]?.state, "installed");
    assert.equal((await host.list())[0]?.activeGeneration, undefined);

    const service = new ExtensionInstallService({ host, paths: h.paths });
    const repeated = await service.installBuiltin("skill", source);

    assert.equal(repeated.state, "installed");
    assert.equal(repeated.activeGeneration, undefined);
    assert.equal(repeated.selectedGeneration, first.selectedGeneration);
    assert.deepEqual(
        await invokeCliRegistration(host, "skill", "lazy-builtin"),
        { kind: "json", value: { version: "1.0.0" } },
    );
    assert.equal((await host.list())[0]?.state, "active");
});

test("reinstalling a disabled builtin keeps it disabled across Control restart", async (t) => {
    const h = await harness(t);
    const source = await h.source("builtin-skill-disabled", { id: "skill" });
    const first = await h.service.installBuiltin("skill", source);
    await h.host.disable("skill");
    await h.host.stop();

    const host = new ExtensionHost({
        loader: new ExtensionLoader({
            readToolCalls: async () => [],
            instances: { list: () => [] } as never,
            instanceRuntime: unusedInstanceRuntime,
            paths: h.paths,
            points: createControlExtensionPointRegistry(),
        }),
        registry: new ExtensionRegistryStore(h.paths.registryFile),
    });
    await host.start();
    try {
        assert.equal((await host.list())[0]?.state, "disabled");
        const service = new ExtensionInstallService({ host, paths: h.paths });
        const repeated = await service.installBuiltin("skill", source);

        assert.equal(repeated.enabled, false);
        assert.equal(repeated.state, "disabled");
        assert.equal(repeated.selectedGeneration, first.selectedGeneration);
        await assert.rejects(
            host.acquireRegistration("cli.native-commands", "skill"),
            /No Extension registration/u,
        );
    } finally {
        await host.stop();
    }
});

test("updating a disabled Extension selects the new generation without enabling it", async (t) => {
    const h = await harness(t);
    const firstSource = await h.source("disabled-update-v1", {
        id: "example",
        version: "1.0.0",
    });
    const first = await h.service.install(firstSource);
    await h.host.disable("example");
    const secondSource = await h.source("disabled-update-v2", {
        id: "example",
        version: "2.0.0",
    });

    const updated = await h.service.install(secondSource);

    assert.equal(updated.enabled, false);
    assert.equal(updated.state, "disabled");
    assert.notEqual(updated.selectedGeneration, first.selectedGeneration);
    await assert.rejects(
        h.host.acquireRegistration("cli.native-commands", "example"),
        /No Extension registration/u,
    );
});

test("reinstalling required Comment heals a legacy disabled registry entry", async (t) => {
    const h = await harness(t);
    const source = await h.source("builtin-comment-required", {
        id: "comment",
    });
    await h.service.installBuiltin("comment", source);
    await h.host.disable("comment");
    assert.equal((await h.host.list())[0]?.state, "disabled");

    const repeated = await h.service.installBuiltin("comment", source);

    assert.equal(repeated.enabled, true);
    assert.equal(repeated.state, "installed");
});

test("builtin Extension generation resolves host runtime dependencies without copying node_modules", async (t) => {
    const h = await harness(t);
    const source = await h.source("builtin-mcp-host-dependency", {
        body: [
            'import { Client } from "@modelcontextprotocol/client";',
            "export function activate(context) {",
            "  context.register({ id: 'cli.native-commands' }, 'mcp', async () => ({ kind: 'json', value: { clientType: typeof Client } }));",
            "}",
            "",
        ].join("\n"),
        hostDependencies: { "@modelcontextprotocol/client": "^2.0.0" },
        id: "mcp",
    });

    const installed = await h.service.installBuiltin("mcp", source);

    assert.equal(installed.state, "installed");
    assert.equal(installed.activeGeneration, undefined);
    assert.deepEqual(
        await invokeCliRegistration(h.host, "mcp", "host-dependency"),
        { kind: "json", value: { clientType: "function" } },
    );
    assert.equal(
        (await h.host.list())[0]?.activeGeneration,
        installed.selectedGeneration,
    );
    assert.equal(
        await exists(
            join(
                h.paths.generationDirectory(
                    "mcp",
                    installed.selectedGeneration!,
                ),
                "node_modules",
                "@modelcontextprotocol",
                "client",
            ),
        ),
        false,
    );
});

test("catalog install returns the active generation after a lazy runtime command", async (t) => {
    const h = await harness(t);
    const bundle = join(h.root, "web.dsext");
    await createArtifactDirectoryArchive(await h.source("web", { id: "web" }), bundle);
    const assets = new Map([
        ["portable-devshell-web.dsext", await readFile(bundle)],
        ["portable-devshell-web-runtime-darwin-x64.tar.gz", Buffer.from("runtime")],
    ]);
    const port = new ExtensionControlService({ host: h.host, installer: h.service });
    const result = await installOfficialExtensionInControl({
        cliCommands: new CliExtensionCommandService(h.host, { surface: "native" }),
        extensionId: "web",
        fetchImpl: async (input) => {
            const name = String(input).split("/").pop()!;
            const bytes = assets.get(name.replace(/\.sha256$/u, ""));
            assert.ok(bytes, name);
            return new Response(name.endsWith(".sha256")
                ? createHash("sha256").update(bytes).digest("hex")
                : new Uint8Array(bytes));
        },
        instances: new InstanceRegistry([{
            config: { enabled: true, name: "remote", provider: "ssh" },
            supervision: { handshake: { platform: { os: "macos", arch: "x86_64" } } },
        } as never]),
        port,
        version: "1.4.0",
    });
    assert.equal(result.runtimeInstall?.status, "installed", result.runtimeInstall?.reason);
    assert.equal(result.runtimeInstall?.instance, "remote");
    assert.equal(result.extension.state, "active");
    assert.deepEqual(result.extension, (await port.list())[0]);
});

test("Extension install accepts the hardened .dsext archive and ignores mtime in generation identity", async (t) => {
    const h = await harness(t);
    const source = await h.source("archive-source");
    const bundle = join(h.root, "example.dsext");
    await createArtifactDirectoryArchive(source, bundle);

    const first = await h.service.install(bundle);
    const now = new Date(Date.now() + 60_000);
    await utimes(join(source, "extension.mjs"), now, now);
    const secondBundle = join(h.root, "example-new-mtime.dsext");
    await createArtifactDirectoryArchive(source, secondBundle);
    const second = await h.service.install(secondBundle);

    assert.equal(second.selectedGeneration, first.selectedGeneration);
    assert.equal(second.activeGeneration, undefined);
    assert.deepEqual(await readdir(join(h.paths.codeRoot, "example")), [
        first.selectedGeneration,
    ]);
});

test("Extension .dsext round-trips multi-chunk file bytes exactly", async (t) => {
    const h = await harness(t);
    const source = await h.source("archive-multichunk");
    const chunkSize = 64 * 1024;
    const payload = Buffer.alloc(chunkSize * 3 + 123);
    payload.fill(0x11, 0, chunkSize);
    payload.fill(0x22, chunkSize, chunkSize * 2);
    payload.fill(0x33, chunkSize * 2, chunkSize * 3);
    payload.fill(0x44, chunkSize * 3);
    await writeFile(join(source, "payload.bin"), payload);
    const bundle = join(h.root, "multichunk.dsext");
    await createArtifactDirectoryArchive(source, bundle);

    const installed = await h.service.install(bundle);
    const installedPayload = await readFile(
        join(
            h.paths.generationDirectory(
                "example",
                installed.selectedGeneration!,
            ),
            "payload.bin",
        ),
    );

    assert.deepEqual(installedPayload, payload);
});

test("Extension candidate activation failure removes only the new generation and preserves the active one", async (t) => {
    const h = await harness(t);
    const goodSource = await h.source("good", { version: "1.0.0" });
    const good = await h.service.install(goodSource);
    assert.deepEqual(
        await invokeCliRegistration(
            h.host,
            "example",
            "activate-good-before-upgrade",
        ),
        { kind: "json", value: { version: "1.0.0" } },
    );
    assert.equal(
        (await h.host.list())[0]?.activeGeneration,
        good.selectedGeneration,
    );
    const badSource = await h.source("bad", {
        body: "export async function activate() { throw new Error('bad activation'); }\n",
        version: "2.0.0",
    });

    await assert.rejects(h.service.install(badSource), /bad activation/u);

    const records = await h.host.list();
    assert.equal(records[0]?.activeGeneration, good.selectedGeneration);
    assert.equal(records[0]?.selectedGeneration, good.selectedGeneration);
    assert.deepEqual(
        await invokeCliRegistration(h.host, "example", "ping-after-failure"),
        { kind: "json", value: { version: "1.0.0" } },
    );
    assert.deepEqual(await readdir(join(h.paths.codeRoot, "example")), [
        good.selectedGeneration,
    ]);
});

test("Extension install enforces logical source limits before materialization", async (t) => {
    const h = await harness(t, { maxFileBytes: 32 });
    const source = await h.source("oversized", {
        body: "export function activate() {}\n",
    });

    await assert.rejects(
        h.service.install(source),
        /file exceeds the byte limit/u,
    );
    assert.deepEqual(await h.host.list(), []);
    assert.equal(
        (await readdir(h.paths.codeRoot)).some((name) =>
            name.startsWith(".staging-"),
        ),
        false,
    );
});

test("Extension install rejects private node_modules trees in favor of hostDependencies", async (t) => {
    const h = await harness(t);
    const source = await h.source("private-node-modules");
    const dependencyDirectory = join(
        source,
        "node_modules",
        "example-dependency",
    );
    await mkdir(dependencyDirectory, { recursive: true });
    await writeFile(
        join(dependencyDirectory, "index.js"),
        "export default 1;\n",
        "utf8",
    );

    await assert.rejects(
        h.service.install(source),
        /shared host dependencies instead of private node_modules/u,
    );
    assert.deepEqual(await h.host.list(), []);
});

test("Extension install enforces extraction budgets for .dsext archives", async (t) => {
    const h = await harness(t);
    const source = await h.source("archive-oversized", {
        body: `${"// payload padding\n".repeat(16)}export function activate() {}\n`,
    });
    const bundle = join(h.root, "oversized.dsext");
    await createArtifactDirectoryArchive(source, bundle);
    const constrained = new ExtensionInstallService({
        host: h.host,
        limits: { maxFileBytes: 96 },
        paths: h.paths,
    });

    await assert.rejects(constrained.install(bundle), /file limit/u);
    assert.deepEqual(await h.host.list(), []);
    assert.equal(
        (await readdir(h.paths.codeRoot)).some((name) =>
            name.startsWith(".staging-"),
        ),
        false,
    );
});

test("Extension remove disables routing, waits for the leased generation to drain, then deletes code but preserves state", async (t) => {
    const h = await harness(t);
    const source = await h.source("drain", {
        body: [
            "import { writeFileSync } from 'node:fs';",
            "import { join } from 'node:path';",
            "let disposedFile;",
            "export function activate(context) {",
            "  disposedFile = join(context.paths.stateDirectory, 'disposed.txt');",
            "  context.register({ id: 'cli.native-commands' }, 'example', async () => ({ kind: 'text', text: 'released' }));",
            "}",
            "export function deactivate() { writeFileSync(disposedFile, 'disposed\\n'); }",
            "",
        ].join("\n"),
    });
    const installed = await h.service.install(source);
    assert.deepEqual(
        await invokeCliRegistration(h.host, "example", "before-remove"),
        { kind: "text", text: "released" },
    );
    await waitFor(async () => (await h.host.list())[0]?.state === "active");
    const disposedPath = join(h.paths.stateDirectory("example"), "disposed.txt");
    // Installing validates a candidate and retires it before first activation.
    // Its deactivate() writes this marker; only the active generation's
    // subsequent retirement is relevant to the remove/drain contract.
    await rm(disposedPath, { force: true });
    // Hold the real host Registration Lease, not a blocked sandbox invocation:
    // this exercises exactly the ownership that prevents generation disposal.
    const { lease } = await h.host.acquireRegistration("cli.native-commands", "example");
    let removed = false;
    let removal: ReturnType<typeof h.service.remove> | undefined;
    try {
        assert.equal(lease.retirementSignal.aborted, false);
        await writeFile(
            join(h.paths.stateDirectory("example"), "state.txt"),
            "keep\n",
            "utf8",
        );
        removal = h.service.remove("example").then((value) => {
            removed = true;
            return value;
        });
        await waitFor(async () => (await h.host.list())[0]?.state === "disabled");
        assert.equal(removed, false);
        assert.equal(lease.retirementSignal.aborted, true);
        assert.equal(
            await exists(
                h.paths.generationDirectory(
                    "example",
                    installed.selectedGeneration!,
                ),
            ),
            true,
        );
        await assert.rejects(
            invokeCliRegistration(h.host, "example", "new-hold"),
            /No Extension registration/u,
        );
        assert.equal(await exists(disposedPath), false);
    } finally {
        // Release before the harness's Host cleanup hook: an assertion failure
        // must never turn the expected drain into a circular wait.
        lease.release();
    }
    assert.ok(removal);
    assert.deepEqual(await removal, {
        id: "example",
        purged: false,
        removed: true,
    });
    assert.equal(
        await readFile(disposedPath, "utf8"),
        "disposed\n",
    );
    assert.equal(await exists(join(h.paths.codeRoot, "example")), false);
    assert.equal(
        await exists(join(h.paths.stateDirectory("example"), "state.txt")),
        true,
    );
    assert.deepEqual(await h.host.list(), []);
});

test("Extension remove surfaces dispose failure before deleting the installed generation", async (t) => {
    const h = await harness(t);
    const source = await h.source("dispose-failure", {
        body: [
            "import { existsSync } from 'node:fs';",
            "import { join } from 'node:path';",
            "let stateDirectory;",
            "export function activate(context) {",
            "  stateDirectory = context.paths.stateDirectory;",
            "  context.register({ id: 'cli.native-commands' }, 'example', async () => ({ kind: 'text', text: 'ok' }));",
            "}",
            "export function deactivate() {",
            "  if (existsSync(join(stateDirectory, 'fail-dispose'))) throw new Error('dispose failed during remove');",
            "}",
            "",
        ].join("\n"),
    });
    const installed = await h.service.install(source);
    const generationDirectory = h.paths.generationDirectory(
        "example",
        installed.selectedGeneration!,
    );
    await writeFile(
        join(h.paths.stateDirectory("example"), "fail-dispose"),
        "fail\n",
        "utf8",
    );
    assert.deepEqual(
        await invokeCliRegistration(
            h.host,
            "example",
            "activate-dispose-failure",
        ),
        { kind: "text", text: "ok" },
    );

    await assert.rejects(
        h.service.remove("example"),
        (error: unknown) =>
            error instanceof AggregateError &&
            error.errors.some(
                (candidate) =>
                    candidate instanceof Error &&
                    /dispose failed during remove/u.test(candidate.message),
            ),
    );

    assert.equal(await exists(generationDirectory), true);
    assert.equal((await h.host.list())[0]?.state, "disabled");
});

test("Extension remove --purge deletes mutable state after the runtime has drained", async (t) => {
    const h = await harness(t);
    await h.service.install(await h.source("purge"));
    await writeFile(
        join(h.paths.stateDirectory("example"), "state.txt"),
        "purge\n",
        "utf8",
    );
    await mkdir(h.paths.dataDirectory("example"), { recursive: true });
    await writeFile(
        join(h.paths.dataDirectory("example"), "data.txt"),
        "purge data\n",
        "utf8",
    );

    assert.deepEqual(await h.service.remove("example", true), {
        id: "example",
        purged: true,
        removed: true,
    });
    assert.equal(await exists(h.paths.stateDirectory("example")), false);
    assert.equal(await exists(h.paths.dataDirectory("example")), false);
});

async function exists(path: string): Promise<boolean> {
    return await access(path).then(
        () => true,
        () => false,
    );
}

async function waitFor(predicate: () => Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(
        "Timed out waiting for Extension install state transition.",
    );
}


test("post-rename directory sync EIO preserves selected code across Host restart", async (t) => {
    const h = await harness(t);
    const first = await h.service.install(await h.source("durability-v1"));
    const source = await h.source("durability-v2", { version: "2.0.0" });
    const originalOpen = fs.open;
    let injected = false;
    const mocked = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
        const handle = await originalOpen(...args);
        if (!injected && args[0] === dirname(h.paths.registryFile) && args[1] === "r") {
            injected = true;
            t.mock.method(handle, "sync", async () => {
                throw Object.assign(new Error("registry directory sync EIO"), { code: "EIO" });
            });
        }
        return handle;
    });
    syncBuiltinESMExports();
    try {
        await assert.rejects(h.service.install(source), /registry directory sync EIO/u);
    } finally {
        mocked.mock.restore();
        syncBuiltinESMExports();
    }
    assert.equal(injected, true);
    const persisted = await new ExtensionRegistryStore(h.paths.registryFile).read();
    const selected = persisted.extensions.example!.selectedGeneration!;
    assert.notEqual(selected, first.selectedGeneration);
    assert.equal(persisted.extensions.example!.lastKnownGoodGeneration, selected);
    assert.equal(await exists(h.paths.generationDirectory("example", selected)), true);
    assert.equal((await h.host.list())[0]?.selectedGeneration, first.selectedGeneration);
    await h.host.stop();
    const restarted = await restartHost(t, h);
    assert.equal((await restarted.list())[0]?.selectedGeneration, selected);
    assert.equal((await restarted.list())[0]?.state, "installed");
    await invokeCliRegistration(restarted, "example", "after-eio-restart");
});

for (const purge of [false, true]) {
    test(`remove owns same-id reinstall through filesystem cleanup (purge=${purge})`, async (t) => {
        const h = await harness(t);
        await h.service.install(await h.source("race-old"));
        const source = await h.source("race-new", { version: "2.0.0" });
        const otherSource = await h.source("race-other", { id: "other" });
        const entered = deferred();
        const release = deferred();
        const originalRm = fs.rm;
        let blocked = false;
        const mocked = t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
            if (!blocked && args[0] === join(h.paths.codeRoot, "example")) {
                blocked = true;
                assert.deepEqual(await h.host.list(), []);
                entered.resolve();
                await release.promise;
            }
            return await originalRm(...args);
        });
        syncBuiltinESMExports();
        const removal = h.service.remove("example", purge);
        await entered.promise;
        const installer = new ExtensionInstallService({ host: h.host, paths: h.paths });
        let installed = false;
        const installation = installer.install(source).then(async (record) => {
            installed = true;
            for (const directory of [
                h.paths.runtimeDirectory("example", record.selectedGeneration!),
                h.paths.stateDirectory("example"), h.paths.dataDirectory("example"),
            ]) {
                await mkdir(directory, { recursive: true });
                await writeFile(join(directory, "new-data"), "new");
            }
            return record;
        });
        try {
            await installer.install(otherSource);
            await new Promise((resolve) => setTimeout(resolve, 100));
            assert.equal(installed, false, "same-id install waits while unrelated ID proceeds");
        } finally {
            release.resolve();
            await Promise.allSettled([removal, installation]);
            mocked.mock.restore();
            syncBuiltinESMExports();
        }
        assert.deepEqual(await removal, { id: "example", purged: purge, removed: true });
        const record = await installation;
        assert.equal(await exists(h.paths.generationDirectory("example", record.selectedGeneration!)), true);
        for (const directory of [
            h.paths.runtimeDirectory("example", record.selectedGeneration!),
            h.paths.stateDirectory("example"), h.paths.dataDirectory("example"),
        ]) {
            assert.equal(await readFile(join(directory, "new-data"), "utf8"), "new");
        }
        await h.host.stop();
        const restarted = await restartHost(t, h);
        assert.equal((await restarted.list()).find((entry) => entry.id === "example")?.selectedGeneration, record.selectedGeneration);
        await invokeCliRegistration(restarted, "example", "after-reinstall-restart");
        const restartedInstaller = new ExtensionInstallService({ host: restarted, paths: h.paths });
        await restartedInstaller.remove("example", true);
        assert.equal(await exists(h.paths.stateDirectory("example")), false);
    });
}

function deferred(): { promise: Promise<void>; resolve(): void } {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
}

async function restartHost(t: test.TestContext, h: Harness): Promise<ExtensionHost> {
    const restarted = new ExtensionHost({
        loader: new ExtensionLoader({
            readToolCalls: async () => [],
            instances: { list: () => [] } as never,
            instanceRuntime: unusedInstanceRuntime,
            paths: h.paths,
            points: createControlExtensionPointRegistry(),
        }),
        registry: new ExtensionRegistryStore(h.paths.registryFile),
    });
    t.after(async () => await restarted.stop());
    await restarted.start();
    return restarted;
}

test("pre-rename registry file sync EIO cleans only the unselected new generation", async (t) => {
    const h = await harness(t);
    const first = await h.service.install(await h.source("pre-rename-v1"));
    const source = await h.source("pre-rename-v2", { version: "2.0.0" });
    const originalOpen = fs.open;
    let injected = false;
    const mocked = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
        const handle = await originalOpen(...args);
        if (!injected && String(args[0]).startsWith(`${h.paths.registryFile}.`) && args[1] === "wx") {
            injected = true;
            t.mock.method(handle, "sync", async () => { throw new Error("registry file sync EIO"); });
        }
        return handle;
    });
    syncBuiltinESMExports();
    try {
        await assert.rejects(h.service.install(source), /registry file sync EIO/u);
    } finally {
        mocked.mock.restore();
        syncBuiltinESMExports();
    }
    assert.equal(injected, true);
    assert.deepEqual(await readdir(join(h.paths.codeRoot, "example")), [first.selectedGeneration]);
    assert.equal((await h.host.list())[0]?.selectedGeneration, first.selectedGeneration);
    assert.equal((await new ExtensionRegistryStore(h.paths.registryFile).read()).extensions.example?.selectedGeneration, first.selectedGeneration);
});

test("install retains failed candidate code and blocks name reuse until real drain", async (t) => {
    const root = await createTestTempDirectory("extension-install-failed-candidate");
    t.after(async () => await rm(root, { recursive: true, force: true }));
    const paths = new ExtensionPathLayout({ dataHome: join(root, "data"), homeDirectory: join(root, "home"), runtimeRoot: join(root, "runtime") });
    let healthy = false; let activations = 0; let disposals = 0;
    const host = new ExtensionHost({ registry: new ExtensionRegistryStore(paths.registryFile), loader: new ExtensionLoader({
        readToolCalls: async () => [], instances: { list: () => [] } as never, instanceRuntime: unusedInstanceRuntime,
        paths, points: createControlExtensionPointRegistry(),
        importer: async () => ({ activate() { activations++; }, deactivate() { disposals++; if (!healthy) throw new Error("candidate dispose failed"); } }),
    }) });
    await host.start(); t.after(async () => { healthy = true; await host.stop(); });
    const installer = new ExtensionInstallService({ host, paths });
    const source = join(root, "source"); await mkdir(source);
    await writeFile(join(source, "extension.mjs"), "export function activate() {}\n");
    await writeFile(join(source, "devshell-extension.json"), JSON.stringify({ id: "example", name: "Example", version: "1.0.0", activation: "lazy", apiVersion: EXTENSION_API_VERSION, schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION, entry: "extension.mjs", capabilities: [], extensions: {} }));
    await assert.rejects(installer.install(source), /retaining code until candidate drain/);
    const generations = await readdir(join(paths.codeRoot, "example"));
    assert.equal(generations.length, 1);
    await access(join(paths.codeRoot, "example", generations[0]!, "extension.mjs"));
    await assert.rejects(installer.install(source), /failed to drain/);
    assert.equal(activations, 1);
    await assert.rejects(installer.remove("example", false), /not installed/);
    healthy = true;
    await installer.install(source);
    assert.equal(activations, 2);
    assert.equal(disposals, 5);
    await installer.remove("example", false);
    await assert.rejects(access(join(paths.codeRoot, "example")), { code: "ENOENT" });
});

test("Extension install rejects manifest id mismatch against expectedExtensionId before publishing any generation", async (t) => {
    const h = await harness(t);
    const browserSource = await h.source("browser-masquerade", { id: "browser" });

    await assert.rejects(
        h.service.install(browserSource, { expectedExtensionId: "agent" }),
        /manifest id "browser" does not match expected extension "agent"/u,
    );

    assert.deepEqual(await h.host.list(), []);
    await assert.rejects(access(join(h.paths.codeRoot, "browser")), {
        code: "ENOENT",
    });
    await assert.rejects(access(join(h.paths.codeRoot, "agent")), {
        code: "ENOENT",
    });
});
