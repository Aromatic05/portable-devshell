import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
    executeExtensionCommand,
    parseBrowserRuntimePrepareCommand,
    parseExtensionCommand,
    resolveExtensionInstallSource,
} from "../../../src/command/extension/Command.js";
import {
    renderExtensionCatalog,
    renderExtensionInspect,
    renderExtensionList,
} from "../../../src/command/extension/Render.js";

function createMockContext(overrides: Record<string, unknown> = {}) {
    const writtenValues: Array<{ text: string; value: unknown }> = [];
    const writtenJson: unknown[] = [];
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const stdin = Readable.from([]);
    return {
        context: {
            clients: {
                cli: {
                    async command() {
                        return { kind: "json" as const, value: {} };
                    },
                },
                extension: {
                    async disable(id: string) {
                        return { enabled: false, id, retired: [], state: "disabled" };
                    },
                    async enable(id: string) {
                        return { enabled: true, id, retired: [], state: "installed" };
                    },
                    async get(id: string) {
                        return {
                            enabled: true,
                            id,
                            retired: [],
                            selectedGeneration: "gen-1",
                            state: "installed",
                            version: "0.1.0",
                        };
                    },
                    async install() {
                        return {
                            enabled: true,
                            id: "web",
                            retired: [],
                            state: "installed",
                            version: "0.1.0",
                        };
                    },
                    async installFromCatalog(id: string) {
                        return {
                            extension: {
                                enabled: true,
                                id,
                                retired: [],
                                selectedGeneration: `gen-${id}`,
                                state: "installed",
                                version: "0.1.0",
                            },
                            version: "1.4.0",
                        };
                    },
                    async list() {
                        return [];
                    },
                    async reload(id: string) {
                        return { enabled: true, id, retired: [], state: "active" };
                    },
                    async remove(id: string, purge?: boolean) {
                        return { id, purged: purge === true, removed: true as const };
                    },
                },
            },
            outputFormat: "text" as const,
            stderr: {
                isTTY: false,
                write(chunk: string) {
                    stderrChunks.push(chunk);
                },
            },
            stdin,
            stdout: {
                write(chunk: string) {
                    stdoutChunks.push(chunk);
                },
            },
            version: () => "1.4.0",
            writeJson(value: unknown) {
                writtenJson.push(value);
            },
            writeRecords(values: readonly unknown[], text: string) {
                writtenValues.push({ text, value: values });
            },
            writeValue(value: unknown, text: string) {
                writtenValues.push({ text, value });
            },
            ...overrides,
        },
        stderrChunks,
        stdoutChunks,
        writtenJson,
        writtenValues,
    };
}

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
        const mock = createMockContext({
            clients: {
                cli: {
                    async command(commandId: string, argv: readonly string[]) {
                        cliCalls.push({ argv, commandId });
                        return {
                            kind: "json" as const,
                            value: { generation: "gen-1", transferredBytes: 123 },
                        };
                    },
                },
                extension: {
                    async install(source: string) {
                        installedSources.push(source);
                        return {
                            enabled: true,
                            id: "web",
                            retired: [],
                            state: "installed",
                            version: "0.1.0",
                        };
                    },
                },
            },
        });

        const parsed = parseExtensionCommand(["install", productDir]);
        await executeExtensionCommand(parsed, mock.context as never);

        assert.deepEqual(installedSources, [extDir]);
        assert.deepEqual(cliCalls, [{ argv: ["runtime", "install", rtDir], commandId: "web" }]);
        assert.equal(
            (mock.writtenValues[0]!.value as { runtimeInstall?: { status: string } }).runtimeInstall
                ?.status,
            "installed",
        );
        assert.match(mock.writtenValues[0]!.text, /Installed extension "web"/u);
        assert.match(mock.writtenValues[0]!.text, /Runtime: installed/u);

        const parsedNoRuntime = parseExtensionCommand(["install", "--no-runtime", productDir]);
        await executeExtensionCommand(parsedNoRuntime, mock.context as never);
        assert.equal(cliCalls.length, 1);
        assert.equal(
            (mock.writtenValues[1]!.value as { runtimeInstall?: unknown }).runtimeInstall,
            undefined,
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("official catalog names take priority over same-named CWD directories while explicit ./path installs locally", async () => {
    const tempDir = await realpath(await mkdtemp(join(tmpdir(), "devshell-cwd-shadow-")));
    const previousCwd = process.cwd();
    try {
        // Create a local directory literally named "web" in CWD (P1 repro).
        const localWebDir = join(tempDir, "web");
        await mkdir(localWebDir, { recursive: true });
        await writeFile(join(localWebDir, "devshell-extension.json"), "{}");
        process.chdir(tempDir);

        const catalogCalls: Array<{ id: string; options: unknown }> = [];
        const localCalls: string[] = [];
        const mock = createMockContext({
            clients: {
                cli: {
                    async command() {
                        return { kind: "json" as const, value: {} };
                    },
                },
                extension: {
                    async install(source: string) {
                        localCalls.push(source);
                        return {
                            enabled: true,
                            id: "web",
                            retired: [],
                            state: "installed",
                            version: "0.1.0",
                        };
                    },
                    async installFromCatalog(id: string, options: unknown) {
                        catalogCalls.push({ id, options });
                        return {
                            extension: {
                                enabled: true,
                                id,
                                retired: [],
                                state: "installed",
                                version: "0.1.0",
                            },
                            runtimeInstall: {
                                hint: 'Run "devshell extension install web --version 1.4.0 --instance pc" once the target instance is ready.',
                                instance: "pc",
                                reason: "worker offline",
                                status: "skipped",
                            },
                            version: "1.4.0",
                        };
                    },
                    async list() {
                        return [
                            {
                                enabled: true,
                                id: "web",
                                retired: [],
                                state: "installed",
                                version: "0.1.0",
                            },
                        ];
                    },
                },
            },
        });

        // Bare "web" resolves to official catalog, NOT ./web.
        await executeExtensionCommand(
            parseExtensionCommand(["install", "web", "--version", "1.4.0", "--instance", "pc"]),
            mock.context as never,
        );
        assert.deepEqual(localCalls, []);
        assert.deepEqual(catalogCalls, [
            { id: "web", options: { instance: "pc", version: "1.4.0" } },
        ]);
        // Retry hint uses official re-runnable command, never a deleted temp file.
        assert.match(
            mock.writtenValues[0]!.text,
            /devshell extension install web --version 1\.4\.0 --instance pc/u,
        );
        assert.doesNotMatch(mock.writtenValues[0]!.text, /\/tmp\//u);

        // Batch update also installs directly from catalog without touching CWD ./web.
        await executeExtensionCommand(parseExtensionCommand(["update"]), mock.context as never);
        assert.deepEqual(localCalls, []);
        assert.equal(catalogCalls.length, 2);
        assert.equal(catalogCalls[1]!.id, "web");

        // Explicit "./web" installs from local directory.
        await executeExtensionCommand(
            parseExtensionCommand(["install", "./web"]),
            mock.context as never,
        );
        assert.deepEqual(localCalls, [localWebDir]);
    } finally {
        process.chdir(previousCwd);
        await rm(tempDir, { force: true, recursive: true });
    }
});

test("batch update strictly matches canonical official extension IDs and ignores third-party alias collisions", async () => {
    const catalogCalls: string[] = [];
    const mock = createMockContext({
        clients: {
            extension: {
                async installFromCatalog(id: string) {
                    catalogCalls.push(id);
                    return {
                        extension: {
                            enabled: true,
                            id,
                            retired: [],
                            state: "installed",
                            version: "0.1.0",
                        },
                        version: "1.4.0",
                    };
                },
                async list() {
                    return [
                        {
                            enabled: true,
                            id: "playwright",
                            retired: [],
                            state: "installed",
                            version: "9.9.9",
                        },
                        {
                            enabled: true,
                            id: "web-research",
                            retired: [],
                            state: "installed",
                            version: "9.9.9",
                        },
                        {
                            enabled: true,
                            id: "computer-use",
                            retired: [],
                            state: "installed",
                            version: "9.9.9",
                        },
                    ];
                },
            },
        },
    });

    await executeExtensionCommand(parseExtensionCommand(["update"]), mock.context as never);
    assert.deepEqual(catalogCalls, []);
    assert.match(mock.writtenValues[0]!.text, /No optional official extensions are installed/u);
});

test("extension install browser reports on-demand runtime hint and supports browser runtime prepare", async () => {
    const cliCalls: Array<{ argv: readonly string[]; commandId: string }> = [];
    const mock = createMockContext({
        clients: {
            cli: {
                async command(commandId: string, argv: readonly string[]) {
                    cliCalls.push({ argv, commandId });
                    return { kind: "json" as const, value: { generation: "sha256-browser" } };
                },
            },
            extension: {
                async get(id: string) {
                    return {
                        enabled: true,
                        id,
                        retired: [],
                        selectedGeneration: "gen-browser-1",
                        state: "installed",
                        version: "0.1.0",
                    };
                },
                async installFromCatalog() {
                    return {
                        extension: {
                            enabled: true,
                            id: "browser",
                            retired: [],
                            selectedGeneration: "gen-browser-1",
                            state: "installed",
                            version: "0.1.0",
                        },
                        runtimeInstall: {
                            hint: 'Run "devshell browser runtime prepare" to download Playwright + Chromium on demand.',
                            status: "on-demand" as const,
                        },
                        version: "1.4.0",
                    };
                },
            },
        },
    });

    await executeExtensionCommand(
        parseExtensionCommand(["install", "browser", "--version", "1.4.0"]),
        mock.context as never,
    );
    assert.match(mock.writtenValues[0]!.text, /devshell browser runtime prepare/u);
    assert.equal(cliCalls.length, 0);

    assert.deepEqual(parseBrowserRuntimePrepareCommand(["runtime", "prepare"]), {});
    assert.deepEqual(
        parseBrowserRuntimePrepareCommand(["runtime", "prepare", "--instance", "pc"]),
        { instance: "pc" },
    );
    assert.deepEqual(
        parseBrowserRuntimePrepareCommand(["--instance", "pc", "runtime", "prepare"]),
        { instance: "pc" },
    );

    let cleaned = false;
    await executeExtensionCommand(
        {
            args: ["runtime", "prepare", "--instance", "pc"],
            commandId: "browser",
            kind: "cli.command",
        },
        mock.context as never,
        {
            prepareBrowserRuntime: async () => ({
                cleanup: async () => {
                    cleaned = true;
                },
                playwrightCliVersion: "0.1.25",
                runtimeDirectory: "/tmp/staged-browser-runtime",
            }),
        },
    );
    assert.equal(cleaned, true);
    assert.deepEqual(cliCalls, [
        {
            argv: ["runtime", "install", "pc", "/tmp/staged-browser-runtime"],
            commandId: "browser",
        },
    ]);
    assert.match(mock.writtenValues[1]!.text, /Prepared and installed Browser runtime/u);

    // @<instance> prefix routes browser runtime prepare to the prefixed target even when DEVSHELL_INSTANCE is set.
    cliCalls.length = 0;
    const previousEnv = process.env.DEVSHELL_INSTANCE;
    process.env.DEVSHELL_INSTANCE = "other-server";
    try {
        await executeExtensionCommand(
            {
                args: ["runtime", "prepare"],
                commandId: "browser",
                instance: "aromatic-server",
                kind: "cli.command",
            },
            mock.context as never,
            {
                prepareBrowserRuntime: async () => ({
                    cleanup: async () => undefined,
                    playwrightCliVersion: "0.1.25",
                    runtimeDirectory: "/tmp/staged-browser-runtime",
                }),
            },
        );
        assert.deepEqual(cliCalls, [
            {
                argv: ["runtime", "install", "aromatic-server", "/tmp/staged-browser-runtime"],
                commandId: "browser",
            },
        ]);

        // Conflicting positional instance with @<instance> prefix is rejected.
        await assert.rejects(
            executeExtensionCommand(
                {
                    args: ["runtime", "prepare", "other-server"],
                    commandId: "browser",
                    instance: "aromatic-server",
                    kind: "cli.command",
                },
                mock.context as never,
            ),
            /Cannot combine @<instance> prefix with an explicit instance argument/u,
        );
    } finally {
        if (previousEnv === undefined) delete process.env.DEVSHELL_INSTANCE;
        else process.env.DEVSHELL_INSTANCE = previousEnv;
    }
});

test("local Browser bundles prepare on the selected instance and official retries retain it", async () => {
    const calls: string[][] = [];
    const mock = createMockContext({
        clients: {
            cli: {
                async command(id: string, argv: string[]) {
                    calls.push([id, ...argv]);
                    return { kind: "json", value: {} };
                },
            },
            extension: {
                async install() {
                    return browser;
                },
                async installFromCatalog() {
                    return { extension: browser, version: "1.4.0" };
                },
            },
        },
    });
    const browser = {
        id: "browser",
        enabled: true,
        selectedGeneration: "gen-1",
        state: "installed",
        retired: [],
    };
    const args = ["--prepare-runtime", "--instance", "pc"];
    await executeExtensionCommand(
        parseExtensionCommand(["install", "./portable-devshell-browser.dsext", ...args]),
        mock.context as never,
        {
            prepareBrowserRuntime: async () => ({
                cleanup: async () => {},
                playwrightCliVersion: "0.1.25",
                runtimeDirectory: "/staged",
            }),
        },
    );
    assert.deepEqual(calls, [["browser", "runtime", "install", "pc", "/staged"]]);
    await executeExtensionCommand(
        parseExtensionCommand(["install", "browser", ...args]),
        mock.context as never,
        {
            prepareBrowserRuntime: async () => {
                throw new Error("download failed");
            },
        },
    );
    assert.match(mock.writtenValues[1]!.text, /devshell browser runtime prepare --instance pc/u);
});

test("extension remove --purge prompts on interactive TTY unless --yes is passed", async () => {
    const removed: Array<{ id: string; purge: boolean }> = [];
    const makeTtyContext = (answer: string) => {
        const stdin = Readable.from([`${answer}\n`]) as Readable & { isTTY?: boolean };
        stdin.isTTY = true;
        return createMockContext({
            clients: {
                extension: {
                    async remove(id: string, purge: boolean) {
                        removed.push({ id, purge });
                        return { id, purged: purge, removed: true as const };
                    },
                },
            },
            stderr: { isTTY: true, write() {} },
            stdin,
        });
    };

    const cancelled = makeTtyContext("n");
    await executeExtensionCommand(
        parseExtensionCommand(["remove", "web", "--purge"]),
        cancelled.context as never,
    );
    assert.equal(removed.length, 0);
    assert.match(cancelled.stdoutChunks.join(""), /Cancelled\./u);

    const confirmed = makeTtyContext("y");
    await executeExtensionCommand(
        parseExtensionCommand(["remove", "web", "--purge"]),
        confirmed.context as never,
    );
    assert.deepEqual(removed, [{ id: "web", purge: true }]);

    const bypassed = makeTtyContext("");
    await executeExtensionCommand(
        parseExtensionCommand(["remove", "web", "--purge", "--yes"]),
        bypassed.context as never,
    );
    assert.equal(removed.length, 2);
});

test("human-readable renderers group installed vs builtin extensions and render catalog and inspect cards", () => {
    const records = [
        {
            enabled: true,
            id: "web",
            name: "portable-devshell Web Research",
            retired: [],
            selectedGeneration: "gen-web",
            state: "installed" as const,
            version: "0.1.0",
        },
        {
            enabled: true,
            failure: { message: "boom" },
            id: "computer",
            retired: [],
            state: "failed" as const,
            version: "0.1.0",
        },
        {
            enabled: true,
            id: "skill",
            retired: [],
            state: "active" as const,
            version: "0.1.0",
        },
    ];

    const listText = renderExtensionList(records);
    assert.match(listText, /Installed Extensions:/u);
    assert.match(listText, /Built-in Extensions:/u);
    assert.match(listText, /ready \(lazy\)/u);
    assert.match(listText, /Failures:\n {2}computer: boom/u);

    const catalogText = renderExtensionCatalog(records);
    assert.match(catalogText, /Official Extensions:/u);
    assert.match(catalogText, /agent\s+available/u);
    assert.match(catalogText, /web\s+ready \(lazy\)/u);
    assert.match(catalogText, /browser\s+available\s+on-demand/u);

    const inspectText = renderExtensionInspect(records[0]!);
    assert.match(inspectText, /Type:\s+optional/u);
    assert.match(inspectText, /Status:\s+ready \(lazy\)/u);
    assert.match(inspectText, /Runtime:\s+auto \(release tarball\)/u);
});

test("inspect does not assign official Browser metadata to a third-party alias", () => {
    const text = renderExtensionInspect({
        enabled: true,
        id: "playwright",
        name: "Local package",
        retired: [],
        state: "installed",
    });
    assert.match(text, /Local package \(playwright\)/u);
    assert.doesNotMatch(text, /Surfaces:|Runtime:|browser runtime prepare/u);
});
