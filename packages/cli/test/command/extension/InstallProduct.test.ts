import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
                        return { enabled: true, id: "web", retired: [], state: "installed", version: "0.1.0" };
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

function fakeFetchFromFiles(files: Record<string, Buffer>): typeof fetch {
    return (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const name = url.slice(url.lastIndexOf("/") + 1);
        const content = files[name];
        if (content === undefined) {
            return new Response("Not Found", { status: 404 });
        }
        return new Response(new Uint8Array(content), { status: 200 });
    }) as typeof fetch;
}

function sha256Doc(name: string, payload: Buffer): Buffer {
    const digest = createHash("sha256").update(payload).digest("hex");
    return Buffer.from(`${digest}  ${name}\n`, "utf8");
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
                        return { kind: "json" as const, value: { generation: "gen-1", transferredBytes: 123 } };
                    },
                },
                extension: {
                    async install(source: string) {
                        installedSources.push(source);
                        return { enabled: true, id: "web", retired: [], state: "installed", version: "0.1.0" };
                    },
                },
            },
        });

        const parsed = parseExtensionCommand(["install", productDir]);
        await executeExtensionCommand(parsed, mock.context as never);

        assert.deepEqual(installedSources, [extDir]);
        assert.deepEqual(cliCalls, [
            { argv: ["runtime", "install", rtDir], commandId: "web" },
        ]);
        assert.equal(
            (mock.writtenValues[0]!.value as { runtimeInstall?: { status: string } }).runtimeInstall?.status,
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

test("extension install by official name verifies sha256 and installs runtime tarball automatically", async () => {
    const bundleBytes = Buffer.from("fake-web-dsext-bytes", "utf8");
    const runtimeBytes = Buffer.from("fake-web-runtime-tar-gz", "utf8");
    const targetOs =
        process.platform === "win32"
            ? "windows"
            : process.platform === "darwin"
              ? "darwin"
              : "linux";
    const targetArch = process.arch === "arm64" ? "arm64" : "x64";
    const runtimeAsset = `portable-devshell-web-runtime-${targetOs}-${targetArch}.tar.gz`;
    const fetchImpl = fakeFetchFromFiles({
        "portable-devshell-web.dsext": bundleBytes,
        "portable-devshell-web.dsext.sha256": sha256Doc("portable-devshell-web.dsext", bundleBytes),
        [runtimeAsset]: runtimeBytes,
        [`${runtimeAsset}.sha256`]: sha256Doc(runtimeAsset, runtimeBytes),
    });

    const installedPaths: string[] = [];
    const cliCalls: Array<{ argv: readonly string[]; commandId: string }> = [];
    const mock = createMockContext({
        clients: {
            cli: {
                async command(commandId: string, argv: readonly string[]) {
                    cliCalls.push({ argv, commandId });
                    return { kind: "json" as const, value: { generation: "sha256-abc" } };
                },
            },
            extension: {
                async install(source: string) {
                    installedPaths.push(source);
                    return { enabled: true, id: "web", retired: [], state: "installed", version: "0.1.0" };
                },
            },
        },
    });

    await executeExtensionCommand(
        parseExtensionCommand(["install", "web", "--version", "1.4.0"]),
        mock.context as never,
        { fetchImpl },
    );

    assert.equal(installedPaths.length, 1);
    assert.match(installedPaths[0]!, /portable-devshell-web\.dsext$/u);
    assert.equal(cliCalls.length, 1);
    assert.equal(cliCalls[0]!.commandId, "web");
    assert.equal(cliCalls[0]!.argv[0], "runtime");
    assert.equal(cliCalls[0]!.argv[1], "install");
    assert.ok(cliCalls[0]!.argv[2]!.endsWith(runtimeAsset));

    // Checksum mismatch fails closed before install is called.
    const badFetch = fakeFetchFromFiles({
        "portable-devshell-web.dsext": Buffer.from("tampered", "utf8"),
        "portable-devshell-web.dsext.sha256": sha256Doc("portable-devshell-web.dsext", bundleBytes),
    });
    await assert.rejects(
        executeExtensionCommand(
            parseExtensionCommand(["install", "web", "--version", "1.4.0"]),
            mock.context as never,
            { fetchImpl: badFetch },
        ),
        /SHA-256 checksum mismatch/u,
    );
});

test("extension install browser reports on-demand runtime hint and supports browser runtime prepare", async () => {
    const bundleBytes = Buffer.from("fake-browser-dsext", "utf8");
    const fetchImpl = fakeFetchFromFiles({
        "portable-devshell-browser.dsext": bundleBytes,
        "portable-devshell-browser.dsext.sha256": sha256Doc("portable-devshell-browser.dsext", bundleBytes),
    });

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
                async install() {
                    return {
                        enabled: true,
                        id: "browser",
                        retired: [],
                        selectedGeneration: "gen-browser-1",
                        state: "installed",
                        version: "0.1.0",
                    };
                },
            },
        },
    });

    await executeExtensionCommand(
        parseExtensionCommand(["install", "browser", "--version", "1.4.0"]),
        mock.context as never,
        { fetchImpl },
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
